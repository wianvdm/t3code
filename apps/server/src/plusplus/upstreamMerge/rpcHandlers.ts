import {
  type AiInput,
  type AnswerRequestInput,
  type DecideInput,
  type DecideManyInput,
  type FixBlockerInput,
  type ItemInput,
  type MergeFailure,
  type ProjectInput,
  type Run,
  type RunInput,
  type RunRevision,
  type SaveFixInput,
  type SetOfferInput,
  type ShaInput,
  type StartInput,
  UPSTREAM_MERGE_WS_METHODS,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { AiModule, type ThreadServices } from "./modules.ts";
import { type RemovalThreads, UpstreamMergeService } from "./UpstreamMergeService.ts";

type Service = UpstreamMergeService["Service"];
type Ai = AiModule["Service"];

const revisionOf = ({ runId, revision }: Run): RunRevision => ({ runId, revision });

const runCommand = (command: (service: Service) => Effect.Effect<Run, MergeFailure>) =>
  UpstreamMergeService.use(command).pipe(Effect.map(revisionOf));

const threadCommand = (
  command: (service: Service, ai: Ai) => Effect.Effect<Run, MergeFailure, ThreadServices>,
) =>
  UpstreamMergeService.use((service) => AiModule.use((ai) => command(service, ai))).pipe(
    Effect.map(revisionOf),
  );

/** A run the user decided alone never had a thread. */
const removalThreads = (ai: Ai): RemovalThreads<ThreadServices> => ({
  stop: (run) => (run.ai === undefined ? Effect.succeed(run) : ai.stop(run)),
  archive: (run) => (run.ai === undefined ? Effect.succeed(run) : ai.archive(run)),
});

export const handlers = {
  [UPSTREAM_MERGE_WS_METHODS.subscribe]: (input: ProjectInput) =>
    Stream.unwrap(Effect.map(UpstreamMergeService, (service) => service.subscribe(input))),
  [UPSTREAM_MERGE_WS_METHODS.checkRelease]: (input: ProjectInput) =>
    UpstreamMergeService.use((service) => service.checkRelease(input)),
  [UPSTREAM_MERGE_WS_METHODS.setOffer]: (input: SetOfferInput) =>
    UpstreamMergeService.use((service) => service.setOffer(input)),
  [UPSTREAM_MERGE_WS_METHODS.fixBlocker]: (input: FixBlockerInput) =>
    UpstreamMergeService.use((service) => service.fixBlocker(input)),
  [UPSTREAM_MERGE_WS_METHODS.cancelFix]: (input: ProjectInput) =>
    UpstreamMergeService.use((service) => service.cancelFix(input)),
  [UPSTREAM_MERGE_WS_METHODS.start]: (input: StartInput) =>
    threadCommand((service, ai) => service.start(input, removalThreads(ai))),
  [UPSTREAM_MERGE_WS_METHODS.itemContent]: (input: ItemInput) =>
    UpstreamMergeService.use((service) => service.itemContent(input)),
  [UPSTREAM_MERGE_WS_METHODS.decide]: (input: DecideInput) =>
    runCommand((service) => service.decide(input)),
  [UPSTREAM_MERGE_WS_METHODS.decideMany]: (input: DecideManyInput) =>
    runCommand((service) => service.decideMany(input)),
  [UPSTREAM_MERGE_WS_METHODS.finishItem]: (input: ItemInput) =>
    runCommand((service) => service.finishItem(input)),
  [UPSTREAM_MERGE_WS_METHODS.handToAi]: (input: AiInput) =>
    threadCommand((service, ai) =>
      service.handToAi(input, (run) => ai.start(run, "items", input.model)),
    ),
  [UPSTREAM_MERGE_WS_METHODS.answerRequest]: (input: AnswerRequestInput) =>
    threadCommand((service, ai) => service.answerRequest(input, ai.answer)),
  [UPSTREAM_MERGE_WS_METHODS.takeBack]: (input: RunInput) =>
    threadCommand((service, ai) => service.takeBack(input, ai.takeBack)),
  [UPSTREAM_MERGE_WS_METHODS.continueToChecks]: (input: RunInput) =>
    runCommand((service) => service.continueToChecks(input)),
  [UPSTREAM_MERGE_WS_METHODS.runChecks]: (input: RunInput) =>
    runCommand((service) => service.runChecks(input)),
  [UPSTREAM_MERGE_WS_METHODS.saveFix]: (input: SaveFixInput) =>
    runCommand((service) => service.saveFix(input)),
  [UPSTREAM_MERGE_WS_METHODS.askAiToFix]: (input: AiInput) =>
    threadCommand((service, ai) =>
      service.askAiToFix(input, (run) =>
        ai.start(run, run.ship?.stage === "ci-failed" ? "ci" : "checks", input.model),
      ),
    ),
  [UPSTREAM_MERGE_WS_METHODS.commit]: (input: RunInput) =>
    runCommand((service) => service.commit(input)),
  [UPSTREAM_MERGE_WS_METHODS.continueToShip]: (input: RunInput) =>
    runCommand((service) => service.continueToShip(input)),
  [UPSTREAM_MERGE_WS_METHODS.push]: (input: ShaInput) =>
    runCommand((service) => service.push(input)),
  [UPSTREAM_MERGE_WS_METHODS.openPullRequest]: (input: RunInput) =>
    runCommand((service) => service.openPullRequest(input)),
  [UPSTREAM_MERGE_WS_METHODS.mergeIntoMain]: (input: ShaInput) =>
    runCommand((service) => service.mergeIntoMain(input)),
  [UPSTREAM_MERGE_WS_METHODS.cancel]: (input: RunInput) =>
    runCommand((service) => service.cancel(input)),
  [UPSTREAM_MERGE_WS_METHODS.continueRun]: (input: RunInput) =>
    threadCommand((service, ai) =>
      service.continueRun(input, { resume: ai.resume, ...removalThreads(ai) }),
    ),
  [UPSTREAM_MERGE_WS_METHODS.rebuild]: (input: RunInput) =>
    threadCommand((service, ai) => service.rebuild(input, removalThreads(ai).stop)),
  [UPSTREAM_MERGE_WS_METHODS.discard]: (input: RunInput) =>
    threadCommand((service, ai) => service.discard(input, removalThreads(ai).stop)),
  [UPSTREAM_MERGE_WS_METHODS.close]: (input: RunInput) =>
    threadCommand((service, ai) => service.close(input, removalThreads(ai))),
  [UPSTREAM_MERGE_WS_METHODS.markSeen]: (input: RunInput) =>
    runCommand((service) => service.markSeen(input)),
  [UPSTREAM_MERGE_WS_METHODS.stopOutput]: (input: RunInput) =>
    UpstreamMergeService.use((service) => service.stopOutput(input)),
};

export const RPC_AGGREGATES = {
  [UPSTREAM_MERGE_WS_METHODS.subscribe]: "plusplus",
  [UPSTREAM_MERGE_WS_METHODS.checkRelease]: "plusplus",
  [UPSTREAM_MERGE_WS_METHODS.setOffer]: "plusplus",
  [UPSTREAM_MERGE_WS_METHODS.fixBlocker]: "plusplus",
  [UPSTREAM_MERGE_WS_METHODS.cancelFix]: "plusplus",
  [UPSTREAM_MERGE_WS_METHODS.start]: "plusplus",
  [UPSTREAM_MERGE_WS_METHODS.itemContent]: "plusplus",
  [UPSTREAM_MERGE_WS_METHODS.decide]: "plusplus",
  [UPSTREAM_MERGE_WS_METHODS.decideMany]: "plusplus",
  [UPSTREAM_MERGE_WS_METHODS.finishItem]: "plusplus",
  [UPSTREAM_MERGE_WS_METHODS.handToAi]: "plusplus",
  [UPSTREAM_MERGE_WS_METHODS.answerRequest]: "plusplus",
  [UPSTREAM_MERGE_WS_METHODS.takeBack]: "plusplus",
  [UPSTREAM_MERGE_WS_METHODS.continueToChecks]: "plusplus",
  [UPSTREAM_MERGE_WS_METHODS.runChecks]: "plusplus",
  [UPSTREAM_MERGE_WS_METHODS.saveFix]: "plusplus",
  [UPSTREAM_MERGE_WS_METHODS.askAiToFix]: "plusplus",
  [UPSTREAM_MERGE_WS_METHODS.commit]: "plusplus",
  [UPSTREAM_MERGE_WS_METHODS.continueToShip]: "plusplus",
  [UPSTREAM_MERGE_WS_METHODS.push]: "plusplus",
  [UPSTREAM_MERGE_WS_METHODS.openPullRequest]: "plusplus",
  [UPSTREAM_MERGE_WS_METHODS.mergeIntoMain]: "plusplus",
  [UPSTREAM_MERGE_WS_METHODS.cancel]: "plusplus",
  [UPSTREAM_MERGE_WS_METHODS.continueRun]: "plusplus",
  [UPSTREAM_MERGE_WS_METHODS.rebuild]: "plusplus",
  [UPSTREAM_MERGE_WS_METHODS.discard]: "plusplus",
  [UPSTREAM_MERGE_WS_METHODS.close]: "plusplus",
  [UPSTREAM_MERGE_WS_METHODS.markSeen]: "plusplus",
  [UPSTREAM_MERGE_WS_METHODS.stopOutput]: "plusplus",
} as const;
