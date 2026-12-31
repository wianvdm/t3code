import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  type ModelSelection,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  ProjectId,
  RunId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import {
  type AiPurpose,
  type Item,
  type ItemContent,
  MergeFailure,
  type Request,
  type Run,
  type Stop,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import { activityText } from "@t3tools/plusplus/upstreamMergeActivity";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import * as TestClock from "effect/testing/TestClock";

import {
  ProjectService,
  ProjectionStore,
  ServerSettings,
  ThreadLaunchService,
  ThreadManagementService,
} from "../facade.ts";
import * as ServerConfig from "../../config.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { GitVcsDriver, ProcessRunner } from "../facade.server.ts";
import * as Ai from "./ai.ts";
import { AiModule, type AgentRequest, DecisionsModule, RunStore } from "./modules.ts";
import { adopt } from "./outsideMerge.ts";
import { createRun } from "./runMachine.ts";

const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");
const MODEL: ModelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
const NOW = "2026-01-01T00:00:00.000Z";
const BEFORE = "2025-12-31T00:00:00.000Z";
const SHA = "a".repeat(64);
const runId = (id: string) => RunId.make(id);
const fakeFailure = (message: string) => new MergeFailure({ code: "operation_failed", message });

const itemOf = (path: string, fields: Partial<Item> = {}): Item => ({
  path,
  kind: "both-changed",
  area: "server",
  title: path,
  summary: "Choose a result",
  inputs: { base: null, ours: null, theirs: null },
  changes: [],
  revision: 1,
  ...fields,
});

const decided = (fields: Partial<Item> = {}): Partial<Item> => ({
  decision: { by: "you", choice: "ours", result: SHA, at: BEFORE },
  locked: true,
  ...fields,
});

const runOf = (fields: Partial<Run> = {}): Run => ({
  ...createRun({
    runId: "run-1",
    projectId: PROJECT_ID,
    forkCheckoutPath: "/checkout",
    tag: "v1.2.3",
    release: { state: "ready", attention: "new", skipped: [] },
    pins: { baseSha: "base", upstreamSha: "upstream", mergeBaseSha: "merge-base" },
    now: NOW,
  }),
  step: "decide",
  status: "waiting",
  items: [itemOf("a.ts")],
  ...fields,
});

const aiRun = (fields: Partial<Run> = {}): Run =>
  runOf({
    step: "ai",
    status: "stopped",
    items: [itemOf("a.ts", { assigned: "ai" })],
    ai: { threadId: THREAD_ID, purpose: "items", state: "stopped", requests: [] },
    ...fields,
  });

const workingRun = (fields: Partial<Run> = {}): Run =>
  aiRun({
    status: "running",
    ai: { threadId: THREAD_ID, purpose: "items", state: "working", requests: [] },
    ...fields,
  });

const questionOf = (fields: Partial<Request> = {}): Request => ({
  id: "request-1",
  kind: "question",
  path: "a.ts",
  text: "Which result?",
  options: ["ours", "upstream"],
  askedAt: BEFORE,
  ...fields,
});

type ShellFields = Omit<
  Partial<OrchestrationV2ThreadShell>,
  "activeRunId" | "archivedAt" | "deletedAt"
> & {
  readonly activeRunId?: string | null;
  readonly archivedAt?: string | OrchestrationV2ThreadShell["archivedAt"];
  readonly deletedAt?: string | OrchestrationV2ThreadShell["deletedAt"];
};

const shellOf = (id = THREAD_ID, fields: ShellFields = {}): OrchestrationV2ThreadShell =>
  ({
    id,
    projectId: PROJECT_ID,
    status: "idle",
    archivedAt: null,
    deletedAt: null,
    activeRunId: null,
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    runningSubagentCount: 0,
    latestRunCompletedAt: null,
    lastError: null,
    ...fields,
  }) as OrchestrationV2ThreadShell;

const threadRun = (id: string, status: OrchestrationV2Run["status"]): OrchestrationV2Run =>
  ({ id, status, ordinal: 1 }) as OrchestrationV2Run;
const session = (id: string, status: OrchestrationV2ProviderSession["status"] = "ready") =>
  ({ id, status }) as OrchestrationV2ProviderSession;

type LaunchMode = "fail" | "fail-after-create" | "reject" | "never" | "succeed";
type Settle = (run: Run) => Effect.Effect<Run, MergeFailure>;

interface WorldOptions {
  readonly launches?: ReadonlyArray<LaunchMode>;
  readonly runtimeMode?: "approval-required" | "auto-accept-edits" | "full-access";
  readonly settingsError?: boolean;
  readonly noDefaultModel?: boolean;
  readonly interruptError?: boolean;
  readonly interruptLater?: boolean;
  readonly cancelError?: boolean;
  readonly detachError?: "missing" | "fatal";
  readonly detachEndsTurn?: boolean;
  readonly headSha?: string;
  readonly remoteSha?: string;
  readonly driver?: GitVcsDriver.GitVcsDriver["Service"];
  readonly moveItemRevision?: boolean;
}

const makeWorld = Effect.fn("test.ai.makeWorld")(function* (
  initial = runOf(),
  options: WorldOptions = {},
) {
  const saved = yield* Ref.make(initial);
  const shells = yield* Ref.make<ReadonlyMap<string, OrchestrationV2ThreadShell>>(new Map());
  const runs = yield* Ref.make<ReadonlyMap<string, ReadonlyArray<OrchestrationV2Run>>>(new Map());
  const sessions = yield* Ref.make<
    ReadonlyMap<string, ReadonlyArray<OrchestrationV2ProviderSession>>
  >(new Map());
  const launchCalls = yield* Ref.make<ReadonlyArray<ThreadLaunchService.ThreadLaunchInput>>([]);
  const firstPrompts = yield* Ref.make<ReadonlyArray<string>>([]);
  const sent = yield* Ref.make<ReadonlyArray<ThreadManagementService.ThreadManagementSendInput>>(
    [],
  );
  const commands = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([]);
  const detachStatuses = yield* Ref.make<ReadonlyArray<string>>([]);
  const gitCalls = yield* Ref.make<ReadonlyArray<ReadonlyArray<string>>>([]);
  const receipts = yield* Ref.make<
    ReadonlyMap<string, { readonly threadId: string; readonly status: "accepted" | "rejected" }>
  >(new Map());
  const messages = yield* Ref.make<
    ReadonlyMap<string, ReadonlyArray<OrchestrationV2ConversationMessage>>
  >(new Map());
  const launchModes = yield* Ref.make<ReadonlyArray<LaunchMode>>(options.launches ?? ["succeed"]);
  const launchSignal = yield* Deferred.make<void>();
  const failSends = yield* Ref.make(false);
  const interruptRequested = yield* Ref.make(false);
  const turnPolls = yield* Ref.make(0);
  const interruptResults = yield* Ref.make<ReadonlyArray<string>>([]);
  const interruptSignal = yield* Deferred.make<void>();
  const keepSessions = yield* Ref.make(false);
  const detachFailures = yield* Ref.make(options.detachError);
  const settleBehavior = yield* Ref.make<Settle>((run) => Effect.succeed(run));

  const store = RunStore.of({
    get: (runId) =>
      Ref.get(saved).pipe(
        Effect.filterOrFail(
          (run) => run.runId === runId,
          () => new MergeFailure({ code: "run_not_found", message: "No such run." }),
        ),
      ),
    current: () => Ref.get(saved),
    byWorktree: () => Effect.succeed(null),
    create: (run) => Ref.set(saved, run).pipe(Effect.as(run)),
    change: (_runId, allowed, change) =>
      Effect.gen(function* () {
        const before = yield* Ref.get(saved);
        const refused =
          allowed.step?.includes(before.step) === false ||
          allowed.status?.includes(before.status) === false;
        if (refused) {
          return yield* new MergeFailure({ code: "invalid_state", message: "not allowed" });
        }
        const next = {
          ...change(before),
          revision: before.revision + 1,
          updatedAt: DateTime.formatIso(yield* DateTime.now),
        };
        yield* Ref.set(saved, next);
        return next;
      }),
    report: () => Effect.void,
    putBlob: () => Effect.succeed(SHA),
    getBlob: () => Effect.succeed(new Uint8Array()),
    appendOutput: () => Effect.void,
    trackChild: () => Effect.void,
    changes: () => Stream.empty,
    showUndeleted: () => Effect.void,
  });

  const putShell = (shell: OrchestrationV2ThreadShell) =>
    Ref.update(shells, (all) => new Map(all).set(shell.id, shell));
  const updateShell = (id: string, fields: ShellFields) =>
    Ref.update(shells, (all) => {
      const current = all.get(id);
      return current === undefined
        ? all
        : new Map(all).set(id, { ...current, ...fields } as OrchestrationV2ThreadShell);
    });
  const activate = (id: string) =>
    Effect.all([
      updateShell(id, { status: "running", activeRunId: runId(`turn-${id}`) }),
      Ref.update(runs, (all) => new Map(all).set(id, [threadRun(`turn-${id}`, "running")])),
    ]);
  const readShell = (id: string) =>
    Effect.gen(function* () {
      if (options.interruptLater === true && (yield* Ref.get(interruptRequested))) {
        const polls = yield* Ref.getAndUpdate(turnPolls, (count) => count + 1);
        if (polls > 0) {
          yield* updateShell(id, { status: "idle", activeRunId: null, activityRunStatus: null });
        }
      }
      return (yield* Ref.get(shells)).get(id) ?? null;
    });

  const launch = ((input: ThreadLaunchService.ThreadLaunchInput) =>
    Effect.gen(function* () {
      yield* Ref.update(launchCalls, (all) => [...all, input]);
      const commandId = input.commandId;
      const previous = (yield* Ref.get(receipts)).get(commandId);
      if (previous?.status === "rejected") {
        return yield* Effect.fail({
          _tag: "ThreadLaunchError",
          cause: { _tag: "OrchestratorCommandPreviouslyRejectedError", message: "rejected" },
        });
      }
      if (previous?.status === "accepted") {
        return { threadId: input.threadId!, projection: {}, resumed: true };
      }
      const id = input.threadId!;
      if (options.moveItemRevision === true) {
        yield* Ref.update(saved, (run) => ({
          ...run,
          items: run.items.map((item: Item) => ({ ...item, revision: item.revision + 1 })),
        }));
      }
      const mode = yield* Ref.getAndUpdate(launchModes, (modes) => modes.slice(1));
      if (mode[0] === "never") {
        return yield* Deferred.succeed(launchSignal, undefined).pipe(Effect.andThen(Effect.never));
      }
      if (mode[0] === "fail") return yield* fakeFailure("launch lost");
      if (mode[0] === "reject") {
        yield* Ref.update(receipts, (all) =>
          new Map(all).set(commandId, { threadId: id, status: "rejected" }),
        );
        return yield* Effect.fail({
          _tag: "ThreadLaunchError",
          cause: { _tag: "OrchestratorCommandPreviouslyRejectedError", message: "rejected" },
        });
      }
      yield* Ref.update(receipts, (all) =>
        new Map(all).set(commandId, { threadId: id, status: "accepted" }),
      );
      yield* Ref.update(firstPrompts, (all) => [...all, input.initialMessage!.text]);
      yield* putShell(shellOf(id, { status: "running", activeRunId: runId(`turn-${id}`) }));
      yield* activate(id);
      if (mode[0] === "fail-after-create") return yield* fakeFailure("reply lost");
      return { threadId: id, projection: {}, resumed: false };
    })) as ThreadLaunchService.ThreadLaunchService["Service"]["launch"];

  const send = ((input: ThreadManagementService.ThreadManagementSendInput) =>
    Effect.gen(function* () {
      const archived = (yield* Ref.get(shells)).get(input.threadId)?.archivedAt != null;
      if (archived) return yield* fakeFailure("The thread is archived.");
      const previous = (yield* Ref.get(receipts)).get(input.commandId);
      if (previous !== undefined) {
        if (previous.threadId !== input.threadId) {
          return yield* fakeFailure(`Command ${input.commandId} was used for another thread.`);
        }
        if (previous.status === "rejected") return yield* fakeFailure("previously rejected");
        return {};
      }
      yield* Ref.update(receipts, (all) =>
        new Map(all).set(input.commandId, { threadId: input.threadId, status: "accepted" }),
      );
      yield* Ref.update(sent, (all) => [...all, input]);
      yield* activate(input.threadId);
      if (yield* Ref.getAndUpdate(failSends, () => false)) {
        return yield* fakeFailure("answer lost");
      }
      return {};
    })) as unknown as ThreadManagementService.ThreadManagementService["Service"]["sendToThread"];

  const dispatch = ((command: Record<string, unknown>) =>
    Effect.gen(function* () {
      yield* Ref.update(commands, (all) => [...all, command]);
      const id = String(command.threadId);
      switch (command.type) {
        case "thread.archive":
          yield* updateShell(id, { archivedAt: NOW });
          break;
        case "thread.unarchive":
          yield* updateShell(id, { archivedAt: null });
          break;
        case "queued-run.cancel":
          if (options.cancelError === true) return yield* fakeFailure("cancel failed");
          yield* Ref.update(runs, (all) => {
            const updated = (all.get(id) ?? []).map((run) =>
              run.id === command.runId
                ? ({ ...run, status: "cancelled" } as OrchestrationV2Run)
                : run,
            );
            return new Map(all).set(id, updated);
          });
          break;
        case "provider-session.detach": {
          const shell = (yield* Ref.get(shells)).get(id);
          yield* Ref.update(detachStatuses, (all) => [...all, shell?.status ?? "missing"]);
          const detachError = yield* Ref.get(detachFailures);
          if (detachError === "missing") {
            return yield* fakeFailure(
              `Provider session ${String(command.providerSessionId)} does not belong to thread ${id}.`,
            );
          }
          if (detachError === "fatal") {
            return yield* fakeFailure("detach failed");
          }
          if (options.detachEndsTurn === true) {
            yield* updateShell(id, { status: "idle", activeRunId: null });
          }
          if (!(yield* Ref.get(keepSessions))) {
            yield* Ref.update(sessions, (all) => {
              const left = (all.get(id) ?? []).filter(
                (entry) => entry.id !== command.providerSessionId,
              );
              return new Map(all).set(id, left);
            });
          }
          break;
        }
      }
      return {};
    })) as unknown as ThreadManagementService.ThreadManagementService["Service"]["dispatch"];

  const threads = {
    sendToThread: send,
    dispatch,
    interruptThread: (input: { readonly threadId: string }) =>
      options.interruptError === true
        ? Effect.fail(fakeFailure("interrupt failed"))
        : options.interruptLater === true
          ? Ref.set(interruptRequested, true).pipe(
              Effect.andThen(
                Ref.update(interruptResults, (all) => [...all, "interrupt_requested"]),
              ),
              Effect.andThen(Deferred.succeed(interruptSignal, undefined)),
              Effect.as({ type: "interrupt_requested" }),
            )
          : Effect.all([
              updateShell(input.threadId, {
                status: "idle",
                activeRunId: null,
                activityRunStatus: null,
              }),
              Ref.update(runs, (all) => {
                const updated = (all.get(input.threadId) ?? []).map((run) =>
                  run.status === "running" || run.status === "queued"
                    ? ({ ...run, status: "interrupted" } as OrchestrationV2Run)
                    : run,
                );
                return new Map(all).set(input.threadId, updated);
              }),
            ]).pipe(Effect.as({ type: "no_active_run" })),
    getThreadRecords: (id: string) =>
      Effect.map(Ref.get(shells), (all) => {
        const thread = all.get(id);
        if (thread === undefined) throw new Error("missing thread");
        return { thread, runs: [], providerSessions: [] };
      }).pipe(
        Effect.zipWith(
          Effect.all({
            runs: Effect.map(Ref.get(runs), (all) => all.get(id) ?? []),
            providerSessions: Effect.map(Ref.get(sessions), (all) => all.get(id) ?? []),
          }),
          (base, records) => ({ ...base, ...records }),
        ),
      ),
  };

  const reopen = (run: Run, itemPath: string, assigned: "ai" | "you") =>
    store.change(run.runId, {}, (current) => ({
      ...current,
      items: current.items.map((item) => {
        if (item.path !== itemPath) return item;
        const draft = assigned === "you" ? (item.decision?.result ?? undefined) : undefined;
        return {
          ...Struct.omit(item, ["decision", "locked", "draft"]),
          assigned,
          ...(draft === undefined ? {} : { draft }),
          revision: item.revision + 1,
        };
      }),
    }));

  const decisions = DecisionsModule.of({
    content: (_run, itemPath) =>
      Effect.succeed({
        path: itemPath,
        changes: [],
        result: null,
        binary: false,
        tooLarge: false,
      } satisfies ItemContent),
    decide: (run) => Effect.succeed(run),
    decideMany: (run) => Effect.succeed(run),
    lock: (run) => Effect.succeed(run),
    reopenForAi: (run, itemPath) => reopen(run, itemPath, "ai"),
    reopenForUser: (run, itemPath) => reopen(run, itemPath, "you"),
    reapply: (run) => Effect.succeed(run),
    settleFromFolder: (run) =>
      Ref.get(settleBehavior).pipe(Effect.flatMap((settle) => settle(run))),
  });

  const settings = {
    defaultModelSelection: options.noDefaultModel === true ? null : MODEL,
    defaultRuntimeMode: options.runtimeMode ?? "full-access",
    projectSettingsOverrides: {},
    projectSettingsFolded: true,
  };
  const layer = Ai.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(RunStore, store),
        Layer.succeed(ThreadLaunchService.ThreadLaunchService, { launch } as never),
        Layer.succeed(ThreadManagementService.ThreadManagementService, threads as never),
        Layer.succeed(ProjectionStore.ProjectionStoreV2, {
          getThreadShell: readShell,
          findThread: (id: string) => Effect.map(Ref.get(shells), (all) => all.get(id) ?? null),
          getThreadRecords: (id: string) =>
            Effect.map(Ref.get(messages), (all) => ({ messages: all.get(id) ?? [] })),
        } as never),
        Layer.succeed(DecisionsModule, decisions),
        Layer.succeed(ProjectService.ProjectService, {
          listShells: () => Effect.succeed([]),
        } as never),
        Layer.succeed(ServerSettings.ServerSettingsService, {
          getSettings:
            options.settingsError === true
              ? Effect.fail(fakeFailure("settings unavailable"))
              : Effect.succeed(settings),
        } as never),
        Layer.succeed(ProcessRunner.ProcessRunner, {
          run: () => Effect.die("unused process runner"),
        } as ProcessRunner.ProcessRunner["Service"]),
        Layer.succeed(
          GitVcsDriver.GitVcsDriver,
          options.driver ??
            ({
              execute: ({ args }: { readonly args: ReadonlyArray<string> }) =>
                Effect.gen(function* () {
                  yield* Ref.update(gitCalls, (all) => [...all, args]);
                  const run = yield* Ref.get(saved);
                  const gitArgs = args[0] === "--no-replace-objects" ? args.slice(1) : args;
                  const command = gitArgs.find((arg) => !arg.startsWith("-"));
                  if (command === "cat-file") {
                    return {
                      exitCode: 0,
                      stdout: `tree ${"c".repeat(40)}\nparent ${run.pins.baseSha}\n`,
                      stderr: "",
                      stdoutTruncated: false,
                      stderrTruncated: false,
                    };
                  }
                  if (command === "ls-files") {
                    return {
                      exitCode: 0,
                      stdout: `100644 ${SHA} 0\t${gitArgs.at(-1)}\n`,
                      stderr: "",
                      stdoutTruncated: false,
                      stderrTruncated: false,
                    };
                  }
                  if (command === "ls-remote") {
                    return {
                      exitCode: options.remoteSha === undefined ? 1 : 0,
                      stdout:
                        options.remoteSha === undefined
                          ? ""
                          : `${options.remoteSha}\trefs/heads/${run.branch}\n`,
                      stderr: "",
                      stdoutTruncated: false,
                      stderrTruncated: false,
                    };
                  }
                  const sha = options.headSha ?? run.commit?.sha ?? run.pins.baseSha;
                  return {
                    exitCode: 0,
                    stdout: command === "rev-parse" && gitArgs.includes("HEAD") ? `${sha}\n` : "",
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                  };
                }),
            } as never),
        ),
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
  );

  const ai = {
    start: (run: Run, purpose: AiPurpose, model?: ModelSelection) =>
      AiModule.pipe(
        Effect.flatMap((service) => service.start(run, purpose, model)),
        Effect.provide(layer),
      ),
    resume: (run: Run) =>
      AiModule.pipe(
        Effect.flatMap((service) => service.resume(run)),
        Effect.provide(layer),
      ),
    answer: (run: Run, request: Request) =>
      AiModule.pipe(
        Effect.flatMap((service) => service.answer(run, request)),
        Effect.provide(layer),
      ),
    takeBack: (run: Run) =>
      AiModule.pipe(
        Effect.flatMap((service) => service.takeBack(run)),
        Effect.provide(layer),
      ),
    stop: (run: Run) =>
      AiModule.pipe(
        Effect.flatMap((service) => service.stop(run)),
        Effect.provide(layer),
      ),
    archive: (run: Run) =>
      AiModule.pipe(
        Effect.flatMap((service) => service.archive(run)),
        Effect.provide(layer),
      ),
    watch: (run: Run) =>
      AiModule.pipe(
        Effect.flatMap((service) => service.watch(run)),
        Effect.provide(layer),
      ),
    agent: {
      item: (run: Run, path: string) =>
        AiModule.pipe(
          Effect.flatMap((service) => service.agent.item(run, path)),
          Effect.provide(layer),
        ),
      resolved: (run: Run, path: string) =>
        AiModule.pipe(
          Effect.flatMap((service) => service.agent.resolved(run, path)),
          Effect.provide(layer),
        ),
      ask: (run: Run, request: AgentRequest) =>
        AiModule.pipe(
          Effect.flatMap((service) => service.agent.ask(run, request)),
          Effect.provide(layer),
        ),
    },
  };

  return {
    ai,
    store,
    saved,
    shells,
    runs,
    sessions,
    launchCalls,
    launchSignal,
    firstPrompts,
    sent,
    commands,
    detachStatuses,
    messages,
    gitCalls,
    failSends,
    keepSessions,
    detachFailures,
    interruptResults,
    interruptSignal,
    settleBehavior,
    layer,
    putShell,
  };
});

type World = Effect.Success<ReturnType<typeof makeWorld>>;
const start = (world: World, run: Run) => world.ai.start(run, "items", MODEL);

it.effect("a launch failure after the save retries with one thread", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld(runOf(), { launches: ["fail", "succeed"] });
    yield* start(world, runOf()).pipe(Effect.ignore);
    const afterFailure = yield* Ref.get(world.saved);
    yield* start(world, afterFailure);

    const launches = yield* Ref.get(world.launchCalls);
    expect(launches).toHaveLength(2);
    expect(launches[0]?.threadId).toBe(launches[1]?.threadId);
    expect(launches[0]?.threadId).toBe(afterFailure.ai?.threadId);
    expect(afterFailure.ai?.state).toBe("working");
    expect(yield* Ref.get(world.firstPrompts)).toHaveLength(1);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a failed first handoff restores the original drafts and assignments", () =>
  Effect.gen(function* () {
    const initial = runOf({ items: [itemOf("a.ts", { assigned: "you", draft: SHA })] });
    const world = yield* makeWorld(initial, { launches: ["fail"] });
    const error = yield* Effect.flip(world.ai.start(initial, "items", MODEL));
    expect(error.message).toContain("launch lost");
    expect((yield* Ref.get(world.saved)).items[0]).toMatchObject({ assigned: "you", draft: SHA });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("interrupting a handoff restores drafts and assignments", () =>
  Effect.gen(function* () {
    const initial = runOf({ items: [itemOf("a.ts", { assigned: "you", draft: SHA })] });
    const world = yield* makeWorld(initial, { launches: ["never"] });
    const starting = yield* world.ai.start(initial, "items", MODEL).pipe(Effect.forkChild);
    yield* Deferred.await(world.launchSignal);
    yield* Fiber.interrupt(starting);
    expect((yield* Ref.get(world.saved)).items[0]).toMatchObject({ assigned: "you", draft: SHA });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a cut-off after thread creation keeps one thread and one first prompt", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld(runOf(), { launches: ["fail-after-create"] });
    const before = runOf();
    const launchError = yield* Effect.flip(start(world, before));
    expect(launchError.message).toContain("reply lost");
    const saved = yield* Ref.get(world.saved);
    const activeError = yield* Effect.flip(start(world, saved));
    expect(activeError.code).toBe("invalid_state");
    yield* world.putShell(shellOf(saved.ai!.threadId));
    yield* start(world, saved);

    expect(yield* Ref.get(world.launchCalls)).toHaveLength(1);
    expect(yield* Ref.get(world.firstPrompts)).toHaveLength(1);
    expect((yield* Ref.get(world.shells)).size).toBe(1);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a rejected launch receipt retries with the fixed thread id", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld(runOf(), { launches: ["reject", "succeed"] });
    yield* start(world, runOf());
    const launches = yield* Ref.get(world.launchCalls);
    expect(launches).toHaveLength(2);
    expect(launches[0]?.threadId).toBe(launches[1]?.threadId);
    expect(launches[0]?.commandId).not.toBe(launches[1]?.commandId);
    expect(yield* Ref.get(world.firstPrompts)).toHaveLength(1);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("launch uses the folder, branch, title, defaults, and only open work", () =>
  Effect.gen(function* () {
    const initial = runOf({
      items: [itemOf("open.ts", { draft: SHA }), itemOf("locked.ts", decided())],
    });
    const world = yield* makeWorld(initial, { runtimeMode: "auto-accept-edits" });
    yield* AiModule.pipe(
      Effect.flatMap((ai) => ai.start(initial, "items")),
      Effect.provide(world.layer),
    );
    const input = (yield* Ref.get(world.launchCalls))[0]!;
    expect(input).toMatchObject({
      title: "AI work on v1.2.3",
      titleRenamed: true,
      modelSelection: MODEL,
      runtimeMode: "auto-accept-edits",
      interactionMode: "default",
      workspaceStrategy: {
        type: "existing_worktree",
        worktreePath: initial.worktreePath,
        branch: initial.branch,
      },
      createdBy: "system",
      creationSource: "server",
    });
    const open = input
      .initialMessage!.text.split("Open items:\n")[1]!
      .split("\n\nLocked items:")[0];
    expect(open).toContain("open.ts");
    expect(open).not.toContain("locked.ts");
    expect((yield* Ref.get(world.saved)).items[0]).toMatchObject({ assigned: "ai" });
    expect((yield* Ref.get(world.saved)).items[0]?.draft).toBeUndefined();
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["approval-required", "auto-accept-edits", "full-access"] as const)(
  "uses the project runtime mode %s",
  (runtimeMode) =>
    Effect.gen(function* () {
      const world = yield* makeWorld(runOf(), { runtimeMode });
      yield* AiModule.pipe(
        Effect.flatMap((ai) => ai.start(runOf(), "items")),
        Effect.provide(world.layer),
      );
      expect((yield* Ref.get(world.launchCalls))[0]?.runtimeMode).toBe(runtimeMode);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("settings failures fall back to approval-required", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld(runOf(), { settingsError: true });
    yield* start(world, runOf());
    expect((yield* Ref.get(world.launchCalls))[0]?.runtimeMode).toBe("approval-required");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { purpose: "items", message: "Choose a model for the AI merge thread first." },
  {
    purpose: "checks",
    message: "Set a default model for this project in Settings first, then ask AI again.",
  },
] as const)("a missing model for $purpose is refused before launch", ({ purpose, message }) =>
  Effect.gen(function* () {
    const failedCheck = {
      id: "tests",
      label: "Targeted tests",
      state: "failed",
      findings: [{ message: "One test failed" }],
    } as const;
    const initial =
      purpose === "items"
        ? runOf()
        : runOf({ step: "checks", checks: { state: "failed", results: [failedCheck] } });
    const world = yield* makeWorld(initial, { noDefaultModel: true });
    const error = yield* AiModule.pipe(
      Effect.flatMap((ai) => Effect.flip(ai.start(initial, purpose))),
      Effect.provide(world.layer),
    );
    expect(error.message).toBe(message);
    expect(yield* Ref.get(world.launchCalls)).toHaveLength(0);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("an active turn refuses start, resume, and takeBack", () =>
  Effect.gen(function* () {
    const initial = aiRun();
    const world = yield* makeWorld(initial);
    yield* world.putShell(shellOf(THREAD_ID, { status: "running", activeRunId: "turn-1" }));
    const ai = world.ai;
    const errors = yield* Effect.all([
      Effect.flip(ai.start(initial, "items", MODEL)),
      Effect.flip(ai.resume(initial)),
      Effect.flip(ai.takeBack(initial)),
    ]);
    expect(errors.every((error) => error.code === "invalid_state")).toBe(true);
    expect(yield* Ref.get(world.launchCalls)).toHaveLength(0);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("resume adopts an interrupted active turn without sending", () =>
  Effect.gen(function* () {
    const initial = aiRun({
      status: "interrupted",
      ai: { threadId: THREAD_ID, purpose: "items", state: "working", requests: [] },
    });
    const world = yield* makeWorld(initial);
    yield* world.putShell(shellOf(THREAD_ID, { status: "running", activeRunId: "turn-1" }));
    const resumed = yield* world.ai.resume(initial);
    expect(resumed).toMatchObject({ status: "running", ai: { state: "working" } });
    expect(yield* Ref.get(world.sent)).toEqual([]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a second handoff uses the same idle thread", () =>
  Effect.gen(function* () {
    const initial = aiRun({ status: "waiting" });
    const world = yield* makeWorld(initial);
    yield* world.putShell(shellOf());
    yield* start(world, initial);
    expect(yield* Ref.get(world.launchCalls)).toHaveLength(0);
    const messages = yield* Ref.get(world.sent);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ threadId: THREAD_ID, mode: "auto", modelSelection: MODEL });
    expect(messages[0]?.text).toContain("You handed the rest of the v1.2.3 merge to AI");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a deleted thread gets a new id saved before launch", () =>
  Effect.gen(function* () {
    const initial = aiRun({ status: "waiting" });
    const world = yield* makeWorld(initial);
    yield* world.putShell(shellOf(THREAD_ID, { deletedAt: NOW }));
    yield* start(world, initial);
    const launched = (yield* Ref.get(world.launchCalls))[0]!;
    expect(launched.threadId).not.toBe(THREAD_ID);
    expect((yield* Ref.get(world.saved)).ai?.threadId).toBe(launched.threadId);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("start ci reads failed required checks rather than stale local checks", () =>
  Effect.gen(function* () {
    const initial = runOf({
      step: "ship",
      ship: {
        stage: "ci-failed",
        requiredChecks: [{ id: "ci", label: "Required CI", state: "failed", findings: [] }],
      },
      ai: { threadId: THREAD_ID, purpose: "checks", state: "finished", requests: [] },
    });
    const world = yield* makeWorld(initial);
    yield* world.putShell(shellOf());
    yield* world.ai.start(initial, "ci", MODEL);
    expect((yield* Ref.get(world.sent))[0]?.text).toContain("Required CI");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("checks without AI findings are refused", () =>
  Effect.gen(function* () {
    const initial = runOf({ step: "checks", checks: { state: "failed", results: [] } });
    const world = yield* makeWorld(initial);
    const ai = world.ai;
    const error = yield* Effect.flip(ai.start(initial, "checks", MODEL));
    expect(error.message).toBe("Only you can fix these checks.");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ask records zero-option questions once and returns without waiting", () =>
  Effect.gen(function* () {
    const initial = workingRun();
    const world = yield* makeWorld(initial);
    const ai = world.ai;
    const request: AgentRequest = { kind: "question", path: "a.ts", text: "Why?", options: [] };
    const first = yield* ai.agent.ask(initial, request);
    const second = yield* ai.agent.ask(first, request);
    expect(first.ai?.requests).toHaveLength(1);
    expect(first.ai?.requests[0]?.options).toEqual([]);
    expect(second).toBe(first);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  {
    name: "empty text",
    input: { kind: "question", path: "a.ts", text: " ", options: [] },
    match: "Write a question",
  },
  {
    name: "long text",
    input: { kind: "question", path: "a.ts", text: "x".repeat(2_001), options: [] },
    match: "2,000 characters",
  },
  {
    name: "long option",
    input: { kind: "question", path: "a.ts", text: "Pick", options: ["x".repeat(201)] },
    match: "200 characters",
  },
  {
    name: "five options",
    input: { kind: "question", path: "a.ts", text: "Pick", options: ["1", "2", "3", "4", "5"] },
    match: "no more than 4",
  },
  {
    name: "empty option",
    input: { kind: "question", path: "a.ts", text: "Pick", options: [""] },
    match: "empty option",
  },
  {
    name: "duplicate option",
    input: { kind: "question", path: "a.ts", text: "Pick", options: ["same", "same"] },
    match: "duplicate",
  },
  {
    name: "leave to me option",
    input: { kind: "question", path: "a.ts", text: "Pick", options: ["leave-to-me"] },
    match: "app offers it",
  },
  {
    name: "missing item",
    input: { kind: "question", path: "missing.ts", text: "Pick", options: [] },
    match: "no such item",
  },
] as const)("ask refuses $name", ({ input, match }) =>
  Effect.gen(function* () {
    const initial = workingRun();
    const world = yield* makeWorld(initial);
    const ai = world.ai;
    const error = yield* Effect.flip(ai.agent.ask(initial, input));
    expect(error.message).toContain(match);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ask enforces locked, held, and reopen rules", () =>
  Effect.gen(function* () {
    const lockedItem = itemOf("locked.ts", decided());
    const heldItem = itemOf("held.ts", { assigned: "you" });
    const initial = workingRun({
      items: [lockedItem, heldItem, itemOf("open.ts", { assigned: "ai" })],
    });
    const world = yield* makeWorld(initial);
    const ai = world.ai;
    const locked = yield* Effect.flip(
      ai.agent.ask(initial, { kind: "question", path: "locked.ts", text: "Change?", options: [] }),
    );
    const held = yield* Effect.flip(
      ai.agent.ask(initial, { kind: "question", path: "held.ts", text: "Change?", options: [] }),
    );
    const unlocked = yield* Effect.flip(
      ai.agent.ask(initial, { kind: "reopen", path: "open.ts", text: "Change?", options: [] }),
    );
    const reopened = yield* ai.agent.ask(initial, {
      kind: "reopen",
      path: "locked.ts",
      text: "Change?",
      options: ["yes"],
    });
    expect(locked.code).toBe("locked");
    expect(locked.message).toContain("use kind reopen");
    expect(held.message).toContain("user already decides");
    expect(unlocked.message).toContain("Only a locked choice");
    expect(reopened.ai?.requests.at(-1)?.options).toEqual([]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("checks questions may name a locked item without changing its decision", () =>
  Effect.gen(function* () {
    const lockedItem = itemOf("a.ts", decided());
    const initial = runOf({
      step: "checks",
      status: "running",
      items: [lockedItem],
      checks: {
        state: "failed",
        results: [{ id: "check", label: "Check", state: "failed", findings: [] }],
      },
      ai: { threadId: THREAD_ID, purpose: "checks", state: "working", requests: [] },
    });
    const world = yield* makeWorld(initial);
    yield* world.putShell(shellOf());
    const ai = world.ai;
    const asked = yield* ai.agent.ask(initial, {
      kind: "question",
      path: "a.ts",
      text: "May I change it?",
      options: ["yes"],
    });
    const request = { ...asked.ai!.requests[0]!, answer: { value: "yes", at: NOW } };
    const answered = yield* ai.answer(asked, request);
    expect(answered.items[0]?.decision).toEqual(lockedItem.decision);
    expect((yield* Ref.get(world.sent))[0]?.createdBy).toBe("user");
    const reopen = yield* Effect.flip(
      ai.agent.ask(initial, { kind: "reopen", path: "a.ts", text: "Reopen", options: [] }),
    );
    expect(reopen.message).toContain("Change the file directly");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["ours", "leave-to-me"] as const)("saves and sends question answer %s", (value) =>
  Effect.gen(function* () {
    const request = questionOf({ options: ["ours"] });
    const initial = aiRun({
      status: "waiting",
      ai: { threadId: THREAD_ID, purpose: "items", state: "waiting", requests: [request] },
    });
    const world = yield* makeWorld(initial);
    yield* world.putShell(shellOf());
    const ai = world.ai;
    const answered = yield* ai.answer(initial, { ...request, answer: { value, at: NOW } });
    expect(answered.ai?.requests[0]?.answer?.value).toBe(value);
    expect(answered.ai?.state).toBe("working");
    expect(answered.items[0]?.assigned).toBe(value === "leave-to-me" ? "you" : "ai");
    const messages = yield* Ref.get(world.sent);
    expect(messages[0]?.commandId).toContain(request.id);
    expect(messages[0]?.text).toContain(value === "ours" ? "Answer: ours" : "Leave this file");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("leave-to-me reopens an AI decision with its text as the user's draft", () =>
  Effect.gen(function* () {
    const request = questionOf();
    const initial = aiRun({
      status: "waiting",
      items: [
        itemOf("a.ts", {
          decision: { by: "ai", choice: "custom", result: SHA, at: BEFORE },
        }),
      ],
      ai: { threadId: THREAD_ID, purpose: "items", state: "waiting", requests: [request] },
    });
    const world = yield* makeWorld(initial);
    yield* world.putShell(shellOf());
    const answered = yield* world.ai.answer(initial, {
      ...request,
      answer: { value: "leave-to-me", at: NOW },
    });
    expect(answered.items[0]).toMatchObject({ assigned: "you", draft: SHA });
    expect(answered.items[0]?.decision).toBeUndefined();
    yield* world.putShell(shellOf());
    const resumed = yield* world.ai.resume(answered);
    expect(resumed.items[0]).toMatchObject({ assigned: "you", draft: SHA });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { value: "ai", assigned: "ai", decision: false },
  { value: "keep", assigned: undefined, decision: true },
  { value: "me", assigned: "you", decision: false },
] as const)("applies reopen answer $value after a restart", ({ value, assigned, decision }) =>
  Effect.gen(function* () {
    const lockedItem = itemOf("a.ts", decided());
    const request = questionOf({ kind: "reopen", options: [] });
    const initial = aiRun({
      status: "waiting",
      items: [lockedItem],
      ai: { threadId: THREAD_ID, purpose: "items", state: "waiting", requests: [request] },
    });
    const world = yield* makeWorld(initial);
    yield* world.putShell(shellOf());
    const ai = world.ai;
    const answered = yield* ai.answer(initial, { ...request, answer: { value, at: NOW } });
    expect(answered.items[0]?.assigned).toBe(assigned);
    expect(answered.items[0]?.decision !== undefined).toBe(decision);
    expect(answered.items[0]?.locked).toBe(value === "keep" ? true : undefined);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("resume applies a saved answer whose process stopped before apply", () =>
  Effect.gen(function* () {
    const lockedItem = itemOf("a.ts", decided());
    const request = questionOf({ kind: "reopen", options: [], answer: { value: "ai", at: NOW } });
    const initial = aiRun({
      items: [lockedItem],
      ai: { threadId: THREAD_ID, purpose: "items", state: "stopped", requests: [request] },
    });
    const world = yield* makeWorld(initial);
    yield* world.putShell(shellOf());
    const ai = world.ai;
    const resumed = yield* ai.resume(initial);
    expect(resumed.items[0]?.decision).toBeUndefined();
    expect(resumed.items[0]?.assigned).toBe("ai");
    expect((yield* Ref.get(world.sent))[0]?.text).toContain("reopened for AI");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a lost answer reaches the thread in the next resume prompt", () =>
  Effect.gen(function* () {
    const request = questionOf({ options: ["ours"] });
    const initial = aiRun({
      status: "waiting",
      ai: { threadId: THREAD_ID, purpose: "items", state: "waiting", requests: [request] },
    });
    const world = yield* makeWorld(initial);
    yield* world.putShell(shellOf());
    yield* Ref.set(world.failSends, true);
    const ai = world.ai;
    yield* ai
      .answer(initial, { ...request, answer: { value: "ours", at: NOW } })
      .pipe(Effect.ignore);
    const saved = yield* Ref.get(world.saved);
    yield* world.putShell(shellOf());
    yield* ai.resume(saved);
    const messages = yield* Ref.get(world.sent);
    expect(messages).toHaveLength(2);
    expect(messages[1]?.text).toContain("Answer: ours");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("answer me leaves the item with the user on resume", () =>
  Effect.gen(function* () {
    const lockedItem = itemOf("a.ts", decided());
    const request = questionOf({ kind: "reopen", options: [], answer: { value: "me", at: NOW } });
    const initial = aiRun({
      items: [lockedItem],
      ai: { threadId: THREAD_ID, purpose: "items", state: "stopped", requests: [request] },
    });
    const world = yield* makeWorld(initial);
    yield* world.putShell(shellOf());
    const ai = world.ai;
    const resumed = yield* ai.resume(initial);
    expect(resumed.items[0]).toMatchObject({ assigned: "you" });
    expect(resumed).toMatchObject({ step: "ai", status: "waiting" });
    expect(yield* Ref.get(world.sent)).toHaveLength(0);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("resume sends only remaining work and settles when nothing is left", () =>
  Effect.gen(function* () {
    const open = itemOf("open.ts", { assigned: "ai" });
    const done = itemOf("done.ts", {
      decision: { by: "ai", choice: "ours", result: SHA, at: NOW },
    });
    const initial = aiRun({ items: [open, done] });
    const world = yield* makeWorld(initial);
    yield* world.putShell(shellOf());
    const ai = world.ai;
    yield* ai.resume(initial);
    const prompt = (yield* Ref.get(world.sent))[0]!.text;
    const section = prompt.split("Open items:\n")[1]!.split("\n\nLocked items:")[0];
    expect(section).toContain("open.ts");
    expect(section).not.toContain("done.ts");

    const finished = aiRun({ items: [done] });
    const quiet = yield* makeWorld(finished);
    yield* quiet.putShell(shellOf());
    const other = quiet.ai;
    const settled = yield* other.resume(finished);
    expect(settled).toMatchObject({ step: "checks", status: "waiting" });
    expect(settled.ai?.state).toBe("finished");
    expect(yield* Ref.get(quiet.sent)).toHaveLength(0);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("resume leaves all questioned items waiting and sends nothing", () =>
  Effect.gen(function* () {
    const initial = aiRun({
      ai: { threadId: THREAD_ID, purpose: "items", state: "stopped", requests: [questionOf()] },
    });
    const world = yield* makeWorld(initial);
    yield* world.putShell(shellOf());
    const ai = world.ai;
    const resumed = yield* ai.resume(initial);
    expect(resumed).toMatchObject({ status: "waiting" });
    expect(resumed.ai?.state).toBe("waiting");
    expect(yield* Ref.get(world.sent)).toHaveLength(0);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("takeBack drops open requests and AI assignments", () =>
  Effect.gen(function* () {
    const initial = aiRun({
      ai: {
        threadId: THREAD_ID,
        purpose: "items",
        state: "stopped",
        requests: [questionOf(), questionOf({ id: "old", answer: { value: "ours", at: NOW } })],
      },
    });
    const world = yield* makeWorld(initial);
    yield* world.putShell(shellOf());
    const ai = world.ai;
    const taken = yield* ai.takeBack(initial);
    expect(taken).toMatchObject({ step: "decide", status: "waiting" });
    expect(taken.items[0]?.assigned).toBeUndefined();
    expect(taken.ai?.requests.map((request) => request.id)).toEqual(["old"]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("stop cancels queued work, detaches every session, and is idempotent", () =>
  Effect.gen(function* () {
    const initial = workingRun();
    const world = yield* makeWorld(initial);
    yield* world.putShell(shellOf(THREAD_ID, { status: "running", activeRunId: "turn-1" }));
    yield* Ref.set(world.runs, new Map([[THREAD_ID, [threadRun("queued-1", "queued")]]]));
    yield* Ref.set(
      world.sessions,
      new Map([[THREAD_ID, [session("ready-session"), session("stopped-session", "stopped")]]]),
    );
    const ai = world.ai;
    const stopped = yield* ai.stop(initial);
    expect(stopped.ai?.state).toBe("stopped");
    const commands = yield* Ref.get(world.commands);
    expect(commands.map((command) => command.type)).toEqual([
      "queued-run.cancel",
      "provider-session.detach",
      "provider-session.detach",
    ]);
    expect(commands.slice(1).map((command) => command.providerSessionId)).toEqual([
      "ready-session",
      "stopped-session",
    ]);
    const again = yield* ai.stop(stopped);
    expect(again).toBe(stopped);
    expect(yield* Ref.get(world.commands)).toEqual(commands);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("an already stopped run detaches its idle session without saving", () =>
  Effect.gen(function* () {
    const initial = aiRun();
    const world = yield* makeWorld(initial);
    yield* world.putShell(shellOf());
    yield* Ref.set(world.sessions, new Map([[THREAD_ID, [session("idle")]]]));
    expect(yield* world.ai.stop(initial)).toBe(initial);
    expect((yield* Ref.get(world.saved)).revision).toBe(initial.revision);
    expect((yield* Ref.get(world.commands)).map((command) => command.type)).toEqual([
      "provider-session.detach",
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("stop detaches an idle session", () =>
  Effect.gen(function* () {
    const initial = workingRun();
    const world = yield* makeWorld(initial);
    yield* world.putShell(shellOf());
    yield* Ref.set(world.sessions, new Map([[THREAD_ID, [session("idle-session")]]]));
    yield* world.ai.stop(initial);
    expect((yield* Ref.get(world.commands)).map((command) => command.type)).toEqual([
      "provider-session.detach",
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a queued cancel failure still detaches the session", () =>
  Effect.gen(function* () {
    const initial = workingRun();
    const world = yield* makeWorld(initial, { cancelError: true });
    yield* world.putShell(shellOf(THREAD_ID, { status: "queued", activeRunId: "queued-1" }));
    yield* Ref.set(world.runs, new Map([[THREAD_ID, [threadRun("queued-1", "queued")]]]));
    yield* Ref.set(world.sessions, new Map([[THREAD_ID, [session("session-1")]]]));
    yield* world.ai.stop(initial);
    expect((yield* Ref.get(world.commands)).map((command) => command.type)).toEqual([
      "queued-run.cancel",
      "provider-session.detach",
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { name: "a turn", active: { status: "running", activeRunId: "turn-1" } },
  { name: "a subagent", active: { runningSubagentCount: 1 } },
] as const)("$name that goes on after the detach fails the stop until the thread is gone", (row) =>
  Effect.gen(function* () {
    const initial = workingRun();
    const world = yield* makeWorld(initial, { interruptError: true });
    yield* world.putShell(shellOf(THREAD_ID, row.active));
    yield* Ref.set(world.sessions, new Map([[THREAD_ID, [session("session-1")]]]));
    const stopping = yield* world.ai.stop(initial).pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust("60 seconds");
    yield* TestClock.adjust("10 seconds");
    const { message } = yield* Fiber.join(stopping);
    expect(message).toContain("the merge folder is still in use");
    expect(message).toContain("delete that thread, but not its worktree");
    expect((yield* Ref.get(world.commands)).map((command) => command.type)).toEqual([
      "provider-session.detach",
    ]);
    yield* world.putShell(shellOf(THREAD_ID, { ...row.active, deletedAt: NOW }));
    expect((yield* world.ai.stop(yield* Ref.get(world.saved))).ai?.state).toBe("stopped");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("an interrupt timeout is not a failure after every session is detached", () =>
  Effect.gen(function* () {
    const initial = workingRun();
    const world = yield* makeWorld(initial, { interruptError: true, detachEndsTurn: true });
    yield* world.putShell(shellOf(THREAD_ID, { status: "running", activeRunId: "turn-1" }));
    yield* Ref.set(world.runs, new Map([[THREAD_ID, [threadRun("turn-1", "running")]]]));
    yield* Ref.set(world.sessions, new Map([[THREAD_ID, [session("session-1")]]]));
    const stopping = yield* world.ai.stop(initial).pipe(Effect.forkChild);
    yield* TestClock.adjust("60 seconds");
    const stopped = yield* Fiber.join(stopping);
    expect(stopped.ai?.state).toBe("stopped");
    expect((yield* Ref.get(world.commands)).map((command) => command.type)).toEqual([
      "provider-session.detach",
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a session already gone is a successful detach", () =>
  Effect.gen(function* () {
    const initial = workingRun();
    const world = yield* makeWorld(initial, { detachError: "missing" });
    yield* world.putShell(shellOf());
    yield* Ref.set(world.sessions, new Map([[THREAD_ID, [session("gone")]]]));
    expect((yield* world.ai.stop(initial)).ai?.state).toBe("stopped");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a detach failure is reported after every detach was attempted", () =>
  Effect.gen(function* () {
    const initial = workingRun();
    const world = yield* makeWorld(initial, { detachError: "fatal" });
    yield* world.putShell(shellOf());
    yield* Ref.set(world.sessions, new Map([[THREAD_ID, [session("one"), session("two")]]]));
    const error = yield* Effect.flip(world.ai.stop(initial));
    expect(error.message).toContain("detach failed");
    expect((yield* Ref.get(world.commands)).map((command) => command.providerSessionId)).toEqual([
      "one",
      "two",
    ]);
    expect((yield* Ref.get(world.saved)).ai?.state).toBe("stopped");
    expect((yield* Ref.get(world.saved)).stop).toMatchObject({ code: "ai", action: "retry" });
    expect((yield* Ref.get(world.saved)).status).toBe("stopped");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a failed detach is retried even after the run was saved stopped", () =>
  Effect.gen(function* () {
    const initial = workingRun();
    const world = yield* makeWorld(initial, { detachError: "fatal" });
    yield* world.putShell(shellOf());
    yield* Ref.set(world.sessions, new Map([[THREAD_ID, [session("one")]]]));
    yield* world.ai.stop(initial).pipe(Effect.ignore);
    yield* Ref.set(world.detachFailures, undefined);
    const saved = yield* Ref.get(world.saved);
    yield* world.ai.stop(saved);
    expect((yield* Ref.get(world.commands)).map((command) => command.type)).toEqual([
      "provider-session.detach",
      "provider-session.detach",
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("stop on a missing thread only saves stopped state and answered requests", () =>
  Effect.gen(function* () {
    const initial = workingRun({
      ai: {
        threadId: THREAD_ID,
        purpose: "items",
        state: "working",
        requests: [
          questionOf(),
          questionOf({ id: "answered", answer: { value: "ours", at: NOW } }),
        ],
      },
    });
    const world = yield* makeWorld(initial);
    const stopped = yield* world.ai.stop(initial);
    expect(stopped.ai?.state).toBe("stopped");
    expect(stopped.ai?.requests.map((request) => request.id)).toEqual(["answered"]);
    expect(yield* Ref.get(world.commands)).toEqual([]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("archive is idempotent", () =>
  Effect.gen(function* () {
    const initial = workingRun();
    const world = yield* makeWorld(initial);
    yield* world.putShell(shellOf());
    yield* world.ai.archive(initial);
    yield* world.ai.archive(initial);
    expect((yield* Ref.get(world.commands)).map((command) => command.type)).toEqual([
      "thread.archive",
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("resume returns a new commit misuse stop without settling or sending", () =>
  Effect.gen(function* () {
    const initial = aiRun();
    const world = yield* makeWorld(initial, { headSha: "agent-commit" });
    yield* world.putShell(shellOf());
    const resumed = yield* world.ai.resume(initial);
    expect(resumed).toMatchObject({ status: "stopped", stop: { action: "retry", code: "git" } });
    expect(yield* Ref.get(world.sent)).toEqual([]);
    expect((yield* Ref.get(world.gitCalls)).some((args) => args[0] === "add")).toBe(false);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("resume twice with the branch still pushed sends nothing", () =>
  Effect.gen(function* () {
    const initial = aiRun();
    const world = yield* makeWorld(initial, { remoteSha: initial.pins.baseSha });
    yield* world.putShell(shellOf());
    const first = yield* world.ai.resume(initial);
    expect(first.stop?.lines[0]).toContain("is on origin, and this merge did not push it");
    const second = yield* world.ai.resume(first);
    expect(second.status).toBe("stopped");
    expect(yield* Ref.get(world.sent)).toEqual([]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("resolved stages and accepts an edited-unstaged file", () =>
  Effect.gen(function* () {
    const initial = workingRun();
    const world = yield* makeWorld(initial);
    yield* Ref.set(world.settleBehavior, (_run) =>
      Ref.updateAndGet(world.saved, (current) => ({
        ...current,
        items: current.items.map((item: Item) =>
          item.path === "a.ts"
            ? {
                ...item,
                decision: { by: "ai" as const, choice: "custom" as const, result: SHA, at: NOW },
              }
            : item,
        ),
      })),
    );
    const settled = yield* world.ai.agent.resolved(initial, "a.ts");
    expect(settled.items[0]?.decision?.by).toBe("ai");
    expect(yield* Ref.get(world.gitCalls)).toContainEqual([
      "--literal-pathspecs",
      "add",
      "-A",
      "--",
      "a.ts",
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("resolved reports conflict markers left in the folder", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const folder = yield* fs.makeTempDirectoryScoped({ prefix: "ai-resolved-" });
    yield* fs.writeFileString(
      `${folder}/a.ts`,
      "<<<<<<< ours\nold\n=======\nnew\n>>>>>>> upstream\n",
    );
    const initial = workingRun({ worktreePath: folder });
    const world = yield* makeWorld(initial);
    const error = yield* Effect.flip(world.ai.agent.resolved(initial, "a.ts"));
    expect(error.message).toContain("conflict markers");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("resolved rejects locked and outside paths, and reports an unaccepted file", () =>
  Effect.gen(function* () {
    const initial = workingRun({
      items: [
        itemOf("locked.ts", decided()),
        itemOf("../x", { assigned: "ai" }),
        itemOf("open.ts", { assigned: "ai" }),
      ],
    });
    const world = yield* makeWorld(initial);
    const locked = yield* Effect.flip(world.ai.agent.resolved(initial, "locked.ts"));
    const outside = yield* Effect.flip(world.ai.agent.resolved(initial, "../x"));
    const open = yield* Effect.flip(world.ai.agent.resolved(initial, "open.ts"));
    expect(locked.code).toBe("locked");
    expect(outside.message).toContain("outside the merge folder");
    expect(open.message).toContain("not an accepted result");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("agent.item returns content only for a real item", () =>
  Effect.gen(function* () {
    const initial = workingRun();
    const world = yield* makeWorld(initial);
    const found = yield* world.ai.agent.item(initial, "a.ts");
    expect(found.item.path).toBe("a.ts");
    expect(found.content.path).toBe("a.ts");
    const error = yield* Effect.flip(world.ai.agent.item(initial, "missing.ts"));
    expect(error.code).toBe("invalid_state");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("stop leaves a finished run unchanged but detaches its idle session", () =>
  Effect.gen(function* () {
    const initial = aiRun({
      ai: { threadId: THREAD_ID, purpose: "items", state: "finished", requests: [] },
    });
    const world = yield* makeWorld(initial);
    yield* world.putShell(shellOf());
    yield* Ref.set(world.sessions, new Map([[THREAD_ID, [session("finished-idle")]]]));
    expect(yield* world.ai.stop(initial)).toBe(initial);
    expect((yield* Ref.get(world.saved)).revision).toBe(initial.revision);
    expect((yield* Ref.get(world.commands)).map((command) => command.type)).toEqual([
      "provider-session.detach",
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["checks", "ci"] as const)(
  "leave-to-me keeps an AI decision in a $purpose thread",
  (purpose) =>
    Effect.gen(function* () {
      const decision = { by: "ai" as const, choice: "custom" as const, result: SHA, at: BEFORE };
      const request = questionOf();
      const initial = runOf({
        step: purpose === "checks" ? "checks" : "ship",
        status: "waiting",
        items: [itemOf("a.ts", { decision })],
        ai: { threadId: THREAD_ID, purpose, state: "waiting", requests: [request] },
      });
      const world = yield* makeWorld(initial);
      yield* world.putShell(shellOf());
      const answered = yield* world.ai.answer(initial, {
        ...request,
        answer: { value: "leave-to-me", at: NOW },
      });
      expect(answered.step).toBe(initial.step);
      expect(answered.items[0]?.decision).toEqual(decision);
      expect(answered.items[0]?.assigned).toBeUndefined();
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("leave-to-me never reopens a decision made by you", () =>
  Effect.gen(function* () {
    const decision = { by: "you" as const, choice: "ours" as const, result: SHA, at: BEFORE };
    const request = questionOf();
    const initial = aiRun({
      status: "waiting",
      items: [itemOf("a.ts", { decision })],
      ai: { threadId: THREAD_ID, purpose: "items", state: "waiting", requests: [request] },
    });
    const world = yield* makeWorld(initial);
    yield* world.putShell(shellOf());
    const answered = yield* world.ai.answer(initial, {
      ...request,
      answer: { value: "leave-to-me", at: NOW },
    });
    expect(answered.items[0]?.decision).toEqual(decision);
    expect(answered.items[0]?.assigned).toBeUndefined();
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a CI question on a locked item is recorded and answered without reopening it", () =>
  Effect.gen(function* () {
    const lockedItem = itemOf("a.ts", decided());
    const initial = runOf({
      step: "ship",
      status: "running",
      items: [lockedItem],
      ship: {
        stage: "ci-failed",
        requiredChecks: [{ id: "ci", label: "CI", state: "failed", findings: [] }],
      },
      ai: { threadId: THREAD_ID, purpose: "ci", state: "working", requests: [] },
    });
    const world = yield* makeWorld(initial);
    yield* world.putShell(shellOf());
    const asked = yield* world.ai.agent.ask(initial, {
      kind: "question",
      path: "a.ts",
      text: "Use the fix?",
      options: ["yes"],
    });
    const request = { ...asked.ai!.requests[0]!, answer: { value: "yes", at: NOW } };
    const answered = yield* world.ai.answer(asked, request);
    expect(answered.ai?.purpose).toBe("ci");
    expect(answered.items[0]?.decision).toEqual(lockedItem.decision);
    expect((yield* Ref.get(world.sent))[0]?.text).toContain("Answer: yes");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("answer command ids are unique across merge threads", () =>
  Effect.gen(function* () {
    const request = questionOf();
    const initial = aiRun({
      status: "waiting",
      ai: { threadId: THREAD_ID, purpose: "items", state: "waiting", requests: [request] },
    });
    const world = yield* makeWorld(initial);
    yield* world.putShell(shellOf());
    yield* world.ai.answer(initial, { ...request, answer: { value: "ours", at: NOW } });
    const otherThread = ThreadId.make("thread-2");
    const second = {
      ...initial,
      ai: { ...initial.ai!, threadId: otherThread },
    };
    yield* Ref.set(world.saved, second);
    yield* world.putShell(shellOf(otherThread));
    yield* world.ai.answer(second, { ...request, answer: { value: "ours", at: NOW } });
    const ids = (yield* Ref.get(world.sent)).map((input) => input.commandId);
    expect(new Set(ids).size).toBe(2);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a resume settlement failure returns a retry stop", () =>
  Effect.gen(function* () {
    const initial = aiRun();
    const world = yield* makeWorld(initial);
    yield* world.putShell(shellOf());
    yield* Ref.set(world.settleBehavior, () => Effect.fail(fakeFailure("settle failed")));
    const resumed = yield* world.ai.resume(initial);
    expect(resumed).toMatchObject({
      status: "stopped",
      stop: { code: "ai", action: "retry", lines: ["settle failed"] },
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a lasting resume send failure returns a retry stop", () =>
  Effect.gen(function* () {
    const initial = aiRun();
    const world = yield* makeWorld(initial);
    yield* world.putShell(shellOf());
    yield* Ref.set(world.failSends, true);
    const resumed = yield* world.ai.resume(initial);
    expect(resumed).toMatchObject({
      status: "stopped",
      stop: { code: "ai", action: "retry", hasOutput: false },
      ai: { state: "stopped" },
    });
    expect(resumed.stop?.lines[0]).toContain("answer lost");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("resume delivers a late answer even when every remaining item has a question", () =>
  Effect.gen(function* () {
    const initial = aiRun({
      ai: {
        threadId: THREAD_ID,
        purpose: "items",
        state: "stopped",
        requests: [
          questionOf(),
          questionOf({ id: "answered", answer: { value: "ours", at: NOW } }),
        ],
      },
    });
    const world = yield* makeWorld(initial);
    yield* world.putShell(shellOf(THREAD_ID, { latestUserMessageAt: DateTime.makeUnsafe(BEFORE) }));
    yield* world.ai.resume(initial);
    expect((yield* Ref.get(world.sent)).at(-1)?.text).toContain("Answer: ours");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ask and resolved refuse work the user took back", () =>
  Effect.gen(function* () {
    const initial = aiRun();
    const world = yield* makeWorld(initial);
    const question = yield* Effect.flip(
      world.ai.agent.ask(initial, { kind: "question", path: "a.ts", text: "Why?", options: [] }),
    );
    const resolved = yield* Effect.flip(world.ai.agent.resolved(initial, "a.ts"));
    expect(question.message).toBe("The user took this work back.");
    expect(resolved.message).toBe("The user took this work back.");
    const outside = {
      ...initial,
      step: "decide" as const,
      ai: { ...initial.ai!, state: "working" as const },
    };
    const error = yield* Effect.flip(world.ai.agent.resolved(outside, "a.ts"));
    expect(error.message).toBe("The user took this work back.");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["checks", "ci"] as const)(
  "start and resume keep the $purpose step and failed checks",
  (purpose) =>
    Effect.gen(function* () {
      const failed = {
        id: purpose,
        label: `${purpose}-required`,
        state: "failed" as const,
        findings: [],
      };
      const initial = runOf({
        step: purpose === "checks" ? "checks" : "ship",
        checks:
          purpose === "checks"
            ? { state: "failed", results: [failed] }
            : { state: "passed", results: [] },
        ...(purpose === "ci"
          ? { ship: { stage: "ci-failed" as const, requiredChecks: [failed] } }
          : {}),
        ai: { threadId: THREAD_ID, purpose, state: "stopped", requests: [] },
      });
      const world = yield* makeWorld(initial);
      yield* world.putShell(shellOf());
      const started = yield* world.ai.start(initial, purpose, MODEL);
      expect(started.step).toBe(initial.step);
      yield* world.putShell(shellOf());
      const resumed = yield* world.ai.resume(started);
      expect(resumed.step).toBe(initial.step);
      const prompts = yield* Ref.get(world.sent);
      expect(prompts[0]?.text).toContain(`${purpose}-required`);
      expect(prompts.at(-1)?.text).toContain(`${purpose}-required`);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("resume unarchives the AI thread before sending", () =>
  Effect.gen(function* () {
    const initial = aiRun();
    const world = yield* makeWorld(initial);
    yield* world.putShell(shellOf(THREAD_ID, { archivedAt: NOW }));
    yield* world.ai.resume(initial);
    expect((yield* Ref.get(world.commands)).map((command) => command.type)).toContain(
      "thread.unarchive",
    );
    expect(yield* Ref.get(world.sent)).toHaveLength(1);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("stop waits for the interrupted turn before detaching", () =>
  Effect.gen(function* () {
    const initial = workingRun();
    const world = yield* makeWorld(initial, { interruptLater: true });
    yield* world.putShell(shellOf(THREAD_ID, { status: "running", activeRunId: "turn-1" }));
    yield* Ref.set(world.sessions, new Map([[THREAD_ID, [session("session-1")]]]));
    const stopping = yield* world.ai.stop(initial).pipe(Effect.forkChild);
    yield* Deferred.await(world.interruptSignal);
    expect(yield* Ref.get(world.commands)).toEqual([]);
    yield* TestClock.adjust("1 second");
    yield* Fiber.join(stopping);
    expect(yield* Ref.get(world.interruptResults)).toEqual(["interrupt_requested"]);
    expect((yield* Ref.get(world.commands)).map((command) => command.type)).toEqual([
      "provider-session.detach",
    ]);
    expect(yield* Ref.get(world.detachStatuses)).toEqual(["idle"]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["checks", "ci"] as const)(
  "resolved accepts a check path that is no item",
  (purpose) =>
    Effect.gen(function* () {
      const initial = runOf({
        step: purpose === "checks" ? "checks" : "ship",
        status: "running",
        items: [],
        ai: { threadId: THREAD_ID, purpose, state: "working", requests: [] },
      });
      const world = yield* makeWorld(initial);
      expect(yield* world.ai.agent.resolved(initial, "other.ts")).toEqual(initial);
      expect(yield* Ref.get(world.gitCalls)).toEqual([]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

const realGitLayer = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-ai-resolved-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.effect.each(["me", "ai"] as const)("takeBack applies saved reopen answer %s", (value) =>
  Effect.gen(function* () {
    const request = questionOf({ kind: "reopen", options: [], answer: { value, at: NOW } });
    const initial = aiRun({
      items: [itemOf("a.ts", decided())],
      ai: { threadId: THREAD_ID, purpose: "items", state: "stopped", requests: [request] },
    });
    const world = yield* makeWorld(initial);
    yield* world.putShell(shellOf());
    const taken = yield* world.ai.takeBack(initial);
    expect(taken).toMatchObject({ step: "decide", status: "waiting" });
    expect(taken.items[0]?.assigned).toBe(value === "me" ? "you" : undefined);
    expect(taken.items[0]?.locked).toBeUndefined();
    expect(taken.items[0]?.decision).toBeUndefined();
    expect(taken.items[0]?.draft).toBe(value === "me" ? SHA : undefined);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("an interrupted resume delivers answered requests without resending them", () =>
  Effect.gen(function* () {
    const requests = [
      questionOf({ answer: { value: "ours", at: NOW } }),
      questionOf({ id: "reopen", kind: "reopen", options: [], answer: { value: "ai", at: NOW } }),
    ];
    const initial = aiRun({
      status: "interrupted",
      items: [itemOf("a.ts", decided())],
      ai: { threadId: THREAD_ID, purpose: "items", state: "working", requests },
    });
    const world = yield* makeWorld(initial);
    yield* world.putShell(
      shellOf(THREAD_ID, {
        status: "running",
        activeRunId: "turn-1",
        latestUserMessageAt: DateTime.makeUnsafe(BEFORE),
      }),
    );
    const resumed = yield* world.ai.resume(initial);
    expect(resumed).toMatchObject({ status: "running", ai: { state: "working" } });
    expect(resumed.items[0]).toMatchObject({ assigned: "ai" });
    expect(resumed.items[0]?.locked).toBeUndefined();
    const sent = yield* Ref.get(world.sent);
    expect(sent.map((input) => input.commandId)).toEqual([
      "upstream-merge:answer:thread-1:request-1",
      "upstream-merge:answer:thread-1:reopen",
    ]);
    yield* world.putShell(shellOf());
    yield* world.ai.resume(resumed);
    const after = yield* Ref.get(world.sent);
    expect(
      after.filter((input) => input.commandId.startsWith("upstream-merge:answer:")),
    ).toHaveLength(2);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("start drops earlier-purpose requests and all open requests", () =>
  Effect.gen(function* () {
    const initial = aiRun({
      status: "waiting",
      ai: {
        threadId: THREAD_ID,
        purpose: "checks",
        state: "stopped",
        requests: [questionOf({ answer: { value: "ours", at: NOW } }), questionOf({ id: "open" })],
      },
    });
    const world = yield* makeWorld(initial);
    yield* world.putShell(shellOf());
    const started = yield* world.ai.start(initial, "items", MODEL);
    expect(started.ai?.requests).toEqual([]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ask allows the same path and kind after an answer", () =>
  Effect.gen(function* () {
    const initial = workingRun({
      ai: {
        threadId: THREAD_ID,
        purpose: "items",
        state: "working",
        requests: [questionOf({ answer: { value: "ours", at: NOW } })],
      },
    });
    const world = yield* makeWorld(initial);
    const asked = yield* world.ai.agent.ask(initial, {
      kind: "question",
      path: "a.ts",
      text: "Again?",
      options: [],
    });
    expect(asked.ai?.requests).toHaveLength(2);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("resolved refuses user-held and unknown items", () =>
  Effect.gen(function* () {
    const initial = workingRun({ items: [itemOf("held.ts", { assigned: "you" })] });
    const world = yield* makeWorld(initial);
    const held = yield* Effect.flip(world.ai.agent.resolved(initial, "held.ts"));
    const unknown = yield* Effect.flip(world.ai.agent.resolved(initial, "unknown.ts"));
    expect(held.message).toContain("user already holds");
    expect(unknown.message).toContain("no such item");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a failed handoff leaves items whose revision moved", () =>
  Effect.gen(function* () {
    const initial = runOf({ items: [itemOf("a.ts", { assigned: "you", draft: SHA })] });
    const world = yield* makeWorld(initial, { launches: ["fail"], moveItemRevision: true });
    yield* world.ai.start(initial, "items", MODEL).pipe(Effect.ignore);
    expect((yield* Ref.get(world.saved)).items[0]).toMatchObject({ assigned: "ai" });
    expect((yield* Ref.get(world.saved)).items[0]?.draft).toBeUndefined();
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("accepts only the stopped commit, and asks for a rebuild once it is reset away", () =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ai-adopt-" });
    const git = Effect.fnUntraced(function* (args: ReadonlyArray<string>) {
      const result = yield* driver.execute({
        operation: "ai.test.adopt",
        cwd: folder,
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
    yield* git(["init", "--quiet", "--initial-branch=main", "--template="]);
    yield* git(["config", "user.name", "Test"]);
    yield* git(["config", "user.email", "test@example.invalid"]);
    yield* fs.writeFileString(path.join(folder, "a.txt"), "base\n");
    yield* git(["add", "a.txt"]);
    yield* git(["commit", "--quiet", "-m", "base"]);
    const mergeBaseSha = yield* git(["rev-parse", "HEAD"]);
    const baseSha = mergeBaseSha;
    yield* git(["checkout", "-b", "upstream"]);
    yield* fs.writeFileString(path.join(folder, "a.txt"), "upstream\n");
    yield* git(["add", "a.txt"]);
    yield* git(["commit", "--quiet", "-m", "upstream"]);
    const upstreamSha = yield* git(["rev-parse", "HEAD"]);
    yield* git(["checkout", "-b", "sync/upstream-v1.2.3", baseSha]);
    yield* git(["merge", "--no-commit", "--no-ff", "upstream"]);
    yield* git(["add", "a.txt"]);
    yield* git(["commit", "--quiet", "-m", "merge"]);
    const sha = yield* git(["rev-parse", "HEAD"]);
    const tree = yield* git(["rev-parse", "HEAD^{tree}"]);
    const commit = { sha, tree, parents: [baseSha, upstreamSha] as const };
    const initial = aiRun({
      forkCheckoutPath: folder,
      worktreePath: folder,
      pins: { baseSha, upstreamSha, mergeBaseSha },
      items: [
        itemOf("a.txt", {
          decision: { by: "you", choice: "upstream", result: null, at: BEFORE },
          locked: true,
        }),
      ],
    });
    const world = yield* makeWorld(initial, { driver });
    const stopped = yield* adopt(initial, commit).pipe(
      Effect.provideService(RunStore, world.store),
      Effect.provideService(GitVcsDriver.GitVcsDriver, driver),
      Effect.provideService(ProcessRunner.ProcessRunner, {
        run: () => Effect.die("unused process runner"),
      } as ProcessRunner.ProcessRunner["Service"]),
    );
    expect(stopped).toMatchObject({ status: "stopped", step: "ai", ai: { state: "stopped" } });
    yield* git(["checkout", "--quiet", "--detach"]);
    yield* git(["branch", "-f", initial.branch, baseSha]);
    const rejected = yield* world.ai.resume(stopped);
    expect(rejected).toMatchObject({ step: "ai", status: "stopped" });
    expect(rejected.commit).toBeUndefined();
    yield* git(["branch", "-f", initial.branch, sha]);
    yield* git(["checkout", "--quiet", initial.branch]);
    const acceptingWorld = yield* makeWorld(stopped, { driver });
    const accepted = yield* acceptingWorld.ai.resume(stopped);
    expect(accepted).toMatchObject({ step: "checks", status: "waiting", commit });

    yield* fs.writeFileString(path.join(folder, "a.txt"), "second\n");
    yield* git(["add", "a.txt"]);
    yield* git(["commit", "--quiet", "--amend", "-m", "second"]);
    const secondSha = yield* git(["rev-parse", initial.branch]);
    const secondWorld = yield* makeWorld(stopped, { driver });
    const second = yield* secondWorld.ai.resume(stopped);
    expect(second).toMatchObject({ step: "ai", status: "stopped" });
    expect(second.commit).toBeUndefined();
    expect(second.stop?.lines[0]).toBe(
      `The commit ${secondSha} changes files you decided or kept:`,
    );

    // The commit took MERGE_HEAD with it, and a reset does not bring that back.
    yield* git(["reset", "--keep", baseSha]);
    const reset = yield* secondWorld.ai.resume(second);
    expect(reset).toMatchObject({
      step: "ai",
      status: "stopped",
      stop: { action: "rebuild", code: "ai", lines: ["AI ended the merge."] },
    });
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(realGitLayer, NodeServices.layer))),
);

const lockedStop = (sha: string): Stop => ({
  step: "ai",
  code: "git",
  lines: [`The commit ${sha} changes files you decided or kept:`],
  action: "retry",
  hasOutput: false,
});
const COMMIT = { sha: "committed", tree: "tree", parents: ["base", "upstream"] as const };
const SHIP = { stage: "ready", requiredChecks: [] } as const;
const stoppedAfterCommit = (purpose: AiPurpose, fields: Partial<Run> = {}) =>
  aiRun({
    status: "stopped",
    stop: lockedStop("foreign"),
    commit: COMMIT,
    ai: { threadId: THREAD_ID, purpose, state: "stopped", requests: [] },
    ...fields,
  });

it.effect("a click with HEAD at the base after a commit stops on git", () =>
  Effect.gen(function* () {
    const initial = stoppedAfterCommit("items");
    const world = yield* makeWorld(initial, { headSha: initial.pins.baseSha });
    yield* world.putShell(shellOf());
    const resumed = yield* world.ai.resume(initial);
    expect(resumed).toMatchObject({ status: "stopped", stop: { code: "git" } });
    expect(resumed.step).not.toBe("commit");
    expect(yield* Ref.get(world.sent)).toEqual([]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

const CI_FAILED = { stage: "ci-failed", requiredChecks: [] } as const;
const FAILED_CHECK = {
  id: "check",
  label: "Check",
  state: "failed",
  findings: [{ path: "a.ts", message: "broke" }],
} as const;
const checksAt = (state: Run["checks"]["state"]): Run["checks"] => ({
  state,
  results: state === "failed" ? [FAILED_CHECK] : [],
});

it.effect.each([
  { purpose: "items", checks: "passed", ship: undefined, step: "commit" },
  { purpose: "items", checks: "passed", ship: SHIP, step: "ship" },
  { purpose: "items", checks: "not-run", ship: undefined, step: "checks" },
  { purpose: "items", checks: "not-run", ship: SHIP, step: "checks" },
  { purpose: "items", checks: "failed", ship: undefined, step: "checks" },
  { purpose: "checks", checks: "failed", ship: SHIP, step: "checks" },
  { purpose: "ci", checks: "passed", ship: undefined, step: "commit" },
  { purpose: "ci", checks: "passed", ship: SHIP, step: "ship" },
  { purpose: "ci", checks: "not-run", ship: CI_FAILED, step: "ship" },
  { purpose: "ci", checks: "passed", ship: CI_FAILED, step: "ship" },
] as const)(
  "a click with HEAD back at the commit: $purpose, checks $checks, $ship.stage -> $step",
  ({ purpose, checks, ship, step }) =>
    Effect.gen(function* () {
      const initial = stoppedAfterCommit(purpose, {
        checks: checksAt(checks),
        ...(ship === undefined ? {} : { ship }),
      });
      const world = yield* makeWorld(initial);
      yield* world.putShell(shellOf());
      const resumed = yield* world.ai.resume(initial);
      expect(resumed).toMatchObject({ step, status: "waiting", ai: { state: "finished" } });
      expect(yield* Ref.get(world.sent)).toEqual([]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a checks run without a commit returns to checks and sends AI nothing", () =>
  Effect.gen(function* () {
    const initial = Struct.omit(stoppedAfterCommit("checks", { checks: checksAt("failed") }), [
      "commit",
    ]);
    const world = yield* makeWorld(initial);
    yield* world.putShell(shellOf());
    const resumed = yield* world.ai.resume(initial);
    expect(resumed).toMatchObject({ step: "checks", status: "waiting", ai: { state: "finished" } });
    expect(yield* Ref.get(world.sent)).toEqual([]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("the return does not depend on the text of the stop that is left", () =>
  Effect.gen(function* () {
    const initial = stoppedAfterCommit("items", { checks: checksAt("passed") });
    const pushed = yield* makeWorld(initial, { remoteSha: initial.pins.baseSha });
    yield* pushed.putShell(shellOf());
    const onOrigin = yield* pushed.ai.resume(initial);
    expect(onOrigin).toMatchObject({ step: "ai", status: "stopped" });
    expect(onOrigin.stop?.lines[0]).toContain("is on origin");

    const deleted = yield* makeWorld(onOrigin);
    yield* deleted.putShell(shellOf());
    const resumed = yield* deleted.ai.resume(onOrigin);
    expect(resumed).toMatchObject({ step: "commit", status: "waiting" });
    expect(resumed.stop).toBeUndefined();
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { purpose: "checks", step: "checks", fields: { checks: checksAt("failed") } },
  {
    purpose: "ci",
    step: "ship",
    fields: { commit: COMMIT, ship: { stage: "ci-failed", requiredChecks: [FAILED_CHECK] } },
  },
] as const)(
  "Try again after a failed $purpose fix sends AI one message",
  ({ purpose, step, fields }) =>
    Effect.gen(function* () {
      const initial = aiRun({
        step,
        items: [],
        stop: { step, code: "ai", lines: ["lost"], action: "retry", hasOutput: false },
        ai: { threadId: THREAD_ID, purpose, state: "stopped", requests: [] },
        ...fields,
      });
      const world = yield* makeWorld(initial);
      yield* world.putShell(shellOf());
      const resumed = yield* world.ai.resume(initial);
      expect(resumed).toMatchObject({ step, status: "running", ai: { state: "working" } });
      expect(yield* Ref.get(world.sent)).toHaveLength(1);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { name: "a checks fix", run: Struct.omit(stoppedAfterCommit("checks"), ["commit"]) },
  { name: "a CI fix", run: stoppedAfterCommit("ci") },
  { name: "a run with its commit", run: stoppedAfterCommit("items") },
])("takeBack is refused for $name", ({ run }) =>
  Effect.gen(function* () {
    const world = yield* makeWorld(run);
    yield* world.putShell(shellOf());
    const error = yield* Effect.flip(world.ai.takeBack(run));
    expect(error.message).toContain("no files to hand back");
    expect(error.message).toContain("Use the other button");
    expect(yield* Ref.get(world.saved)).toBe(run);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a taken-back turn keeps running when a saved answer cannot be sent", () =>
  Effect.gen(function* () {
    const initial = aiRun({
      status: "interrupted",
      ai: {
        threadId: THREAD_ID,
        purpose: "items",
        state: "working",
        requests: [questionOf({ answer: { value: "ours", at: NOW } })],
      },
    });
    const world = yield* makeWorld(initial);
    yield* world.putShell(
      shellOf(THREAD_ID, {
        status: "running",
        activeRunId: "turn-1",
        latestUserMessageAt: DateTime.makeUnsafe(BEFORE),
      }),
    );
    yield* Ref.set(world.failSends, true);
    const resumed = yield* world.ai.resume(initial);
    expect(resumed).toMatchObject({ status: "running", ai: { state: "working" } });
    expect(resumed.stop).toBeUndefined();
    expect(resumed.ai?.requests[0]?.answer?.value).toBe("ours");
    yield* world.putShell(shellOf(THREAD_ID, { latestUserMessageAt: DateTime.makeUnsafe(BEFORE) }));
    yield* world.ai.resume(resumed);
    expect((yield* Ref.get(world.sent)).at(-1)?.text).toContain("Answer: ours");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a continued item handoff without a model says how to choose one", () =>
  Effect.gen(function* () {
    const initial = aiRun();
    const world = yield* makeWorld(initial, { noDefaultModel: true });
    const resumed = yield* world.ai.resume(initial);
    expect(resumed.stop?.lines).toEqual([
      "Choose a model for the AI merge thread first. Press Decide the rest yourself, then hand the items over again with a model.",
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("resolved names why the app could not rebuild the lockfile, not its own markers", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ai-resolved-lockfile-" });
    const file = path.join(folder, "pnpm-lock.yaml");
    const marked = "<<<<<<< HEAD\na\n=======\nb\n>>>>>>> upstream\n";
    const initial = workingRun({
      worktreePath: folder,
      items: [itemOf("pnpm-lock.yaml", { kind: "generated", canRebuild: true, assigned: "ai" })],
    });
    const world = yield* makeWorld(initial);
    yield* fs.writeFileString(file, "AI's lockfile\n");
    // The app puts the conflicted file back when its own rebuild fails.
    yield* Ref.set(world.settleBehavior, (run) =>
      Effect.gen(function* () {
        yield* fs.writeFileString(file, marked).pipe(Effect.orDie);
        const at = DateTime.formatIso(yield* DateTime.now);
        const text = activityText.notRebuilt("pnpm-lock.yaml", "the seam registry is not valid");
        return { ...run, activity: [...run.activity, { at, by: "app" as const, text }] };
      }),
    );
    const error = yield* Effect.flip(world.ai.agent.resolved(initial, "pnpm-lock.yaml"));
    expect(error.message).toContain(
      "The app could not rebuild pnpm-lock.yaml. The error, as data: `the seam registry is not valid`.",
    );
    expect(error.message).toContain("do not edit it");
    expect(error.message).not.toContain("conflict markers");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("resolved accepts a file removed with git rm", () =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ai-resolved-rm-" });
    const git = Effect.fnUntraced(function* (args: ReadonlyArray<string>) {
      const result = yield* driver.execute({
        operation: "ai.test.resolved",
        cwd: folder,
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
    yield* git(["init", "--quiet", "--initial-branch=main", "--template="]);
    yield* git(["config", "user.name", "Test"]);
    yield* git(["config", "user.email", "test@example.invalid"]);
    yield* fs.writeFileString(path.join(folder, "deleted.txt"), "delete me\n");
    yield* git(["add", "deleted.txt"]);
    yield* git(["commit", "--quiet", "-m", "base"]);
    yield* git(["rm", "deleted.txt"]);
    const initial = workingRun({
      worktreePath: folder,
      items: [itemOf("deleted.txt", { kind: "upstream-deleted", assigned: "ai" })],
    });
    const world = yield* makeWorld(initial, { driver });
    yield* Ref.set(world.settleBehavior, (_run) =>
      Ref.updateAndGet(world.saved, (current) => ({
        ...current,
        items: current.items.map((item: Item) =>
          item.path === "deleted.txt"
            ? {
                ...item,
                decision: { by: "ai" as const, choice: "upstream" as const, result: null, at: NOW },
              }
            : item,
        ),
      })),
    );
    const settled = yield* world.ai.agent.resolved(initial, "deleted.txt");
    expect(settled.items[0]?.decision).toMatchObject({ by: "ai", result: null });
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(realGitLayer, NodeServices.layer))),
);
