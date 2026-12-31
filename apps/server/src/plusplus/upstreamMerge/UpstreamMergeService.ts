import type { ProjectId } from "@t3tools/contracts";
import {
  type Access,
  type AiInput,
  type AnswerRequestInput,
  type DecideInput,
  type DecideManyInput,
  type FixBlockerInput,
  type ItemContent,
  type ItemInput,
  MergeFailure,
  type Pins,
  type ProjectInput,
  type Release,
  type Request,
  type Run,
  type RunId,
  type RunInput,
  type SaveFixInput,
  type SetOfferInput,
  type ShaInput,
  type StartInput,
  type Stop,
  type StopOutput,
  type SubscriptionEvent,
  Tag,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import { activityText } from "@t3tools/plusplus/upstreamMergeActivity";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { ProjectService } from "../facade.ts";
import { GitVcsDriver } from "../facade.server.ts";
import { UpstreamMergeAccessState } from "../UpstreamMergeAccess.ts";
import { isMergeTurnActive } from "./aiWatch.ts";
import { trimActivity } from "./applyDecisions.ts";
import { readBaseSha } from "./facts.ts";
import * as KeptWork from "./keptWork.ts";
import { MergeConfig } from "./mergeConfig.ts";
import {
  type AgentItem,
  type AgentRequest,
  type AgentStatus,
  AiModule,
  ChecksModule,
  CleanupModule,
  DecisionsModule,
  FactsModule,
  FolderModule,
  type MergeProject,
  type Outcome,
  ReleaseModule,
  type ReleaseProject,
  RulesModule,
  RunStore,
  ShipModule,
} from "./modules.ts";
import {
  acceptCommand,
  applyOutcome,
  applyRestart,
  checkAccess,
  checkProjectCommand,
  checkRunCommand,
  createRun,
  type ProjectCommand,
  type RunCommand,
} from "./runMachine.ts";
import { MergeState } from "./runStore.ts";
import { agentStatus } from "./view.ts";

/** A thread call the handler passes in, because only the handler has the thread services. */
export type ThreadCall<R> = (run: Run) => Effect.Effect<Run, MergeFailure, R>;

/** `stop` runs before the removal starts and prevents it by failing; `archive` runs once it is done. */
export interface RemovalThreads<R> {
  readonly stop: ThreadCall<R>;
  readonly archive: ThreadCall<R>;
}

/** What `continueRun` may call: `resume` for thread work, the others to retry a failed removal. */
type ContinueThreads<R> = RemovalThreads<R> & { readonly resume: ThreadCall<R> };

type RunCommandMethod<Input> = (input: Input) => Effect.Effect<Run, MergeFailure>;
type ThreadCommandMethod<Input> = <R>(
  input: Input,
  thread: ThreadCall<R>,
) => Effect.Effect<Run, MergeFailure, R>;
type RemovalMethod<Input> = <R>(
  input: Input,
  threads: RemovalThreads<R>,
) => Effect.Effect<Run, MergeFailure, R>;

/**
 * Commands, ticks and thread calls of one run never overlap. An accepted command, its thread call
 * included, runs to its end when the caller disconnects. While `MergeConfig.error` is set every
 * command fails with `operation_failed` and that text, no timer runs, and `subscribe` still works.
 */
export class UpstreamMergeService extends Context.Service<
  UpstreamMergeService,
  {
    readonly subscribe: (input: ProjectInput) => Stream.Stream<SubscriptionEvent, MergeFailure>;

    readonly checkRelease: (input: ProjectInput) => Effect.Effect<Release, MergeFailure>;
    readonly setOffer: (input: SetOfferInput) => Effect.Effect<Release, MergeFailure>;
    readonly fixBlocker: (input: FixBlockerInput) => Effect.Effect<Release, MergeFailure>;
    readonly cancelFix: (input: ProjectInput) => Effect.Effect<Release, MergeFailure>;

    /** Closes a `done` or `discarded` run first, in the order of `close`. Returns the new run. */
    readonly start: RemovalMethod<StartInput>;
    readonly itemContent: (input: ItemInput) => Effect.Effect<ItemContent, MergeFailure>;
    readonly decide: RunCommandMethod<DecideInput>;
    readonly decideMany: RunCommandMethod<DecideManyInput>;
    readonly finishItem: RunCommandMethod<ItemInput>;

    readonly handToAi: ThreadCommandMethod<AiInput>;
    /** `answer` gets the request with its checked answer, which is not saved yet. */
    readonly answerRequest: <R>(
      input: AnswerRequestInput,
      answer: (run: Run, request: Request) => Effect.Effect<Run, MergeFailure, R>,
    ) => Effect.Effect<Run, MergeFailure, R>;
    readonly takeBack: ThreadCommandMethod<RunInput>;
    readonly askAiToFix: ThreadCommandMethod<AiInput>;

    readonly continueToChecks: RunCommandMethod<RunInput>;
    readonly runChecks: RunCommandMethod<RunInput>;
    readonly saveFix: RunCommandMethod<SaveFixInput>;
    readonly commit: RunCommandMethod<RunInput>;
    readonly continueToShip: RunCommandMethod<RunInput>;
    readonly push: RunCommandMethod<ShaInput>;
    readonly openPullRequest: RunCommandMethod<RunInput>;
    readonly mergeIntoMain: RunCommandMethod<ShaInput>;

    readonly cancel: RunCommandMethod<RunInput>;
    /**
     * Calls `resume` only when the work to continue is the thread's: step `ai`, or an AI fix. A
     * failed removal calls `stop` before it is retried, and `archive` once a retried close is done.
     */
    readonly continueRun: <R>(
      input: RunInput,
      threads: ContinueThreads<R>,
    ) => Effect.Effect<Run, MergeFailure, R>;
    /** `stop` runs before the folder is rebuilt. */
    readonly rebuild: ThreadCommandMethod<RunInput>;
    /** `stop` runs before the removal, whose progress arrives through `subscribe`. */
    readonly discard: ThreadCommandMethod<RunInput>;
    readonly close: RemovalMethod<RunInput>;
    readonly markSeen: RunCommandMethod<RunInput>;
    readonly stopOutput: (input: RunInput) => Effect.Effect<StopOutput, MergeFailure>;

    /** What agents reach. It has no discard, commit, push, pull request or merge. */
    readonly agent: {
      /** Fails with `run_active` while the project has any run, also a finished one. */
      readonly start: (input: StartInput) => Effect.Effect<AgentStatus, MergeFailure>;
      readonly current: (projectId: ProjectId) => Effect.Effect<AgentStatus | null, MergeFailure>;
      readonly status: (input: RunInput) => Effect.Effect<AgentStatus, MergeFailure>;
      readonly item: (input: ItemInput) => Effect.Effect<AgentItem, MergeFailure>;
      readonly resolved: (input: ItemInput) => Effect.Effect<AgentStatus, MergeFailure>;
      readonly ask: (input: RunInput & AgentRequest) => Effect.Effect<AgentStatus, MergeFailure>;
    };
  }
>()("t3/plusplus/upstreamMerge/UpstreamMergeService") {}

/** The thread calls of a merge that waits for the user after a restart. */
export interface PausedTurn<R> {
  readonly isActive: (run: Run) => Effect.Effect<boolean, MergeFailure, R>;
  readonly stop: ThreadCall<R>;
}

/** Apart from `UpstreamMergeService`, because no client or agent may call it. */
export class PausedMerges extends Context.Service<
  PausedMerges,
  {
    /**
     * Stops every turn in the thread of a merge that a restart interrupted, however late it starts.
     * It does so too for a merge that was being removed, and retries that removal once no turn runs.
     * Ends when none of these merges waits any more.
     */
    readonly keepPaused: <R>(turn: PausedTurn<R>) => Effect.Effect<void, never, R>;
  }
>()("t3/plusplus/upstreamMerge/UpstreamMergeService/PausedMerges") {}

const WATCH_INTERVAL = Duration.seconds(10);
/** Counted in watch intervals: 30 seconds while CI runs, else 60. */
const CI_REFRESH_TICKS = 3;
const REFRESH_TICKS = 6;
const RELEASE_CHECK_INTERVAL = Duration.toMillis(Duration.hours(6));
/** `AiModule.stop` waits up to 60 seconds for a turn to end. */
const THREAD_CALL_TIMEOUT = Duration.minutes(2);
/** An hour of attempts. */
const SAVE_RETRY = { schedule: Schedule.spaced(Duration.seconds(10)), times: 360 };
/** Registers a fiber before it runs. Otherwise a cancel in between would find no fiber. */
const REGISTERED_FIRST = { startImmediately: false } as const;
const UNEXPECTED_FAILURE = "The merge failed unexpectedly. See the server logs.";

const failure = (code: MergeFailure["code"], message: string) =>
  new MergeFailure({ code, message });

const refuse = (refusal: MergeFailure | null) =>
  refusal === null ? Effect.void : Effect.fail(refusal);

const currentTime = Effect.map(DateTime.now, DateTime.formatIso);

const withoutDefects = <A, R>(call: Effect.Effect<A, MergeFailure, R>) =>
  call.pipe(
    Effect.catchDefect((defect) =>
      Effect.logError("Upstream merge call failed unexpectedly", defect).pipe(
        Effect.andThen(Effect.fail(failure("operation_failed", UNEXPECTED_FAILURE))),
      ),
    ),
  );

/** Thread calls hold the run's lock, so a hanging one would block every way out of the run. */
const callThread = <R>(call: Effect.Effect<Run, MergeFailure, R>) =>
  withoutDefects(call).pipe(
    Effect.timeoutOrElse({
      duration: THREAD_CALL_TIMEOUT,
      orElse: () => Effect.fail(failure("operation_failed", "The AI thread did not respond.")),
    }),
  );

const stopAt = (run: Run, code: Stop["code"], message: string): Outcome => ({
  stopped: { step: run.step, code, lines: [message], action: "retry", hasOutput: false },
});

const isRefreshed = (run: Run) =>
  run.status !== "removing" && run.status !== "discarded" && run.status !== "closed";
const isActive = (run: Run) => isRefreshed(run) && run.status !== "done";
const needsQuietThread = (run: Run) =>
  run.ai !== undefined && (run.status === "interrupted" || run.status === "removing");
const isAiStopped = (text: string) => text === activityText.aiStopped();
const isAiNotStopped = (text: string) => text.startsWith(activityText.aiNotStopped(""));
const isAboutResumedTurn = (text: string) => isAiStopped(text) || isAiNotStopped(text);
const isInCi = (run: Run) => run.ship?.stage === "ci";
const isWatched = (run: Run) =>
  (run.status === "running" || run.status === "waiting") &&
  (run.ai?.state === "working" || run.ai?.state === "waiting");

/** True once per fix: a watched run is never `finished` before the watch. */
const hasFinishedFix = (run: Run) => {
  const stillFailed = run.checks.state === "failed" || run.ship?.stage === "ci-failed";
  return run.ai?.state === "finished" && run.ai.purpose !== "items" && stillFailed;
};

const isReopenedForUser = (run: Run, path: string) =>
  run.ai?.requests.some(
    (request) =>
      request.kind === "reopen" && request.path === path && request.answer?.value === "me",
  ) === true;

const withQuietAi = (run: Run): Run =>
  run.ai?.state === "working" ? { ...run, ai: { ...run.ai, state: "stopped" } } : run;

/**
 * Back to where `before` stood, without a claim that AI works. Items and the thread id stay as the
 * failed call left them: the folder already holds the items, and a retry reuses the thread.
 */
const withoutAiStart = (before: Run, current: Run): Run => {
  const { stop: _stop, ...rest } = withQuietAi(current);
  return {
    ...rest,
    step: before.step,
    status: before.status,
    stepStartedAt: before.stepStartedAt,
    ...(before.stop !== undefined && { stop: before.stop }),
  };
};

/**
 * What a job changed since it read `base`, put on `current`. A check or repair takes minutes, and
 * the offer may change meanwhile. `attention` belongs to a tag, so a click on one release must not
 * reach another.
 */
const mergeRelease = (base: Release, returned: Release, current: Release): Release => {
  const before: Readonly<Record<string, unknown>> = base;
  const after: Readonly<Record<string, unknown>> = returned;
  const fields = [...new Set([...Object.keys(base), ...Object.keys(returned)])];
  const changed = fields
    .filter((field) => !Equal.equals(before[field], after[field]))
    .map((field) => [field, after[field]]);
  const merged = Object.entries({ ...current, ...Object.fromEntries(changed) });
  const release = Object.fromEntries(merged.filter(([, value]) => value !== undefined)) as Release;
  if (release.tag !== undefined && release.skipped.includes(release.tag)) {
    return { ...release, attention: "quiet" };
  }
  if (returned.tag !== base.tag) return { ...release, attention: returned.attention };
  if (current.tag !== base.tag) return { ...release, attention: current.attention };
  return release;
};

const isReleaseTag = Schema.is(Tag);

/** `fiber` is null when the command left no work to wait for. */
interface Launched {
  readonly run: Run;
  readonly fiber: Fiber.Fiber<Run> | null;
}

// The orchestration runtime is built on top of this service, so requiring a thread service here is a
// cycle. Handlers that need both take the thread services from their own context.
const make = Effect.gen(function* () {
  const config = yield* MergeConfig;
  const accessState = yield* UpstreamMergeAccessState;
  const projects = yield* ProjectService.ProjectService;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const store = yield* RunStore;
  const state = yield* MergeState;
  const release = yield* ReleaseModule;
  const folder = yield* FolderModule;
  const rules = yield* RulesModule;
  const decisions = yield* DecisionsModule;
  const checks = yield* ChecksModule;
  const ai = yield* AiModule;
  const facts = yield* FactsModule;
  const ship = yield* ShipModule;
  const cleanup = yield* CleanupModule;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const scope = yield* Effect.scope;

  const runLocks = yield* KeyedLock.make<RunId>();
  const startLocks = yield* KeyedLock.make<ProjectId>();
  const steps = yield* FiberMap.make<RunId, Run>();
  const installs = yield* FiberMap.make<RunId, Run>();
  const releaseJobs = yield* FiberMap.make<"check" | "fix", Release, MergeFailure>();
  const releaseJobLock = yield* Semaphore.make(1);
  /** What clients see while a release job runs. It is never saved. */
  const shownRelease = yield* Ref.make<Release | null>(null);
  const sharedAccess = yield* Ref.make<Access | null>(null);
  const releaseCheckedAt = yield* Ref.make<number | null>(null);
  const subscribers = new Set<MergeProject>();
  const backgroundJobs = new Set<string>();
  const reportedModules = new Set<string>();

  const requireEnabled =
    config.error === null ? Effect.void : Effect.fail(failure("operation_failed", config.error));

  const requireAllowed = Effect.fn("UpstreamMergeService.requireAllowed")(function* (
    command: ProjectCommand | RunCommand,
  ) {
    yield* requireEnabled;
    yield* refuse(checkAccess(command, yield* accessState.access));
  });

  /** Runs to its end in the service's scope when the caller disconnects. */
  const detached = <A, R>(effect: Effect.Effect<A, MergeFailure, R>) =>
    Effect.uninterruptibleMask((restore) =>
      withoutDefects(effect).pipe(
        Effect.forkIn(scope, { startImmediately: true }),
        Effect.flatMap((fiber) => restore(Fiber.join(fiber))),
      ),
    );

  const reportOnce = (module: string, error: MergeFailure) =>
    Effect.suspend(() => {
      if (reportedModules.has(module)) return Effect.void;
      reportedModules.add(module);
      return Effect.logWarning(`Upstream merge: ${module} failed`, error);
    });

  /** A call nobody asked for. Its failure is logged once per module and changes nothing. */
  const selfMade = <A, R>(module: string, call: Effect.Effect<A, MergeFailure, R>) =>
    withoutDefects(call).pipe(
      Effect.asSome,
      Effect.catch((error) => reportOnce(module, error).pipe(Effect.as(Option.none<A>()))),
    );

  /** Skipped while the same job still waits or runs, so slow calls never pile up. */
  const background = (key: string, job: Effect.Effect<unknown, MergeFailure>) =>
    Effect.suspend(() => {
      if (backgroundJobs.has(key)) return Effect.void;
      backgroundJobs.add(key);
      return job.pipe(
        Effect.catchCause((cause) => Effect.logError(`Upstream merge: ${key} failed`, cause)),
        Effect.ensuring(Effect.sync(() => backgroundJobs.delete(key))),
        Effect.forkIn(scope, { startImmediately: true }),
        Effect.asVoid,
      );
    });

  const resolveProject = Effect.fn("UpstreamMergeService.resolveProject")(function* (
    projectId: ProjectId,
  ) {
    const project = yield* projects
      .getById(projectId)
      .pipe(Effect.mapError(() => failure("operation_failed", "Could not read the project.")));
    if (Option.isNone(project)) {
      return yield* failure("project_not_found", "No project has that id.");
    }
    return {
      projectId,
      forkCheckoutPath: path.resolve(project.value.workspaceRoot),
    } satisfies MergeProject;
  });

  // Release

  const currentRelease = Effect.gen(function* () {
    return (yield* Ref.get(shownRelease)) ?? (yield* state.release);
  });

  const guardProjectCommand = Effect.fn("UpstreamMergeService.guardProjectCommand")(function* (
    command: ProjectCommand,
  ) {
    const run = yield* store.current(command.input.projectId);
    yield* refuse(checkProjectCommand(command, { release: yield* currentRelease, run }));
    return run;
  });

  const saveRelease = (base: Release, returned: Release) =>
    state.changeRelease((current) => mergeRelease(base, returned, current));

  /** Keeps the fresh file list, or the user would confirm the old number again and again. */
  const saveListedFiles = Effect.fn("UpstreamMergeService.saveListedFiles")(function* (
    base: Release,
  ) {
    const shown = yield* Ref.get(shownRelease);
    if (shown?.blocker === undefined) return;
    yield* saveRelease(base, { ...shown, blocker: { ...shown.blocker, fix: "idle" } });
  });

  /** Shows its progress, and takes that back when it ends without a saved result. */
  const releaseJob = Effect.fn("UpstreamMergeService.releaseJob")(function* (
    project: MergeProject,
    call: (project: ReleaseProject) => Effect.Effect<Release, MergeFailure>,
  ) {
    const base = yield* state.release;
    const show = (shown: Release) =>
      Ref.set(shownRelease, shown).pipe(Effect.andThen(state.showRelease(shown)));
    const withdraw = Effect.flatMap(state.release, state.showRelease);
    return yield* withoutDefects(call({ ...project, release: base, show })).pipe(
      Effect.tapError((error) =>
        error.code === "has_files" ? saveListedFiles(base) : Effect.void,
      ),
      Effect.flatMap((returned) => saveRelease(base, returned)),
      Effect.onExit((exit) =>
        Ref.set(shownRelease, null).pipe(
          Effect.andThen(Exit.isSuccess(exit) ? Effect.void : withdraw),
        ),
      ),
    );
  });

  /** For calls that may overlap a job, whose shown state they must not end. */
  const changeOffer = Effect.fn("UpstreamMergeService.changeOffer")(function* (
    project: MergeProject,
    call: (project: ReleaseProject) => Effect.Effect<Release, MergeFailure>,
  ) {
    const base = yield* state.release;
    const returned = yield* call({ ...project, release: base, show: state.showRelease });
    const saved = yield* saveRelease(base, returned);
    const shown = yield* Ref.get(shownRelease);
    if (shown === null) return saved;
    const updated = mergeRelease(base, returned, shown);
    yield* Ref.set(shownRelease, updated);
    yield* state.showRelease(updated);
    return updated;
  });

  /** Joins the check that already runs, also one another client or a timer started. */
  const runReleaseCheck = Effect.fn("UpstreamMergeService.runReleaseCheck")(function* (
    project: MergeProject,
  ) {
    const running = yield* FiberMap.get(releaseJobs, "check");
    if (Option.isSome(running)) return yield* Fiber.join(running.value);
    const fiber = yield* FiberMap.run(
      releaseJobs,
      "check",
      releaseJobLock.withPermit(releaseJob(project, release.check)),
      REGISTERED_FIRST,
    );
    return yield* Fiber.join(fiber);
  });

  const checkReleaseUnasked = Effect.fn("UpstreamMergeService.checkReleaseUnasked")(function* (
    project: MergeProject,
  ) {
    if ((yield* accessState.access) !== "allowed") return;
    yield* Ref.set(releaseCheckedAt, yield* Clock.currentTimeMillis);
    yield* selfMade("release", runReleaseCheck(project));
  });

  const checkReleaseWhenDue = Effect.fn("UpstreamMergeService.checkReleaseWhenDue")(function* (
    project: MergeProject,
  ) {
    const checkedAt = yield* Ref.get(releaseCheckedAt);
    const now = yield* Clock.currentTimeMillis;
    if (checkedAt !== null && now - checkedAt < RELEASE_CHECK_INTERVAL) return;
    yield* checkReleaseUnasked(project);
  });

  const checkRelease = Effect.fn("UpstreamMergeService.checkRelease")(function* (
    input: ProjectInput,
  ) {
    yield* requireAllowed({ name: "checkRelease", input });
    return yield* runReleaseCheck(yield* resolveProject(input.projectId));
  }, detached);

  const setOffer = Effect.fn("UpstreamMergeService.setOffer")(function* (input: SetOfferInput) {
    const command = { name: "setOffer", input } as const;
    yield* requireAllowed(command);
    const project = yield* resolveProject(input.projectId);
    yield* guardProjectCommand(command);
    return yield* changeOffer(project, (offered) => release.setOffer(offered, input.tag, input.to));
  }, detached);

  const repairBlocker = (project: MergeProject, input: FixBlockerInput) =>
    guardProjectCommand({ name: "fixBlocker", input }).pipe(
      Effect.andThen(
        releaseJob(project, (blocked) => {
          const fix = release.fixBlocker(
            blocked,
            input.kind,
            input.confirmFiles === undefined || input.confirmed === undefined
              ? undefined
              : { fileCount: input.confirmFiles, ...input.confirmed },
          );
          if (blocked.release.blocker === undefined) return fix;
          const { error: _error, ...blocker } = blocked.release.blocker;
          return blocked
            .show({ ...blocked.release, blocker: { ...blocker, fix: "running" } })
            .pipe(Effect.andThen(fix));
        }),
      ),
    );

  const fixBlocker = Effect.fn("UpstreamMergeService.fixBlocker")(function* (
    input: FixBlockerInput,
  ) {
    const command = { name: "fixBlocker", input } as const;
    yield* requireAllowed(command);
    const project = yield* resolveProject(input.projectId);
    yield* guardProjectCommand(command);
    if (yield* FiberMap.has(releaseJobs, "fix")) {
      return yield* failure("invalid_state", "A repair is already running.");
    }
    const fiber = yield* FiberMap.run(
      releaseJobs,
      "fix",
      releaseJobLock.withPermit(repairBlocker(project, input)),
      REGISTERED_FIRST,
    );
    const exit = yield* Fiber.await(fiber);
    const cancelled = Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause);
    return cancelled ? yield* state.release : yield* exit;
  }, detached);

  const cancelFix = Effect.fn("UpstreamMergeService.cancelFix")(function* (input: ProjectInput) {
    const command = { name: "cancelFix", input } as const;
    yield* requireAllowed(command);
    const project = yield* resolveProject(input.projectId);
    yield* guardProjectCommand(command);
    const fix = yield* FiberMap.get(releaseJobs, "fix");
    if (Option.isSome(fix)) yield* Fiber.interrupt(fix.value);
    return yield* changeOffer(project, release.cancelFix);
  }, detached);

  // Steps

  const save = Effect.fn("UpstreamMergeService.save")(function* (command: RunCommand, run: Run) {
    const now = yield* currentTime;
    return yield* store.change(run.runId, { step: [run.step], status: [run.status] }, (current) =>
      acceptCommand(command, current, now),
    );
  });

  /**
   * Saves the end of a step. It keeps trying while the disk refuses, because a run left `running`
   * with no work behind it would never move again. `cancel` interrupts it.
   */
  const settle = Effect.fn("UpstreamMergeService.settle")(function* (run: Run, outcome: Outcome) {
    const now = yield* currentTime;
    return yield* store
      .change(run.runId, { status: ["running", "removing"] }, (current) =>
        applyOutcome(current, outcome, now),
      )
      .pipe(
        // An interrupt between the file and the store's own copy would leave the two different.
        Effect.uninterruptible,
        Effect.retry({ ...SAVE_RETRY, while: (error) => error.code === "save_failed" }),
        Effect.catch((error) =>
          Effect.logWarning("Upstream merge step could not save its result", error).pipe(
            Effect.as(run),
          ),
        ),
      );
  });

  const outcomeOf = (run: Run, call: Effect.Effect<Outcome, MergeFailure>) =>
    withoutDefects(call).pipe(
      Effect.catch((error) => Effect.succeed(stopAt(run, "tool", error.message))),
    );

  /** Saves the state and starts the work as one, so neither exists without the other. */
  const launch = Effect.fn("UpstreamMergeService.launch")(function* (
    saved: Effect.Effect<Run, MergeFailure>,
    work: (run: Run) => Effect.Effect<Run>,
  ): Effect.fn.Return<Launched, MergeFailure> {
    const run = yield* saved;
    const guarded = work(run).pipe(
      Effect.catchDefect((defect) =>
        Effect.logError("Upstream merge step failed unexpectedly", defect).pipe(
          Effect.andThen(settle(run, stopAt(run, "tool", UNEXPECTED_FAILURE))),
        ),
      ),
    );
    return { run, fiber: yield* FiberMap.run(steps, run.runId, guarded, REGISTERED_FIRST) };
  }, Effect.uninterruptible);

  const install = (run: Run) => selfMade("install", checks.install(run)).pipe(Effect.as(run));

  /** The install runs while the user decides. */
  const settleRules = Effect.fn("UpstreamMergeService.settleRules")(function* (
    run: Run,
    outcome: Outcome,
  ) {
    const settled = yield* settle(run, outcome);
    if (settled.step === "decide" && settled.status === "waiting") {
      yield* FiberMap.run(installs, settled.runId, install(settled), REGISTERED_FIRST);
    }
    return settled;
  });

  const runRules = Effect.fn("UpstreamMergeService.runRules")(function* (run: Run) {
    yield* state.clearOutput(run.runId, "rules");
    return yield* settleRules(run, yield* outcomeOf(run, rules.run(run)));
  });

  const runCommit = Effect.fn("UpstreamMergeService.runCommit")(function* (run: Run) {
    yield* state.clearOutput(run.runId, "commit");
    const outcome = yield* outcomeOf(run, checks.commit(run));
    const settled = yield* settle(run, outcome);
    if (!("stopped" in outcome)) yield* refreshAfterCommit(run.runId);
    return settled;
  });

  const callChecks = Effect.fn("UpstreamMergeService.callChecks")(function* (
    run: Run,
    fixedBy: "you" | "ai" | undefined,
  ) {
    const running = yield* FiberMap.get(installs, run.runId);
    if (Option.isSome(running)) yield* Fiber.await(running.value);
    // An install from before a restart may still write to the folder.
    yield* state.endChildren(run.runId);
    return yield* checks.run(run, fixedBy);
  });

  const runChecksBy = (fixedBy?: "you" | "ai") =>
    Effect.fn("UpstreamMergeService.runChecks")(function* (run: Run) {
      yield* state.clearOutput(run.runId, "checks");
      const outcome = yield* outcomeOf(run, callChecks(run, fixedBy));
      if ("stopped" in outcome) return yield* settle(run, outcome);
      const current = yield* store.get(run.runId).pipe(Effect.orElseSucceed(() => run));
      const passed = (outcome.patch?.checks ?? current.checks).state === "passed";
      if (!passed || current.commit === undefined) return yield* settle(run, outcome);
      // The fix has to end up in the merge commit that already exists.
      return yield* runCommit(
        yield* settle(run, { ...outcome, next: "commit", status: "running" }),
      );
    });

  const settleRemoval = Effect.fn("UpstreamMergeService.settleRemoval")(function* (
    run: Run,
    outcome: Outcome,
  ) {
    if (run.removal?.reason === "rebuild") return yield* settleRules(run, outcome);
    const settled = yield* settle(run, outcome);
    if (settled.status === "closed") yield* checkReleaseAfterClose(settled);
    return settled;
  });

  /** A rebuild removes the old folder itself, repeats the rules and puts the choices back. */
  const callRemoval = Effect.fn("UpstreamMergeService.callRemoval")(function* (run: Run) {
    if (run.removal === undefined) {
      return yield* failure("invalid_state", "This merge is not being removed.");
    }
    const { reason } = run.removal;
    if (reason !== "rebuild") return yield* cleanup.remove(run, reason);
    yield* state.clearOutput(run.runId, "rules");
    return yield* rules.rebuild(run);
  });

  const remove = Effect.fn("UpstreamMergeService.remove")(function* (run: Run) {
    return yield* settleRemoval(run, yield* outcomeOf(run, callRemoval(run)));
  });

  const checkReleaseAfterClose = ({ projectId, forkCheckoutPath }: Run) =>
    background("release check", checkReleaseUnasked({ projectId, forkCheckoutPath }));

  // Run commands

  const guardRunCommand = Effect.fn("UpstreamMergeService.guardRunCommand")(function* (
    command: RunCommand,
  ) {
    const run = yield* store.get(command.input.runId);
    yield* refuse(checkRunCommand(command, run));
    return run;
  });

  const runCommand = <R>(
    command: RunCommand,
    act: (run: Run) => Effect.Effect<Run, MergeFailure, R>,
  ) =>
    detached(
      requireAllowed(command).pipe(
        Effect.andThen(
          runLocks.withLock(command.input.runId, Effect.flatMap(guardRunCommand(command), act)),
        ),
      ),
    );

  const launchRun = (
    saved: Effect.Effect<Run, MergeFailure>,
    work: (run: Run) => Effect.Effect<Run>,
  ) => Effect.map(launch(saved, work), ({ run }) => run);

  /** Before everything that touches an existing folder. Its Stop is saved and ends the command. */
  const validateFolder = Effect.fn("UpstreamMergeService.validateFolder")(function* (run: Run) {
    const stop = yield* folder.validate(run);
    if (stop === null) return;
    const now = yield* currentTime;
    yield* store.change(run.runId, { status: [run.status] }, (current) =>
      applyOutcome(current, { stopped: stop }, now),
    );
    return yield* failure(
      "operation_failed",
      stop.lines.join("\n") || "The merge folder cannot be used.",
    );
  });

  const interruptWork = Effect.fn("UpstreamMergeService.interruptWork")(function* (runId: RunId) {
    for (const fibers of [steps, installs]) {
      const fiber = yield* FiberMap.get(fibers, runId);
      if (Option.isSome(fiber)) yield* Fiber.interrupt(fiber.value);
    }
  });

  /**
   * Nothing of the run writes to its folder after this. When a child cannot be ended, a run whose
   * work was interrupted becomes `stopped`, since nothing would move it on.
   */
  const quiesce = Effect.fn("UpstreamMergeService.quiesce")(function* (run: Run) {
    yield* interruptWork(run.runId);
    const current = yield* store.get(run.runId);
    yield* withoutDefects(state.endChildren(run.runId)).pipe(
      Effect.tapError((error) =>
        current.status === "running"
          ? settle(current, stopAt(current, "folder", error.message))
          : Effect.void,
      ),
    );
    return current;
  });

  const startThreadWork = <R>(before: Run, call: Effect.Effect<Run, MergeFailure, R>) =>
    callThread(call).pipe(
      Effect.tapError(() =>
        store
          .change(before.runId, {}, (current) => withoutAiStart(before, current))
          .pipe(
            Effect.catch((error) =>
              Effect.logError("Upstream merge could not record a failed AI start", error),
            ),
          ),
      ),
    );

  /**
   * An answer that was saved but not delivered stops the AI work, so that "continue" sends it.
   * A turn that was already running goes on, and the watch follows it.
   */
  const settleFailedAnswer = Effect.fn("UpstreamMergeService.settleFailedAnswer")(function* (
    before: Run,
    requestId: string,
    error: MergeFailure,
  ) {
    if (before.ai?.state === "working") return;
    const now = yield* currentTime;
    yield* store
      .change(before.runId, {}, (current) => {
        const request = current.ai?.requests.find(({ id }) => id === requestId);
        if (request?.answer === undefined) return withoutAiStart(before, current);
        return applyOutcome(withQuietAi(current), stopAt(current, "ai", error.message), now);
      })
      .pipe(
        Effect.catch((saveError) =>
          Effect.logError("Upstream merge could not record a failed answer", saveError),
        ),
      );
  });

  const decide = Effect.fnUntraced(function* (run: Run, input: DecideInput) {
    const locks =
      run.step === "ai" && "choice" in input.decision && !isReopenedForUser(run, input.path);
    if (!locks) return yield* decisions.decide(run, input);
    yield* validateFolder(run);
    return yield* decisions.lock(yield* decisions.decide(run, input), [input.path]);
  });

  const cancel = Effect.fnUntraced(function* (run: Run, input: RunInput) {
    // Only a handler can stop a thread, which would go on writing behind a stopped run.
    if (run.ai?.state === "working" && run.checks.state !== "running") {
      return yield* failure("invalid_state", "AI is working on this. Stop it in its thread.");
    }
    yield* interruptWork(run.runId);
    const command = { name: "cancel", input } as const;
    // The step may have ended before the interrupt reached it.
    const current = yield* guardRunCommand(command);
    const ended = yield* Effect.exit(withoutDefects(state.endChildren(run.runId)));
    const cancelled = yield* save(command, current);
    yield* ended;
    return cancelled;
  });

  /** A continued `rules` step may have been interrupted before it made the folder. */
  const hasFolder = (run: Run) =>
    run.step === "rules"
      ? fileSystem.exists(run.worktreePath).pipe(Effect.orElseSucceed(() => true))
      : Effect.succeed(true);

  const stepWork = (run: Run) => {
    if (run.step === "rules") return runRules;
    return run.step === "commit" ? runCommit : runChecksBy();
  };

  const continueLocked = Effect.fn("UpstreamMergeService.continueLocked")(function* <R>(
    input: RunInput,
    threads: ContinueThreads<R>,
  ): Effect.fn.Return<Launched, MergeFailure, R> {
    const command = { name: "continueRun", input } as const;
    const run = yield* guardRunCommand(command);
    if (run.status === "removing") {
      const stopped = yield* quiesce(yield* callThread(threads.stop(run)));
      return yield* launch(save(command, stopped), remove);
    }
    const current = yield* quiesce(run);
    const accepted = acceptCommand(command, current, yield* currentTime);
    if (accepted.status !== "running" && accepted !== current) {
      const saved = yield* save(command, current);
      yield* refreshRun(saved.runId);
      return { run: saved, fiber: null };
    }
    if (yield* hasFolder(current)) yield* validateFolder(current);
    if (accepted !== current) return yield* launch(save(command, current), stepWork(current));
    return { run: yield* startThreadWork(current, threads.resume(current)), fiber: null };
  });

  /** The run is closed whatever happens to the thread, so a failed archive is only logged. */
  const finishClose = Effect.fn("UpstreamMergeService.finishClose")(function* <R>(
    { run, fiber }: Launched,
    archive: ThreadCall<R>,
  ): Effect.fn.Return<Run, MergeFailure, R> {
    const closed = fiber === null ? run : yield* Fiber.join(fiber);
    if (closed.status !== "closed") {
      return yield* failure(
        "operation_failed",
        closed.removal?.error ?? "The merge folder could not be removed.",
      );
    }
    yield* callThread(archive(closed)).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Upstream merge closed, but its thread was not archived", error),
      ),
    );
    return closed;
  });

  const closeLocked = Effect.fn("UpstreamMergeService.closeLocked")(function* <R>(
    input: RunInput,
    stop: ThreadCall<R>,
  ): Effect.fn.Return<Launched, MergeFailure, R> {
    const command = { name: "close", input } as const;
    const stopped = yield* callThread(stop(yield* guardRunCommand(command)));
    const current = yield* quiesce(stopped);
    if (current.status === "done") return yield* launch(save(command, current), remove);
    const closed = yield* save(command, current);
    yield* checkReleaseAfterClose(closed);
    return { run: closed, fiber: null };
  });

  // The lock is free while the removal runs, so the wait for it blocks no other command.
  const closeRun = <R>(input: RunInput, threads: RemovalThreads<R>) =>
    runLocks
      .withLock(input.runId, closeLocked(input, threads.stop))
      .pipe(Effect.flatMap((launched) => finishClose(launched, threads.archive)));

  const continueRun = Effect.fn("UpstreamMergeService.continueRun")(function* <R>(
    input: RunInput,
    threads: ContinueThreads<R>,
  ): Effect.fn.Return<Run, MergeFailure, R> {
    yield* requireAllowed({ name: "continueRun", input });
    const launched = yield* runLocks.withLock(input.runId, continueLocked(input, threads));
    const closes = launched.run.removal?.reason === "close";
    return closes ? yield* finishClose(launched, threads.archive) : launched.run;
  }, detached);

  const requireSettled = (run: Run) =>
    KeptWork.requireSettled(run).pipe(
      Effect.provideService(GitVcsDriver.GitVcsDriver, git),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  /**
   * The offer can be hours old, and GitHub refuses a merge on an old base only at the very end. So
   * nothing starts either while origin cannot say where the base is.
   */
  const requireCurrentBase = Effect.fn("UpstreamMergeService.requireCurrentBase")(function* (
    project: MergeProject,
    checkedSha: string,
  ) {
    const { baseBranch } = config;
    const base = yield* readBaseSha(project, baseBranch).pipe(
      Effect.provideService(GitVcsDriver.GitVcsDriver, git),
    );
    if (!base.known) {
      return yield* failure("operation_failed", `${base.reason}\nNo merge was started.`);
    }
    if (base.value === checkedSha) return;
    yield* background("release check", checkReleaseUnasked(project));
    return yield* failure(
      "stale",
      `origin/${baseBranch} moved since the release was checked. The release is being checked again. Start the merge when that is done.`,
    );
  });

  const readPins = Effect.fn("UpstreamMergeService.readPins")(function* (
    project: MergeProject,
    offered: Release,
  ) {
    if (offered.trial === undefined) {
      return yield* failure("invalid_state", "Check the release again first.");
    }
    const { baseSha, upstreamSha } = offered.trial;
    yield* requireCurrentBase(project, baseSha);
    const result = yield* git
      .execute({
        operation: "UpstreamMergeService.readPins",
        cwd: project.forkCheckoutPath,
        args: ["merge-base", baseSha, upstreamSha],
        allowNonZeroExit: true,
      })
      .pipe(Effect.mapError(() => failure("operation_failed", "Could not run git.")));
    const mergeBaseSha = result.stdout.trim();
    if (result.exitCode !== 0 || mergeBaseSha === "") {
      return yield* failure("blocked", "The release and the base branch share no history here.");
    }
    return { baseSha, upstreamSha, mergeBaseSha } satisfies Pins;
  });

  /**
   * A folder or branch that is there before its run is someone else's. A rebuild or discard of the
   * run would delete it.
   */
  const requireFreeNames = Effect.fn("UpstreamMergeService.requireFreeNames")(function* (run: Run) {
    // `exists` follows links, and a link without a target still holds the name.
    const isLink = fileSystem.readLink(run.worktreePath).pipe(
      Effect.as(true),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(false),
      ),
    );
    const hasFolder = yield* fileSystem.exists(run.worktreePath).pipe(
      Effect.flatMap((found) => (found ? Effect.succeed(true) : isLink)),
      Effect.mapError((error) =>
        failure("operation_failed", `Could not check the merge folder: ${error.message}`),
      ),
    );
    const branch = yield* git
      .execute({
        operation: "UpstreamMergeService.requireFreeNames",
        cwd: run.forkCheckoutPath,
        args: ["show-ref", "--verify", "--quiet", `refs/heads/${run.branch}`],
        allowNonZeroExit: true,
      })
      .pipe(
        Effect.mapError((error) =>
          failure("operation_failed", `Could not check the merge branch: ${error.message}`),
        ),
      );
    // 0 is found and 1 is not found. Anything else says nothing about the branch.
    if (branch.exitCode !== 0 && branch.exitCode !== 1) {
      return yield* failure(
        "operation_failed",
        `Could not check the merge branch: ${branch.stderr.trim()}`,
      );
    }
    if (hasFolder || branch.exitCode === 0) {
      return yield* failure(
        "blocked",
        "A folder or branch of an earlier merge is in the way. Check the release again.",
      );
    }
  });

  const createAfter = Effect.fnUntraced(function* <R>(
    input: StartInput,
    makeRoom: (run: Run) => Effect.Effect<unknown, MergeFailure, R>,
  ): Effect.fn.Return<Run, MergeFailure, R> {
    const command = { name: "start", input } as const;
    yield* requireAllowed(command);
    const project = yield* resolveProject(input.projectId);
    const previous = yield* store.current(project.projectId);
    // One read: a check that ends now must not put another release behind the checked tag.
    const offered = yield* currentRelease;
    const refusal = checkProjectCommand(command, { release: offered, run: previous });
    const isOtherRelease = isReleaseTag(input.tag) && offered.tag !== input.tag;
    if (refusal?.code === "invalid_tag" && isOtherRelease) {
      return yield* failure("stale", "Another release is offered now. Look at it again.");
    }
    yield* refuse(refusal);
    const pins = yield* readPins(project, offered);
    if (previous !== null) yield* makeRoom(previous);
    const runId = yield* random.uuidV4();
    const now = yield* currentTime;
    const run = createRun({ ...project, runId, tag: input.tag, release: offered, pins, now });
    // After `makeRoom`, which removes the folder and branch of the previous run.
    yield* requireFreeNames(run);
    return yield* runLocks.withLock(runId, launchRun(store.create(run), runRules));
  });

  const startIn = <R>(
    input: StartInput,
    makeRoom: (run: Run) => Effect.Effect<unknown, MergeFailure, R>,
  ) => detached(startLocks.withLock(input.projectId, createAfter(input, makeRoom)));

  // Timers

  const refreshFacts = Effect.fn("UpstreamMergeService.refreshFacts")(function* (run: Run) {
    const read = yield* facts.read(run);
    if (Equal.equals(read, run.facts)) return run;
    return yield* store.change(run.runId, {}, (current) => ({ ...current, facts: read }));
  });

  const refreshLocked = Effect.fn("UpstreamMergeService.refreshLocked")(function* (runId: RunId) {
    if ((yield* accessState.access) === "denied") return;
    const run = yield* store.get(runId);
    if (!isRefreshed(run)) return;
    const refreshed = yield* selfMade("facts", refreshFacts(run));
    // The step moves the run on itself, and a refresh may not do that underneath it.
    if (yield* FiberMap.has(steps, runId)) return;
    yield* selfMade("ship", ship.refresh(Option.getOrElse(refreshed, () => run)));
  });

  const refreshRun = (runId: RunId) =>
    background(`refresh of ${runId}`, runLocks.withLock(runId, refreshLocked(runId)));

  /** Under its own key, because a refresh that already runs may have read before the commit. */
  const refreshAfterCommit = (runId: RunId) =>
    background(
      `refresh after the commit of ${runId}`,
      runLocks.withLock(runId, refreshLocked(runId)),
    );

  const rerunChecksAfterAi = (run: Run) => {
    // The same start as a fix the user saved.
    const command = { name: "saveFix", input: { runId: run.runId, files: [] } } as const;
    return validateFolder(run).pipe(
      Effect.andThen(launch(save(command, run), runChecksBy("ai"))),
      Effect.catch((error) =>
        Effect.flatMap(currentTime, (now) =>
          store.change(run.runId, { status: ["running", "waiting"] }, (current) =>
            applyOutcome(current, stopAt(current, "tool", error.message), now),
          ),
        ),
      ),
    );
  };

  const watchLocked = Effect.fn("UpstreamMergeService.watchLocked")(function* (runId: RunId) {
    const run = yield* store.get(runId);
    if (!isWatched(run)) return;
    const watched = yield* selfMade("ai", ai.watch(run));
    if (Option.isNone(watched) || !hasFinishedFix(watched.value)) return;
    yield* rerunChecksAfterAi(watched.value);
  });

  const watchRun = ({ runId }: Run) =>
    background(`watch of ${runId}`, runLocks.withLock(runId, watchLocked(runId)));

  const shareAccess = Effect.gen(function* () {
    const access = yield* accessState.access;
    const shared = yield* Ref.getAndSet(sharedAccess, access);
    if (shared !== null && shared !== access) yield* state.showAccess(access);
    return access;
  });

  const tick = Effect.fn("UpstreamMergeService.tick")(function* (count: number) {
    const runs = yield* state.runs;
    yield* Effect.forEach(runs.filter(isWatched), watchRun, { discard: true });
    const due = runs.filter(isActive).filter((run) => {
      return count % (isInCi(run) ? CI_REFRESH_TICKS : REFRESH_TICKS) === 0;
    });
    yield* Effect.forEach(due, (run) => refreshRun(run.runId), { discard: true });
    const [subscriber] = subscribers;
    if (count % REFRESH_TICKS !== 0 || subscriber === undefined) return;
    yield* background("access check", shareAccess);
    yield* background("release check", checkReleaseWhenDue(subscriber));
  });

  const ticker = Effect.gen(function* () {
    const ticks = yield* Ref.make(0);
    return yield* Effect.sleep(WATCH_INTERVAL).pipe(
      Effect.andThen(Ref.updateAndGet(ticks, (count) => count + 1)),
      Effect.flatMap(tick),
      Effect.catchCause((cause) => Effect.logError("Upstream merge timer failed", cause)),
      Effect.forever,
    );
  });

  const subscribed = Effect.fn("UpstreamMergeService.subscribed")(function* (
    project: MergeProject,
  ) {
    if (config.error !== null) return;
    yield* background("release check", checkReleaseWhenDue(project));
    const run = yield* store.current(project.projectId);
    if (run !== null) yield* refreshRun(run.runId);
  });

  /** The store knows only saved releases, so a client that joins during a job gets it here. */
  const withShownRelease = (event: SubscriptionEvent) =>
    Effect.map(Ref.get(shownRelease), (shown) =>
      event._tag === "snapshot" && shown !== null ? { ...event, release: shown } : event,
    );

  const subscribe = (input: ProjectInput) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const project = yield* resolveProject(input.projectId);
        const access = yield* shareAccess;
        yield* Effect.acquireRelease(
          Effect.sync(() => subscribers.add(project)),
          () => Effect.sync(() => subscribers.delete(project)),
        );
        yield* subscribed(project);
        return Stream.mapEffect(state.subscribe(input.projectId, access), withShownRelease);
      }),
    );

  // Boot

  const interruptRun = Effect.fn("UpstreamMergeService.interruptRun")(function* (run: Run) {
    const now = yield* currentTime;
    if (applyRestart(run, now) === run) return;
    yield* store
      .change(run.runId, { status: [run.status] }, (current) => applyRestart(current, now))
      .pipe(
        Effect.catch((error) =>
          Effect.logError("Upstream merge could not mark a run as interrupted", error),
        ),
      );
  });

  const callRemovalAfterRestart = (run: Run) =>
    withoutDefects(state.endChildren(run.runId).pipe(Effect.andThen(callRemoval(run)))).pipe(
      Effect.tapError((error) => reportOnce("cleanup", error)),
    );

  const retryRemoval = Effect.fn("UpstreamMergeService.retryRemoval")(function* (run: Run) {
    return yield* settleRemoval(run, yield* outcomeOf(run, callRemovalAfterRestart(run)));
  });

  /** An old error would offer "Try again" while the retry runs. */
  const withoutOldError = (run: Run) => {
    if (run.removal?.error === undefined) return Effect.succeed(run);
    return save({ name: "continueRun", input: { runId: run.runId } }, run).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Upstream merge could not clear an old removal error", error).pipe(
          Effect.as(run),
        ),
      ),
    );
  };

  /** These wait for `keepPaused`, because T3 may resume a turn in the folder they delete. */
  const heldRemovals = new Set<RunId>();
  const launchRetry = (run: Run) => launch(withoutOldError(run), retryRemoval);

  const recover = Effect.gen(function* () {
    const runs = yield* state.runs;
    yield* Effect.forEach(runs, interruptRun, { discard: true });
    if (config.error !== null) return;
    const removals = runs.filter((run) => run.status === "removing");
    for (const { runId } of removals.filter(needsQuietThread)) heldRemovals.add(runId);
    yield* Effect.forEach(
      removals.filter((run) => !heldRemovals.has(run.runId)),
      launchRetry,
      { discard: true },
    );
  });

  // A broken state folder must not keep the server from starting.
  yield* recover.pipe(
    Effect.catchCause((cause) => Effect.logError("Upstream merge recovery failed", cause)),
  );
  if (config.error === null) {
    yield* background("leftover deletion", selfMade("cleanup", cleanup.resumeDeletes()));
    yield* Effect.forkIn(ticker, scope);
  }

  // After a restart

  /** The page shows at most one line about a resumed turn, the one that is true now. */
  const replaceAiLine = Effect.fn("UpstreamMergeService.replaceAiLine")(function* (
    runId: RunId,
    text?: string,
  ) {
    const at = yield* currentTime;
    const added = text === undefined ? [] : [{ at, by: "app" as const, text }];
    yield* store.change(runId, {}, (current) => {
      const others = current.activity.filter(({ text }) => !isAboutResumedTurn(text));
      return { ...current, activity: trimActivity([...others, ...added]) };
    });
  });

  const keepPaused = Effect.fn("UpstreamMergeService.keepPaused")(function* <R>(
    turn: PausedTurn<R>,
  ) {
    if (config.error !== null) return;
    /** Seen without a turn once. T3 needs some seconds after a restart to resume one. */
    const quiet = new Set<RunId>();

    const stopTurn = Effect.fnUntraced(function* (run: Run) {
      const shows = (isLine: (text: string) => boolean) =>
        run.activity.some(({ text }) => isLine(text));
      quiet.delete(run.runId);
      yield* callThread(turn.stop(run)).pipe(
        Effect.tapError(({ message }) =>
          shows(isAiNotStopped)
            ? Effect.void
            : replaceAiLine(run.runId, activityText.aiNotStopped(message)),
        ),
      );
      if (run.status === "interrupted" && !shows(isAiStopped)) {
        yield* replaceAiLine(run.runId, activityText.aiStopped());
      }
    });

    const retryHeldRemoval = Effect.fnUntraced(function* (run: Run) {
      if (run.status !== "removing" || !heldRemovals.has(run.runId)) return;
      if (!quiet.has(run.runId)) {
        quiet.add(run.runId);
        return;
      }
      heldRemovals.delete(run.runId);
      // "Try again" may have started it already.
      if (!(yield* FiberMap.has(steps, run.runId))) yield* launchRetry(run);
    });

    /** Whether the merge still has to be looked at. */
    const look = Effect.fnUntraced(function* (runId: RunId) {
      const run = yield* store.get(runId);
      const waits = needsQuietThread(run);
      if (waits && (yield* turn.isActive(run))) {
        yield* stopTurn(run);
        return true;
      }
      const isStale = run.status === "interrupted" ? isAiNotStopped : isAboutResumedTurn;
      if (run.activity.some(({ text }) => isStale(text))) yield* replaceAiLine(runId);
      if (waits) yield* retryHeldRemoval(run);
      return waits;
    });

    let waiting = (yield* state.runs).filter(needsQuietThread).map(({ runId }) => runId);
    while (waiting.length > 0) {
      waiting = yield* Effect.filter(
        waiting,
        (runId) =>
          selfMade("paused AI", runLocks.withLock(runId, look(runId))).pipe(
            Effect.map(Option.getOrElse(() => true)),
          ),
        { concurrency: "unbounded" },
      );
      if (waiting.length > 0) yield* Effect.sleep(WATCH_INTERVAL);
    }
  });

  // Agents

  const requireAgentTurn = Effect.fn("UpstreamMergeService.requireAgentTurn")(function* (
    runId: RunId,
  ) {
    yield* requireEnabled;
    if ((yield* accessState.access) === "denied") {
      return yield* failure("access_denied", "You may not merge upstream here.");
    }
    const run = yield* store.get(runId);
    const working = run.status === "running" || run.status === "waiting";
    if (run.ai !== undefined && working) return run;
    return yield* failure("invalid_state", "This merge has no work for AI now.");
  });

  const agentCommand = (input: RunInput, act: (run: Run) => Effect.Effect<Run, MergeFailure>) =>
    detached(
      runLocks.withLock(input.runId, Effect.flatMap(requireAgentTurn(input.runId), act)),
    ).pipe(Effect.map(agentStatus));

  const refuseReplacement = () =>
    Effect.fail(failure("run_active", "This project already has a merge."));

  const service = UpstreamMergeService.of({
    subscribe,
    checkRelease,
    setOffer,
    fixBlocker,
    cancelFix,
    start: Effect.fn("UpstreamMergeService.start")((input, threads) =>
      startIn(input, ({ runId }) => closeRun({ runId }, threads)),
    ),
    itemContent: Effect.fn("UpstreamMergeService.itemContent")(function* (input) {
      const command = { name: "itemContent", input } as const;
      yield* requireAllowed(command);
      const run = yield* guardRunCommand(command);
      return yield* withoutDefects(decisions.content(run, input.path));
    }),
    decide: Effect.fn("UpstreamMergeService.decide")((input) =>
      runCommand({ name: "decide", input }, (run) => decide(run, input)),
    ),
    decideMany: Effect.fn("UpstreamMergeService.decideMany")((input) =>
      runCommand({ name: "decideMany", input }, (run) => decisions.decideMany(run, input)),
    ),
    finishItem: Effect.fn("UpstreamMergeService.finishItem")((input) =>
      runCommand({ name: "finishItem", input }, (run) =>
        validateFolder(run).pipe(Effect.andThen(decisions.lock(run, [input.path]))),
      ),
    ),
    handToAi: Effect.fn("UpstreamMergeService.handToAi")((input, thread) =>
      runCommand({ name: "handToAi", input }, (run) =>
        validateFolder(run).pipe(
          Effect.andThen(decisions.lock(run, "all")),
          Effect.flatMap((locked) => startThreadWork(locked, thread(locked))),
        ),
      ),
    ),
    answerRequest: Effect.fn("UpstreamMergeService.answerRequest")((input, answer) =>
      runCommand({ name: "answerRequest", input }, (run) =>
        Effect.gen(function* () {
          const request = run.ai?.requests.find(({ id }) => id === input.requestId);
          if (request === undefined) {
            return yield* failure("invalid_state", "That question is not open.");
          }
          const answered = { ...request, answer: { value: input.answer, at: yield* currentTime } };
          return yield* callThread(answer(run, answered)).pipe(
            Effect.tapError((error) => settleFailedAnswer(run, request.id, error)),
          );
        }),
      ),
    ),
    takeBack: Effect.fn("UpstreamMergeService.takeBack")((input, thread) =>
      runCommand({ name: "takeBack", input }, (run) => startThreadWork(run, thread(run))),
    ),
    askAiToFix: Effect.fn("UpstreamMergeService.askAiToFix")((input, thread) =>
      runCommand({ name: "askAiToFix", input }, (run) =>
        validateFolder(run).pipe(Effect.andThen(startThreadWork(run, thread(run)))),
      ),
    ),
    continueToChecks: Effect.fn("UpstreamMergeService.continueToChecks")((input) => {
      const command = { name: "continueToChecks", input } as const;
      return runCommand(command, (run) =>
        validateFolder(run).pipe(
          Effect.andThen(decisions.lock(run, "all")),
          Effect.flatMap((locked) => save(command, locked)),
        ),
      );
    }),
    runChecks: Effect.fn("UpstreamMergeService.runChecks")((input) => {
      const command = { name: "runChecks", input } as const;
      return runCommand(command, (run) =>
        validateFolder(run).pipe(
          Effect.andThen(decisions.lock(run, "all")),
          Effect.flatMap((locked) => launchRun(save(command, locked), runChecksBy())),
        ),
      );
    }),
    saveFix: Effect.fn("UpstreamMergeService.saveFix")((input) => {
      const command = { name: "saveFix", input } as const;
      return runCommand(command, (run) =>
        validateFolder(run).pipe(
          Effect.andThen(checks.saveFix(run, input.files)),
          Effect.flatMap((fixed) => launchRun(save(command, fixed), runChecksBy("you"))),
        ),
      );
    }),
    commit: Effect.fn("UpstreamMergeService.commit")((input) => {
      const command = { name: "commit", input } as const;
      return runCommand(command, (run) =>
        validateFolder(run).pipe(Effect.andThen(launchRun(save(command, run), runCommit))),
      );
    }),
    continueToShip: Effect.fn("UpstreamMergeService.continueToShip")((input) => {
      const command = { name: "continueToShip", input } as const;
      return runCommand(command, (run) => save(command, run));
    }),
    push: Effect.fn("UpstreamMergeService.push")((input) =>
      runCommand({ name: "push", input }, (run) =>
        validateFolder(run).pipe(Effect.andThen(ship.push(run, input.sha))),
      ),
    ),
    openPullRequest: Effect.fn("UpstreamMergeService.openPullRequest")((input) =>
      runCommand({ name: "openPullRequest", input }, ship.openPullRequest),
    ),
    mergeIntoMain: Effect.fn("UpstreamMergeService.mergeIntoMain")((input) =>
      runCommand({ name: "mergeIntoMain", input }, (run) => ship.merge(run, input.sha)),
    ),
    cancel: Effect.fn("UpstreamMergeService.cancel")((input) =>
      runCommand({ name: "cancel", input }, (run) => cancel(run, input)),
    ),
    continueRun,
    rebuild: Effect.fn("UpstreamMergeService.rebuild")((input, stop) => {
      const command = { name: "rebuild", input } as const;
      return runCommand(command, (run) =>
        // First, so that a refusal leaves the run and its AI thread as they are.
        requireSettled(run).pipe(
          Effect.andThen(callThread(stop(run))),
          Effect.flatMap(quiesce),
          Effect.flatMap((current) => launchRun(save(command, current), remove)),
        ),
      );
    }),
    discard: Effect.fn("UpstreamMergeService.discard")((input, stop) => {
      const command = { name: "discard", input } as const;
      return runCommand(command, (run) =>
        callThread(stop(run)).pipe(
          Effect.flatMap(quiesce),
          Effect.flatMap((current) => launchRun(save(command, current), remove)),
        ),
      );
    }),
    close: Effect.fn("UpstreamMergeService.close")((input, threads) =>
      detached(
        requireAllowed({ name: "close", input }).pipe(Effect.andThen(closeRun(input, threads))),
      ),
    ),
    markSeen: Effect.fn("UpstreamMergeService.markSeen")((input) => {
      const command = { name: "markSeen", input } as const;
      return runCommand(command, (run) => save(command, run));
    }),
    stopOutput: Effect.fn("UpstreamMergeService.stopOutput")(function* (input) {
      const command = { name: "stopOutput", input } as const;
      yield* requireAllowed(command);
      const run = yield* guardRunCommand(command);
      return yield* state.readOutput(run.runId, run.stop?.step ?? run.step);
    }),
    agent: {
      start: Effect.fn("UpstreamMergeService.agentStart")((input) =>
        startIn(input, refuseReplacement).pipe(Effect.map(agentStatus)),
      ),
      current: Effect.fn("UpstreamMergeService.agentCurrent")(function* (projectId) {
        yield* requireEnabled;
        const run = yield* store.current(projectId);
        return run === null ? null : agentStatus(run);
      }),
      status: Effect.fn("UpstreamMergeService.agentStatus")(function* ({ runId }) {
        yield* requireEnabled;
        return agentStatus(yield* store.get(runId));
      }),
      item: Effect.fn("UpstreamMergeService.agentItem")(function* ({ runId, path: itemPath }) {
        return yield* withoutDefects(ai.agent.item(yield* requireAgentTurn(runId), itemPath));
      }),
      resolved: Effect.fn("UpstreamMergeService.agentResolved")((input) =>
        agentCommand(input, (run) =>
          validateFolder(run).pipe(Effect.andThen(ai.agent.resolved(run, input.path))),
        ),
      ),
      ask: Effect.fn("UpstreamMergeService.agentAsk")(({ runId, ...request }) =>
        agentCommand({ runId }, (run) => ai.agent.ask(run, request)),
      ),
    },
  });
  return Context.make(UpstreamMergeService, service).pipe(
    Context.add(PausedMerges, PausedMerges.of({ keepPaused })),
  );
});

export const layer = Layer.effectContext(make);

/** T3 resumes a cut-off turn after a restart. Belongs above the thread runtime, which can stop it. */
export const layerPausedMerges = Layer.effectDiscard(
  Effect.gen(function* () {
    const { keepPaused } = yield* PausedMerges;
    const { stop } = yield* AiModule;
    yield* Effect.forkScoped(keepPaused({ isActive: isMergeTurnActive, stop }));
  }),
);
