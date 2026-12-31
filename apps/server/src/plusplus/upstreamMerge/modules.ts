import { type ModelSelection, type ProjectId, ThreadId } from "@t3tools/contracts";
import {
  type AiPurpose,
  type BlockerKind,
  type Changed,
  type DecideInput,
  type DecideManyInput,
  type Facts,
  type FixedFile,
  Item,
  type ItemContent,
  MergeFailure,
  type OfferTarget,
  Progress,
  type Release,
  type RemovalReason,
  Request,
  type Run,
  RunId,
  type Sha,
  Status,
  Step,
  Stop,
  StopCode,
  Tag,
  type UnreadableFile,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import type { ScriptEvent } from "@t3tools/contracts/plusplus/upstreamMergeScript";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";

import type { ThreadLaunchService, ThreadManagementService } from "../facade.ts";

const notBuiltFailure = new MergeFailure({
  code: "operation_failed",
  message: "not built yet",
});
export const notBuilt = Effect.fn("upstreamMerge.notBuilt")(function* () {
  return yield* notBuiltFailure;
});

/** Only the RPC and MCP handlers have these. The service is built below the thread runtime. */
export type ThreadServices =
  | ThreadLaunchService.ThreadLaunchService
  | ThreadManagementService.ThreadManagementService;

type RunResult<R = never> = Effect.Effect<Run, MergeFailure, R>;

export type Outcome =
  | { readonly next: Step; readonly status: Status; readonly patch?: Partial<Run> }
  | { readonly stopped: Stop };

/** Left out means every step, or every status. */
export interface Allowed {
  readonly step?: ReadonlyArray<Step>;
  readonly status?: ReadonlyArray<Status>;
}

export interface Leftover {
  readonly path: string;
  readonly exists: boolean;
  readonly registered: boolean;
  readonly ownedBy: "run" | "old-run" | "pattern" | null;
  /** `paths` holds at most 50; `count` is the whole number. */
  readonly realFiles: { readonly paths: ReadonlyArray<string>; readonly count: number };
}

export interface Loss {
  readonly realFiles: Leftover["realFiles"];
  readonly commits: ReadonlyArray<string>;
}

export interface MergeProject {
  readonly projectId: ProjectId;
  readonly forkCheckoutPath: string;
}

export interface ReleaseProject extends MergeProject {
  /** What release.json holds now. */
  readonly release: Release;
  /** Shows a state to every client while the call runs. Only the returned release is saved. */
  readonly show: (release: Release) => Effect.Effect<void>;
}

export interface SpawnedChild {
  readonly pid: number;
  /** The operating system's process creation time in Unix ms, never the clock at spawn. */
  readonly startedAt: number;
}

export interface TrackedChild extends SpawnedChild {
  readonly label: string;
}

export class RunStore extends Context.Service<
  RunStore,
  {
    readonly get: (runId: RunId) => RunResult;
    readonly current: (projectId: ProjectId) => Effect.Effect<Run | null>;
    /**
     * The run of any project that still holds its slot and owns this folder. Paths are compared
     * normalised, ignoring case on Windows. Fails with `operation_failed` when an unreadable run
     * file may own the folder, so that a caller deletes nothing.
     */
    readonly byWorktree: (worktreePath: string) => Effect.Effect<Run | null, MergeFailure>;
    /** Atomic. Fails with `run_active` when the slot of the checkout is taken. */
    readonly create: (run: Run) => RunResult;
    /**
     * Saves, then publishes. The store sets `revision` and `updatedAt`, so `f` leaves them alone.
     * A run outside `allowed` fails with `invalid_state`.
     */
    readonly change: (runId: RunId, allowed: Allowed, f: (run: Run) => Run) => RunResult;
    /** Published at most twice a second and never saved. */
    readonly report: (runId: RunId, progress: Progress) => Effect.Effect<void>;
    /** `putBlob`, `getBlob` and `trackChild` die on a disk error. The service answers it with `operation_failed`. */
    readonly putBlob: (runId: RunId, bytes: Uint8Array) => Effect.Effect<Sha>;
    readonly getBlob: (runId: RunId, sha: Sha) => Effect.Effect<Uint8Array>;
    readonly appendOutput: (runId: RunId, step: Step, text: string) => Effect.Effect<void>;
    /** Kept in children.json, which is never sent, until the scope closes. */
    readonly trackChild: (
      runId: RunId,
      child: TrackedChild,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly changes: (projectId: ProjectId) => Stream.Stream<Changed>;
    /**
     * Replaces the list of set aside folders that could not be deleted. Pages show it with the
     * unreadable files, but it blocks nothing.
     */
    readonly showUndeleted: (folders: ReadonlyArray<UnreadableFile>) => Effect.Effect<void>;
  }
>()("t3/plusplus/upstreamMerge/modules/RunStore") {}

export class ScriptFailed extends Schema.TaggedError<ScriptFailed>()("ScriptFailed", {
  code: StopCode,
  lines: Schema.Array(Schema.String),
}) {}

export interface ScriptDone {
  readonly files?: number;
}

export class Script extends Context.Service<
  Script,
  {
    readonly run: <E = never, R = never>(
      command: string,
      args: ReadonlyArray<string>,
      options: {
        readonly onEvent: (event: ScriptEvent) => Effect.Effect<void, E, R>;
        readonly onSpawn: (child: SpawnedChild) => Effect.Effect<void, E, R>;
      },
    ) => Effect.Effect<ScriptDone, ScriptFailed | E, R>;
  }
>()("t3/plusplus/upstreamMerge/modules/Script") {}

/**
 * Modules start scripts only through this, never with `Script.run`: the process stays recorded
 * while it runs, so that it can be found and ended after a restart.
 * @public
 */
export const runTrackedScript = Effect.fn("upstreamMerge.runTrackedScript")(function* <
  E = never,
  R = never,
>(input: {
  readonly runId: RunId;
  readonly label: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly onEvent: (event: ScriptEvent) => Effect.Effect<void, E, R>;
}) {
  const script = yield* Script;
  const store = yield* RunStore;
  return yield* Effect.scoped(
    script.run<E, R | Scope.Scope>(input.command, input.args, {
      onEvent: input.onEvent,
      onSpawn: (child) => store.trackChild(input.runId, { ...child, label: input.label }),
    }),
  );
});

export class ReleaseModule extends Context.Service<
  ReleaseModule,
  {
    readonly check: (project: ReleaseProject) => Effect.Effect<Release, MergeFailure>;
    readonly setOffer: (
      project: ReleaseProject,
      tag: string,
      to: OfferTarget,
    ) => Effect.Effect<Release, MergeFailure>;
    /** Before it fails with `has_files` it calls `show` with the fresh file and commit list. */
    readonly fixBlocker: (
      project: ReleaseProject,
      kind: BlockerKind,
      confirmation:
        | {
            readonly fileCount: number;
            readonly files: ReadonlyArray<string>;
            readonly commits: ReadonlyArray<string>;
          }
        | undefined,
    ) => Effect.Effect<Release, MergeFailure>;
    readonly cancelFix: (project: ReleaseProject) => Effect.Effect<Release, MergeFailure>;
  }
>()("t3/plusplus/upstreamMerge/modules/ReleaseModule") {}

export class FolderModule extends Context.Service<
  FolderModule,
  {
    /**
     * The service calls it before every step and command that touches the folder, except the first
     * rules run, a rebuild and a removal: there the folder may rightly be missing or broken.
     */
    readonly validate: (run: Run) => Effect.Effect<Stop | null, MergeFailure>;
  }
>()("t3/plusplus/upstreamMerge/modules/FolderModule") {}

export class RulesModule extends Context.Service<
  RulesModule,
  {
    readonly run: (run: Run) => Effect.Effect<Outcome, MergeFailure>;
    /**
     * Calls `CleanupModule.remove` and `DecisionsModule.reapply` itself. Bounds its scripts in
     * time, because a rebuild cannot be cancelled.
     */
    readonly rebuild: (run: Run) => Effect.Effect<Outcome, MergeFailure>;
  }
>()("t3/plusplus/upstreamMerge/modules/RulesModule") {}

export class DecisionsModule extends Context.Service<
  DecisionsModule,
  {
    readonly content: (run: Run, path: string) => Effect.Effect<ItemContent, MergeFailure>;
    readonly decide: (run: Run, input: DecideInput) => RunResult;
    readonly decideMany: (run: Run, input: DecideManyInput) => RunResult;
    /** Writes the results, stages them and marks the items locked. */
    readonly lock: (run: Run, paths: ReadonlyArray<string> | "all") => RunResult;
    /** The answer `ai` to a reopen request. */
    readonly reopenForAi: (run: Run, path: string) => RunResult;
    /** The answer `me` to a reopen request. */
    readonly reopenForUser: (run: Run, path: string) => RunResult;
    /** After a rebuild. A choice whose inputs moved is reopened. */
    readonly reapply: (run: Run) => RunResult;
    /**
     * Reads AI results. Leaves `assigned: "you"` undecided and restores a locked item AI changed,
     * except for purpose `checks` and `ci`: that fix was asked for, so it updates `result`.
     */
    readonly settleFromFolder: (run: Run) => RunResult;
  }
>()("t3/plusplus/upstreamMerge/modules/DecisionsModule") {}

export class ChecksModule extends Context.Service<
  ChecksModule,
  {
    readonly install: (run: Run) => RunResult;
    /**
     * Checks that the install is complete and redoes it if not, because a restart can cut it off.
     */
    readonly run: (run: Run, fixedBy?: "you" | "ai") => Effect.Effect<Outcome, MergeFailure>;
    readonly saveFix: (run: Run, files: ReadonlyArray<FixedFile>) => RunResult;
    /** Makes, adopts or amends the merge commit. */
    readonly commit: (run: Run) => Effect.Effect<Outcome, MergeFailure>;
  }
>()("t3/plusplus/upstreamMerge/modules/ChecksModule") {}

export interface AgentItem {
  readonly item: Item;
  readonly content: ItemContent;
}

export interface AgentRequest {
  readonly kind: Request["kind"];
  readonly path: string;
  readonly text: string;
  readonly options: ReadonlyArray<string>;
}

/**
 * Functions that need `ThreadServices` are called by the handlers, the others by the service. The
 * service ends a thread call after 2 minutes, so a call must be safe to repeat, and interruptible
 * while it waits.
 */
export class AiModule extends Context.Service<
  AiModule,
  {
    readonly start: (
      run: Run,
      purpose: AiPurpose,
      model?: ModelSelection,
    ) => RunResult<ThreadServices>;
    readonly resume: (run: Run) => RunResult<ThreadServices>;
    /** `request.answer` is set. */
    readonly answer: (run: Run, request: Request) => RunResult<ThreadServices>;
    readonly takeBack: (run: Run) => RunResult<ThreadServices>;
    /**
     * Ends the turn and detaches every session, idle ones too. Waits at most 60 seconds for the
     * turn to end and saves an `ai.state` other than `working` before it returns:
     * `CleanupModule.remove` reads that state. Idempotent.
     */
    readonly stop: (run: Run) => RunResult<ThreadServices>;
    readonly archive: (run: Run) => RunResult<ThreadServices>;
    /**
     * For purpose `checks` and `ci` it settles the folder and saves `ai.state: "finished"` once the
     * turn ends. The service then runs the checks; this never runs them itself.
     */
    readonly watch: (run: Run) => RunResult;
    readonly agent: {
      readonly item: (run: Run, path: string) => Effect.Effect<AgentItem, MergeFailure>;
      readonly resolved: (run: Run, path: string) => RunResult;
      readonly ask: (run: Run, request: AgentRequest) => RunResult;
    };
  }
>()("t3/plusplus/upstreamMerge/modules/AiModule") {}

export class FactsModule extends Context.Service<
  FactsModule,
  {
    /** Reads git and GitHub and writes nothing. */
    readonly read: (run: Run) => Effect.Effect<Facts, MergeFailure>;
  }
>()("t3/plusplus/upstreamMerge/modules/FactsModule") {}

export class ShipModule extends Context.Service<
  ShipModule,
  {
    readonly push: (run: Run, sha: Sha) => RunResult;
    readonly openPullRequest: (run: Run) => RunResult;
    readonly merge: (run: Run, sha: Sha) => RunResult;
    /**
     * Never sets stage `ready` with an empty `requiredChecks`, because `mergeIntoMain` then refuses.
     */
    readonly refresh: (run: Run) => RunResult;
  }
>()("t3/plusplus/upstreamMerge/modules/ShipModule") {}

export class CleanupModule extends Context.Service<
  CleanupModule,
  {
    /**
     * Asks `RunStore.byWorktree` who owns the folder. When that fails, ownership is not proven:
     * fail too, and never fall back to `ownedBy: "pattern"`.
     */
    readonly inspect: (path: string) => Effect.Effect<Leftover, MergeFailure>;
    readonly remove: (run: Run, reason: RemovalReason) => Effect.Effect<Outcome, MergeFailure>;
    /** Null or kept means removed; a loss means nothing was removed and must be confirmed. */
    readonly clear: (
      leftover: Leftover,
      confirmed: Loss | undefined,
    ) => Effect.Effect<Loss | { readonly kept: ReadonlyArray<string> } | null, MergeFailure>;
    /** The service calls it once at boot. */
    readonly resumeDeletes: () => Effect.Effect<void, MergeFailure>;
  }
>()("t3/plusplus/upstreamMerge/modules/CleanupModule") {}

/** What an agent sees of a run: no path events, results or tool output. */
export const AgentStatus = Schema.Struct({
  runId: RunId,
  tag: Tag,
  step: Step,
  status: Status,
  worktreePath: Schema.String,
  branch: Schema.String,
  progress: Schema.optionalKey(Progress),
  counts: Schema.Struct({
    total: Schema.Int,
    you: Schema.Int,
    ai: Schema.Int,
    forAi: Schema.Int,
    undecided: Schema.Int,
    waiting: Schema.Int,
  }),
  /** The thread that works on the merge. */
  threadId: Schema.optionalKey(ThreadId),
  stop: Schema.optionalKey(Stop),
  /** Unresolved only. */
  items: Schema.Array(Item.mapFields(Struct.pick(["path", "kind", "title"]))),
  /** Unanswered only. */
  requests: Schema.Array(Request),
});
export type AgentStatus = typeof AgentStatus.Type;
