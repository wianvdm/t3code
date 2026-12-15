import type { ProjectId, ThreadId } from "@t3tools/contracts";
import { buildUpstreamSyncHandoffPrompt } from "@t3tools/plusplus/upstreamSyncHandoff";
import {
  UPSTREAM_SYNC_TAG_PATTERN,
  type UpstreamSyncActionNext,
  UpstreamSyncEvent,
  UpstreamSyncFailure,
  type UpstreamSyncPhase,
  type UpstreamSyncRun,
  type UpstreamSyncRunStatus,
  type UpstreamSyncStop,
  type UpstreamSyncStreamItem,
} from "@t3tools/contracts/plusplus/upstreamSync";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";

import * as UpstreamMergeAccess from "../UpstreamMergeAccess.ts";
import { ProjectionStoreV2, ProjectService, ServerConfig } from "../facade.ts";
import {
  AGENT_ACTION,
  CHECK_CHANGED_GATE,
  I18N_OVERLAY_GATE,
  actionForGate,
  actionForStop,
  autoAction,
  decorateAction,
  isAgentAction,
  userAction,
} from "./actions.ts";
import { originIsFork, preflightHalt, syncBranchName } from "./preflight.ts";
import * as ProcessRunner from "./processRunner.ts";
import { readRunStates, runStateDirectory, writeRunState } from "./runState.ts";

const AUTO_PHASES = ["preflight", "setup", "prepare", "resolve", "verify"] as const;
type AutoPhase = (typeof AUTO_PHASES)[number];

const RESUMABLE_STATUSES: ReadonlyArray<UpstreamSyncRunStatus> = [
  "interrupted",
  "cancelled",
  "failed",
  "halted",
];
const RERUNNABLE_STATUSES: ReadonlyArray<UpstreamSyncRunStatus> = ["halted", "ready"];
const FINISHED_STATUSES: ReadonlyArray<UpstreamSyncRunStatus> = ["finished", "discarded"];
const DISCARDABLE_STATUSES: ReadonlyArray<UpstreamSyncRunStatus> = [
  "interrupted",
  "cancelled",
  "failed",
  "halted",
  "ready",
  "finished",
];
const MERGE_PREPARED_PHASES: ReadonlyArray<UpstreamSyncPhase> = ["prepare", "resolve", "verify"];

const SYNC_SCRIPT = "scripts/upstream-sync.ts";
const BASE_REF = "origin/main";
/**
 * Setup installs with --ignore-scripts: the root `prepare` writes `core.hooksPath` into the shared checkout config.
 * react-native-enriched-markdown is left out: its mobile-only postinstall downloads native assets.
 */
const NATIVE_DEPENDENCIES = ["esbuild", "node-pty", "sharp"];
/**
 * Finish runs the fast local checks only; CI on the sync PR runs the tests. Whole-tree repo scripts
 * keep the commands upstream's own and clear of the argv limit a ~1000-file diff hits. Cheapest first.
 * The tag designates this merge as the local sync whose upstreamRef move the fork-boundaries step
 * accepts once MERGE_HEAD proves it (check-fork-boundaries.ts); HEAD is the pre-merge base.
 */
interface FinishCheck {
  readonly name: string;
  readonly args: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string>>;
}
const finishChecks = (tag: string): ReadonlyArray<FinishCheck> => [
  { name: "format check", args: ["run", "fmt:check"] },
  {
    name: "fork boundaries",
    args: ["exec", "node", "scripts/check-fork-boundaries.ts", "HEAD"],
    env: { UPSTREAM_SYNC_FINISH_TAG: tag },
  },
  // Format, lint and type errors in one pass, as upstream CI runs it.
  { name: "check", args: ["run", "check"] },
];
const FINISH_CHECK_DETAIL_LINES = 10;
const FINISH_CHECK_DETAIL_MAX_LENGTH = 1500;
const ERROR_LINE_PATTERN = /\berror\b/i;
const GATE_STOP = 4;
const I18N_GENERATE_ARGS = ["run", "i18n:plusplus:generate"];
/**
 * Exactly the files scripts/plusplus-i18n.ts writes: the default locale and `locales` of each app's
 * gt.plusplus.config.json. Named one by one so nothing else under the translations directories is staged.
 */
const I18N_OVERLAY_LOCALES = ["en", "de", "es", "fr", "ja", "ko", "pl", "pt-BR", "ru", "sv", "zh"];
const I18N_OVERLAY_CATALOGS = ["apps/web", "apps/mobile"].flatMap((app) =>
  I18N_OVERLAY_LOCALES.map((locale) => `${app}/src/plusplus/i18n/translations/${locale}.json`),
);
const I18N_AUTO_FIX_DETAIL =
  "Regenerated the ++ i18n overlay catalogs and staged them; the retried gate passed.";
const REASON_MAX_LENGTH = 300;
const INTERRUPTED_AT_BOOT_REASON =
  "The server restarted while this ran. A child process from before the restart may still hold the worktree.";
const PARTIAL_PREPARE_REASON = (branch: string) =>
  `The earlier prepare stopped before it finished. Discard this run, then start again to rebuild ${branch}.`;

export class UpstreamSyncService extends Context.Service<
  UpstreamSyncService,
  {
    readonly start: (input: {
      readonly projectId: ProjectId;
      readonly tag: string;
    }) => Effect.Effect<UpstreamSyncRun, UpstreamSyncFailure>;
    readonly current: (input: {
      readonly projectId: ProjectId;
    }) => Effect.Effect<UpstreamSyncRun | null, UpstreamSyncFailure>;
    readonly status: (runId: string) => Effect.Effect<UpstreamSyncRun, UpstreamSyncFailure>;
    /** Emits the current run first, then every later change in order. */
    readonly subscribe: (
      runId: string,
    ) => Stream.Stream<UpstreamSyncStreamItem, UpstreamSyncFailure>;
    readonly cancel: (runId: string) => Effect.Effect<UpstreamSyncRun, UpstreamSyncFailure>;
    readonly resume: (runId: string) => Effect.Effect<UpstreamSyncRun, UpstreamSyncFailure>;
    readonly rerun: (runId: string) => Effect.Effect<UpstreamSyncRun, UpstreamSyncFailure>;
    readonly finish: (runId: string) => Effect.Effect<UpstreamSyncRun, UpstreamSyncFailure>;
    readonly discard: (runId: string) => Effect.Effect<UpstreamSyncRun, UpstreamSyncFailure>;
    /** The prompt that hands a halted run's stops to an agent. */
    readonly handoffPrompt: (runId: string) => Effect.Effect<string, UpstreamSyncFailure>;
    /** Remembers the thread the stops went to, so the dialog can link to it. */
    readonly recordHandoff: (
      runId: string,
      threadId: ThreadId,
    ) => Effect.Effect<UpstreamSyncRun, UpstreamSyncFailure>;
  }
>()("t3/plusplus/upstreamSync/UpstreamSyncService") {}

interface RunChange {
  readonly requireStatus?: ReadonlyArray<UpstreamSyncRunStatus>;
  readonly status?: UpstreamSyncRunStatus;
  readonly phase?: UpstreamSyncPhase;
  readonly lastCompletedPhase?: UpstreamSyncPhase;
  /** `null` clears the reason. */
  readonly haltReason?: string | null;
  readonly stops?: ReadonlyArray<UpstreamSyncStop>;
  /** `null` clears the thread. */
  readonly handoffThreadId?: ThreadId | null;
  readonly event?: UpstreamSyncEvent;
}

interface RunUpdate {
  readonly runId: string;
  /** Position of the event in the run, so a new subscriber can drop what its snapshot holds. */
  readonly eventIndex: number | undefined;
  readonly item: UpstreamSyncStreamItem;
}

interface PhaseOutcome {
  /** Emitted before the phase's own completed or failed event. */
  readonly events: ReadonlyArray<UpstreamSyncEvent>;
  readonly completed: boolean;
  readonly end?: {
    readonly status: UpstreamSyncRunStatus;
    readonly haltReason?: string;
    readonly stops: ReadonlyArray<UpstreamSyncStop>;
    readonly closing?: UpstreamSyncEvent;
  };
}

type RunMap = ReadonlyMap<string, UpstreamSyncRun>;
type StartResult = readonly [readonly [UpstreamSyncRun, boolean], RunMap];

const failure = (code: UpstreamSyncFailure["code"], message: string) =>
  new UpstreamSyncFailure({ code, message });

const operationFailed = (message: string) => failure("operation_failed", message);

const phaseAfter = (last: UpstreamSyncPhase | undefined): AutoPhase | undefined => {
  if (last === undefined) return AUTO_PHASES[0];
  const index = AUTO_PHASES.findIndex((phase) => phase === last);
  return index < 0 ? undefined : AUTO_PHASES[index + 1];
};

const spawnFailureReason = (error: ProcessRunner.ProcessSpawnError): string => {
  const detail = error.cause instanceof Error ? ` ${error.cause.message}` : "";
  return `${error.message}${detail}`.slice(0, REASON_MAX_LENGTH);
};

const firstLine = (result: ProcessRunner.ProcessResult): string => {
  const lines = `${result.stderr}\n${result.stdout}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return (lines[0] ?? `Exited with code ${result.exitCode}.`).slice(0, REASON_MAX_LENGTH);
};

/** Error lines when the output has any, so a typecheck's per-package noise cannot hide them; otherwise the first lines. */
const failureLines = (result: ProcessRunner.ProcessResult): string => {
  const lines = `${result.stderr}\n${result.stdout}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const errors = lines.filter((line) => ERROR_LINE_PATTERN.test(line));
  const picked = (errors.length > 0 ? errors : lines).slice(0, FINISH_CHECK_DETAIL_LINES);
  return (picked.join("\n") || `Exited with code ${result.exitCode}.`).slice(
    0,
    FINISH_CHECK_DETAIL_MAX_LENGTH,
  );
};

/** Preflight refuses an existing worktree path or branch, so what exists after a phase started is this run's. */
const hasStartedPhase = (run: UpstreamSyncRun, phase: UpstreamSyncPhase): boolean =>
  run.events.some(
    (event) => event._tag === "phaseChanged" && event.phase === phase && event.status === "started",
  );

type GateResultEvent = Extract<UpstreamSyncEvent, { _tag: "gateResult" }>;

/** A failed gate or halt before the latest restart is stale; a later result supersedes a failed gate. */
const currentEvents = (
  events: ReadonlyArray<UpstreamSyncEvent>,
): ReadonlyArray<UpstreamSyncEvent> => {
  const lastRestart = events.findLastIndex(
    (event) =>
      event._tag === "syncReady" || (event._tag === "phaseChanged" && event.status === "started"),
  );
  const latestGateIndexes = new Map<string, number>();
  for (const [index, event] of events.entries()) {
    if (event._tag === "gateResult") latestGateIndexes.set(event.gate, index);
  }
  return events.flatMap<UpstreamSyncEvent>((event, index) => {
    if (event._tag === "syncHalted") return index < lastRestart ? [] : [event];
    if (event._tag !== "gateResult" || event.status !== "failed") return [event];
    return index < lastRestart || latestGateIndexes.get(event.gate) !== index ? [] : [event];
  });
};

export const projectUpstreamSyncRun = (run: UpstreamSyncRun): UpstreamSyncRun => {
  const events = currentEvents(run.events);
  return events.length === run.events.length ? run : { ...run, events };
};

const lastFailedGate = (events: ReadonlyArray<UpstreamSyncEvent>): GateResultEvent | undefined => {
  const failedGate = currentEvents(events).findLast(
    (event) => event._tag === "gateResult" && event.status === "failed",
  );
  return failedGate?._tag === "gateResult" ? failedGate : undefined;
};

const lastFailedGateDetail = (events: ReadonlyArray<UpstreamSyncEvent>): string | undefined =>
  lastFailedGate(events)?.detail;

/** The stop 4 a failed gate raises: it takes that gate's action, and agent when no gate said why. */
const gateStop = (events: ReadonlyArray<UpstreamSyncEvent>, fallbackReason: string) => {
  const gate = lastFailedGate(events);
  return {
    stop: GATE_STOP,
    reason: (gate?.detail ?? fallbackReason).slice(0, REASON_MAX_LENGTH),
    action: gate?.action ?? AGENT_ACTION,
  } satisfies UpstreamSyncStop;
};

/** Failed gates and stops always leave the service with an action; passed gates stay as the script sent them. */
const decorateEvent = (event: UpstreamSyncEvent): UpstreamSyncEvent => {
  if (event._tag === "syncHalted") {
    return {
      ...event,
      stops: event.stops.map((stop) => ({ ...stop, action: actionForStop(stop) })),
    };
  }
  if (event._tag !== "gateResult" || event.status !== "failed") return event;
  return { ...event, action: decorateAction(event.action, actionForGate(event.gate)) };
};

/** A run that ends failed names the phase as a failed gate carrying the next action, resume or discard. */
const failedOutcome = (input: {
  readonly phase: UpstreamSyncPhase;
  readonly haltReason: string;
  readonly events?: ReadonlyArray<UpstreamSyncEvent>;
  readonly next: UpstreamSyncActionNext;
}): PhaseOutcome => ({
  events: [
    ...(input.events ?? []),
    {
      _tag: "gateResult",
      gate: input.phase,
      status: "failed",
      detail: input.haltReason,
      action: userAction({ next: input.next }),
    },
  ],
  completed: false,
  end: { status: "failed", haltReason: input.haltReason, stops: [] },
});

const withAutoFixedI18nGate = (
  events: ReadonlyArray<UpstreamSyncEvent>,
): ReadonlyArray<UpstreamSyncEvent> => {
  const fixed: UpstreamSyncEvent = {
    _tag: "gateResult",
    gate: I18N_OVERLAY_GATE,
    status: "passed",
    detail: I18N_AUTO_FIX_DETAIL,
    action: autoAction(),
  };
  const index = events.findIndex(
    (event) =>
      event._tag === "gateResult" && event.gate === I18N_OVERLAY_GATE && event.status === "passed",
  );
  return index < 0 ? [...events, fixed] : events.with(index, fixed);
};

/** The latest unapplied outcome wins: a rerun re-emits outcomes, so the first match can be stale. */
const seamIdForStop = (run: UpstreamSyncRun, stop: UpstreamSyncStop) => {
  const paths = [...(stop.path === undefined ? [] : [stop.path]), ...(stop.paths ?? [])];
  const outcome = run.events.findLast(
    (event) =>
      event._tag === "seamOutcome" &&
      event.outcome !== "applied" &&
      event.stop === stop.stop &&
      paths.includes(event.path),
  );
  return outcome?._tag === "seamOutcome" ? outcome.seamId : undefined;
};

const syncScriptArgs = (subcommand: "prepare" | "resolve" | "verify" | "finish", tag: string) => [
  SYNC_SCRIPT,
  subcommand,
  "--tag",
  tag,
  "--cwd",
  ".",
  "--events",
  "jsonl",
];

const decodeSyncEvent = Schema.decodeUnknownResult(Schema.fromJsonString(UpstreamSyncEvent));

/** Stops at the first line that is not an event; `invalidLine` is 1-based. */
const decodeScriptEvents = (stdout: string) => {
  const events: Array<UpstreamSyncEvent> = [];
  const lines = stdout.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  for (const [index, line] of lines.entries()) {
    const decoded = decodeSyncEvent(line);
    if (Result.isFailure(decoded)) return { events, invalidLine: index + 1 };
    events.push(decorateEvent(decoded.success));
  }
  return { events, invalidLine: undefined };
};

const finishGateEvents = (result: ProcessRunner.ProcessResult) => {
  const { events, invalidLine } = decodeScriptEvents(result.stdout);
  return invalidLine === undefined ? events.filter((event) => event._tag === "gateResult") : [];
};

const applyChange = (
  run: UpstreamSyncRun,
  change: RunChange,
  updatedAt: DateTime.Utc,
): UpstreamSyncRun => {
  const { haltReason: previousReason, handoffThreadId: previousHandoff, ...rest } = run;
  const haltReason =
    change.haltReason === undefined ? previousReason : (change.haltReason ?? undefined);
  const handoffThreadId =
    change.handoffThreadId === undefined ? previousHandoff : (change.handoffThreadId ?? undefined);
  return {
    ...rest,
    status: change.status ?? run.status,
    phase: change.phase ?? run.phase,
    stops: change.stops ?? run.stops,
    ...(handoffThreadId === undefined ? {} : { handoffThreadId }),
    events: change.event === undefined ? run.events : [...run.events, change.event],
    updatedAt,
    ...(change.lastCompletedPhase === undefined
      ? {}
      : { lastCompletedPhase: change.lastCompletedPhase }),
    ...(haltReason === undefined ? {} : { haltReason }),
  };
};

const streamItemFor = (run: UpstreamSyncRun, change: RunChange): UpstreamSyncStreamItem => {
  const projected = projectUpstreamSyncRun(run);
  if (change.event === undefined) return { _tag: "snapshot", run: projected };
  const previous = projectUpstreamSyncRun({ ...run, events: run.events.slice(0, -1) });
  if (projected.events.length !== previous.events.length + 1) {
    return { _tag: "snapshot", run: projected };
  }
  return {
    _tag: "event",
    event: change.event,
    phase: projected.phase,
    status: projected.status,
    ...(projected.haltReason === undefined ? {} : { haltReason: projected.haltReason }),
  };
};

/** @public */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const projects = yield* ProjectService.ProjectService;
  const access = yield* UpstreamMergeAccess.UpstreamMergeAccess;
  const projection = yield* ProjectionStoreV2;
  const runner = yield* ProcessRunner.ProcessRunner;
  const random = yield* SecureRandom.SecureRandom;
  const scope = yield* Effect.scope;
  const directory = yield* runStateDirectory(config.stateDir);

  const withFileServices = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  const persist = (run: UpstreamSyncRun) =>
    withFileServices(writeRunState(directory, run)).pipe(
      Effect.catch((error) => Effect.logWarning("Could not persist upstream sync run", error)),
    );

  const storedRuns = yield* withFileServices(readRunStates(directory)).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not read upstream sync runs", error).pipe(
        Effect.as<ReadonlyArray<UpstreamSyncRun>>([]),
      ),
    ),
  );
  const bootedAt = yield* DateTime.now;
  const initialRuns = new Map<string, UpstreamSyncRun>();
  for (const stored of storedRuns) {
    const run =
      stored.status === "running"
        ? applyChange(
            stored,
            { status: "interrupted", haltReason: INTERRUPTED_AT_BOOT_REASON },
            bootedAt,
          )
        : stored;
    if (run !== stored) yield* persist(run);
    initialRuns.set(run.runId, run);
  }

  const runs = yield* SynchronizedRef.make<RunMap>(initialRuns);
  const driveFibers = yield* Ref.make<ReadonlyMap<string, Fiber.Fiber<void>>>(new Map());
  const changes = yield* PubSub.unbounded<RunUpdate>();

  const lookupRun = (runId: string) =>
    SynchronizedRef.get(runs).pipe(Effect.map((current) => current.get(runId)));

  const getRun = Effect.fn("UpstreamSyncService.getRun")(function* (runId: string) {
    const run = yield* lookupRun(runId);
    if (run === undefined)
      return yield* failure("run_not_found", "No upstream sync run has that id.");
    return run;
  });

  const status = Effect.fn("UpstreamSyncService.status")(function* (runId: string) {
    return projectUpstreamSyncRun(yield* getRun(runId));
  });

  const requireAccess = Effect.fn("UpstreamSyncService.requireAccess")(function* () {
    if (yield* access.check) return;
    return yield* failure("access_denied", "Push access to the fork is required to run the sync.");
  });

  /** Applies one change under the run lock; undefined means the run is gone or its status moved on. */
  const transition = Effect.fn("UpstreamSyncService.transition")(function* (
    runId: string,
    change: RunChange,
  ) {
    const now = yield* DateTime.now;
    return yield* SynchronizedRef.modifyEffect(runs, (current) => {
      const run = current.get(runId);
      const allowed = run !== undefined && (change.requireStatus?.includes(run.status) ?? true);
      if (!allowed) return Effect.succeed([undefined, current] as const);
      const next = applyChange(run, change, now);
      return persist(next).pipe(
        Effect.andThen(
          PubSub.publish(changes, {
            runId,
            eventIndex: change.event === undefined ? undefined : next.events.length - 1,
            item: streamItemFor(next, change),
          }),
        ),
        Effect.as([next, new Map(current).set(runId, next)] as const),
      );
    });
  });

  /** The child dies with its whole tree when the calling fiber is interrupted. */
  const execute = Effect.fn("UpstreamSyncService.execute")(function* (
    command: ProcessRunner.ProcessCommand,
  ) {
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* runner.spawn(command);
        return yield* child.result;
      }),
    );
  });

  const runCommand = (cwd: string, command: string, args: ReadonlyArray<string>) =>
    execute({ command, args, cwd });

  const haltedOutcome = (
    stops: ReadonlyArray<UpstreamSyncStop>,
    haltReason?: string,
  ): NonNullable<PhaseOutcome["end"]> => ({
    status: "halted",
    stops,
    ...(haltReason === undefined ? {} : { haltReason }),
    closing: { _tag: "syncHalted", stops },
  });

  const preflightPhase = Effect.fn("UpstreamSyncService.preflight")(function* (
    run: UpstreamSyncRun,
  ): Effect.fn.Return<PhaseOutcome, ProcessRunner.ProcessSpawnError> {
    const probe = (command: string, args: ReadonlyArray<string>) =>
      runCommand(run.forkCheckoutPath, command, args);
    const halt =
      (yield* preflightHalt(probe, run.tag, run.forkCheckoutPath)) ??
      ((yield* fileSystem.exists(run.worktreePath).pipe(Effect.orElseSucceed(() => false)))
        ? {
            reason: `Worktree path ${run.worktreePath} already exists. Remove it, then resume.`,
            action: userAction({ next: "resume" }),
          }
        : undefined);
    if (halt === undefined) return { events: [], completed: true };
    return {
      events: [
        {
          _tag: "gateResult",
          gate: "preflight",
          status: "failed",
          detail: halt.reason,
          action: halt.action,
        },
      ],
      completed: false,
      end: haltedOutcome([], halt.reason),
    };
  });

  /** The failed outcome when an install step fails, otherwise undefined. */
  const installDependencies = Effect.fn("UpstreamSyncService.installDependencies")(function* (
    run: UpstreamSyncRun,
    phase: UpstreamSyncPhase,
  ): Effect.fn.Return<PhaseOutcome | undefined, ProcessRunner.ProcessSpawnError> {
    const failed = (step: string, result: ProcessRunner.ProcessResult): PhaseOutcome =>
      failedOutcome({ phase, haltReason: `${step} failed: ${firstLine(result)}`, next: "resume" });
    const installed = yield* runCommand(run.worktreePath, "vp", ["i", "--ignore-scripts"]);
    if (installed.exitCode !== 0) return failed("vp i", installed);
    const rebuilt = yield* runCommand(run.worktreePath, "vp", [
      "pm",
      "rebuild",
      ...NATIVE_DEPENDENCIES,
    ]);
    return rebuilt.exitCode === 0 ? undefined : failed("vp pm rebuild", rebuilt);
  });

  const setupPhase = Effect.fn("UpstreamSyncService.setup")(function* (
    run: UpstreamSyncRun,
  ): Effect.fn.Return<PhaseOutcome, ProcessRunner.ProcessSpawnError> {
    const failed = (step: string, result: ProcessRunner.ProcessResult): PhaseOutcome =>
      failedOutcome({
        phase: "setup",
        haltReason: `${step} failed: ${firstLine(result)}`,
        next: "resume",
      });
    const worktreeExists = yield* fileSystem
      .exists(run.worktreePath)
      .pipe(Effect.orElseSucceed(() => false));
    if (!worktreeExists) {
      const fetched = yield* runCommand(run.forkCheckoutPath, "git", [
        "fetch",
        "--no-tags",
        "origin",
      ]);
      if (fetched.exitCode !== 0) return failed("git fetch", fetched);
      const added = yield* runCommand(run.forkCheckoutPath, "git", [
        "worktree",
        "add",
        "--detach",
        run.worktreePath,
        BASE_REF,
      ]);
      if (added.exitCode !== 0) return failed("git worktree add", added);
    }
    const installFailed = yield* installDependencies(run, "setup");
    return installFailed ?? { events: [], completed: true };
  });

  const refExists = Effect.fn("UpstreamSyncService.refExists")(function* (
    run: UpstreamSyncRun,
    ref: string,
  ) {
    const result = yield* runCommand(run.worktreePath, "git", [
      "rev-parse",
      "--verify",
      "--quiet",
      ref,
    ]);
    return result.exitCode === 0;
  });

  /** The script's verify exits nonzero with only a failed gate event, or none, when a gate fails. */
  const noTerminalOutcome = (
    run: UpstreamSyncRun,
    subcommand: "prepare" | "resolve" | "verify",
    output: {
      readonly result: ProcessRunner.ProcessResult;
      readonly events: ReadonlyArray<UpstreamSyncEvent>;
    },
  ): PhaseOutcome => {
    const { result, events } = output;
    if (subcommand === "verify" && result.exitCode !== 0) {
      const stop = gateStop(events, firstLine(result));
      return { events, completed: false, end: haltedOutcome([stop], stop.reason) };
    }
    const unterminated = `${subcommand} exited with code ${result.exitCode} without a terminal event: ${firstLine(result)}`;
    const partialPrepare = subcommand === "resolve" && run.phase === "prepare";
    return failedOutcome({
      phase: run.phase,
      events,
      haltReason: (partialPrepare
        ? `${PARTIAL_PREPARE_REASON(run.branch)} ${unterminated}`
        : unterminated
      ).slice(0, REASON_MAX_LENGTH),
      next: partialPrepare ? "discard" : "resume",
    });
  };

  const resolverPhase = Effect.fn("UpstreamSyncService.resolver")(function* (
    run: UpstreamSyncRun,
    subcommand: "prepare" | "resolve" | "verify",
    phase: "prepare" | "resolve" | "verify",
  ): Effect.fn.Return<PhaseOutcome, ProcessRunner.ProcessSpawnError> {
    const result = yield* execute({
      command: "node",
      args: syncScriptArgs(subcommand, run.tag),
      cwd: run.worktreePath,
      stdoutRetention: "full",
    });
    const partialPrepare = subcommand === "resolve" && run.phase === "prepare";
    const failedResolver = (events: ReadonlyArray<UpstreamSyncEvent>, haltReason: string) =>
      failedOutcome({
        phase,
        events,
        haltReason: (partialPrepare
          ? `${PARTIAL_PREPARE_REASON(run.branch)} ${haltReason}`
          : haltReason
        ).slice(0, REASON_MAX_LENGTH),
        next: partialPrepare ? "discard" : "resume",
      });
    if (result.stdoutTruncated) {
      return failedResolver(
        [],
        `${subcommand} output exceeded ${ProcessRunner.FULL_STDOUT_LIMIT_BYTES} bytes.`,
      );
    }
    const { events, invalidLine } = decodeScriptEvents(result.stdout);
    if (invalidLine !== undefined) {
      return failedResolver(
        events,
        `${subcommand} emitted an invalid event on stdout line ${invalidLine}.`,
      );
    }

    const terminal = events.at(-1);
    if (
      terminal === undefined ||
      (terminal._tag !== "syncHalted" &&
        terminal._tag !== "syncReady" &&
        terminal._tag !== "syncAlreadyIntegrated")
    ) {
      return noTerminalOutcome(run, subcommand, { result, events });
    }
    const preceding = events.slice(0, -1);
    if (terminal._tag === "syncHalted" && result.exitCode !== 0) {
      const detail = lastFailedGateDetail(preceding);
      return {
        events: preceding,
        completed: phase === "prepare",
        end: { ...haltedOutcome(terminal.stops, detail), closing: terminal },
      };
    }
    if (terminal._tag === "syncReady" && result.exitCode === 0) {
      if (subcommand !== "verify") {
        // Only verify's syncReady ends a run as ready, so resolve drops its own.
        return { events: phase === "resolve" ? preceding : events, completed: true };
      }
      return {
        events: preceding,
        completed: true,
        end: { status: "ready", stops: [], closing: terminal },
      };
    }
    if (
      terminal._tag === "syncAlreadyIntegrated" &&
      subcommand === "prepare" &&
      result.exitCode === 0
    ) {
      return {
        events: preceding,
        completed: true,
        end: {
          status: "finished",
          haltReason: `${terminal.tag} is already integrated into ${terminal.baseRef}; no merge is needed.`,
          stops: [],
          closing: terminal,
        },
      };
    }
    return failedResolver(
      events,
      `${subcommand} exited with code ${result.exitCode} after ${terminal._tag}: ${firstLine(result)}`,
    );
  });

  const preparePhase = Effect.fn("UpstreamSyncService.prepare")(function* (
    run: UpstreamSyncRun,
  ): Effect.fn.Return<PhaseOutcome, ProcessRunner.ProcessSpawnError> {
    const branchExists = yield* refExists(run, `refs/heads/${run.branch}`);
    const mergeInProgress = yield* refExists(run, "MERGE_HEAD");
    if (branchExists && mergeInProgress) return yield* resolverPhase(run, "resolve", "prepare");
    if (branchExists || mergeInProgress) {
      const reason = PARTIAL_PREPARE_REASON(run.branch);
      return {
        events: [
          {
            _tag: "gateResult",
            gate: "prepare",
            status: "failed",
            detail: reason,
            action: userAction({ next: "discard" }),
          },
        ],
        completed: false,
        end: haltedOutcome([], reason),
      };
    }
    return yield* resolverPhase(run, "prepare", "prepare");
  });

  const verifyPhase = Effect.fn("UpstreamSyncService.verify")(function* (
    run: UpstreamSyncRun,
  ): Effect.fn.Return<PhaseOutcome, ProcessRunner.ProcessSpawnError> {
    const outcome = yield* resolverPhase(run, "verify", "verify");
    const overlayFailed =
      outcome.end?.status === "halted" &&
      lastFailedGate(outcome.events)?.gate === I18N_OVERLAY_GATE;
    return overlayFailed ? yield* retryVerifyAfterI18nFix(run, outcome) : outcome;
  });

  /** A generator or staging failure leaves the original stop for an agent. */
  const regenerateI18nOverlay = Effect.fn("UpstreamSyncService.regenerateI18nOverlay")(
    function* (run: UpstreamSyncRun) {
      const generated = yield* runCommand(run.worktreePath, "vp", I18N_GENERATE_ARGS);
      if (generated.exitCode !== 0) return false;
      const staged = yield* runCommand(run.worktreePath, "git", [
        "add",
        "--",
        ...I18N_OVERLAY_CATALOGS,
      ]);
      return staged.exitCode === 0;
    },
    (effect) => effect.pipe(Effect.catchTags({ ProcessSpawnError: () => Effect.succeed(false) })),
  );

  /** One retry only: a second failure, whatever the gate, goes to an agent. */
  const retryVerifyAfterI18nFix = Effect.fn("UpstreamSyncService.retryVerifyAfterI18nFix")(
    function* (
      run: UpstreamSyncRun,
      failedVerify: PhaseOutcome,
    ): Effect.fn.Return<PhaseOutcome, ProcessRunner.ProcessSpawnError> {
      if (!(yield* regenerateI18nOverlay(run))) return failedVerify;
      const retried = yield* resolverPhase(run, "verify", "verify");
      const overlayPassed = retried.events.some(
        (event) =>
          event._tag === "gateResult" &&
          event.gate === I18N_OVERLAY_GATE &&
          event.status === "passed",
      );
      const retriedEvents =
        retried.end?.status === "ready" || overlayPassed
          ? withAutoFixedI18nGate(retried.events)
          : retried.events;
      if (retried.end?.status === "ready") return { ...retried, events: retriedEvents };
      return { ...retried, events: [...failedVerify.events, ...retriedEvents] };
    },
  );

  const finishFailedOutcome = (
    passed: UpstreamSyncEvent,
    gates: ReadonlyArray<UpstreamSyncEvent>,
    finished: ProcessRunner.ProcessResult,
  ): PhaseOutcome => {
    const stop = gateStop(gates, `finish failed: ${firstLine(finished)}`);
    return {
      events: [passed, ...gates],
      completed: false,
      end: haltedOutcome([stop], stop.reason),
    };
  };

  const finishPhase = Effect.fn("UpstreamSyncService.finishPhase")(function* (
    run: UpstreamSyncRun,
  ): Effect.fn.Return<PhaseOutcome, ProcessRunner.ProcessSpawnError> {
    // Setup installed the fork base's dependencies; the merge, and a resolution's edits, can add
    // upstream's, and the typecheck needs them. Finish is the one place after both.
    const installFailed = yield* installDependencies(run, "finish");
    if (installFailed !== undefined) return installFailed;
    for (const check of finishChecks(run.tag)) {
      const result = yield* execute({
        command: "vp",
        args: check.args,
        cwd: run.worktreePath,
        stdoutRetention: "full",
        ...(check.env === undefined ? {} : { env: check.env }),
      });
      if (result.exitCode === 0) continue;
      const detail = `${check.name} failed:\n${failureLines(result)}`;
      return {
        events: [
          {
            _tag: "gateResult",
            gate: CHECK_CHANGED_GATE,
            status: "failed",
            detail,
            action: AGENT_ACTION,
          },
        ],
        completed: false,
        end: haltedOutcome([{ stop: GATE_STOP, reason: detail, action: AGENT_ACTION }]),
      };
    }
    const passed: UpstreamSyncEvent = {
      _tag: "gateResult",
      gate: CHECK_CHANGED_GATE,
      status: "passed",
    };
    const finished = yield* execute({
      command: "node",
      args: syncScriptArgs("finish", run.tag),
      cwd: run.worktreePath,
      stdoutRetention: "full",
    });
    const gates = finishGateEvents(finished);
    const gateFailed = lastFailedGate(gates) !== undefined;
    if (finished.exitCode !== 0 || gateFailed) return finishFailedOutcome(passed, gates, finished);
    // An older script exits 0 without events; its plain-text stdout is not decoded.
    return {
      events: [passed, ...gates],
      completed: true,
      end: {
        status: "finished",
        stops: [],
        closing: {
          _tag: "syncFinished",
          branch: run.branch,
          pushCommands: [`git push origin ${run.branch}`],
        },
      },
    };
  });

  /** Emits the outcome's events in order; the last one carries the run's final status. */
  const settle = Effect.fn("UpstreamSyncService.settle")(function* (
    runId: string,
    phase: UpstreamSyncPhase,
    outcome: PhaseOutcome,
  ) {
    const phaseEvent: UpstreamSyncEvent = {
      _tag: "phaseChanged",
      phase,
      status: outcome.completed ? "completed" : "failed",
    };
    const events = [
      ...outcome.events,
      phaseEvent,
      ...(outcome.end?.closing === undefined ? [] : [outcome.end.closing]),
    ];
    const lastIndex = events.length - 1;
    for (const [index, event] of events.entries()) {
      const isFinal = index === lastIndex;
      const change: RunChange = {
        requireStatus: ["running"],
        event,
        ...(event === phaseEvent && outcome.completed ? { lastCompletedPhase: phase } : {}),
        ...(isFinal && outcome.end !== undefined
          ? {
              status: outcome.end.status,
              stops: outcome.end.stops,
              haltReason: outcome.end.haltReason ?? null,
            }
          : {}),
      };
      if ((yield* transition(runId, change)) === undefined) return false;
    }
    return outcome.end === undefined;
  });

  const runPhase = (run: UpstreamSyncRun, phase: UpstreamSyncPhase) => {
    switch (phase) {
      case "preflight":
        return preflightPhase(run);
      case "setup":
        return setupPhase(run);
      case "prepare":
        return preparePhase(run);
      case "resolve":
        return resolverPhase(run, "resolve", "resolve");
      case "verify":
        return verifyPhase(run);
      case "finish":
        return finishPhase(run);
    }
  };

  const drivePhase = Effect.fn("UpstreamSyncService.drivePhase")(
    function* (runId: string, phase: UpstreamSyncPhase) {
      const latest = yield* getRun(runId);
      const lastEvent = latest.events.at(-1);
      const startAlreadyRecorded =
        latest.status === "running" &&
        lastEvent?._tag === "phaseChanged" &&
        lastEvent.phase === phase &&
        lastEvent.status === "started";
      const started = startAlreadyRecorded
        ? latest
        : yield* transition(runId, {
            requireStatus: ["running"],
            phase,
            event: { _tag: "phaseChanged", phase, status: "started" },
          });
      if (started === undefined) return false;
      const outcome = yield* runPhase(started, phase);
      return yield* settle(runId, phase, outcome);
    },
    (effect, runId, phase) =>
      effect.pipe(
        Effect.catchTags({
          ProcessSpawnError: (error) =>
            settle(
              runId,
              phase,
              failedOutcome({ phase, haltReason: spawnFailureReason(error), next: "resume" }),
            ).pipe(Effect.as(false)),
        }),
        Effect.catchCause((cause) =>
          Effect.logError("Upstream sync phase failed", cause).pipe(
            Effect.andThen(
              settle(
                runId,
                phase,
                failedOutcome({
                  phase,
                  haltReason: `The ${phase} phase failed unexpectedly. See the server logs.`,
                  next: "resume",
                }),
              ),
            ),
            Effect.as(false),
          ),
        ),
      ),
  );

  const drive = Effect.fn("UpstreamSyncService.drive")(function* (runId: string, from: AutoPhase) {
    for (const phase of AUTO_PHASES.slice(AUTO_PHASES.indexOf(from))) {
      if (!(yield* drivePhase(runId, phase))) return;
    }
  });

  /** Interrupting the fiber closes its child's scope, which kills the child's whole tree. */
  const stopDrive = Effect.fn("UpstreamSyncService.stopDrive")(function* (runId: string) {
    const fiber = yield* Ref.modify(
      driveFibers,
      (current) =>
        [current.get(runId), new Map([...current].filter(([id]) => id !== runId))] as const,
    );
    if (fiber !== undefined) yield* Fiber.interrupt(fiber);
  });

  /** One fiber per run: a stale one can never settle results onto a resumed run. */
  const launch = Effect.fn("UpstreamSyncService.launch")(function* (
    runId: string,
    effect: Effect.Effect<void>,
  ) {
    yield* stopDrive(runId);
    const fiber = yield* Effect.forkIn(effect, scope);
    yield* Ref.update(driveFibers, (current) => new Map(current).set(runId, fiber));
  });

  const resolveForkCheckout = Effect.fn("UpstreamSyncService.resolveForkCheckout")(function* (
    projectId: ProjectId,
  ) {
    const project = yield* projects
      .getById(projectId)
      .pipe(Effect.mapError(() => operationFailed("Could not read the project.")));
    if (Option.isNone(project)) {
      return yield* failure("project_not_found", "No project has that id.");
    }
    return path.resolve(project.value.workspaceRoot);
  });

  const start = Effect.fn("UpstreamSyncService.start")(function* (input: {
    readonly projectId: ProjectId;
    readonly tag: string;
  }) {
    yield* requireAccess();
    if (!UPSTREAM_SYNC_TAG_PATTERN.test(input.tag)) {
      return yield* failure("invalid_tag", "The tag must look like v1.2.3.");
    }
    const forkCheckoutPath = yield* resolveForkCheckout(input.projectId);
    const originOk = yield* originIsFork((command, args) =>
      execute({ command, args, cwd: forkCheckoutPath }),
    ).pipe(Effect.mapError(() => operationFailed("Could not run git.")));
    if (!originOk) {
      return yield* failure("origin_not_fork", "The project's origin remote is not the fork.");
    }
    const runId = yield* random.uuidV4();
    const now = yield* DateTime.now;
    const created: UpstreamSyncRun = {
      runId,
      projectId: input.projectId,
      tag: input.tag,
      forkCheckoutPath,
      worktreePath: path.join(
        path.dirname(forkCheckoutPath),
        `${path.basename(forkCheckoutPath)}-upstream-sync-${input.tag}`,
      ),
      branch: syncBranchName(input.tag),
      phase: "preflight",
      status: "running",
      stops: [],
      events: [],
      createdAt: now,
      updatedAt: now,
    };
    const [run, isNew] = yield* SynchronizedRef.modifyEffect(runs, (current) => {
      const existing = [...current.values()].find(
        (candidate) =>
          candidate.forkCheckoutPath === forkCheckoutPath &&
          !FINISHED_STATUSES.includes(candidate.status),
      );
      if (existing === undefined) {
        return persist(created).pipe(
          Effect.as<StartResult>([[created, true], new Map(current).set(runId, created)]),
        );
      }
      if (existing.tag === input.tag) {
        return Effect.succeed<StartResult>([[existing, false], current]);
      }
      return Effect.fail(
        failure(
          "invalid_state",
          `A sync for ${existing.tag} is already ${existing.status}. Finish or discard it before starting ${input.tag}.`,
        ),
      );
    });
    if (isNew) yield* launch(runId, drive(runId, "preflight"));
    return projectUpstreamSyncRun(run);
  });

  const current = Effect.fn("UpstreamSyncService.current")(function* (input: {
    readonly projectId: ProjectId;
  }) {
    const forkCheckoutPath = yield* resolveForkCheckout(input.projectId);
    const all = yield* SynchronizedRef.get(runs);
    const latest = [...all.values()]
      .filter((run) => run.forkCheckoutPath === forkCheckoutPath && run.status !== "discarded")
      .sort((a, b) => DateTime.toEpochMillis(b.createdAt) - DateTime.toEpochMillis(a.createdAt));
    return latest[0] === undefined ? null : projectUpstreamSyncRun(latest[0]);
  });

  const subscribe: UpstreamSyncService["Service"]["subscribe"] = (runId) =>
    Stream.callback<UpstreamSyncStreamItem, UpstreamSyncFailure>((mailbox) =>
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        const initial = yield* getRun(runId);
        Queue.offerUnsafe(mailbox, { _tag: "snapshot", run: projectUpstreamSyncRun(initial) });
        yield* Stream.fromSubscription(subscription).pipe(
          Stream.runForEach((update) =>
            Effect.sync(() => {
              if (update.runId !== runId) return;
              if (update.eventIndex !== undefined && update.eventIndex < initial.events.length)
                return;
              Queue.offerUnsafe(mailbox, update.item);
            }),
          ),
          Effect.forkScoped,
        );
      }),
    );

  const cancel = Effect.fn("UpstreamSyncService.cancel")(function* (runId: string) {
    yield* requireAccess();
    const run = yield* getRun(runId);
    if (run.status !== "running") {
      return yield* failure("invalid_state", "Only a running sync can be cancelled.");
    }
    yield* stopDrive(runId);
    const cancelled = yield* transition(runId, { requireStatus: ["running"], status: "cancelled" });
    if (cancelled === undefined) {
      return yield* failure("invalid_state", "Only a running sync can be cancelled.");
    }
    return projectUpstreamSyncRun(cancelled);
  });

  const resume = Effect.fn("UpstreamSyncService.resume")(function* (runId: string) {
    yield* requireAccess();
    const run = yield* getRun(runId);
    const next = phaseAfter(run.lastCompletedPhase);
    const resumed = yield* transition(runId, {
      requireStatus: RESUMABLE_STATUSES,
      status: next === undefined ? "ready" : "running",
      haltReason: null,
      handoffThreadId: null,
      stops: [],
      event:
        next === undefined
          ? { _tag: "syncReady" }
          : { _tag: "phaseChanged", phase: next, status: "started" },
      ...(next === undefined ? {} : { phase: next }),
    });
    if (resumed === undefined) {
      return yield* failure(
        "invalid_state",
        "Only an interrupted, cancelled, failed or halted sync can resume.",
      );
    }
    if (next !== undefined) yield* launch(runId, drive(runId, next));
    return projectUpstreamSyncRun(resumed);
  });

  const rerun = Effect.fn("UpstreamSyncService.rerun")(function* (runId: string) {
    yield* requireAccess();
    const run = yield* getRun(runId);
    const mergePrepared =
      run.lastCompletedPhase !== undefined &&
      MERGE_PREPARED_PHASES.includes(run.lastCompletedPhase);
    const restarted = mergePrepared
      ? yield* transition(runId, {
          requireStatus: RERUNNABLE_STATUSES,
          status: "running",
          phase: "resolve",
          // A cancelled or halted resolve must resume at resolve, not skip to ready.
          lastCompletedPhase: "prepare",
          haltReason: null,
          handoffThreadId: null,
          stops: [],
          event: { _tag: "phaseChanged", phase: "resolve", status: "started" },
        })
      : undefined;
    if (restarted === undefined) {
      return yield* failure(
        "invalid_state",
        "Only a halted or ready sync with a prepared merge can rerun.",
      );
    }
    yield* launch(runId, drive(runId, "resolve"));
    return projectUpstreamSyncRun(restarted);
  });

  const finish = Effect.fn("UpstreamSyncService.finish")(function* (runId: string) {
    yield* requireAccess();
    yield* getRun(runId);
    const finishing = yield* transition(runId, {
      requireStatus: ["ready"],
      status: "running",
      haltReason: null,
      stops: [],
    });
    if (finishing === undefined) {
      return yield* failure("invalid_state", "Only a ready sync can finish.");
    }
    yield* launch(runId, drivePhase(runId, "finish").pipe(Effect.asVoid));
    return projectUpstreamSyncRun(finishing);
  });

  const runGit = (run: UpstreamSyncRun, args: ReadonlyArray<string>) =>
    execute({ command: "git", args, cwd: run.forkCheckoutPath }).pipe(
      Effect.mapError(() => operationFailed("Could not run git.")),
    );

  const requireGitSuccess = Effect.fn("UpstreamSyncService.requireGitSuccess")(function* (
    run: UpstreamSyncRun,
    args: ReadonlyArray<string>,
  ) {
    const result = yield* runGit(run, args);
    if (result.exitCode === 0) return;
    return yield* operationFailed(`git ${args[0]} failed: ${firstLine(result)}`);
  });

  const removeCreatedResources = Effect.fn("UpstreamSyncService.removeCreatedResources")(function* (
    run: UpstreamSyncRun,
  ) {
    const worktreeExists = yield* fileSystem
      .exists(run.worktreePath)
      .pipe(Effect.orElseSucceed(() => false));
    if (worktreeExists && hasStartedPhase(run, "setup")) {
      yield* requireGitSuccess(run, ["worktree", "remove", "--force", run.worktreePath]);
    }
    if (!hasStartedPhase(run, "prepare")) return;
    const branch = yield* runGit(run, [
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/heads/${run.branch}`,
    ]);
    if (branch.exitCode === 0) yield* requireGitSuccess(run, ["branch", "-D", run.branch]);
  });

  const discard = Effect.fn("UpstreamSyncService.discard")(function* (runId: string) {
    yield* requireAccess();
    const run = yield* getRun(runId);
    if (run.status === "discarded") return projectUpstreamSyncRun(run);
    if (run.status === "running") {
      return yield* failure("invalid_state", "Cancel the running sync before discarding it.");
    }
    const snapshot = yield* projection
      .getShellSnapshot({ location: "active", worktreePath: run.worktreePath })
      .pipe(Effect.mapError(() => operationFailed("Could not check the worktree's threads.")));
    if (snapshot.threads.some((thread) => thread.activeRunId !== null)) {
      return yield* failure("thread_active", "A thread in the worktree has a running turn.");
    }
    // Claiming first closes the window where a concurrent resume starts a drive over a worktree being removed.
    const claimed = yield* transition(runId, {
      requireStatus: DISCARDABLE_STATUSES,
      status: "discarded",
      haltReason: null,
      stops: [],
    });
    if (claimed === undefined) {
      return yield* failure("invalid_state", "Cancel the running sync before discarding it.");
    }
    yield* stopDrive(runId);
    yield* removeCreatedResources(run).pipe(
      Effect.onError(() =>
        transition(runId, {
          requireStatus: ["discarded"],
          status: run.status,
          haltReason: run.haltReason ?? null,
          stops: run.stops,
        }),
      ),
    );
    return projectUpstreamSyncRun(claimed);
  });

  const handoffPrompt = Effect.fn("UpstreamSyncService.handoffPrompt")(function* (runId: string) {
    const run = yield* getRun(runId);
    const agentStops = run.stops.filter((stop) => isAgentAction(actionForStop(stop)));
    if (run.status !== "halted" || agentStops.length === 0) {
      return yield* failure(
        "invalid_state",
        "Only a halted sync with agent-routed stops can be handed off.",
      );
    }
    const stops = agentStops.map((stop) => {
      const seamId = seamIdForStop(run, stop);
      return seamId === undefined ? stop : { ...stop, seamId };
    });
    return buildUpstreamSyncHandoffPrompt({
      tag: run.tag,
      worktreePath: run.worktreePath,
      stops,
    });
  });

  const recordHandoff = Effect.fn("UpstreamSyncService.recordHandoff")(function* (
    runId: string,
    threadId: ThreadId,
  ) {
    yield* requireAccess();
    yield* getRun(runId);
    const recorded = yield* transition(runId, {
      requireStatus: ["halted"],
      handoffThreadId: threadId,
    });
    if (recorded === undefined) {
      return yield* failure("invalid_state", "Only a halted sync can record a handoff thread.");
    }
    return projectUpstreamSyncRun(recorded);
  });

  return UpstreamSyncService.of({
    start,
    current,
    status,
    subscribe,
    cancel,
    resume,
    rerun,
    finish,
    discard,
    handoffPrompt,
    recordHandoff,
  });
});

export const layer = Layer.effect(UpstreamSyncService, make).pipe(
  Layer.provide(ProcessRunner.layer),
);
