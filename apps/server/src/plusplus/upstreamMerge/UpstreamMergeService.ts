import type { ProjectId } from "@t3tools/contracts";
import type {
  AiInput,
  AnswerRequestInput,
  DecideInput,
  DecideManyInput,
  FixBlockerInput,
  ItemContent,
  ItemInput,
  MergeFailure,
  ProjectInput,
  Release,
  Request,
  Run,
  RunInput,
  SaveFixInput,
  SetOfferInput,
  ShaInput,
  StartInput,
  StopOutput,
  SubscriptionEvent,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { ProjectService } from "../facade.ts";
import { GitVcsDriver } from "../facade.server.ts";
import { UpstreamMergeAccessState } from "../UpstreamMergeAccess.ts";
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
  notBuilt,
  ReleaseModule,
  RulesModule,
  RunStore,
  ShipModule,
} from "./modules.ts";
import { MergeState } from "./runStore.ts";

/** A thread call the handler passes in, because only the handler has the thread services. */
export type ThreadCall<R> = (run: Run) => Effect.Effect<Run, MergeFailure, R>;

/** `stop` runs before the removal starts and prevents it by failing; `archive` runs once it is done. */
export interface RemovalThreads<R> {
  readonly stop: ThreadCall<R>;
  readonly archive: ThreadCall<R>;
}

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
    /** Calls `resume` only when the work to continue is the thread's: step `ai`, or an AI fix. */
    readonly continueRun: ThreadCommandMethod<RunInput>;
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

// The orchestration runtime is built on top of this service, so requiring a thread service here is a
// cycle. Handlers that need both take the thread services from their own context.
const make = Effect.gen(function* () {
  yield* MergeConfig;
  yield* UpstreamMergeAccessState;
  yield* ProjectService.ProjectService;
  yield* GitVcsDriver.GitVcsDriver;
  yield* RunStore;
  yield* MergeState;
  yield* ReleaseModule;
  yield* FolderModule;
  yield* RulesModule;
  yield* DecisionsModule;
  yield* ChecksModule;
  yield* AiModule;
  yield* FactsModule;
  yield* ShipModule;
  yield* CleanupModule;

  return UpstreamMergeService.of({
    subscribe: () => Stream.fromEffect(notBuilt()),
    checkRelease: notBuilt,
    setOffer: notBuilt,
    fixBlocker: notBuilt,
    cancelFix: notBuilt,
    start: notBuilt,
    itemContent: notBuilt,
    decide: notBuilt,
    decideMany: notBuilt,
    finishItem: notBuilt,
    handToAi: notBuilt,
    answerRequest: notBuilt,
    takeBack: notBuilt,
    askAiToFix: notBuilt,
    continueToChecks: notBuilt,
    runChecks: notBuilt,
    saveFix: notBuilt,
    commit: notBuilt,
    continueToShip: notBuilt,
    push: notBuilt,
    openPullRequest: notBuilt,
    mergeIntoMain: notBuilt,
    cancel: notBuilt,
    continueRun: notBuilt,
    rebuild: notBuilt,
    discard: notBuilt,
    close: notBuilt,
    markSeen: notBuilt,
    stopOutput: notBuilt,
    agent: {
      start: notBuilt,
      current: notBuilt,
      status: notBuilt,
      item: notBuilt,
      resolved: notBuilt,
      ask: notBuilt,
    },
  });
});

export const layer = Layer.effect(UpstreamMergeService, make);
