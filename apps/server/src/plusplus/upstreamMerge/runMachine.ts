import type { ProjectId } from "@t3tools/contracts";
import {
  type Access,
  type AiInput,
  type AnswerRequestInput,
  type Checks,
  type DecideInput,
  type DecideManyInput,
  type FixBlockerInput,
  type Item,
  type ItemInput,
  LEAVE_TO_ME,
  MergeFailure,
  type Pins,
  type ProjectInput,
  type Release,
  type Removal,
  type RemovalReason,
  ReopenAnswer,
  type Run,
  type RunId,
  type RunInput,
  type SaveFixInput,
  type SetOfferInput,
  type ShaInput,
  type StartInput,
  type Status,
  type Step,
  type Stop,
  Tag,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import * as Schema from "effect/Schema";

import type { Outcome } from "./modules.ts";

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

type FailureCode = MergeFailure["code"];

const refuse = (code: FailureCode, message: string) => new MergeFailure({ code, message });
const invalid = (message = "That is not possible in the current state of the merge.") =>
  refuse("invalid_state", message);
const allowedIf = (allowed: boolean) => (allowed ? null : invalid());

const needsGitHub = (command: ProjectCommand | RunCommand) => {
  if (command.name === "fixBlocker") return command.input.kind === "history";
  return ["checkRelease", "push", "openPullRequest", "mergeIntoMain"].includes(command.name);
};

/**
 * `denied` refuses everything. `unknown` refuses what needs GitHub: checkRelease, fixBlocker of kind
 * history, push, openPullRequest and mergeIntoMain.
 */
export const checkAccess: (
  command: ProjectCommand | RunCommand,
  access: Access,
) => MergeFailure | null = (command, access) => {
  if (access === "denied") return refuse("access_denied", "You may not merge upstream here.");
  if (access === "unknown" && needsGitHub(command)) {
    return refuse("access_unknown", "Could not check your GitHub access.");
  }
  return null;
};

interface ProjectState {
  readonly release: Release;
  readonly run: Run | null;
}

const checkOfferedTag = (release: Release, tag: string) =>
  release.tag === tag ? null : refuse("invalid_tag", `${tag} is not the offered release.`);

const checkFixBlocker = (release: Release, kind: FixBlockerInput["kind"]) => {
  const fixable = kind === "history" || kind === "folder";
  const blocker = release.state === "blocked" ? release.blocker : undefined;
  return allowedIf(fixable && blocker?.kind === kind && blocker.fix !== "running");
};

const SLOT_GIVEN_UP_BY_START: ReadonlyArray<Status> = ["done", "discarded"];

const isReleaseTag = Schema.is(Tag);

const checkStart = ({ release, run }: ProjectState, tag: string) => {
  if (!isReleaseTag(tag)) return refuse("invalid_tag", "The tag must look like v1.2.3.");
  if (run !== null && !SLOT_GIVEN_UP_BY_START.includes(run.status)) {
    return refuse("run_active", "A merge is already running.");
  }
  if (release.state === "blocked") return refuse("blocked", "The release cannot be merged yet.");
  if (release.state !== "ready") return invalid("No release is ready to merge.");
  return checkOfferedTag(release, tag);
};

/** `run` is the project's current run. */
export const checkProjectCommand: (
  command: ProjectCommand,
  state: { readonly release: Release; readonly run: Run | null },
) => MergeFailure | null = (command, state) => {
  switch (command.name) {
    case "checkRelease":
      return null;
    case "setOffer":
      return checkOfferedTag(state.release, command.input.tag);
    case "fixBlocker":
      return checkFixBlocker(state.release, command.input.kind);
    case "cancelFix":
      return allowedIf(state.release.blocker?.fix === "running");
    case "start":
      return checkStart(state, command.input.tag);
  }
};

const isAt = (run: Run, step: Step, status: Status) => run.step === step && run.status === status;
/** The AI step, where the thread and the user work at once. */
const isInAiStep = (run: Run) =>
  run.step === "ai" && (run.status === "running" || run.status === "waiting");
const isUndecided = (item: Item) => item.decision === undefined;
const findItem = (run: Run, path: string) => run.items.find((item) => item.path === path);

const checkUnlocked = (item: Item | undefined) => {
  if (item === undefined) return invalid("This merge has no such item.");
  return item.locked ? refuse("locked", "This choice can no longer change.") : null;
};

const checkDecide = (run: Run, { path, revision }: DecideInput) => {
  if (!isAt(run, "decide", "waiting") && !isInAiStep(run)) return invalid();
  const item = findItem(run, path);
  const failure = checkUnlocked(item);
  if (failure !== null) return failure;
  return item?.revision === revision
    ? null
    : refuse("stale", "This item changed. Look at it again.");
};

const checkDecideMany = (run: Run, { paths }: DecideManyInput) =>
  allowedIf(
    isAt(run, "decide", "waiting") && paths.every((path) => findItem(run, path) !== undefined),
  );

const checkFinishItem = (run: Run, { path }: ItemInput) => {
  if (!isInAiStep(run)) return invalid();
  const item = findItem(run, path);
  return checkUnlocked(item) ?? allowedIf(item?.decision !== undefined);
};

const isReopenAnswer = Schema.is(ReopenAnswer);

const checkAnswer = (run: Run, { requestId, answer }: AnswerRequestInput) => {
  if (run.status !== "running" && run.status !== "waiting") return invalid();
  const request = run.ai?.requests.find((candidate) => candidate.id === requestId);
  if (request === undefined || request.answer !== undefined) {
    return invalid("That question is not open.");
  }
  if (request.kind === "reopen") return allowedIf(isReopenAnswer(answer));
  return allowedIf(answer === LEAVE_TO_ME || request.options.includes(answer));
};

const checkRunChecks = (run: Run) => {
  const openRequest = run.ai?.requests.some((request) => request.answer === undefined) === true;
  const ready = isAt(run, "ai", "waiting") || isAt(run, "checks", "waiting");
  return allowedIf(ready && !openRequest && !run.items.some(isUndecided));
};

const checkFixRequest = (run: Run) => {
  const checksFailed = run.step === "checks" && run.checks.state === "failed";
  const ciFailed = run.step === "ship" && run.ship?.stage === "ci-failed";
  return allowedIf(run.status === "waiting" && (checksFailed || ciFailed));
};

const checkPush = (run: Run, { sha }: ShaInput) => {
  const pushable = run.ship?.stage === "push" || run.ship?.stage === "push-fix";
  if (!isAt(run, "ship", "waiting") || !pushable) return invalid();
  if (run.checks.state !== "passed" || run.commit === undefined) return invalid();
  return run.commit.sha === sha ? null : refuse("stale", "The merge commit changed.");
};

const checkOpenPullRequest = (run: Run) => {
  const noneOpen = run.ship?.stage === "open-pr" || run.ship?.stage === "pr-closed";
  return allowedIf(isAt(run, "ship", "waiting") && noneOpen);
};

const checkMergeIntoMain = (run: Run, { sha }: ShaInput) => {
  if (!isAt(run, "ship", "waiting") || run.ship?.stage !== "ready") return invalid();
  if (run.ship.pushedSha !== sha) return refuse("stale", "The pull request head moved.");
  const required = run.ship.requiredChecks;
  return allowedIf(required.length > 0 && required.every((check) => check.state === "passed"));
};

const checkContinue = (run: Run) => {
  const retryable = run.status === "stopped" && run.stop?.action === "retry";
  const failedRemoval = run.status === "removing" && run.removal?.error !== undefined;
  return allowedIf(run.status === "interrupted" || retryable || failedRemoval);
};

const checkRebuild = (run: Run) => {
  const mainMoved = isAt(run, "ship", "waiting") && run.ship?.stage === "main-moved";
  return allowedIf(run.status === "stopped" || mainMoved);
};

const DISCARDABLE: ReadonlyArray<Status> = ["running", "waiting", "stopped", "interrupted"];

const checkDiscard = (run: Run) => {
  if (!DISCARDABLE.includes(run.status) || run.ship?.mergedAt !== undefined) return invalid();
  const pushed = run.ship?.pushedSha !== undefined || run.facts["branch-pushed"].state === "yes";
  if (!pushed || run.ship?.stage === "pr-closed") return null;
  return invalid("The branch is already pushed. Close it on GitHub instead.");
};

type RunCheck<Input> = (run: Run, input: Input) => MergeFailure | null;

const RUN_CHECKS: { readonly [Name in keyof RunCommandInputs]: RunCheck<RunCommandInputs[Name]> } =
  {
    itemContent: (run, { path }) => {
      const folderGone = run.status === "removing" || run.status === "discarded";
      return allowedIf(run.step !== "rules" && !folderGone && findItem(run, path) !== undefined);
    },
    decide: checkDecide,
    decideMany: checkDecideMany,
    finishItem: checkFinishItem,
    handToAi: (run) => allowedIf(isAt(run, "decide", "waiting") && run.items.some(isUndecided)),
    answerRequest: checkAnswer,
    takeBack: (run) => allowedIf(isAt(run, "ai", "stopped")),
    continueToChecks: (run) =>
      allowedIf(isAt(run, "decide", "waiting") && !run.items.some(isUndecided)),
    runChecks: checkRunChecks,
    saveFix: checkFixRequest,
    askAiToFix: checkFixRequest,
    commit: (run) => allowedIf(isAt(run, "checks", "waiting") && run.checks.state === "passed"),
    continueToShip: (run) => allowedIf(isAt(run, "commit", "waiting") && run.commit !== undefined),
    push: checkPush,
    openPullRequest: checkOpenPullRequest,
    mergeIntoMain: checkMergeIntoMain,
    cancel: (run) => allowedIf(run.status === "running" && run.step !== "ai"),
    continueRun: checkContinue,
    rebuild: checkRebuild,
    discard: checkDiscard,
    close: (run) => allowedIf(run.status === "done" || run.status === "discarded"),
    markSeen: (run) => allowedIf(run.status === "done"),
    stopOutput: (run) => allowedIf(run.stop?.hasOutput === true),
  };

export const checkRunCommand: (command: RunCommand, run: Run) => MergeFailure | null = (
  command,
  run,
) => {
  if (run.status === "closed") return invalid("This merge is closed.");
  // TypeScript cannot correlate the looked-up check with its own command's input.
  const check = RUN_CHECKS[command.name] as RunCheck<RunCommand["input"]>;
  return check(run, command.input);
};

const factsAll = (state: "unknown" | "no"): Run["facts"] => ({
  "no-conflicts": { state },
  "checks-pass": { state },
  "merge-commit": { state },
  "branch-pushed": { state },
  "pr-open": { state },
  "ci-green": { state },
  "tag-in-main": { state },
});

export const createRun: (input: {
  readonly runId: RunId;
  readonly projectId: ProjectId;
  readonly forkCheckoutPath: string;
  readonly tag: string;
  readonly release: Release;
  readonly pins: Pins;
  readonly now: string;
}) => Run = ({ runId, projectId, forkCheckoutPath, tag, release, pins, now }) => ({
  version: 2,
  revision: 1,
  runId,
  projectId,
  tag,
  ...(release.previousTag === undefined ? {} : { previousTag: release.previousTag }),
  ...(release.trial === undefined ? {} : { estimate: release.trial.estimate }),
  forkCheckoutPath,
  // A sibling of the checkout, named as the old flow names it.
  worktreePath: `${forkCheckoutPath.replace(/[\\/]+$/, "")}-upstream-sync-${tag}`,
  branch: `sync/upstream-${tag}`,
  pins,
  step: "rules",
  status: "running",
  startedAt: now,
  stepStartedAt: now,
  updatedAt: now,
  items: [],
  checks: { state: "not-run", results: [] },
  facts: factsAll("unknown"),
  activity: [],
});

interface Position {
  readonly step: Step;
  readonly status: Status;
  readonly now: string;
}

/** Leaves behind whatever stopped the run or was in flight. */
const moveTo = (run: Run, { step, status, now }: Position): Run => {
  const { stop: _stop, progress: _progress, removal: _removal, ...rest } = run;
  const stepStartedAt = step === run.step ? run.stepStartedAt : now;
  return { ...rest, step, status, stepStartedAt };
};

const startRemoval = (run: Run, reason: RemovalReason, now: string): Run => ({
  ...moveTo(run, { step: run.step, status: "removing", now }),
  removal: { reason, stage: "stop-work", from: { step: run.step, status: run.status } },
});

/** The remote branch survives a rebuild, so the next push needs its lease and discard stays shut. */
const pushedShip = (ship: Run["ship"]): Pick<Run, "ship"> => {
  if (ship?.pushedSha === undefined) return {};
  const { mergedAt: _mergedAt, ...pushed } = ship;
  return { ship: { ...pushed, stage: "push-fix", requiredChecks: [] } };
};

const startRebuild = (run: Run, now: string): Run => {
  const { ship, ...rest } = startRemoval(run, "rebuild", now);
  return { ...rest, ...pushedShip(ship), checks: { state: "not-run", results: [] } };
};

const withChecks = (run: Run, state: Checks["state"]): Run => ({
  ...run,
  checks: { ...run.checks, state },
});

const withoutRunningChecks = (run: Run) =>
  run.checks.state === "running" ? withChecks(run, "not-run") : run;

const startChecks = (run: Run, now: string) =>
  withChecks(moveTo(run, { step: "checks", status: "running", now }), "running");

const startShip = (run: Run, now: string): Run => {
  const stage = run.ship?.pushedSha === undefined ? "push" : "push-fix";
  const ship = run.ship ?? { requiredChecks: [] };
  return { ...moveTo(run, { step: "ship", status: "waiting", now }), ship: { ...ship, stage } };
};

const cancelRun = (run: Run, now: string): Run => {
  const stop: Stop = {
    step: run.step,
    code: "cancelled",
    lines: [],
    action: "retry",
    hasOutput: false,
  };
  const stopped = moveTo(run, { step: run.step, status: "stopped", now });
  return { ...withoutRunningChecks(stopped), stop };
};

const retryRemoval = (run: Run, removal: Removal): Run => {
  const { error: _error, lockedPath: _lockedPath, ...retried } = removal;
  return { ...run, removal: retried };
};

/** Whether the work to continue belongs to the thread, which resumes it itself. */
const isThreadWork = (run: Run) => {
  if (run.step === "ai") return true;
  if (run.ai === undefined || run.ai.state === "finished") return false;
  if (run.step === "checks") return run.ai.purpose === "checks" && run.checks.state === "failed";
  return run.step === "ship" && run.ai.purpose === "ci" && run.ship?.stage === "ci-failed";
};

/** Steps whose work the service runs; the others wait for the user. */
const SERVICE_STEPS: ReadonlyArray<Step> = ["rules", "checks", "commit"];

const continueRun = (run: Run, now: string): Run => {
  if (run.status === "removing" && run.removal !== undefined) return retryRemoval(run, run.removal);
  if (isThreadWork(run)) return run;
  const status = SERVICE_STEPS.includes(run.step) ? "running" : "waiting";
  const moved = moveTo(run, { step: run.step, status, now });
  return run.step === "checks" ? withChecks(moved, "running") : moved;
};

/**
 * The state to save when an accepted command starts, before its module is called. Commands whose
 * module makes the whole change return the same `run` object.
 */
export const acceptCommand: (command: RunCommand, run: Run, now: string) => Run = (
  command,
  run,
  now,
) => {
  switch (command.name) {
    case "continueToChecks":
      return moveTo(run, { step: "checks", status: "waiting", now });
    case "runChecks":
    case "saveFix":
      return startChecks(run, now);
    case "commit":
      return moveTo(run, { step: "commit", status: "running", now });
    case "continueToShip":
      return startShip(run, now);
    case "cancel":
      return cancelRun(run, now);
    case "continueRun":
      return continueRun(run, now);
    case "rebuild":
      return startRebuild(run, now);
    case "discard":
      return startRemoval(run, "discard", now);
    case "close":
      return run.status === "done"
        ? startRemoval(run, "close", now)
        : moveTo(run, { step: run.step, status: "closed", now });
    case "markSeen":
      return { ...run, seenAt: now };
    default:
      return run;
  }
};

const applyStop = (run: Run, stop: Stop, now: string): Run => {
  if (run.status === "removing" && run.removal !== undefined) {
    // A removal that failed keeps the slot and is retried as a removal.
    if (run.removal.reason !== "rebuild") {
      return { ...run, removal: { ...run.removal, error: stop.lines.join("\n") } };
    }
    const stopped = moveTo(run, { step: "rules", status: "stopped", now });
    return { ...stopped, stop: { ...stop, step: "rules", action: "rebuild" } };
  }
  const stopped = moveTo(run, { step: stop.step, status: "stopped", now });
  return { ...withoutRunningChecks(stopped), stop };
};

export const applyOutcome: (run: Run, outcome: Outcome, now: string) => Run = (
  run,
  outcome,
  now,
) => {
  if ("stopped" in outcome) return applyStop(run, outcome.stopped, now);
  const { next, status, patch } = outcome;
  const removal = status === "removing" ? run.removal : undefined;
  const applied = {
    ...moveTo(run, { step: next, status, now }),
    ...(removal === undefined ? {} : { removal }),
    ...patch,
    // Nothing is met once the folder and branch are gone.
    ...(status === "discarded" ? { facts: factsAll("no") } : {}),
  };
  if (next !== "land" || status !== "done" || patch?.outside !== true) return applied;
  const { commit: _commit, ...withoutCommit } = applied;
  return withoutCommit;
};

/** Returns the same `run` object when a restart changes nothing in it. */
export const applyRestart: (run: Run, now: string) => Run = (run) => {
  if (run.status !== "running") return run;
  const { progress: _progress, ...rest } = run;
  return { ...rest, status: "interrupted" };
};
