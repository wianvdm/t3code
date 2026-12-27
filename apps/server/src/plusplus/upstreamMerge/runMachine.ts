import type { ProjectId } from "@t3tools/contracts";
import type {
  Access,
  AiInput,
  AnswerRequestInput,
  DecideInput,
  DecideManyInput,
  FixBlockerInput,
  ItemInput,
  MergeFailure,
  Pins,
  ProjectInput,
  Release,
  Run,
  RunId,
  RunInput,
  SaveFixInput,
  SetOfferInput,
  ShaInput,
  StartInput,
} from "@t3tools/contracts/plusplus/upstreamMerge";

import { notBuiltFailure, type Outcome } from "./modules.ts";

interface ProjectCommandInputs {
  readonly checkRelease: ProjectInput;
  readonly setOffer: SetOfferInput;
  readonly fixBlocker: FixBlockerInput;
  readonly cancelFix: ProjectInput;
  readonly start: StartInput;
}

interface RunCommandInputs {
  readonly itemContent: ItemInput;
  readonly decide: DecideInput;
  readonly decideMany: DecideManyInput;
  readonly finishItem: ItemInput;
  readonly handToAi: AiInput;
  readonly answerRequest: AnswerRequestInput;
  readonly takeBack: RunInput;
  readonly continueToChecks: RunInput;
  readonly runChecks: RunInput;
  readonly saveFix: SaveFixInput;
  readonly askAiToFix: AiInput;
  readonly commit: RunInput;
  readonly continueToShip: RunInput;
  readonly push: ShaInput;
  readonly openPullRequest: RunInput;
  readonly mergeIntoMain: ShaInput;
  readonly cancel: RunInput;
  readonly continueRun: RunInput;
  readonly rebuild: RunInput;
  readonly discard: RunInput;
  readonly close: RunInput;
  readonly markSeen: RunInput;
  readonly stopOutput: RunInput;
}

type CommandOf<Inputs> = {
  readonly [Name in keyof Inputs]: { readonly name: Name; readonly input: Inputs[Name] };
}[keyof Inputs];

export type ProjectCommand = CommandOf<ProjectCommandInputs>;
export type RunCommand = CommandOf<RunCommandInputs>;

const notBuilt = (): never => {
  throw notBuiltFailure;
};

/**
 * `denied` refuses everything. `unknown` refuses what needs GitHub: checkRelease, fixBlocker of kind
 * history, push, openPullRequest and mergeIntoMain.
 */
export const checkAccess: (
  command: ProjectCommand | RunCommand,
  access: Access,
) => MergeFailure | null = notBuilt;

/** `run` is the project's current run. */
export const checkProjectCommand: (
  command: ProjectCommand,
  state: { readonly release: Release; readonly run: Run | null },
) => MergeFailure | null = notBuilt;

export const checkRunCommand: (command: RunCommand, run: Run) => MergeFailure | null = notBuilt;

export const createRun: (input: {
  readonly runId: RunId;
  readonly projectId: ProjectId;
  readonly forkCheckoutPath: string;
  readonly tag: string;
  readonly release: Release;
  readonly pins: Pins;
  readonly now: string;
}) => Run = notBuilt;

/**
 * The state to save when an accepted command starts, before its module is called. Commands whose
 * module makes the whole change return the same `run` object.
 */
export const acceptCommand: (command: RunCommand, run: Run, now: string) => Run = notBuilt;

export const applyOutcome: (run: Run, outcome: Outcome, now: string) => Run = notBuilt;

/** Returns the same `run` object when a restart changes nothing in it. */
export const applyRestart: (run: Run, now: string) => Run = notBuilt;
