import { expect, it } from "@effect/vitest";
import { ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import {
  MergeFailure,
  type Release,
  type Run,
  type SubscriptionEvent,
  UPSTREAM_MERGE_WS_METHODS as METHODS,
  UpstreamMergeRpcs,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Stream from "effect/Stream";

import { ThreadLaunchService, ThreadManagementService } from "../facade.ts";
import { AiModule, notBuilt } from "./modules.ts";
import { handlers, RPC_AGGREGATES } from "./rpcHandlers.ts";
import { type RemovalThreads, UpstreamMergeService } from "./UpstreamMergeService.ts";

// Compile-time proof that the handlers satisfy the Rpc group, payloads and results included.
RpcGroup.make(...UpstreamMergeRpcs).of(handlers);

const PROJECT_ID = ProjectId.make("project-1");
const RUN = { runId: "run-1" };
const MODEL = { instanceId: ProviderInstanceId.make("codex"), model: "model-1" };
const RELEASE: Release = { state: "none", attention: "quiet", skipped: [] };
const SNAPSHOT: SubscriptionEvent = {
  _tag: "snapshot",
  access: "allowed",
  release: RELEASE,
  run: null,
};
const threadFailure = new MergeFailure({ code: "operation_failed", message: "thread call failed" });

// A finished AI still has its provider session, so it has to be stopped like a working one.
const idleAi: Run["ai"] = {
  threadId: ThreadId.make("thread-1"),
  purpose: "items",
  state: "finished",
  requests: [],
};

const runOf = (runId: string, fields: Partial<Run> = {}) =>
  ({ runId, revision: 1, step: "decide", status: "waiting", ai: idleAi, ...fields }) as Run;

interface World {
  readonly calls: Array<string>;
  /** The run that holds the project's slot. */
  readonly held?: Run;
  /** The thread call that fails. */
  readonly failing?: string;
}

const recordingAi = ({ calls, failing }: World) => {
  const call = (name: string, run: Run, detail?: string) =>
    Effect.suspend(() => {
      calls.push([name, run.runId, detail].filter(Boolean).join(" "));
      return failing === name ? Effect.fail(threadFailure) : Effect.succeed(run);
    });
  return Layer.succeed(
    AiModule,
    AiModule.of({
      start: (run, purpose, model) =>
        call("ai.start", run, `${purpose} ${model?.model ?? "default-model"}`),
      resume: (run) => call("ai.resume", run),
      answer: (run, request) => call("ai.answer", run, `${request.id}=${request.answer?.value}`),
      takeBack: (run) => call("ai.takeBack", run),
      stop: (run) => call("ai.stop", run),
      archive: (run) => call("ai.archive", run),
      watch: (run) => call("ai.watch", run),
      agent: { item: notBuilt, resolved: notBuilt, ask: notBuilt },
    }),
  );
};

/** Follows the service's documented order for thread calls and records everything it is asked. */
const recordingService = ({ calls, held }: World) => {
  const current = held ?? runOf("run-1");
  const record = <A>(entry: string, result: A) =>
    Effect.sync(() => {
      calls.push(entry);
      return result;
    });
  const step = (name: string, run: Run) => record(`${name} ${run.runId}`, run);
  const command = (name: string) => () => step(name, current);
  const release = (name: string) => () => record(name, RELEASE);
  const closeRun = <R>(run: Run, threads: RemovalThreads<R>) =>
    threads.stop(run).pipe(
      Effect.flatMap((stopped) => step("remove", stopped)),
      Effect.flatMap(threads.archive),
    );

  return Layer.succeed(
    UpstreamMergeService,
    UpstreamMergeService.of({
      subscribe: () => Stream.fromEffect(record("subscribe", SNAPSHOT)),
      checkRelease: release("checkRelease"),
      setOffer: release("setOffer"),
      fixBlocker: release("fixBlocker"),
      cancelFix: release("cancelFix"),
      start: (_input, threads) => {
        const create = step("create", runOf("run-2", { step: "rules" }));
        if (held === undefined) return create;
        return closeRun(held, threads).pipe(Effect.andThen(create));
      },
      itemContent: ({ path }) =>
        record("itemContent", {
          path,
          changes: [],
          result: null,
          binary: false,
          tooLarge: false,
        }),
      decide: command("decide"),
      decideMany: command("decideMany"),
      finishItem: command("finishItem"),
      handToAi: (_input, thread) => step("lock", current).pipe(Effect.flatMap(thread)),
      answerRequest: ({ requestId, answer }, thread) =>
        thread(current, {
          id: requestId,
          kind: "question",
          path: "a.ts",
          text: "Which one?",
          options: [answer],
          askedAt: "2026-01-01T00:00:00.000Z",
          answer: { value: answer, at: "2026-01-01T00:00:00.000Z" },
        }),
      takeBack: (_input, thread) => thread(current),
      askAiToFix: (_input, thread) => thread(current),
      continueToChecks: command("continueToChecks"),
      runChecks: command("runChecks"),
      saveFix: command("saveFix"),
      commit: command("commit"),
      continueToShip: command("continueToShip"),
      push: command("push"),
      openPullRequest: command("openPullRequest"),
      mergeIntoMain: command("mergeIntoMain"),
      cancel: command("cancel"),
      continueRun: (_input, threads) =>
        current.status === "removing" ? closeRun(current, threads) : threads.resume(current),
      rebuild: (_input, stop) => stop(current).pipe(Effect.flatMap((run) => step("rebuild", run))),
      discard: (_input, stop) => stop(current).pipe(Effect.flatMap((run) => step("remove", run))),
      close: (_input, threads) => closeRun(current, threads),
      markSeen: command("markSeen"),
      stopOutput: () => record("stopOutput", { text: "", truncated: false }),
      agent: {
        start: notBuilt,
        current: notBuilt,
        status: notBuilt,
        item: notBuilt,
        resolved: notBuilt,
        ask: notBuilt,
      },
    }),
  );
};

// The handlers only require these; the recording AiModule never touches them.
const threadServices = Layer.merge(
  Layer.succeed(
    ThreadLaunchService.ThreadLaunchService,
    {} as ThreadLaunchService.ThreadLaunchService["Service"],
  ),
  Layer.succeed(
    ThreadManagementService.ThreadManagementService,
    {} as ThreadManagementService.ThreadManagementService["Service"],
  ),
);

const layerOf = (world: World) =>
  Layer.mergeAll(recordingService(world), recordingAi(world), threadServices);

const startNext = () => handlers[METHODS.start]({ projectId: PROJECT_ID, tag: "v1.2.3" });
const closingCalls = ["ai.stop run-1", "remove run-1", "ai.archive run-1"];

const removals = [
  {
    name: "discard",
    status: "waiting",
    invoke: () => handlers[METHODS.discard](RUN),
    expected: ["ai.stop run-1", "remove run-1"],
  },
  {
    name: "rebuild",
    status: "stopped",
    invoke: () => handlers[METHODS.rebuild](RUN),
    expected: ["ai.stop run-1", "rebuild run-1"],
  },
  {
    name: "close",
    status: "done",
    invoke: () => handlers[METHODS.close](RUN),
    expected: closingCalls,
  },
  {
    name: "continueRun on a failed close",
    status: "removing",
    invoke: () => handlers[METHODS.continueRun](RUN),
    expected: closingCalls,
  },
  {
    name: "start over a done run",
    status: "done",
    invoke: startNext,
    expected: [...closingCalls, "create run-2"],
  },
  {
    name: "start over a discarded run",
    status: "discarded",
    invoke: startNext,
    expected: [...closingCalls, "create run-2"],
  },
] as const;

it.effect.each(removals)(
  "$name stops an idle thread before the folder is touched",
  ({ status, invoke, expected }) => {
    const calls: Array<string> = [];
    return Effect.gen(function* () {
      yield* invoke();
      expect(calls).toEqual(expected);
    }).pipe(Effect.provide(layerOf({ calls, held: runOf("run-1", { status }) })));
  },
);

it.effect.each(removals)(
  "$name leaves the folder alone when the thread cannot be stopped",
  ({ status, invoke }) => {
    const calls: Array<string> = [];
    const world = { calls, held: runOf("run-1", { status }), failing: "ai.stop" };
    return Effect.gen(function* () {
      expect(yield* invoke().pipe(Effect.flip)).toBe(threadFailure);
      expect(calls).toEqual(["ai.stop run-1"]);
    }).pipe(Effect.provide(layerOf(world)));
  },
);

it.effect.each(removals)(
  "$name calls no thread for a run that never had one",
  ({ status, invoke, expected }) => {
    const calls: Array<string> = [];
    const { ai: _ai, ...decidedAlone } = runOf("run-1", { status });
    return Effect.gen(function* () {
      yield* invoke();
      expect(calls).toEqual(expected.filter((call) => !call.startsWith("ai.")));
    }).pipe(Effect.provide(layerOf({ calls, held: decidedAlone })));
  },
);

it.effect("starts without a thread call when no run holds the slot", () => {
  const calls: Array<string> = [];
  return Effect.gen(function* () {
    expect(yield* startNext()).toEqual({ runId: "run-2", revision: 1 });
    expect(calls).toEqual(["create run-2"]);
  }).pipe(Effect.provide(layerOf({ calls })));
});

interface ThreadCallCase {
  readonly name: string;
  readonly run: Partial<Run>;
  readonly failing: string;
  readonly invoke: () => ReturnType<(typeof handlers)[typeof METHODS.takeBack]>;
  readonly expected: ReadonlyArray<string>;
}

const threadCalls: ReadonlyArray<ThreadCallCase> = [
  {
    name: "handToAi",
    run: { step: "decide" },
    failing: "ai.start",
    invoke: () => handlers[METHODS.handToAi]({ ...RUN, model: MODEL }),
    expected: ["lock run-1", "ai.start run-1 items model-1"],
  },
  {
    name: "askAiToFix on failed checks",
    run: { step: "checks" },
    failing: "ai.start",
    invoke: () => handlers[METHODS.askAiToFix](RUN),
    expected: ["ai.start run-1 checks default-model"],
  },
  {
    name: "askAiToFix on failed CI",
    run: { step: "ship", ship: { stage: "ci-failed", requiredChecks: [] } },
    failing: "ai.start",
    invoke: () => handlers[METHODS.askAiToFix](RUN),
    expected: ["ai.start run-1 ci default-model"],
  },
  {
    name: "answerRequest",
    run: { step: "ai" },
    failing: "ai.answer",
    invoke: () =>
      handlers[METHODS.answerRequest]({ ...RUN, requestId: "request-1", answer: "keep" }),
    expected: ["ai.answer run-1 request-1=keep"],
  },
  {
    name: "takeBack",
    run: { step: "ai" },
    failing: "ai.takeBack",
    invoke: () => handlers[METHODS.takeBack](RUN),
    expected: ["ai.takeBack run-1"],
  },
  {
    name: "continueRun",
    run: { step: "ai" },
    failing: "ai.resume",
    invoke: () => handlers[METHODS.continueRun](RUN),
    expected: ["ai.resume run-1"],
  },
];

it.effect.each(threadCalls)(
  "$name hands the service its thread call",
  ({ run, invoke, expected }) => {
    const calls: Array<string> = [];
    return Effect.gen(function* () {
      expect(yield* invoke()).toEqual({ runId: "run-1", revision: 1 });
      expect(calls).toEqual(expected);
    }).pipe(Effect.provide(layerOf({ calls, held: runOf("run-1", run) })));
  },
);

it.effect.each(threadCalls)(
  "$name fails when its thread call fails",
  ({ run, failing, invoke }) => {
    const world = { calls: [], held: runOf("run-1", run), failing };
    return Effect.gen(function* () {
      expect(yield* invoke().pipe(Effect.flip)).toBe(threadFailure);
    }).pipe(Effect.provide(layerOf(world)));
  },
);

it.effect("sends every other method to its own service method and calls no thread", () => {
  const calls: Array<string> = [];
  // One payload that satisfies every input below.
  const input = {
    projectId: PROJECT_ID,
    tag: "v1.2.3",
    to: "later",
    kind: "history",
    runId: "run-1",
    path: "a.ts",
    paths: ["a.ts"],
    revision: 0,
    decision: { clear: true },
    choice: "ai",
    files: [],
    sha: "abc",
  } as const;
  const releaseMethods = ["checkRelease", "setOffer", "fixBlocker", "cancelFix"] as const;
  const readMethods = ["itemContent", "stopOutput"] as const;
  const runMethods = [
    "decide",
    "decideMany",
    "finishItem",
    "continueToChecks",
    "runChecks",
    "saveFix",
    "commit",
    "continueToShip",
    "push",
    "openPullRequest",
    "mergeIntoMain",
    "cancel",
    "markSeen",
  ] as const;

  return Effect.gen(function* () {
    for (const name of releaseMethods) {
      expect(yield* handlers[METHODS[name]](input)).toBe(RELEASE);
    }
    for (const name of readMethods) yield* handlers[METHODS[name]](input);
    for (const name of runMethods) {
      expect(yield* handlers[METHODS[name]](input)).toEqual({ runId: "run-1", revision: 1 });
    }
    const events = yield* handlers[METHODS.subscribe](input).pipe(Stream.runCollect);

    expect(Array.from(events)).toEqual([SNAPSHOT]);
    expect(calls).toEqual([
      ...releaseMethods,
      ...readMethods,
      ...runMethods.map((name) => `${name} run-1`),
      "subscribe",
    ]);
  }).pipe(Effect.provide(layerOf({ calls })));
});

it("puts every method in the plusplus aggregate", () => {
  expect(Object.keys(RPC_AGGREGATES).toSorted()).toEqual(Object.values(METHODS).toSorted());
  expect(new Set(Object.values(RPC_AGGREGATES))).toEqual(new Set(["plusplus"]));
});
