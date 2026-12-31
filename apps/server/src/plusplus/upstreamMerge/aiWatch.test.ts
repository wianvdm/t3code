import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import { type Item, MergeFailure, type Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";

import * as ServerConfig from "../../config.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { ProjectionStoreV2, ThreadManagementService } from "../facade.ts";
import { GitVcsDriver, ProcessRunner } from "../facade.server.ts";
import {
  applyAnswers,
  isMergeTurnActive,
  isTurnActive,
  settleAnswers,
  watch,
  type WatchMemory,
} from "./aiWatch.ts";
import { reopenForAi, reopenForUser } from "./settleFolder.ts";
import { DecisionsModule, RunStore } from "./modules.ts";
import { acceptCommand, applyOutcome, type RunCommand } from "./runMachine.ts";

const AT = "2026-01-01T00:00:00.000Z";
const BASE = "a".repeat(40);
const UPSTREAM = "b".repeat(40);
const THREAD_ID = ThreadId.make("thread-ai");
const fact = { state: "unknown" } as const;

const item = (path: string, overrides: Partial<Item> = {}): Item => ({
  path,
  kind: "both-changed",
  area: "server",
  title: path,
  summary: path,
  inputs: { base: "base", ours: "ours", theirs: "theirs" },
  changes: [],
  revision: 0,
  ...overrides,
});

const decided = (path: string, by: "you" | "ai" = "ai", locked = true): Item =>
  item(path, {
    decision: { by, choice: "custom", result: null, at: AT },
    ...(locked ? { locked: true as const } : {}),
  });

const makeRun = (overrides: Partial<Run> = {}): Run => ({
  version: 2,
  revision: 0,
  runId: "run-ai",
  projectId: ProjectId.make("project-1"),
  tag: "v1.2.3",
  forkCheckoutPath: "/fork",
  worktreePath: "/merge",
  branch: "sync/upstream-v1.2.3",
  pins: { baseSha: BASE, upstreamSha: UPSTREAM, mergeBaseSha: BASE },
  step: "ai",
  status: "running",
  startedAt: AT,
  stepStartedAt: AT,
  updatedAt: AT,
  items: [],
  checks: { state: "not-run", results: [] },
  facts: {
    "no-conflicts": fact,
    "checks-pass": fact,
    "merge-commit": fact,
    "branch-pushed": fact,
    "pr-open": fact,
    "ci-green": fact,
    "tag-in-main": fact,
  },
  activity: [],
  ai: { threadId: THREAD_ID, purpose: "items", state: "working", requests: [] },
  ...overrides,
});

const makeThread = (
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell => ({
  id: THREAD_ID,
  projectId: ProjectId.make("project-1"),
  title: "AI work",
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "web",
  branch: null,
  worktreePath: "/merge",
  lineage: { rootThreadId: THREAD_ID, parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  activeProviderThreadId: null,
  latestRunId: null,
  latestRunRequestedAt: null,
  latestRunStartedAt: null,
  latestRunCompletedAt: null,
  activeRunId: null,
  activityRunStatus: null,
  status: "idle",
  lastError: null,
  pendingRuntimeRequest: null,
  latestVisibleMessage: null,
  latestUserMessageAt: null,
  hasActionableProposedPlan: false,
  pendingBackgroundTasks: [],
  itemCount: 0,
  visibleItemCount: 0,
  createdAt: DateTime.makeUnsafe(AT),
  updatedAt: DateTime.makeUnsafe(AT),
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  snoozedUntil: null,
  snoozedAt: null,
  pinnedAt: null,
  lastVisitedAt: null,
  deletedAt: null,
  ...overrides,
});

const userMessage = (
  id: string,
  createdAt: string,
  createdBy: OrchestrationV2ConversationMessage["createdBy"] = "user",
): OrchestrationV2ConversationMessage =>
  ({
    id,
    threadId: THREAD_ID,
    role: "user",
    createdBy,
    createdAt: DateTime.makeUnsafe(createdAt),
  }) as OrchestrationV2ConversationMessage;

const gitResult = (stdout: string, exitCode = 0): GitVcsDriver.ExecuteGitResult => ({
  stdout,
  stderr: "",
  exitCode: exitCode as GitVcsDriver.ExecuteGitResult["exitCode"],
  stdoutTruncated: false,
  stderrTruncated: false,
});

interface WorldOptions {
  readonly run: Run;
  readonly thread?: OrchestrationV2ThreadShell | null;
  readonly driver?: GitVcsDriver.GitVcsDriver["Service"];
  readonly settle?: (run: Run) => Effect.Effect<Run, MergeFailure>;
  readonly messages?: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly decideOnSettle?: boolean;
}

const makeWorld = Effect.fnUntraced(function* (options: WorldOptions) {
  const current = yield* Ref.make(options.run);
  const thread = yield* Ref.make(options.thread === undefined ? makeThread() : options.thread);
  const events = yield* Ref.make<ReadonlyArray<string>>([]);
  const gitCalls = yield* Ref.make<ReadonlyArray<GitVcsDriver.ExecuteGitInput>>([]);
  const record = (name: string) => Ref.update(events, (all) => [...all, name]);
  const store = RunStore.of({
    get: () => Ref.get(current),
    change: (
      _runId: string,
      allowed: {
        readonly step?: ReadonlyArray<Run["step"]>;
        readonly status?: ReadonlyArray<Run["status"]>;
      },
      update: (run: Run) => Run,
    ) =>
      Effect.gen(function* () {
        const before = yield* Ref.get(current);
        const refused =
          allowed.step?.includes(before.step) === false ||
          allowed.status?.includes(before.status) === false;
        if (refused)
          return yield* new MergeFailure({ code: "invalid_state", message: "not allowed" });
        const next = {
          ...update(before),
          revision: before.revision + 1,
          updatedAt: DateTime.formatIso(yield* DateTime.now),
        };
        yield* Ref.set(current, next);
        yield* record("save");
        return next;
      }),
    // The content itself stands in for its blob id, so a test can name what was committed.
    putBlob: (_runId: string, bytes: Uint8Array) => Effect.succeed(new TextDecoder().decode(bytes)),
  } as unknown as RunStore["Service"]);
  const reopen = (run: Run, path: string, assigned: "ai" | "you") =>
    store.change(run.runId, {}, (current) => ({
      ...current,
      items: current.items.map((entry) => {
        if (entry.path !== path) return entry;
        const { decision: _decision, locked: _locked, ...cleared } = entry;
        return { ...cleared, assigned };
      }),
    }));
  const decisions = DecisionsModule.of({
    settleFromFolder: (run: Run) =>
      record("settle").pipe(
        Effect.andThen(
          options.settle?.(run) ??
            (options.decideOnSettle === true
              ? store.change(run.runId, {}, (current) => ({
                  ...current,
                  items: current.items.map((entry) => ({
                    ...entry,
                    decision: {
                      by: "ai" as const,
                      choice: "custom" as const,
                      result: null,
                      at: "2026-01-01T00:00:02.000Z",
                    },
                  })),
                }))
              : Effect.succeed(run)),
        ),
      ),
    reopenForAi: (run: Run, path: string) =>
      record(`reopen-ai:${path}`).pipe(Effect.andThen(reopen(run, path, "ai"))),
    reopenForUser: (run: Run, path: string) =>
      record(`reopen-me:${path}`).pipe(Effect.andThen(reopen(run, path, "you"))),
  } as unknown as DecisionsModule["Service"]);
  const fakeDriver = {
    execute: (input: GitVcsDriver.ExecuteGitInput) => {
      const args = input.args[0] === "--no-replace-objects" ? input.args.slice(1) : input.args;
      return Ref.update(gitCalls, (all) => [...all, input]).pipe(
        Effect.as(
          args[0] === "cat-file"
            ? gitResult(`tree ${"c".repeat(40)}\nparent ${BASE}\n`)
            : args[0] === "rev-parse" && args.includes("HEAD")
              ? gitResult(`${BASE}\n`)
              : args[0] === "rev-parse" && args.includes("MERGE_HEAD")
                ? gitResult(`${UPSTREAM}\n`)
                : args[0] === "ls-remote"
                  ? gitResult("")
                  : gitResult("", 1),
        ),
      );
    },
  } as unknown as GitVcsDriver.GitVcsDriver["Service"];
  const memory: WatchMemory = { settledTurns: new Map() };
  const layers = Layer.mergeAll(
    NodeServices.layer,
    ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)),
    Layer.succeed(RunStore, store),
    Layer.succeed(DecisionsModule, decisions),
    Layer.succeed(ProjectionStoreV2, {
      getThreadShell: () => Ref.get(thread),
      getThreadRecords: () => Effect.succeed({ messages: options.messages ?? [] }),
    } as unknown as ProjectionStoreV2["Service"]),
    Layer.succeed(GitVcsDriver.GitVcsDriver, options.driver ?? fakeDriver),
  );
  return { current, thread, events, gitCalls, layers, store, memory };
});

type World = Effect.Success<ReturnType<typeof makeWorld>>;

const provide = <A, E, R>(world: World, effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provide(world.layers));

const runWatch = (world: World) =>
  Effect.flatMap(Ref.get(world.current), (run) => provide(world, watch(run, world.memory)));

describe("active AI work", () => {
  it.each(["queued", "preparing", "starting", "running", "waiting"] as const)(
    "counts a %s turn as active",
    (status) => {
      expect(isTurnActive(makeThread({ status }))).toBe(true);
      expect(isTurnActive(makeThread({ status, activeRunId: null }))).toBe(true);
    },
  );

  it.effect("waits for a blocking runtime request without reading git or settling", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({
        run: makeRun(),
        thread: makeThread({
          status: "waiting",
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("request-1"),
            kind: "user_input",
            createdAt: DateTime.makeUnsafe(AT),
            blocking: true,
          },
        }),
      });
      const result = yield* runWatch(world);
      expect(result).toMatchObject({ status: "waiting", ai: { state: "waiting" } });
      expect(yield* Ref.get(world.events)).toEqual(["save"]);
      expect(yield* Ref.get(world.gitCalls)).toEqual([]);
    }),
  );

  it.effect("ignores a non-blocking request and marks a user-steered turn working", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({
        run: makeRun({ status: "waiting", ai: { ...makeRun().ai!, state: "waiting" } }),
        thread: makeThread({
          status: "running",
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("request-1"),
            kind: "user_input",
            createdAt: DateTime.makeUnsafe(AT),
            blocking: false,
          },
        }),
      });
      expect(yield* runWatch(world)).toMatchObject({ status: "running", ai: { state: "working" } });
      expect(yield* Ref.get(world.gitCalls)).toEqual([]);
    }),
  );

  it.effect("keeps background task work active", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({
        run: makeRun(),
        thread: makeThread({
          status: "completed",
          pendingBackgroundTasks: [{ kind: "background_task", taskId: "task-1" }],
        }),
      });
      expect(yield* runWatch(world)).toMatchObject({ status: "running", ai: { state: "working" } });
      expect(yield* Ref.get(world.events)).toEqual([]);
      expect(yield* Ref.get(world.gitCalls)).toEqual([]);
      expect(isTurnActive(makeThread({ status: "completed", runningSubagentCount: 1 }))).toBe(true);
    }),
  );
});

it.effect("only a turn in the merge's own thread and project counts as its AI", () =>
  Effect.gen(function* () {
    const asked: Array<ThreadId> = [];
    const isActive = (thread: OrchestrationV2ThreadShell | null) =>
      isMergeTurnActive(makeRun()).pipe(
        Effect.provideService(ThreadManagementService.ThreadManagementService, {
          getThreadShell: (id: ThreadId) => Effect.sync(() => (asked.push(id), thread)),
        } as Pick<
          ThreadManagementService.ThreadManagementService["Service"],
          "getThreadShell"
        > as ThreadManagementService.ThreadManagementService["Service"]),
      );
    const working = makeThread({ status: "running" });
    expect(yield* isActive(working)).toBe(true);
    expect(yield* isActive(makeThread())).toBe(false);
    expect(yield* isActive({ ...working, projectId: ProjectId.make("project-2") })).toBe(false);
    expect(yield* isActive(null)).toBe(false);
    expect(new Set(asked)).toEqual(new Set([THREAD_ID]));
  }),
);

describe("service-owned work", () => {
  it.effect.each([
    { command: { name: "runChecks", input: { runId: "run-ai" } }, next: "checks" },
    { command: { name: "saveFix", input: { runId: "run-ai", files: [] } }, next: "checks" },
    { command: { name: "commit", input: { runId: "run-ai" } }, next: "commit" },
  ] as const)("leaves $command.name alone and lets its outcome apply", ({ command, next }) =>
    Effect.gen(function* () {
      const base = makeRun({
        status: "waiting",
        ai: { ...makeRun().ai!, state: "waiting" },
      });
      const accepted = acceptCommand(command as RunCommand, base, AT);
      const world = yield* makeWorld({ run: accepted });
      expect(yield* runWatch(world)).toBe(accepted);
      const outcome = yield* world.store.change(accepted.runId, {}, (current) =>
        applyOutcome(current, { next, status: "waiting" }, AT),
      );
      expect(outcome).toMatchObject({ step: next, status: "waiting" });
    }),
  );

  it.effect.each([
    { command: { name: "runChecks", input: { runId: "run-ai" } } },
    { command: { name: "saveFix", input: { runId: "run-ai", files: [] } } },
  ] as const)(
    "keeps service-owned $command.name waiting when its turn is active and after it ends",
    ({ command }) =>
      Effect.gen(function* () {
        const base = makeRun({ status: "waiting", ai: { ...makeRun().ai!, state: "waiting" } });
        const accepted = acceptCommand(command as RunCommand, base, AT);
        const world = yield* makeWorld({ run: accepted });
        yield* world.store.change(accepted.runId, {}, (current) =>
          applyOutcome(current, { next: "checks", status: "waiting" }, AT),
        );
        yield* Ref.set(
          world.thread,
          makeThread({
            status: "running",
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("approval-1"),
              kind: "permission",
              createdAt: DateTime.makeUnsafe(AT),
              blocking: false,
            },
          }),
        );
        const active = yield* runWatch(world);
        expect(active).toMatchObject({
          step: "checks",
          status: "waiting",
          ai: { state: "waiting" },
        });
        yield* Ref.set(
          world.thread,
          makeThread({
            status: "completed",
            latestRunId: "thread-turn-1" as OrchestrationV2ThreadShell["latestRunId"],
            latestRunCompletedAt: DateTime.makeUnsafe("2026-01-01T00:00:01.000Z"),
          }),
        );
        const ended = yield* runWatch(world);
        expect(ended).toMatchObject({
          step: "checks",
          status: "waiting",
          ai: { state: "finished" },
        });
      }),
  );

  it.effect("keeps a checks rerun active without leaving it finished and running", () =>
    Effect.gen(function* () {
      const run = makeRun({
        step: "checks",
        status: "waiting",
        checks: { state: "failed", results: [] },
        ai: { ...makeRun().ai!, purpose: "checks", state: "waiting" },
      });
      const world = yield* makeWorld({ run, thread: makeThread({ status: "running" }) });
      expect(yield* runWatch(world)).toMatchObject({
        step: "checks",
        status: "running",
        ai: { state: "working" },
      });
      yield* Ref.set(
        world.thread,
        makeThread({
          status: "completed",
          latestRunId: "thread-turn-1" as OrchestrationV2ThreadShell["latestRunId"],
          latestRunCompletedAt: DateTime.makeUnsafe("2026-01-01T00:00:01.000Z"),
        }),
      );
      expect(yield* runWatch(world)).toMatchObject({
        step: "checks",
        status: "waiting",
        ai: { state: "finished" },
      });
    }),
  );

  it.effect("a guarded save cannot overwrite a newer user state", () =>
    Effect.gen(function* () {
      const read = makeRun();
      const world = yield* makeWorld({ run: read });
      yield* world.store.change(read.runId, {}, (current) => ({
        ...current,
        status: "waiting",
        ai: { ...current.ai!, state: "waiting" },
      }));
      const result = yield* provide(world, watch(read, world.memory));
      expect(result).toMatchObject({ step: "ai", status: "waiting", ai: { state: "waiting" } });
    }),
  );

  it.effect("items finish in place outside the ai step", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ run: makeRun({ step: "commit", status: "waiting" }) });
      expect(yield* runWatch(world)).toMatchObject({
        step: "commit",
        status: "waiting",
        ai: { state: "finished" },
      });
    }),
  );

  it.effect.each([
    { purpose: "checks" as const, step: "checks" as const },
    { purpose: "ci" as const, step: "ship" as const },
  ])("leaves a run alone when $purpose work has nothing left to fix", ({ purpose, step }) =>
    Effect.gen(function* () {
      const run = makeRun({
        step,
        status: "waiting",
        ai: { ...makeRun().ai!, purpose, state: "waiting" },
        ...(purpose === "checks"
          ? { checks: { state: "passed" as const, results: [] } }
          : { ship: { stage: "push-fix" as const, requiredChecks: [] } }),
      });
      const world = yield* makeWorld({ run, thread: makeThread({ status: "running" }) });
      expect(yield* runWatch(world)).toBe(run);
      expect(yield* Ref.get(world.events)).toEqual([]);
    }),
  );

  it.effect("items that end outside the ai step leave a running run waiting", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ run: makeRun({ step: "checks" }) });
      expect(yield* runWatch(world)).toMatchObject({
        step: "checks",
        status: "waiting",
        ai: { state: "finished" },
      });
    }),
  );

  it.effect("finished checks drop open requests without changing position", () =>
    Effect.gen(function* () {
      const run = makeRun({
        step: "checks",
        status: "running",
        checks: { state: "passed", results: [] },
        ai: {
          ...makeRun().ai!,
          purpose: "checks",
          requests: [
            { id: "q", kind: "question", path: "a.ts", text: "Which?", options: [], askedAt: AT },
          ],
        },
      });
      const world = yield* makeWorld({ run });
      const result = yield* runWatch(world);
      expect(result).toMatchObject({
        step: "checks",
        status: "waiting",
        ai: { state: "finished" },
      });
      expect(result.ai?.requests).toEqual([]);
    }),
  );
});

describe("settled AI work", () => {
  it.effect("waits on an open request", () =>
    Effect.gen(function* () {
      const run = makeRun({
        ai: {
          ...makeRun().ai!,
          requests: [
            { id: "q", kind: "question", path: "a.ts", text: "Which?", options: [], askedAt: AT },
          ],
        },
      });
      const world = yield* makeWorld({ run });
      expect(yield* runWatch(world)).toMatchObject({
        step: "ai",
        status: "waiting",
        ai: { state: "waiting" },
      });
    }),
  );

  it.effect("stops with items left for AI", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({
        run: makeRun({ items: [item("a.ts", { assigned: "ai" })] }),
      });
      expect(yield* runWatch(world)).toMatchObject({
        status: "stopped",
        ai: { state: "stopped" },
        stop: { step: "ai", code: "ai", lines: [], action: "retry", hasOutput: false },
      });
    }),
  );

  it.effect("uses the provider failure as stop lines", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({
        run: makeRun({ items: [item("a.ts", { assigned: "ai" })] }),
        thread: makeThread({ status: "failed", lastError: "Provider failed\nTry again" }),
      });
      expect(yield* runWatch(world)).toMatchObject({
        stop: { lines: ["Provider failed", "Try again"] },
      });
    }),
  );

  it.effect("reports a deleted thread", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({
        run: makeRun({ items: [item("a.ts", { assigned: "ai" })] }),
        thread: null,
      });
      expect(yield* runWatch(world)).toMatchObject({
        stop: { lines: ["The AI thread was deleted."] },
      });
    }),
  );

  it.effect("waits for items the user holds instead of stopping", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({
        run: makeRun({
          items: [item("a.ts", { assigned: "you" }), decided("b.ts", "you", false)],
        }),
      });
      expect(yield* runWatch(world)).toMatchObject({ status: "waiting", ai: { state: "waiting" } });
    }),
  );

  it.effect("waits with only an unlocked user decision left", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({
        run: makeRun({ items: [decided("a.ts", "you", false)] }),
      });
      expect(yield* runWatch(world)).toMatchObject({
        step: "ai",
        status: "waiting",
        ai: { state: "waiting" },
      });
    }),
  );

  it.effect("finishes decided items even when the provider failed at the end", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({
        run: makeRun({ items: [decided("a.ts")] }),
        thread: makeThread({ status: "failed", lastError: "too late" }),
      });
      expect(yield* runWatch(world)).toMatchObject({
        step: "checks",
        status: "waiting",
        ai: { state: "finished" },
      });
    }),
  );

  it.effect.each([
    { purpose: "checks" as const, step: "checks" as const },
    { purpose: "ci" as const, step: "ship" as const },
  ])("keeps the $purpose step for an open request", ({ purpose, step }) =>
    Effect.gen(function* () {
      const ai = {
        ...makeRun().ai!,
        purpose,
        requests: [
          {
            id: "q",
            kind: "question" as const,
            path: "a.ts",
            text: "Which?",
            options: [],
            askedAt: AT,
          },
        ],
      };
      const world = yield* makeWorld({
        run: makeRun({
          step,
          ai,
          checks: { state: "failed", results: [] },
          ...(purpose === "ci" ? { ship: { stage: "ci-failed", requiredChecks: [] } } : {}),
        }),
      });
      expect(yield* runWatch(world)).toMatchObject({
        step,
        status: "waiting",
        ai: { state: "waiting" },
      });
    }),
  );

  it.effect("stops a failed CI provider", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({
        run: makeRun({
          step: "ship",
          status: "waiting",
          ship: { stage: "ci-failed", requiredChecks: [] },
          ai: { ...makeRun().ai!, purpose: "ci" },
        }),
        thread: makeThread({ status: "failed", lastError: "Provider died" }),
      });
      expect(yield* runWatch(world)).toMatchObject({
        step: "ship",
        status: "stopped",
        ai: { state: "stopped" },
        stop: { step: "ship", lines: ["Provider died"] },
      });
    }),
  );

  it.effect("finishes a check fix without changing its step or status", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({
        run: makeRun({
          step: "checks",
          status: "waiting",
          checks: { state: "failed", results: [] },
          ai: { ...makeRun().ai!, purpose: "checks" },
        }),
      });
      expect(yield* runWatch(world)).toMatchObject({
        step: "checks",
        status: "waiting",
        ai: { state: "finished" },
      });
    }),
  );

  it.effect("settles a waiting turn that ended since the last tick", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({
        run: makeRun({ status: "waiting", ai: { ...makeRun().ai!, state: "waiting" } }),
        thread: makeThread({
          status: "completed",
          latestRunCompletedAt: DateTime.makeUnsafe("2026-01-01T00:00:01.000Z"),
        }),
      });
      expect(yield* runWatch(world)).toMatchObject({ step: "checks", ai: { state: "finished" } });
      expect(yield* Ref.get(world.events)).toEqual(["settle", "save"]);
    }),
  );

  it.effect("settles an unchanged turn once and saves nothing on the second tick", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ run: makeRun() });
      yield* runWatch(world);
      expect(yield* Ref.get(world.events)).toEqual(["settle", "save"]);
      yield* runWatch(world);
      expect(yield* Ref.get(world.events)).toEqual(["settle", "save"]);
    }),
  );

  it.effect("changes no position when settling the folder fails", () =>
    Effect.gen(function* () {
      const run = makeRun();
      const failure = new MergeFailure({ code: "operation_failed", message: "settle failed" });
      const world = yield* makeWorld({ run, settle: () => Effect.fail(failure) });
      expect(yield* Effect.flip(runWatch(world))).toBe(failure);
      expect(yield* Ref.get(world.current)).toBe(run);
      expect(yield* Ref.get(world.events)).toEqual(["settle"]);
    }),
  );
});

describe("turn memory and thread answers", () => {
  it.effect("an idle waiting run still saves its settled position", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({
        run: makeRun({
          status: "waiting",
          items: [decided("a.ts", "you")],
          ai: { ...makeRun().ai!, state: "waiting" },
        }),
      });
      expect(yield* runWatch(world)).toMatchObject({
        step: "checks",
        status: "waiting",
        ai: { state: "finished" },
      });
      expect(
        (yield* Ref.get(world.gitCalls)).filter((input) => input.args[0] === "ls-remote"),
      ).toEqual([]);
    }),
  );

  it.effect("closes a thread question after the settle decides its item", () =>
    Effect.gen(function* () {
      const run = makeRun({
        items: [item("a.ts", { assigned: "ai" })],
        ai: {
          ...makeRun().ai!,
          requests: [
            { id: "q", kind: "question", path: "a.ts", text: "Which?", options: [], askedAt: AT },
          ],
        },
      });
      const world = yield* makeWorld({
        run,
        decideOnSettle: true,
        messages: [userMessage("human-1", "2026-01-01T00:00:01.000Z")],
      });
      expect(yield* runWatch(world)).toMatchObject({
        step: "checks",
        status: "waiting",
        ai: { state: "finished", requests: [] },
      });
    }),
  );

  it.effect("settles a completed turn once even after the user saved again", () =>
    Effect.gen(function* () {
      const run = makeRun({ status: "waiting", ai: { ...makeRun().ai!, state: "waiting" } });
      const world = yield* makeWorld({
        run,
        thread: makeThread({
          status: "completed",
          latestRunId: "thread-turn-1" as OrchestrationV2ThreadShell["latestRunId"],
          latestRunCompletedAt: DateTime.makeUnsafe("2026-01-01T00:00:01.000Z"),
        }),
      });
      yield* world.store.change(run.runId, {}, (current) => current);
      yield* Ref.set(world.events, []);
      yield* runWatch(world);
      yield* runWatch(world);
      expect(yield* Ref.get(world.events)).toEqual(["settle", "save"]);
    }),
  );

  it.effect("two ticks with an open request settle once and read the remote once", () =>
    Effect.gen(function* () {
      const run = makeRun({
        ai: {
          ...makeRun().ai!,
          requests: [
            { id: "q", kind: "question", path: "a.ts", text: "Which?", options: [], askedAt: AT },
          ],
        },
      });
      const world = yield* makeWorld({
        run,
        thread: makeThread({
          status: "completed",
          latestRunId: "thread-turn-1" as OrchestrationV2ThreadShell["latestRunId"],
          latestRunCompletedAt: DateTime.makeUnsafe("2026-01-01T00:00:01.000Z"),
        }),
      });
      yield* runWatch(world);
      yield* runWatch(world);
      expect(yield* Ref.get(world.events)).toEqual(["settle", "save"]);
      expect(
        (yield* Ref.get(world.gitCalls)).filter((input) => input.args[0] === "ls-remote"),
      ).toHaveLength(1);
    }),
  );

  it.effect("a later user message closes a question only after the item was decided", () =>
    Effect.gen(function* () {
      const run = makeRun({
        items: [
          {
            ...decided("a.ts"),
            decision: {
              by: "ai" as const,
              choice: "custom" as const,
              result: null,
              at: "2026-01-01T00:00:02.000Z",
            },
          },
        ],
        ai: {
          ...makeRun().ai!,
          requests: [
            { id: "q", kind: "question", path: "a.ts", text: "Which?", options: [], askedAt: AT },
          ],
        },
      });
      const world = yield* makeWorld({
        run,
        messages: [userMessage("human-1", "2026-01-01T00:00:01.000Z")],
      });
      expect(yield* runWatch(world)).toMatchObject({ ai: { state: "finished", requests: [] } });
    }),
  );

  it.effect("a question stays open while its item is undecided", () =>
    Effect.gen(function* () {
      const run = makeRun({
        items: [item("a.ts", { assigned: "ai" })],
        ai: {
          ...makeRun().ai!,
          requests: [
            { id: "q", kind: "question", path: "a.ts", text: "Which?", options: [], askedAt: AT },
          ],
        },
      });
      const world = yield* makeWorld({
        run,
        messages: [userMessage("human-1", "2026-01-01T00:00:01.000Z")],
      });
      const result = yield* runWatch(world);
      expect(result).toMatchObject({ status: "waiting", ai: { state: "waiting" } });
      expect(result.ai?.requests).toHaveLength(1);
    }),
  );

  it.effect("an app answer id does not close another open question", () =>
    Effect.gen(function* () {
      const run = makeRun({
        items: [
          {
            ...decided("a.ts"),
            decision: {
              by: "ai" as const,
              choice: "custom" as const,
              result: null,
              at: "2026-01-01T00:00:02.000Z",
            },
          },
        ],
        ai: {
          ...makeRun().ai!,
          requests: [
            { id: "q", kind: "question", path: "a.ts", text: "Which?", options: [], askedAt: AT },
          ],
        },
      });
      const world = yield* makeWorld({
        run,
        messages: [userMessage("upstream-merge:answer:thread-1:other", "2026-01-01T00:00:01.000Z")],
      });
      const result = yield* runWatch(world);
      expect(result.ai?.requests).toHaveLength(1);
    }),
  );

  it.effect("a message older than the question does not close it", () =>
    Effect.gen(function* () {
      const run = makeRun({
        items: [
          {
            ...decided("a.ts"),
            decision: {
              by: "ai" as const,
              choice: "custom" as const,
              result: null,
              at: "2026-01-01T00:00:02.000Z",
            },
          },
        ],
        ai: {
          ...makeRun().ai!,
          requests: [
            { id: "q", kind: "question", path: "a.ts", text: "Which?", options: [], askedAt: AT },
          ],
        },
      });
      const world = yield* makeWorld({
        run,
        messages: [userMessage("human-old", "2025-12-31T00:00:00.000Z")],
      });
      const result = yield* runWatch(world);
      expect(result.ai?.requests).toHaveLength(1);
    }),
  );

  it.effect.each([
    { name: "an agent's later message", createdBy: "agent" as const, decidedAt: "00:00:02" },
    { name: "a decision older than the question", createdBy: "user" as const, decidedAt: "old" },
  ])("$name does not close it", ({ createdBy, decidedAt }) =>
    Effect.gen(function* () {
      const at = decidedAt === "old" ? "2025-12-31T00:00:00.000Z" : "2026-01-01T00:00:02.000Z";
      const run = makeRun({
        items: [{ ...decided("a.ts"), decision: { by: "ai", choice: "custom", result: null, at } }],
        ai: {
          ...makeRun().ai!,
          requests: [
            { id: "q", kind: "question", path: "a.ts", text: "Which?", options: [], askedAt: AT },
          ],
        },
      });
      const world = yield* makeWorld({
        run,
        messages: [userMessage("human-1", "2026-01-01T00:00:01.000Z", createdBy)],
      });
      expect((yield* runWatch(world)).ai?.requests).toHaveLength(1);
    }),
  );

  it.effect("a later user message closes a checks question when the turn is over", () =>
    Effect.gen(function* () {
      const run = makeRun({
        step: "checks",
        status: "waiting",
        checks: { state: "failed", results: [] },
        ai: {
          ...makeRun().ai!,
          purpose: "checks",
          requests: [
            { id: "q", kind: "question", path: "a.ts", text: "Which?", options: [], askedAt: AT },
          ],
        },
      });
      const world = yield* makeWorld({
        run,
        messages: [userMessage("human-1", "2026-01-01T00:00:01.000Z")],
      });
      expect(yield* runWatch(world)).toMatchObject({ ai: { state: "finished", requests: [] } });
    }),
  );
});

describe("saved answers", () => {
  it.effect.each([
    { kind: "reopen" as const, value: "keep" },
    { kind: "question" as const, value: "ours" },
  ])("$kind answer $value needs no git call", ({ kind, value }) =>
    Effect.gen(function* () {
      const run = makeRun({
        items: [decided("a.ts", "you")],
        ai: {
          ...makeRun().ai!,
          requests: [
            {
              id: "answer",
              kind,
              path: "a.ts",
              text: "Answer?",
              options: [],
              askedAt: AT,
              answer: { value, at: "2026-01-01T00:00:02.000Z" },
            },
          ],
        },
      });
      const world = yield* makeWorld({ run });
      expect(yield* provide(world, applyAnswers(run))).toBe(run);
      expect(yield* Ref.get(world.gitCalls)).toEqual([]);
    }),
  );

  const reopenRequest = (answer: "ai" | "me", at = "2026-01-01T00:00:02.000Z") => ({
    id: `reopen-${answer}`,
    kind: "reopen" as const,
    path: "a.ts",
    text: "Reopen?",
    options: [],
    askedAt: AT,
    answer: { value: answer, at },
  });

  it.effect("answer me reopens for the user and does not finish into checks", () =>
    Effect.gen(function* () {
      const original = decided("a.ts", "you");
      const run = makeRun({
        items: [original],
        ai: { ...makeRun().ai!, requests: [reopenRequest("me")] },
      });
      const world = yield* makeWorld({ run });
      const result = yield* runWatch(world);
      expect(result).toMatchObject({
        step: "ai",
        status: "waiting",
        ai: { state: "waiting" },
        items: [{ path: "a.ts", assigned: "you" }],
      });
      expect(result.items[0]?.decision).toBeUndefined();
      expect(yield* Ref.get(world.events)).toEqual(["reopen-me:a.ts", "save", "settle", "save"]);
    }),
  );

  it.effect("applies a saved reopen once and never after AI decided again", () =>
    Effect.gen(function* () {
      const run = makeRun({
        items: [decided("a.ts", "you")],
        ai: { ...makeRun().ai!, requests: [reopenRequest("ai")] },
      });
      const world = yield* makeWorld({ run });
      const reopened = yield* provide(world, applyAnswers(run));
      expect(reopened.items[0]).toMatchObject({ assigned: "ai" });
      expect(reopened.items[0]?.decision).toBeUndefined();
      const decidedAgain = {
        ...reopened,
        items: [
          {
            ...decided("a.ts", "ai"),
            decision: {
              by: "ai" as const,
              choice: "custom" as const,
              result: null,
              at: "2026-01-01T00:00:03.000Z",
            },
          },
        ],
      };
      const repeated = yield* provide(world, applyAnswers(decidedAgain));
      expect(repeated).toBe(decidedAgain);
      expect(yield* Ref.get(world.events)).toEqual(["reopen-ai:a.ts", "save"]);
    }),
  );
});

it.effect("settleAnswers stops on a commit before settling the folder or moving the run", () =>
  Effect.gen(function* () {
    const run = makeRun({ items: [item("a.ts", { assigned: "ai" })] });
    const driver = {
      execute: (input: GitVcsDriver.ExecuteGitInput) => {
        const args = input.args[0] === "--no-replace-objects" ? input.args.slice(1) : input.args;
        return Effect.succeed(
          args[0] === "cat-file"
            ? gitResult(`tree ${"c".repeat(40)}\nparent ${BASE}\n`)
            : args[0] === "rev-parse" && args.includes("HEAD")
              ? gitResult("agent-commit\n")
              : gitResult("", 1),
        );
      },
    } as unknown as GitVcsDriver.GitVcsDriver["Service"];
    const world = yield* makeWorld({ run, driver });
    const result = yield* provide(world, settleAnswers(run, makeThread()));
    expect(result.misused).toBe(true);
    expect(result.run).toMatchObject({ status: "stopped", stop: { action: "retry", code: "git" } });
    expect(yield* Ref.get(world.events)).toEqual(["save"]);
    expect((yield* Ref.get(world.gitCalls)).some((input) => input.args[0] === "ls-remote")).toBe(
      false,
    );
  }),
);

const realGitLayer = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-ai-watch-config-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const makeGitFixture = Effect.fn("aiWatch.test.makeGitFixture")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ai-watch-git-" });
  const folder = path.join(root, "merge");
  const origin = path.join(root, "origin.git");
  const git = Effect.fnUntraced(function* (cwd: string, args: ReadonlyArray<string>) {
    const result = yield* driver.execute({
      operation: "aiWatch.test",
      cwd,
      args,
      allowNonZeroExit: true,
      env: {
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.invalid",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.invalid",
      },
    });
    if (result.exitCode !== 0) return yield* Effect.die(result.stderr);
    return result.stdout.trim();
  });
  yield* fs.makeDirectory(folder, { recursive: true });
  yield* git(root, ["init", "--bare", "--quiet", origin]);
  yield* git(folder, ["init", "--quiet", "--initial-branch=main", "--template="]);
  yield* git(folder, ["config", "user.name", "Test"]);
  yield* git(folder, ["config", "user.email", "test@example.invalid"]);
  yield* git(folder, ["config", "commit.gpgsign", "false"]);
  yield* fs.writeFileString(path.join(folder, "file.txt"), "base\n");
  yield* git(folder, ["add", "file.txt"]);
  yield* git(folder, ["commit", "--quiet", "-m", "base"]);
  const baseSha = yield* git(folder, ["rev-parse", "HEAD"]);
  yield* git(folder, ["checkout", "--quiet", "-b", "upstream"]);
  yield* fs.writeFileString(path.join(folder, "upstream.txt"), "upstream\n");
  yield* git(folder, ["add", "upstream.txt"]);
  yield* git(folder, ["commit", "--quiet", "-m", "upstream"]);
  const upstreamSha = yield* git(folder, ["rev-parse", "HEAD"]);
  yield* git(folder, ["checkout", "--quiet", "-b", "sync/upstream-v1.2.3", baseSha]);
  yield* git(folder, ["remote", "add", "origin", origin]);
  yield* git(folder, ["merge", "--no-commit", "--no-ff", "upstream"]);
  const run = makeRun({
    forkCheckoutPath: folder,
    worktreePath: folder,
    pins: { baseSha, upstreamSha, mergeBaseSha: baseSha },
  });
  return { root, folder, origin, driver, baseSha, upstreamSha, run, git };
});

const inRealGit = <A, E, R>(
  use: (
    fixture: Effect.Success<ReturnType<typeof makeGitFixture>>,
  ) => Effect.Effect<A, E, R | FileSystem.FileSystem | Path.Path | Scope.Scope>,
) =>
  Effect.scoped(Effect.flatMap(makeGitFixture(), use)).pipe(
    Effect.provide(Layer.mergeAll(realGitLayer, NodeServices.layer)),
  );

describe("git misuse", () => {
  it.live("saves the foreign-commit stop before applying a saved reopen", () =>
    inRealGit((fixture) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fixture.git(fixture.folder, ["commit", "--quiet", "-m", "merge"]);
        yield* fs.writeFileString(path.join(fixture.folder, "file.txt"), "foreign\n");
        yield* fixture.git(fixture.folder, ["add", "file.txt"]);
        yield* fixture.git(fixture.folder, ["commit", "--quiet", "-m", "foreign"]);
        const run = makeRun({
          forkCheckoutPath: fixture.folder,
          worktreePath: fixture.folder,
          pins: fixture.run.pins,
          items: [
            item("file.txt", {
              decision: { by: "you", choice: "custom", result: "result", at: AT },
              locked: true,
            }),
          ],
          ai: {
            ...makeRun().ai!,
            requests: [
              {
                id: "reopen",
                kind: "reopen",
                path: "file.txt",
                text: "Reopen?",
                options: [],
                askedAt: AT,
                answer: { value: "me", at: "2026-01-01T00:00:02.000Z" },
              },
            ],
          },
        });
        const world = yield* makeWorld({ run, driver: fixture.driver });
        const indexBefore = yield* fixture.git(fixture.folder, ["status", "--porcelain=v1"]);
        const stopped = yield* runWatch(world);
        expect(stopped).toMatchObject({
          status: "stopped",
          stop: { action: "retry", code: "git" },
          ai: { state: "stopped" },
        });
        expect(stopped.stop?.lines[0]).toContain("If AI made it, it went against its rules");
        expect(yield* fs.readFileString(path.join(fixture.folder, "file.txt"))).toBe("foreign\n");
        expect(yield* fixture.git(fixture.folder, ["status", "--porcelain=v1"])).toBe(indexBefore);
        expect(yield* Ref.get(world.events)).not.toContain("reopen-me:file.txt");
      }),
    ),
  );

  it.live("checks a foreign commit before applying an answered reopen", () =>
    inRealGit((fixture) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseBlob = yield* fixture.git(fixture.folder, ["hash-object", "--", "file.txt"]);
        yield* fixture.git(fixture.folder, ["commit", "--quiet", "-m", "merge"]);
        const gitDir = yield* fixture.git(fixture.folder, ["rev-parse", "--absolute-git-dir"]);
        yield* fs.writeFileString(
          path.join(gitDir, "upstream-sync.resolver.json"),
          `${JSON.stringify({ paths: { "file.txt": { index: `100644 ${baseBlob}`, halted: true, worktree: baseBlob } } })}\n`,
        );
        yield* fs.writeFileString(path.join(fixture.folder, "file.txt"), "foreign\n");
        yield* fixture.git(fixture.folder, ["add", "file.txt"]);
        yield* fixture.git(fixture.folder, ["commit", "--quiet", "-m", "foreign"]);
        const locked = item("file.txt", {
          inputs: { base: baseBlob, ours: baseBlob, theirs: baseBlob },
          decision: { by: "you", choice: "custom", result: "result", at: AT },
          locked: true,
        });
        const run = makeRun({
          forkCheckoutPath: fixture.folder,
          worktreePath: fixture.folder,
          pins: fixture.run.pins,
          items: [locked],
          ai: {
            ...makeRun().ai!,
            requests: [
              {
                id: "reopen",
                kind: "reopen",
                path: "file.txt",
                text: "Reopen?",
                options: [],
                askedAt: AT,
                answer: { value: "me", at: "2026-01-01T00:00:02.000Z" },
              },
            ],
          },
        });
        const world = yield* makeWorld({ run, driver: fixture.driver });
        const bytes = (text: string) => new TextEncoder().encode(text);
        const blobs = new Map([
          ["base", bytes("base\n")],
          ["ours", bytes("base\n")],
          ["theirs", bytes("upstream\n")],
          ["result", bytes("base\n")],
        ]);
        const store = {
          ...world.store,
          getBlob: (_runId: string, sha: string) =>
            blobs.has(sha)
              ? Effect.succeed(blobs.get(sha)!)
              : Effect.fail(
                  new MergeFailure({ code: "operation_failed", message: "missing blob" }),
                ),
          putBlob: () => Effect.succeed("result"),
        } as unknown as RunStore["Service"];
        const decisions = DecisionsModule.of({
          reopenForAi: (run: Run, itemPath: string) => reopenForAi(run, itemPath),
          reopenForUser: (run: Run, itemPath: string) => reopenForUser(run, itemPath),
        } as unknown as DecisionsModule["Service"]);
        const layers = Layer.mergeAll(
          world.layers,
          Layer.succeed(RunStore, store),
          Layer.succeed(DecisionsModule, decisions),
        );
        const apply = (current: Run) => applyAnswers(current).pipe(Effect.provide(layers));
        const before = yield* Ref.get(world.current);
        const error = yield* Effect.flip(apply(run));
        expect(error.code).toBe("invalid_state");
        expect(yield* Ref.get(world.current)).toEqual(before);
        expect(yield* fs.readFileString(path.join(fixture.folder, "file.txt"))).toBe("foreign\n");
        expect((yield* Ref.get(world.current)).items[0]?.locked).toBe(true);
        yield* fixture.git(fixture.folder, ["reset", "--keep", fixture.baseSha]);
        const applied = yield* apply(run);
        expect(applied.items[0]).toMatchObject({ assigned: "you", draft: "result" });
        expect(applied.items[0]?.locked).toBeUndefined();
        expect(yield* fs.readFileString(path.join(fixture.folder, "file.txt"))).toBe("base\n");
      }),
    ),
  );

  it.live.each([
    {
      name: "keeps the locked files",
      locked: "base\n",
      firstLine: () =>
        "There is a commit in the merge folder that this merge did not make. If AI made it, it went against its rules.",
    },
    {
      name: "changes a locked file",
      locked: "what the user chose\n",
      firstLine: (sha: string) => `The commit ${sha} changes files you decided or kept:`,
    },
  ])("stops once and takes nothing over when an agent merge $name", ({ locked, firstLine }) =>
    inRealGit((fixture) =>
      Effect.gen(function* () {
        yield* fixture.git(fixture.folder, ["commit", "--quiet", "-m", "agent merge"]);
        const sha = yield* fixture.git(fixture.folder, ["rev-parse", "HEAD"]);
        const run: Run = {
          ...fixture.run,
          items: [
            item("file.txt", {
              decision: { by: "you", choice: "custom", result: locked, at: AT },
              locked: true,
            }),
          ],
        };
        const world = yield* makeWorld({ run, driver: fixture.driver });
        const stopped = yield* runWatch(world);
        expect(stopped).toMatchObject({
          step: "ai",
          status: "stopped",
          ai: { state: "stopped" },
          stop: { step: "ai", code: "git", action: "retry" },
        });
        expect(stopped.stop?.lines[0]).toBe(firstLine(sha));
        expect(stopped.stop?.lines.includes("file.txt")).toBe(locked !== "base\n");
        expect(stopped.commit).toBeUndefined();
        expect(stopped.items).toEqual(run.items);
        expect(stopped.checks).toEqual(run.checks);
        yield* runWatch(world);
        expect(yield* Ref.get(world.events)).toEqual(["save"]);
      }),
    ),
  );

  it.live("saves the generic stop when the files of the commit cannot be read", () =>
    inRealGit((fixture) =>
      Effect.gen(function* () {
        // A submodule entry where the merge has a file.
        const entry = `160000,${fixture.baseSha},module`;
        yield* fixture.git(fixture.folder, ["update-index", "--add", "--cacheinfo", entry]);
        yield* fixture.git(fixture.folder, ["commit", "--quiet", "-m", "agent merge"]);
        const sha = yield* fixture.git(fixture.folder, ["rev-parse", "HEAD"]);
        const run: Run = { ...fixture.run, items: [item("module", { assigned: "ai" })] };
        const world = yield* makeWorld({ run, driver: fixture.driver });
        const stopped = yield* runWatch(world);
        expect(stopped).toMatchObject({
          status: "stopped",
          stop: { code: "git", action: "retry" },
        });
        const lines = stopped.stop?.lines.join("\n") ?? "";
        expect(lines).toContain("this merge did not make");
        expect(lines).toContain("module is not a file in commit");
        expect(lines).toContain(`branch <name> ${sha}`);
        expect(lines).toContain(`reset --keep ${fixture.baseSha}`);
        yield* runWatch(world);
        expect(yield* Ref.get(world.events)).toEqual(["save"]);
      }),
    ),
  );

  it.live("sees within one tick a commit made while AI waits for an answer", () =>
    inRealGit((fixture) =>
      Effect.gen(function* () {
        yield* fixture.git(fixture.folder, ["commit", "--quiet", "-m", "agent merge"]);
        const sha = yield* fixture.git(fixture.folder, ["rev-parse", "HEAD"]);
        const run: Run = {
          ...fixture.run,
          status: "waiting",
          items: [
            item("file.txt", {
              decision: { by: "you", choice: "custom", result: "what the user chose\n", at: AT },
            }),
          ],
          ai: {
            ...fixture.run.ai!,
            state: "waiting",
            requests: [
              {
                id: "open",
                kind: "question",
                path: "other.txt",
                text: "Which?",
                options: [],
                askedAt: AT,
              },
            ],
          },
        };
        const world = yield* makeWorld({ run, driver: fixture.driver });
        const stopped = yield* runWatch(world);
        expect(stopped).toMatchObject({
          step: "ai",
          status: "stopped",
          stop: { code: "git", action: "retry" },
          ai: { state: "stopped" },
        });
        expect(stopped.stop?.lines[0]).toBe(`The commit ${sha} changes files you decided or kept:`);
        expect(stopped.stop?.lines).toContain("file.txt");
      }),
    ),
  );

  it.effect.each(["reads the commit the run left", "cannot be read"] as const)(
    "a waiting tick asks git once and saves nothing when HEAD %s",
    (head) =>
      Effect.gen(function* () {
        const run = makeRun({
          status: "waiting",
          ai: {
            ...makeRun().ai!,
            state: "waiting",
            requests: [
              { id: "open", kind: "question", path: "a.ts", text: "?", options: [], askedAt: AT },
            ],
          },
        });
        const calls = yield* Ref.make(0);
        const driver = {
          execute: () =>
            Ref.update(calls, (count) => count + 1).pipe(
              Effect.andThen(
                head === "cannot be read"
                  ? Effect.fail(new MergeFailure({ code: "operation_failed", message: "git" }))
                  : Effect.succeed(gitResult(`${BASE}\n`)),
              ),
            ),
        } as unknown as GitVcsDriver.GitVcsDriver["Service"];
        const world = yield* makeWorld({ run, driver });
        expect(yield* runWatch(world)).toBe(run);
        expect(yield* Ref.get(calls)).toBe(1);
        expect(yield* Ref.get(world.events)).toEqual([]);
      }),
  );

  it.live("rejects a commit on top of the merge", () =>
    inRealGit((fixture) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fixture.git(fixture.folder, ["commit", "--quiet", "-m", "agent merge"]);
        yield* fs.writeFileString(path.join(fixture.folder, "extra.txt"), "extra\n");
        yield* fixture.git(fixture.folder, ["add", "extra.txt"]);
        yield* fixture.git(fixture.folder, ["commit", "--quiet", "-m", "extra"]);
        const world = yield* makeWorld({ run: fixture.run, driver: fixture.driver });
        expect(yield* runWatch(world)).toMatchObject({ stop: { action: "retry", code: "git" } });
      }),
    ),
  );

  it.live("rejects an amended merge commit during a CI fix", () =>
    inRealGit((fixture) =>
      Effect.gen(function* () {
        yield* fixture.git(fixture.folder, ["commit", "--quiet", "-m", "merge"]);
        const sha = yield* fixture.git(fixture.folder, ["rev-parse", "HEAD"]);
        const tree = yield* fixture.git(fixture.folder, ["rev-parse", "HEAD^{tree}"]);
        yield* fixture.git(fixture.folder, ["commit", "--quiet", "--amend", "-m", "amended"]);
        const run: Run = {
          ...fixture.run,
          step: "ship",
          status: "waiting",
          commit: { sha, tree, parents: [fixture.baseSha, fixture.upstreamSha] },
          ship: { stage: "ci-failed", requiredChecks: [] },
          ai: { ...fixture.run.ai!, purpose: "ci" },
        };
        const world = yield* makeWorld({ run, driver: fixture.driver });
        expect(yield* runWatch(world)).toMatchObject({
          step: "ship",
          status: "stopped",
          stop: { action: "retry", code: "git" },
        });
      }),
    ),
  );

  it.live("settles first and then rejects a pushed branch", () =>
    inRealGit((fixture) =>
      Effect.gen(function* () {
        yield* fixture.git(fixture.folder, ["push", "--quiet", "origin", fixture.run.branch]);
        const world = yield* makeWorld({ run: fixture.run, driver: fixture.driver });
        const result = yield* runWatch(world);
        expect(result).toMatchObject({
          status: "stopped",
          stop: {
            action: "retry",
            lines: [
              `${fixture.run.branch} is on origin, and this merge did not push it. AI may not push. If it holds nothing you need, delete it with: git push origin --delete ${fixture.run.branch}`,
            ],
          },
        });
        expect(yield* Ref.get(world.events)).toEqual(["settle", "save"]);
      }),
    ),
  );

  it.live("continues when origin is unreachable", () =>
    inRealGit((fixture) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        yield* fixture.git(fixture.folder, [
          "remote",
          "set-url",
          "origin",
          path.join(fixture.root, "missing.git"),
        ]);
        const world = yield* makeWorld({ run: fixture.run, driver: fixture.driver });
        expect(yield* runWatch(world)).toMatchObject({
          step: "checks",
          status: "waiting",
          ai: { state: "finished" },
        });
      }),
    ),
  );

  it.live("ignores a leftover remote branch unrelated to this merge", () =>
    inRealGit((fixture) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const old = path.join(fixture.root, "old");
        yield* fs.makeDirectory(old, { recursive: true });
        yield* fixture.git(old, ["init", "--quiet", "--initial-branch=old", "--template="]);
        yield* fixture.git(old, ["config", "user.name", "Test"]);
        yield* fixture.git(old, ["config", "user.email", "test@example.invalid"]);
        yield* fs.writeFileString(path.join(old, "old.txt"), "old\n");
        yield* fixture.git(old, ["add", "old.txt"]);
        yield* fixture.git(old, ["commit", "--quiet", "-m", "old"]);
        yield* fixture.git(old, [
          "push",
          "--quiet",
          fixture.origin,
          `HEAD:refs/heads/${fixture.run.branch}`,
        ]);
        const world = yield* makeWorld({ run: fixture.run, driver: fixture.driver });
        expect(yield* runWatch(world)).toMatchObject({
          step: "checks",
          status: "waiting",
          ai: { state: "finished" },
        });
      }),
    ),
  );

  it.live("finishes CI when the app already pushed the committed merge", () =>
    inRealGit((fixture) =>
      Effect.gen(function* () {
        yield* fixture.git(fixture.folder, ["commit", "--quiet", "-m", "merge"]);
        const sha = yield* fixture.git(fixture.folder, ["rev-parse", "HEAD"]);
        const tree = yield* fixture.git(fixture.folder, ["rev-parse", "HEAD^{tree}"]);
        yield* fixture.git(fixture.folder, ["push", "--quiet", "origin", fixture.run.branch]);
        const run: Run = {
          ...fixture.run,
          step: "ship",
          status: "waiting",
          commit: { sha, tree, parents: [fixture.baseSha, fixture.upstreamSha] },
          ship: { stage: "push-fix", pushedSha: sha, requiredChecks: [] },
          ai: { ...fixture.run.ai!, purpose: "ci" },
        };
        const world = yield* makeWorld({ run, driver: fixture.driver });
        expect(yield* runWatch(world)).toMatchObject({
          step: "ship",
          status: "waiting",
          ai: { state: "finished" },
        });
      }),
    ),
  );

  it.live("rejects an ended merge without settling the folder", () =>
    inRealGit((fixture) =>
      Effect.gen(function* () {
        yield* fixture.git(fixture.folder, ["merge", "--abort"]);
        const world = yield* makeWorld({ run: fixture.run, driver: fixture.driver });
        expect(yield* runWatch(world)).toMatchObject({
          status: "stopped",
          stop: { action: "rebuild", lines: ["AI ended the merge."] },
        });
        expect(yield* Ref.get(world.events)).toEqual(["save"]);
      }),
    ),
  );
});
