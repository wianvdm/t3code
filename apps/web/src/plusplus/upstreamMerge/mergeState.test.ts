import { it } from "@effect/vitest";
import type {
  PreparedConnection,
  SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import {
  AVAILABLE_CONNECTION_STATE,
  EnvironmentRegistry,
  EnvironmentSupervisor,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import {
  AuthStandardClientScopes,
  AuthOrchestrationReadScope,
  EnvironmentId,
  ProjectId,
} from "@t3tools/contracts";
import {
  MergeFailure,
  UPSTREAM_MERGE_WS_METHODS,
  type Changed,
  type Snapshot,
  type SubscriptionEvent,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpClient, HttpClientResponse } from "effect/http";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, vi } from "vite-plus/test";

import { createUpstreamMergeAtoms } from "./mergeState";
import { mergeFixtures } from "./mergeFixtures";

const ENVIRONMENT_ID = EnvironmentId.make("environment-merge");
const PROJECT_REF = { environmentId: ENVIRONMENT_ID, projectId: ProjectId.make("project-1") };
const PROJECT_INPUT = { projectId: PROJECT_REF.projectId };
/** The wait in `mergeState.ts` for a new session's first snapshot. */
const SNAPSHOT_DEADLINE_MS = 30_000;

const CONNECTED: SupervisorConnectionState = {
  ...AVAILABLE_CONNECTION_STATE,
  desired: true,
  network: "online",
  phase: "connected",
  attempt: 1,
  generation: 1,
};

const snapshot = (mergedTag: string): Snapshot => ({
  _tag: "snapshot",
  access: "allowed",
  release: { state: "none", attention: "quiet", skipped: [], mergedTag },
  run: null,
});

const accessChanged = (revision: number): Changed => ({
  _tag: "changed",
  revision,
  access: "unknown",
});

interface ServerOptions {
  readonly scopes?: ReadonlyArray<string>;
  /** Answers one command; unanswered ones succeed. */
  readonly answers?: Partial<Record<string, Effect.Effect<unknown, MergeFailure>>>;
}

const makeServer = Effect.fn("TestUpstreamMerge.makeServer")(function* (
  options: ServerOptions = {},
) {
  const subscriptions = yield* Queue.unbounded<Queue.Queue<SubscriptionEvent, MergeFailure>>();
  const calls: Array<string> = [];
  const call = (method: string) =>
    Effect.suspend(() => {
      calls.push(method);
      const unanswered: Effect.Effect<unknown, MergeFailure> = Effect.succeed({});
      return options.answers?.[method] ?? unanswered;
    });
  const subscribe = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        calls.push(UPSTREAM_MERGE_WS_METHODS.subscribe);
        const events = yield* Queue.unbounded<SubscriptionEvent, MergeFailure>();
        yield* Queue.offer(subscriptions, events);
        return Stream.fromQueue(events);
      }),
    );
  const client = new Proxy(
    { [UPSTREAM_MERGE_WS_METHODS.subscribe]: subscribe } as Record<string, unknown>,
    { get: (target, method: string) => target[method] ?? (() => call(method)) },
  );
  const session = { client } as unknown as RpcSession;

  const state = yield* SubscriptionRef.make(CONNECTED);
  const sessions = yield* SubscriptionRef.make(Option.some(session));
  const target = new PrimaryConnectionTarget({
    environmentId: ENVIRONMENT_ID,
    label: "Upstream merge",
    httpBaseUrl: "https://merge.example.test",
    wsBaseUrl: "wss://merge.example.test",
  });
  const prepared: PreparedConnection = {
    environmentId: ENVIRONMENT_ID,
    label: target.label,
    httpBaseUrl: target.httpBaseUrl,
    socketUrl: target.wsBaseUrl,
    httpAuthorization: null,
    target,
  };
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target,
    state,
    session: sessions,
    prepared: yield* SubscriptionRef.make(Option.some(prepared)),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_id, effect) =>
    Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    _id,
    stream,
  ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const environments = EnvironmentRegistry.EnvironmentRegistry.of({
    run,
    followStream,
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const http = HttpClient.make((request) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        Response.json({
          authenticated: true,
          auth: {
            policy: "loopback-browser",
            bootstrapMethods: ["one-time-token"],
            sessionMethods: ["browser-session-cookie"],
            sessionCookieName: "t3_session",
          },
          scopes: options.scopes ?? AuthStandardClientScopes,
          sessionMethod: "browser-session-cookie",
          expiresAt: "2099-01-01T00:00:00.000Z",
        }),
      ),
    ),
  );
  const atoms = createUpstreamMergeAtoms(
    Atom.runtime(
      Layer.merge(
        Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environments),
        Layer.succeed(HttpClient.HttpClient, http),
      ),
    ),
  );
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));

  return { atoms, registry, calls, state, sessions, session, subscriptions };
});

/** Resolves with the first value of `atom` that `matches`, the current one included. */
const until = <A>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<A>,
  matches: (value: A) => boolean,
) =>
  Effect.callback<A>((resume) => {
    const unsubscribe = registry.subscribe(
      atom,
      (value) => {
        if (matches(value)) resume(Effect.succeed(value));
      },
      { immediate: true },
    );
    return Effect.sync(unsubscribe);
  });

const mergedTag = (tag: string) => (source: { readonly state: string; snapshot?: Snapshot }) =>
  source.snapshot?.release.mergedTag === tag;

it.effect("applies changes to the snapshot and resubscribes on a gap", () =>
  Effect.gen(function* () {
    const server = yield* makeServer();
    const source = server.atoms.source(PROJECT_REF);
    server.registry.mount(source);

    const first = yield* Queue.take(server.subscriptions);
    yield* Queue.offer(first, snapshot("v9.8.0"));
    yield* Queue.offer(first, accessChanged(0));
    yield* until(
      server.registry,
      source,
      (value) => value.state === "ready" && value.snapshot.access === "unknown",
    );

    // A revision ahead of the client's means an event was missed.
    yield* Queue.offer(first, accessChanged(5));
    const second = yield* Queue.take(server.subscriptions);
    yield* Queue.offer(second, snapshot("v9.9.0"));
    yield* until(server.registry, source, mergedTag("v9.9.0"));
  }),
);

const isReconnecting = (value: { readonly state: string; reconnecting?: boolean }) =>
  value.state === "ready" && value.reconnecting === true;

type Server = Effect.Success<ReturnType<typeof makeServer>>;

/** Drops the socket and brings up a new session, then returns that session's subscription. */
const reconnect = Effect.fn("TestUpstreamMerge.reconnect")(function* (server: Server) {
  const source = server.atoms.source(PROJECT_REF);
  yield* SubscriptionRef.set(server.sessions, Option.none());
  const backoff: SupervisorConnectionState = { ...CONNECTED, phase: "backoff" };
  yield* SubscriptionRef.set(server.state, backoff);
  yield* until(server.registry, source, isReconnecting);
  yield* SubscriptionRef.set(server.sessions, Option.some({ ...server.session }));
  yield* SubscriptionRef.set(server.state, CONNECTED);
  return yield* Queue.take(server.subscriptions);
});

/** A mounted source that has shown `v9.8.0`. */
const loaded = Effect.fn("TestUpstreamMerge.loaded")(function* (server: Server) {
  const source = server.atoms.source(PROJECT_REF);
  server.registry.mount(source);
  yield* Queue.offer(yield* Queue.take(server.subscriptions), snapshot("v9.8.0"));
  yield* until(server.registry, source, mergedTag("v9.8.0"));
  return source;
});

it.effect("keeps the old snapshot marked as reconnecting until the new session sends one", () =>
  Effect.gen(function* () {
    const server = yield* makeServer();
    const source = yield* loaded(server);

    const next = yield* reconnect(server);
    expect(server.registry.get(source)).toMatchObject({
      reconnecting: true,
      snapshot: { release: { mergedTag: "v9.8.0" } },
    });

    yield* Queue.offer(next, snapshot("v9.9.0"));
    const fresh = yield* until(server.registry, source, mergedTag("v9.9.0"));
    expect(fresh).toMatchObject({ reconnecting: false });
  }),
);

it.effect("reports a load failure when the new session never sends a snapshot", () =>
  Effect.gen(function* () {
    const server = yield* makeServer();
    const source = yield* loaded(server);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));

    yield* reconnect(server);
    yield* until(server.registry, source, isReconnecting);
    yield* Effect.promise(() => vi.advanceTimersByTimeAsync(SNAPSHOT_DEADLINE_MS));
    yield* until(server.registry, source, (value) => value.state === "failed");

    server.atoms.retry(server.registry, PROJECT_REF);
    yield* until(server.registry, source, isReconnecting);
    yield* Queue.offer(yield* Queue.take(server.subscriptions), snapshot("v9.9.0"));
    const fresh = yield* until(server.registry, source, mergedTag("v9.9.0"));
    expect(fresh).toMatchObject({ reconnecting: false });
  }),
);

it.effect("reports a load failure and recovers on retry", () =>
  Effect.gen(function* () {
    const server = yield* makeServer();
    const source = server.atoms.source(PROJECT_REF);
    server.registry.mount(source);
    yield* Queue.fail(
      yield* Queue.take(server.subscriptions),
      new MergeFailure({ code: "operation_failed", message: "The state folder is unreadable." }),
    );
    const failed = yield* until(server.registry, source, (value) => value.state === "failed");
    expect(failed).toEqual({ state: "failed", error: "The state folder is unreadable." });

    server.atoms.retry(server.registry, PROJECT_REF);
    yield* Queue.offer(yield* Queue.take(server.subscriptions), snapshot("v9.9.0"));
    yield* until(server.registry, source, mergedTag("v9.9.0"));
  }),
);

it.effect("asks the server again when a failed item load is retried", () =>
  Effect.gen(function* () {
    let requests = 0;
    const server = yield* makeServer({
      answers: {
        [UPSTREAM_MERGE_WS_METHODS.itemContent]: Effect.suspend(() => {
          requests += 1;
          return requests === 1
            ? Effect.fail(
                new MergeFailure({ code: "operation_failed", message: "Could not read it." }),
              )
            : Effect.succeed({});
        }),
      },
    });
    const content = server.atoms.itemContent({
      environmentId: ENVIRONMENT_ID,
      input: { ...PROJECT_INPUT, runId: "run-1", path: "a.ts" },
    });
    server.registry.mount(content);
    yield* until(server.registry, content, AsyncResult.isFailure);

    server.registry.refresh(content);
    yield* until(server.registry, content, AsyncResult.isSuccess);
    expect(requests).toBe(2);
  }),
);

it.effect("sends no RPC without a project, which is what preview off passes", () =>
  Effect.gen(function* () {
    const server = yield* makeServer();
    const source = server.atoms.source(null);
    server.registry.mount(source);

    expect(server.registry.get(source)).toEqual({ state: "unavailable" });
    expect(server.registry.get(server.atoms.allowed("start", null))).toBe(false);
    expect(server.calls).toEqual([]);
  }),
);

it.effect("reuses the permission atom for a command and environment", () =>
  Effect.gen(function* () {
    const server = yield* makeServer();
    const first = server.atoms.allowed("start", ENVIRONMENT_ID);
    const second = server.atoms.allowed("start", ENVIRONMENT_ID);
    expect(second).toBe(first);
  }),
);

it.effect("clears review after start, discard and handoff succeed", () =>
  Effect.gen(function* () {
    const server = yield* makeServer();

    server.registry.set(server.atoms.review, { review: "discard", runId: "run-1" });
    const started = server.atoms.run(
      server.registry,
      { name: "start", environmentId: ENVIRONMENT_ID },
      { ...PROJECT_INPUT, tag: "v9.9.0" },
    );
    expect(yield* Effect.promise(() => started)).toBe(true);
    expect(server.registry.get(server.atoms.review)).toBeNull();

    server.registry.set(server.atoms.review, { review: "discard", runId: "run-1" });
    const discarded = server.atoms.run(
      server.registry,
      { name: "discard", environmentId: ENVIRONMENT_ID },
      { runId: "run-1" },
    );
    expect(yield* Effect.promise(() => discarded)).toBe(true);
    expect(server.registry.get(server.atoms.review)).toBeNull();

    server.registry.set(server.atoms.review, { review: "handoff", runId: "run-1" });
    const handedOff = server.atoms.run(
      server.registry,
      { name: "handToAi", environmentId: ENVIRONMENT_ID },
      { runId: "run-1" },
    );
    expect(yield* Effect.promise(() => handedOff)).toBe(true);
    expect(server.registry.get(server.atoms.review)).toBeNull();
  }),
);

it.effect("sends one command for two clicks and shows it pending to every reader", () =>
  Effect.gen(function* () {
    const answer = yield* Deferred.make<unknown>();
    const server = yield* makeServer({
      answers: { [UPSTREAM_MERGE_WS_METHODS.checkRelease]: Deferred.await(answer) },
    });
    const command = { name: "checkRelease", environmentId: ENVIRONMENT_ID } as const;
    // A second component reads the state through its own lookup.
    const otherReader = server.atoms.commandState("checkRelease", ENVIRONMENT_ID);

    const first = server.atoms.run(server.registry, command, PROJECT_INPUT);
    expect(server.registry.get(otherReader).pending).toBe(true);
    const second = server.atoms.run(server.registry, command, PROJECT_INPUT);
    expect(yield* Effect.promise(() => second)).toBe(false);

    yield* Deferred.succeed(answer, {});
    expect(yield* Effect.promise(() => first)).toBe(true);
    expect(server.registry.get(otherReader)).toEqual({ pending: false, error: null });
    expect(server.calls).toEqual([UPSTREAM_MERGE_WS_METHODS.checkRelease]);
  }),
);

it.effect("gives the caller the server's error code", () =>
  Effect.gen(function* () {
    const server = yield* makeServer({
      answers: {
        [UPSTREAM_MERGE_WS_METHODS.fixBlocker]: Effect.fail(
          new MergeFailure({ code: "has_files", message: "The folder has 3 files." }),
        ),
      },
    });
    const sent = server.atoms.run(
      server.registry,
      { name: "fixBlocker", environmentId: ENVIRONMENT_ID },
      { ...PROJECT_INPUT, kind: "folder" },
    );

    expect(yield* Effect.promise(() => sent)).toBe(false);
    expect(
      server.registry.get(server.atoms.commandState("fixBlocker", ENVIRONMENT_ID)).error,
    ).toEqual({
      code: "has_files",
      message: "The folder has 3 files.",
      input: { ...PROJECT_INPUT, kind: "folder" },
    });
  }),
);

it.effect("does not allow a command the session has no scope for", () =>
  Effect.gen(function* () {
    const server = yield* makeServer({ scopes: [AuthOrchestrationReadScope] });
    const allowed = server.atoms.allowed("start", ENVIRONMENT_ID);
    server.registry.mount(allowed);

    const sent = server.atoms.run(
      server.registry,
      { name: "start", environmentId: ENVIRONMENT_ID },
      { ...PROJECT_INPUT, tag: "v9.9.0" },
    );
    expect(yield* Effect.promise(() => sent)).toBe(false);
    expect(server.registry.get(allowed)).toBe(false);
    expect(server.calls).toEqual([]);
  }),
);

it.effect("deduplicates item commands by run and path while any call stays pending", () =>
  Effect.gen(function* () {
    const firstAnswer = yield* Deferred.make<unknown>();
    const secondAnswer = yield* Deferred.make<unknown>();
    let answerCount = 0;
    const server = yield* makeServer({
      answers: {
        [UPSTREAM_MERGE_WS_METHODS.finishItem]: Effect.suspend(() => {
          answerCount += 1;
          return Deferred.await(answerCount === 1 ? firstAnswer : secondAnswer);
        }),
      },
    });
    const command = { name: "finishItem", environmentId: ENVIRONMENT_ID } as const;
    const state = server.atoms.commandState("finishItem", ENVIRONMENT_ID);

    const first = server.atoms.run(server.registry, command, { runId: "run-1", path: "a.ts" });
    const second = server.atoms.run(server.registry, command, { runId: "run-1", path: "b.ts" });
    const duplicate = server.atoms.run(server.registry, command, {
      runId: "run-1",
      path: "b.ts",
    });
    expect(yield* Effect.promise(() => duplicate)).toBe(false);

    yield* Deferred.succeed(firstAnswer, {});
    expect(yield* Effect.promise(() => first)).toBe(true);
    expect(server.registry.get(state).pending).toBe(true);
    yield* Deferred.succeed(secondAnswer, {});
    expect(yield* Effect.promise(() => second)).toBe(true);
    expect(server.registry.get(state)).toEqual({ pending: false, error: null });
    expect(
      server.calls.filter((method) => method === UPSTREAM_MERGE_WS_METHODS.finishItem),
    ).toHaveLength(2);
  }),
);

it.effect("keeps a failed target's error through another target's start and success", () =>
  Effect.gen(function* () {
    const firstAnswer = yield* Deferred.make<unknown, MergeFailure>();
    const secondAnswer = yield* Deferred.make<unknown>();
    let answerCount = 0;
    const server = yield* makeServer({
      answers: {
        [UPSTREAM_MERGE_WS_METHODS.finishItem]: Effect.suspend(() => {
          answerCount += 1;
          if (answerCount === 1) return Deferred.await(firstAnswer);
          return answerCount === 2 ? Deferred.await(secondAnswer) : Effect.succeed({});
        }),
      },
    });
    const command = { name: "finishItem", environmentId: ENVIRONMENT_ID } as const;
    const state = server.atoms.commandState("finishItem", ENVIRONMENT_ID);
    const firstInput = { runId: "run-1", path: "a.ts" };

    const first = server.atoms.run(server.registry, command, firstInput);
    yield* Deferred.fail(
      firstAnswer,
      new MergeFailure({ code: "operation_failed", message: "A failed." }),
    );
    expect(yield* Effect.promise(() => first)).toBe(false);
    expect(server.registry.get(state).error).toMatchObject({
      message: "A failed.",
      input: firstInput,
    });

    const second = server.atoms.run(server.registry, command, { runId: "run-1", path: "b.ts" });
    expect(server.registry.get(state).error).toMatchObject({ message: "A failed." });
    yield* Deferred.succeed(secondAnswer, {});
    expect(yield* Effect.promise(() => second)).toBe(true);
    expect(server.registry.get(state).error).toMatchObject({
      message: "A failed.",
      input: firstInput,
    });

    expect(
      yield* Effect.promise(() => server.atoms.run(server.registry, command, firstInput)),
    ).toBe(true);
    expect(server.registry.get(state)).toEqual({ pending: false, error: null });
  }),
);

it.effect("keeps an error that arrives after another target succeeded", () =>
  Effect.gen(function* () {
    const firstAnswer = yield* Deferred.make<unknown, MergeFailure>();
    let answerCount = 0;
    const server = yield* makeServer({
      answers: {
        [UPSTREAM_MERGE_WS_METHODS.finishItem]: Effect.suspend(() => {
          answerCount += 1;
          return answerCount === 1 ? Deferred.await(firstAnswer) : Effect.succeed({});
        }),
      },
    });
    const command = { name: "finishItem", environmentId: ENVIRONMENT_ID } as const;
    const finish = (path: string) =>
      server.atoms.run(server.registry, command, { runId: "run-1", path });

    const first = finish("a.ts");
    expect(yield* Effect.promise(() => finish("b.ts"))).toBe(true);
    yield* Deferred.fail(
      firstAnswer,
      new MergeFailure({ code: "operation_failed", message: "A failed." }),
    );
    expect(yield* Effect.promise(() => first)).toBe(false);
    expect(
      server.registry.get(server.atoms.commandState("finishItem", ENVIRONMENT_ID)).error,
    ).toMatchObject({ message: "A failed.", input: { path: "a.ts" } });
  }),
);

it.effect("keeps errors within their command and environment", () =>
  Effect.gen(function* () {
    const server = yield* makeServer({
      answers: {
        [UPSTREAM_MERGE_WS_METHODS.fixBlocker]: Effect.fail(
          new MergeFailure({ code: "operation_failed", message: "The fix failed." }),
        ),
      },
    });
    const fixState = server.atoms.commandState("fixBlocker", ENVIRONMENT_ID);
    const startState = server.atoms.commandState("start", ENVIRONMENT_ID);
    expect(
      yield* Effect.promise(() =>
        server.atoms.run(
          server.registry,
          { name: "fixBlocker", environmentId: ENVIRONMENT_ID },
          { ...PROJECT_INPUT, kind: "folder" },
        ),
      ),
    ).toBe(false);

    expect(
      yield* Effect.promise(() =>
        server.atoms.run(
          server.registry,
          { name: "start", environmentId: ENVIRONMENT_ID },
          { ...PROJECT_INPUT, tag: "v9.9.0" },
        ),
      ),
    ).toBe(true);
    expect(server.registry.get(startState)).toEqual({ pending: false, error: null });
    expect(server.registry.get(fixState).error).toMatchObject({ message: "The fix failed." });
  }),
);

it.effect("scopes a review to the run that opened it", () =>
  Effect.gen(function* () {
    const server = yield* makeServer();
    const source = server.atoms.source(PROJECT_REF);
    const review = server.atoms.reviewFor(PROJECT_REF);
    server.registry.mount(source);
    yield* Queue.offer(yield* Queue.take(server.subscriptions), mergeFixtures.decide.snapshot);
    yield* until(server.registry, source, (value) => value.state === "ready");

    server.registry.set(server.atoms.review, { review: "discard", runId: "run-2" });
    expect(server.registry.get(review)).toBeNull();
    server.registry.set(server.atoms.review, { review: "discard", runId: "run-1" });
    expect(server.registry.get(review)).toBe("discard");
  }),
);

it.effect("re-keys the source when the project changes", () =>
  Effect.gen(function* () {
    const server = yield* makeServer();
    const otherRef = { ...PROJECT_REF, projectId: ProjectId.make("project-2") };
    const first = server.atoms.source(PROJECT_REF);
    const second = server.atoms.source(otherRef);
    expect(second).not.toBe(first);
    server.registry.mount(first);
    server.registry.mount(second);

    const firstEvents = yield* Queue.take(server.subscriptions);
    const secondEvents = yield* Queue.take(server.subscriptions);
    yield* Queue.offer(firstEvents, snapshot("v9.8.0"));
    yield* until(server.registry, first, mergedTag("v9.8.0"));
    expect(server.registry.get(second)).toMatchObject({ state: "loading" });
    yield* Queue.offer(secondEvents, snapshot("v9.9.0"));
    yield* until(server.registry, second, mergedTag("v9.9.0"));
  }),
);

it.effect("drops a discard question for good once the run cannot be discarded", () =>
  Effect.gen(function* () {
    const server = yield* makeServer();
    const source = server.atoms.source(PROJECT_REF);
    const review = server.atoms.reviewFor(PROJECT_REF);
    server.registry.mount(source);
    server.registry.mount(review);
    const events = yield* Queue.take(server.subscriptions);
    const { decide } = mergeFixtures;
    yield* Queue.offer(events, decide.snapshot);
    yield* until(server.registry, source, (value) => value.state === "ready");
    server.registry.set(server.atoms.review, { review: "discard", runId: "run-1" });
    expect(server.registry.get(review)).toBe("discard");

    // Another client pushed, and later the pull request was closed.
    for (const fixtureName of ["ship-pr", "pr-closed"] as const) {
      const next = mergeFixtures[fixtureName].snapshot;
      yield* Queue.offer(events, next);
      yield* until(
        server.registry,
        source,
        (value) =>
          value.state === "ready" && value.snapshot.run?.ship?.stage === next.run?.ship?.stage,
      );
      expect(server.registry.get(review)).toBeNull();
    }
  }),
);

it.effect("drops a handoff review for good once the run has left the decide step", () =>
  Effect.gen(function* () {
    const server = yield* makeServer();
    const source = server.atoms.source(PROJECT_REF);
    const review = server.atoms.reviewFor(PROJECT_REF);
    server.registry.mount(source);
    server.registry.mount(review);
    const events = yield* Queue.take(server.subscriptions);
    const { decide } = mergeFixtures;
    yield* Queue.offer(events, decide.snapshot);
    yield* until(server.registry, source, (value) => value.state === "ready");
    server.registry.set(server.atoms.review, { review: "handoff", runId: "run-1" });
    expect(server.registry.get(review)).toBe("handoff");

    // Another client handed over.
    yield* Queue.offer(events, mergeFixtures["ai-working"].snapshot);
    yield* until(
      server.registry,
      source,
      (value) => value.state === "ready" && value.snapshot.run?.step === "ai",
    );

    expect(server.registry.get(review)).toBeNull();
    expect(server.registry.get(server.atoms.review)).toBeNull();
  }),
);
