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
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect } from "vite-plus/test";

import { createUpstreamMergeAtoms } from "./mergeState";

const ENVIRONMENT_ID = EnvironmentId.make("environment-merge");
const PROJECT_REF = { environmentId: ENVIRONMENT_ID, projectId: ProjectId.make("project-1") };
const PROJECT_INPUT = { projectId: PROJECT_REF.projectId };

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

it.effect("keeps the last snapshot while reconnecting", () =>
  Effect.gen(function* () {
    const server = yield* makeServer();
    const source = server.atoms.source(PROJECT_REF);
    server.registry.mount(source);
    yield* Queue.offer(yield* Queue.take(server.subscriptions), snapshot("v9.9.0"));
    yield* until(server.registry, source, mergedTag("v9.9.0"));

    yield* SubscriptionRef.set(server.sessions, Option.none());
    const backoff: SupervisorConnectionState = { ...CONNECTED, phase: "backoff" };
    yield* SubscriptionRef.set(server.state, backoff);
    const lost = yield* until(
      server.registry,
      source,
      (value) => value.state === "ready" && value.reconnecting,
    );
    expect(lost).toMatchObject({ snapshot: { release: { mergedTag: "v9.9.0" } } });

    yield* SubscriptionRef.set(server.state, CONNECTED);
    yield* until(
      server.registry,
      source,
      (value) => value.state === "ready" && !value.reconnecting,
    );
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

    server.registry.set(server.atoms.review, "discard");
    const started = server.atoms.run(
      server.registry,
      { name: "start", environmentId: ENVIRONMENT_ID },
      { ...PROJECT_INPUT, tag: "v9.9.0" },
    );
    expect(yield* Effect.promise(() => started)).toBe(true);
    expect(server.registry.get(server.atoms.review)).toBeNull();

    server.registry.set(server.atoms.review, "discard");
    const discarded = server.atoms.run(
      server.registry,
      { name: "discard", environmentId: ENVIRONMENT_ID },
      { runId: "run-1" },
    );
    expect(yield* Effect.promise(() => discarded)).toBe(true);
    expect(server.registry.get(server.atoms.review)).toBeNull();

    server.registry.set(server.atoms.review, "handoff");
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
    ).toEqual({ code: "has_files", message: "The folder has 3 files." });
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
