import type { ProjectId, ThreadId } from "@t3tools/contracts";
import { buildUpstreamSyncHandoffPrompt } from "@t3tools/plusplus/upstreamSyncHandoff";
import {
  UPSTREAM_SYNC_TAG_PATTERN,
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
import { originIsFork, preflightHaltReason, syncBranchName } from "./preflight.ts";
import * as ProcessRunner from "./processRunner.ts";
import { readRunStates, runStateDirectory, writeRunState } from "./runState.ts";

const AUTO_PHASES = ["preflight", "setup", "prepare", "verify"] as const;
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
const MERGE_PREPARED_PHASES: ReadonlyArray<UpstreamSyncPhase> = ["prepare", "verify"];

const SYNC_SCRIPT = "scripts/upstream-sync.ts";
const BASE_REF = "origin/main";
/**
 * Setup installs with --ignore-scripts: the root `prepare` writes `core.hooksPath` into the shared checkout config.
 * react-native-enriched-markdown is left out: its mobile-only postinstall downloads native assets.
 */
const NATIVE_DEPENDENCIES = ["esbuild", "node-pty", "sharp"];
const GATE_STOP = 4;
const FINISH_GATE = "check:changed";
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
  /** False for the resolve step of a rerun: verify still has to run, so a restart must not skip it and no phase-completed or ready event is emitted. */
  readonly recordsCompletion?: false;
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

/** Preflight refuses an existing worktree path or branch, so what exists after a phase started is this run's. */
const hasStartedPhase = (run: UpstreamSyncRun, phase: UpstreamSyncPhase): boolean =>
  run.events.some(
    (event) => event._tag === "phaseChanged" && event.phase === phase && event.status === "started",
  );

const lastFailedGateDetail = (events: ReadonlyArray<UpstreamSyncEvent>): string | undefined => {
  const failedGate = events.findLast(
    (event) => event._tag === "gateResult" && event.status === "failed",
  );
  return failedGate?._tag === "gateResult" ? failedGate.detail : undefined;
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
  ...(subcommand === "finish" ? [] : ["--events", "jsonl"]),
];

const decodeSyncEvent = Schema.decodeUnknownResult(Schema.fromJsonString(UpstreamSyncEvent));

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

const streamItemFor = (run: UpstreamSyncRun, change: RunChange): UpstreamSyncStreamItem =>
  change.event === undefined
    ? { _tag: "snapshot", run }
    : {
        _tag: "event",
        event: change.event,
        phase: run.phase,
        status: run.status,
        ...(run.haltReason === undefined ? {} : { haltReason: run.haltReason }),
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
    const reason =
      (yield* preflightHaltReason(probe, run.tag)) ??
      ((yield* fileSystem.exists(run.worktreePath).pipe(Effect.orElseSucceed(() => false)))
        ? `Worktree path ${run.worktreePath} already exists. Remove it, then resume.`
        : undefined);
    if (reason === undefined) return { events: [], completed: true };
    return {
      events: [{ _tag: "gateResult", gate: "preflight", status: "failed", detail: reason }],
      completed: false,
      end: haltedOutcome([], reason),
    };
  });

  const setupPhase = Effect.fn("UpstreamSyncService.setup")(function* (
    run: UpstreamSyncRun,
  ): Effect.fn.Return<PhaseOutcome, ProcessRunner.ProcessSpawnError> {
    const failed = (step: string, result: ProcessRunner.ProcessResult): PhaseOutcome => ({
      events: [],
      completed: false,
      end: { status: "failed", haltReason: `${step} failed: ${firstLine(result)}`, stops: [] },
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
    const installed = yield* runCommand(run.worktreePath, "vp", ["i", "--ignore-scripts"]);
    if (installed.exitCode !== 0) return failed("vp i", installed);
    const rebuilt = yield* runCommand(run.worktreePath, "vp", [
      "pm",
      "rebuild",
      ...NATIVE_DEPENDENCIES,
    ]);
    return rebuilt.exitCode === 0
      ? { events: [], completed: true }
      : failed("vp pm rebuild", rebuilt);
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

  const failedResolverOutcome = (
    events: ReadonlyArray<UpstreamSyncEvent>,
    haltReason: string,
  ): PhaseOutcome => ({
    events,
    completed: false,
    end: { status: "failed", haltReason: haltReason.slice(0, REASON_MAX_LENGTH), stops: [] },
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
      const reason = (lastFailedGateDetail(events) ?? firstLine(result)).slice(
        0,
        REASON_MAX_LENGTH,
      );
      return {
        events,
        completed: false,
        end: haltedOutcome([{ stop: GATE_STOP, reason }], reason),
      };
    }
    const unterminated = `${subcommand} exited with code ${result.exitCode} without a terminal event: ${firstLine(result)}`;
    return failedResolverOutcome(
      events,
      subcommand === "resolve" && run.phase === "prepare"
        ? `${PARTIAL_PREPARE_REASON(run.branch)} ${unterminated}`
        : unterminated,
    );
  };

  const resolverPhase = Effect.fn("UpstreamSyncService.resolver")(function* (
    run: UpstreamSyncRun,
    subcommand: "prepare" | "resolve" | "verify",
    phase: "prepare" | "verify",
  ): Effect.fn.Return<PhaseOutcome, ProcessRunner.ProcessSpawnError> {
    const result = yield* execute({
      command: "node",
      args: syncScriptArgs(subcommand, run.tag),
      cwd: run.worktreePath,
      stdoutRetention: "full",
    });
    if (result.stdoutTruncated) {
      return failedResolverOutcome(
        [],
        `${subcommand} output exceeded ${ProcessRunner.FULL_STDOUT_LIMIT_BYTES} bytes.`,
      );
    }
    const events: Array<UpstreamSyncEvent> = [];
    const lines = result.stdout.split(/\r?\n/);
    if (lines.at(-1) === "") lines.pop();
    for (const [index, line] of lines.entries()) {
      const decoded = decodeSyncEvent(line);
      if (Result.isFailure(decoded)) {
        return failedResolverOutcome(
          events,
          `${subcommand} emitted an invalid event on stdout line ${index + 1}.`,
        );
      }
      events.push(decoded.success);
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
        return phase === "verify"
          ? { events: preceding, completed: true, recordsCompletion: false }
          : { events, completed: true };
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
    return failedResolverOutcome(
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
        events: [{ _tag: "gateResult", gate: "prepare", status: "failed", detail: reason }],
        completed: false,
        end: haltedOutcome([], reason),
      };
    }
    return yield* resolverPhase(run, "prepare", "prepare");
  });

  const verifyPhase = Effect.fn("UpstreamSyncService.verify")(function* (
    run: UpstreamSyncRun,
  ): Effect.fn.Return<PhaseOutcome, ProcessRunner.ProcessSpawnError> {
    return yield* resolverPhase(run, "verify", "verify");
  });

  const finishPhase = Effect.fn("UpstreamSyncService.finishPhase")(function* (
    run: UpstreamSyncRun,
  ): Effect.fn.Return<PhaseOutcome, ProcessRunner.ProcessSpawnError> {
    const gate = yield* runCommand(run.worktreePath, "vp", ["run", "check:changed", "HEAD"]);
    if (gate.exitCode !== 0) {
      const detail = firstLine(gate);
      const stops = [{ stop: GATE_STOP, reason: detail }];
      return {
        events: [{ _tag: "gateResult", gate: FINISH_GATE, status: "failed", detail }],
        completed: false,
        end: haltedOutcome(stops),
      };
    }
    const passed: UpstreamSyncEvent = { _tag: "gateResult", gate: FINISH_GATE, status: "passed" };
    const finished = yield* runCommand(run.worktreePath, "node", syncScriptArgs("finish", run.tag));
    if (finished.exitCode !== 0) {
      return {
        events: [passed],
        completed: false,
        end: haltedOutcome([], `finish failed: ${firstLine(finished)}`),
      };
    }
    return {
      events: [passed],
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
    run: UpstreamSyncRun,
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
      ...(outcome.recordsCompletion === false ? [] : [phaseEvent]),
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
      if ((yield* transition(run.runId, change)) === undefined) return false;
    }
    return outcome.end === undefined;
  });

  const runPhase = (run: UpstreamSyncRun, phase: UpstreamSyncPhase, subcommand?: "resolve") => {
    switch (phase) {
      case "preflight":
        return preflightPhase(run);
      case "setup":
        return setupPhase(run);
      case "prepare":
        return preparePhase(run);
      case "verify":
        return subcommand === "resolve"
          ? resolverPhase(run, "resolve", "verify")
          : verifyPhase(run);
      case "finish":
        return finishPhase(run);
    }
  };

  const drivePhase = Effect.fn("UpstreamSyncService.drivePhase")(
    function* (runId: string, phase: UpstreamSyncPhase, subcommand: "resolve" | undefined) {
      const started = yield* transition(runId, {
        requireStatus: ["running"],
        phase,
        event: { _tag: "phaseChanged", phase, status: "started" },
      });
      if (started === undefined) return false;
      const outcome = yield* runPhase(started, phase, subcommand);
      return yield* settle(started, phase, outcome);
    },
    (effect, runId, phase) =>
      effect.pipe(
        Effect.catchTags({
          ProcessSpawnError: (error) =>
            transition(runId, {
              requireStatus: ["running"],
              status: "failed",
              haltReason: spawnFailureReason(error),
              event: { _tag: "phaseChanged", phase, status: "failed" },
            }).pipe(Effect.as(false)),
        }),
        Effect.catchCause((cause) =>
          Effect.logError("Upstream sync phase failed", cause).pipe(
            Effect.andThen(
              transition(runId, {
                requireStatus: ["running"],
                status: "failed",
                haltReason: `The ${phase} phase failed unexpectedly. See the server logs.`,
                event: { _tag: "phaseChanged", phase, status: "failed" },
              }),
            ),
            Effect.as(false),
          ),
        ),
      ),
  );

  const driveRerun = Effect.fn("UpstreamSyncService.driveRerun")(function* (runId: string) {
    if (!(yield* drivePhase(runId, "verify", "resolve"))) return;
    yield* drivePhase(runId, "verify", undefined);
  });

  const drive = Effect.fn("UpstreamSyncService.drive")(function* (runId: string, from: AutoPhase) {
    for (const phase of AUTO_PHASES.slice(AUTO_PHASES.indexOf(from))) {
      if (!(yield* drivePhase(runId, phase, undefined))) return;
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
    return run;
  });

  const current = Effect.fn("UpstreamSyncService.current")(function* (input: {
    readonly projectId: ProjectId;
  }) {
    const forkCheckoutPath = yield* resolveForkCheckout(input.projectId);
    const all = yield* SynchronizedRef.get(runs);
    const latest = [...all.values()]
      .filter((run) => run.forkCheckoutPath === forkCheckoutPath && run.status !== "discarded")
      .sort((a, b) => DateTime.toEpochMillis(b.createdAt) - DateTime.toEpochMillis(a.createdAt));
    return latest[0] ?? null;
  });

  const subscribe: UpstreamSyncService["Service"]["subscribe"] = (runId) =>
    Stream.callback<UpstreamSyncStreamItem, UpstreamSyncFailure>((mailbox) =>
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        const initial = yield* getRun(runId);
        Queue.offerUnsafe(mailbox, { _tag: "snapshot", run: initial });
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
    return cancelled;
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
      ...(next === undefined ? {} : { phase: next }),
    });
    if (resumed === undefined) {
      return yield* failure(
        "invalid_state",
        "Only an interrupted, cancelled, failed or halted sync can resume.",
      );
    }
    if (next !== undefined) yield* launch(runId, drive(runId, next));
    return resumed;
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
          phase: "verify",
          lastCompletedPhase: "prepare",
          haltReason: null,
          handoffThreadId: null,
          stops: [],
        })
      : undefined;
    if (restarted === undefined) {
      return yield* failure(
        "invalid_state",
        "Only a halted or ready sync with a prepared merge can rerun.",
      );
    }
    yield* launch(runId, driveRerun(runId));
    return restarted;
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
    yield* launch(runId, drivePhase(runId, "finish", undefined).pipe(Effect.asVoid));
    return finishing;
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
    if (run.status === "discarded") return run;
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
    return claimed;
  });

  const handoffPrompt = Effect.fn("UpstreamSyncService.handoffPrompt")(function* (runId: string) {
    const run = yield* getRun(runId);
    if (run.status !== "halted" || run.stops.length === 0) {
      return yield* failure(
        "invalid_state",
        "Only a halted sync with stops can hand off to an agent.",
      );
    }
    const stops = run.stops.map((stop) => {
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
    return recorded;
  });

  return UpstreamSyncService.of({
    start,
    current,
    status: getRun,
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
