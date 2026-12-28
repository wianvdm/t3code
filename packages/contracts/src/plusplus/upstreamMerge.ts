import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
  ModelSelection,
  ProjectId,
  ThreadId,
} from "./facade.ts";

// Older and newer builds read the same state folder. After the first release only add optional
// fields and literals. A build ignores fields it does not know; a literal it does not know makes the
// file unreadable for it, which the snapshot lists under `unreadable`.

/** @public */
export const ACTIVITY_LIMIT = 50;
/** @public */
export const LISTED_FILES_LIMIT = 50;
/** @public */
export const CONTEXT_LINES_LIMIT = 20;

const TAG_PATTERN = /^v\d+\.\d+\.\d+$/;
const RUN_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export const Tag = Schema.String.check(Schema.isPattern(TAG_PATTERN));

/** Names a folder on the server, so it must not carry path separators. */
export const RunId = Schema.String.check(Schema.isPattern(RUN_ID_PATTERN));
export type RunId = typeof RunId.Type;

export const Sha = Schema.String;
export type Sha = typeof Sha.Type;

/** ISO 8601, UTC. */
const Time = Schema.String;

export const Step = Schema.Literals(["rules", "decide", "ai", "checks", "commit", "ship", "land"]);
export type Step = typeof Step.Type;

/** Only `discarded` and `closed` free the slot of the checkout. */
export const Status = Schema.Literals([
  "running",
  "waiting",
  "stopped",
  "interrupted",
  "done",
  "removing",
  "discarded",
  "closed",
]);
export type Status = typeof Status.Type;

export const Actor = Schema.Literals(["rule", "you", "ai", "app"]);
export type Actor = typeof Actor.Type;

export const FactName = Schema.Literals([
  "no-conflicts",
  "checks-pass",
  "merge-commit",
  "branch-pushed",
  "pr-open",
  "ci-green",
  "tag-in-main",
]);
export type FactName = typeof FactName.Type;

export const Progress = Schema.Struct({
  label: Schema.String,
  done: Schema.optionalKey(Schema.Int),
  total: Schema.optionalKey(Schema.Int),
});
export type Progress = typeof Progress.Type;

export const ItemKind = Schema.Literals([
  "both-changed",
  "needs-place",
  "upstream-deleted",
  "fork-test",
  "generated",
]);
export type ItemKind = typeof ItemKind.Type;

export const ChangeChoice = Schema.Literals(["upstream", "ours", "both", "custom"]);
export type ChangeChoice = typeof ChangeChoice.Type;

export const Choice = Schema.Literals([...ChangeChoice.literals, "reapply", "rebuild"]);
export type Choice = typeof Choice.Type;

export const ItemChange = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  line: Schema.Int,
  choice: Schema.optionalKey(ChangeChoice),
  /** Decided by the user before handoff. Only a reopen of the item clears it. */
  locked: Schema.optionalKey(Schema.Literal(true)),
});
export type ItemChange = typeof ItemChange.Type;

export const ItemDecision = Schema.Struct({
  /** An item settled by `rule` counts in no tally, not even the total. */
  by: Schema.Literals(["you", "ai", "rule"]),
  choice: Choice,
  /** Null when the settled result is that the file is gone. */
  result: Schema.NullOr(Sha),
  at: Time,
  /** The upstream changes this decision drops. */
  skipped: Schema.optionalKey(
    Schema.Struct({ whole: Schema.Boolean, labels: Schema.Array(Schema.String) }),
  ),
});
export type ItemDecision = typeof ItemDecision.Type;

/** One per path; `path` is the id. */
export const Item = Schema.Struct({
  path: Schema.String,
  kind: ItemKind,
  area: Schema.String.check(Schema.isMaxLength(60)),
  title: Schema.String.check(Schema.isMaxLength(120)),
  summary: Schema.String.check(Schema.isMaxLength(300)),
  /** Files that share a fork edit with this one. */
  groupPaths: Schema.optionalKey(Schema.Array(Schema.String)),
  canRebuild: Schema.optionalKey(Schema.Boolean),
  upstreamDeleted: Schema.optionalKey(Schema.Boolean),
  /** Null where that side has no file. */
  inputs: Schema.Struct({
    base: Schema.NullOr(Sha),
    ours: Schema.NullOr(Sha),
    theirs: Schema.NullOr(Sha),
  }),
  changes: Schema.Array(ItemChange),
  /** Blob of the saved `ChangeDecision` of every change with a choice; `changes` cannot hold them. */
  picks: Schema.optionalKey(Sha),
  decision: Schema.optionalKey(ItemDecision),
  /** `you` was taken back from AI, which must not touch it. */
  assigned: Schema.optionalKey(Schema.Literals(["ai", "you"])),
  /** Unfinished or reopened text, kept as a blob. It is not a decision. */
  draft: Schema.optionalKey(Sha),
  locked: Schema.optionalKey(Schema.Literal(true)),
  revision: Schema.Int,
});
export type Item = typeof Item.Type;

export const Request = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["question", "reopen"]),
  path: Schema.String,
  text: Schema.String,
  options: Schema.Array(Schema.String),
  askedAt: Time,
  /** A question takes one of its options or `leave-to-me`; a reopen takes `ai`, `keep` or `me`. */
  answer: Schema.optionalKey(Schema.Struct({ value: Schema.String, at: Time })),
});
export type Request = typeof Request.Type;

export const LEAVE_TO_ME = "leave-to-me";
export const ReopenAnswer = Schema.Literals(["ai", "keep", "me"]);
export type ReopenAnswer = typeof ReopenAnswer.Type;

export const Finding = Schema.Struct({
  path: Schema.optionalKey(Schema.String),
  line: Schema.optionalKey(Schema.Int),
  message: Schema.String,
  userOnly: Schema.optionalKey(Schema.Boolean),
  commands: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type Finding = typeof Finding.Type;

export const Check = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  state: Schema.Literals(["queued", "running", "passed", "failed", "skipped"]),
  startedAt: Schema.optionalKey(Time),
  endedAt: Schema.optionalKey(Time),
  url: Schema.optionalKey(Schema.String),
  findings: Schema.Array(Finding),
});
export type Check = typeof Check.Type;

export const StopCode = Schema.Literals([
  "git",
  "folder",
  "install",
  "tool",
  "ai",
  "github",
  "timeout",
  "cancelled",
]);
export type StopCode = typeof StopCode.Type;

export const Stop = Schema.Struct({
  step: Step,
  code: StopCode,
  /** The tool's own `fatal:` and `error:` lines. */
  lines: Schema.Array(Schema.String),
  action: Schema.Literals(["retry", "rebuild", "none"]),
  hasOutput: Schema.Boolean,
});
export type Stop = typeof Stop.Type;

export const RemovalReason = Schema.Literals(["discard", "close", "rebuild"]);
export type RemovalReason = typeof RemovalReason.Type;

export const Removal = Schema.Struct({
  reason: RemovalReason,
  stage: Schema.Literals(["stop-work", "folder", "branch", "verify"]),
  from: Schema.Struct({ step: Step, status: Status }),
  error: Schema.optionalKey(Schema.String),
  lockedPath: Schema.optionalKey(Schema.String),
});
export type Removal = typeof Removal.Type;

export const Pins = Schema.Struct({ baseSha: Sha, upstreamSha: Sha, mergeBaseSha: Sha });
export type Pins = typeof Pins.Type;

export const Checks = Schema.Struct({
  state: Schema.Literals(["not-run", "running", "failed", "passed"]),
  results: Schema.Array(Check),
  fixed: Schema.optionalKey(Schema.Struct({ you: Schema.Int, ai: Schema.Int })),
});
export type Checks = typeof Checks.Type;

export const AiPurpose = Schema.Literals(["items", "checks", "ci"]);
export type AiPurpose = typeof AiPurpose.Type;

export const AiWork = Schema.Struct({
  threadId: ThreadId,
  purpose: AiPurpose,
  state: Schema.Literals(["working", "waiting", "stopped", "finished"]),
  requests: Schema.Array(Request),
});
export type AiWork = typeof AiWork.Type;

export const MergeCommit = Schema.Struct({
  sha: Sha,
  parents: Schema.Tuple([Sha, Sha]),
  tree: Sha,
});
export type MergeCommit = typeof MergeCommit.Type;

const RunCommit = Schema.Struct({
  ...MergeCommit.fields,
  /** Made or amended outside the app; absent means the app's own. */
  byUser: Schema.optionalKey(Schema.Literal(true)),
});

export const Ship = Schema.Struct({
  stage: Schema.Literals([
    "push",
    "open-pr",
    "ci",
    "ci-failed",
    "push-fix",
    "pr-closed",
    "main-moved",
    "ready",
  ]),
  pushedSha: Schema.optionalKey(Sha),
  prNumber: Schema.optionalKey(Schema.Int),
  prUrl: Schema.optionalKey(Schema.String),
  openedAt: Schema.optionalKey(Time),
  mergedAt: Schema.optionalKey(Time),
  requiredChecks: Schema.Array(Check),
});
export type Ship = typeof Ship.Type;

export const Fact = Schema.Struct({
  state: Schema.Literals(["unknown", "no", "yes", "failed"]),
  evidence: Schema.optionalKey(Schema.String),
  checkedAt: Schema.optionalKey(Time),
});
export type Fact = typeof Fact.Type;

export const Facts = Schema.Struct({
  "no-conflicts": Fact,
  "checks-pass": Fact,
  "merge-commit": Fact,
  "branch-pushed": Fact,
  "pr-open": Fact,
  "ci-green": Fact,
  "tag-in-main": Fact,
} satisfies Record<FactName, typeof Fact>);
export type Facts = typeof Facts.Type;

export const Activity = Schema.Struct({ at: Time, by: Actor, text: Schema.String });
export type Activity = typeof Activity.Type;

const RunIdentity = Schema.Struct({
  version: Schema.Literal(2),
  /** One higher after every saved change. */
  revision: Schema.Int,
  runId: RunId,
  projectId: ProjectId,
});

const RunState = Schema.Struct({
  tag: Tag,
  forkCheckoutPath: Schema.String,
  worktreePath: Schema.String,
  branch: Schema.String,
  /** Read once at start and used by every step. */
  pins: Pins,
  step: Step,
  status: Status,
  startedAt: Time,
  stepStartedAt: Time,
  updatedAt: Time,
  items: Schema.Array(Item),
  checks: Checks,
  facts: Facts,
  /** The newest entries, newest last. */
  activity: Schema.Array(Activity).check(Schema.isMaxLength(ACTIVITY_LIMIT)),
});

const RunOptionalState = Schema.Struct({
  previousTag: Schema.String,
  progress: Progress,
  /** Files checked. */
  files: Schema.Int,
  /** Changes noted for information. */
  noted: Schema.Int,
  /** Copied from the trial at start. */
  estimate: Schema.Int,
  ai: AiWork,
  commit: RunCommit,
  ship: Ship,
  stop: Stop,
  removal: Removal,
  /** Finished elsewhere and recognised from the repository. */
  outside: Schema.Literal(true),
  /** The user saw the result, which hides the button. */
  seenAt: Time,
});

/** `<stateDir>/plusplus/upstream-merge/runs/<runId>/run.json`. */
export const Run = Schema.Struct({
  ...RunIdentity.fields,
  ...RunState.fields,
  ...RunOptionalState.mapFields(Struct.map(Schema.optionalKey)).fields,
});
export type Run = typeof Run.Type;

export const Trial = Schema.Struct({
  baseSha: Sha,
  upstreamSha: Sha,
  commits: Schema.Int,
  filesChanged: Schema.Int,
  filesBoth: Schema.Int,
  estimate: Schema.Int,
  durationMs: Schema.Int,
});
export type Trial = typeof Trial.Type;

export const BlockerKind = Schema.Literals(["history", "folder", "tools", "app-outdated"]);
export type BlockerKind = typeof BlockerKind.Type;

export const Blocker = Schema.Struct({
  kind: BlockerKind,
  message: Schema.String,
  /** The first files only; `fileCount` is the whole number. */
  files: Schema.optionalKey(
    Schema.Array(Schema.String).check(Schema.isMaxLength(LISTED_FILES_LIMIT)),
  ),
  fileCount: Schema.optionalKey(Schema.Int),
  /** Commits that no other ref holds, so removing the folder and its branch would lose them. */
  commits: Schema.optionalKey(Schema.Array(Sha)),
  fix: Schema.Literals(["idle", "running", "failed"]),
  progress: Schema.optionalKey(Progress),
  error: Schema.optionalKey(Schema.String),
});
export type Blocker = typeof Blocker.Type;

/** `<stateDir>/plusplus/upstream-merge/release.json`. One per server, shared by its projects. */
export const Release = Schema.Struct({
  state: Schema.Literals(["none", "checking", "ready", "blocked", "failed"]),
  tag: Schema.optionalKey(Schema.String),
  previousTag: Schema.optionalKey(Schema.String),
  publishedAt: Schema.optionalKey(Time),
  notesUrl: Schema.optionalKey(Schema.String),
  attention: Schema.Literals(["new", "quiet"]),
  checkedAt: Schema.optionalKey(Time),
  error: Schema.optionalKey(Schema.String),
  trial: Schema.optionalKey(Trial),
  blocker: Schema.optionalKey(Blocker),
  skipped: Schema.Array(Schema.String),
  mergedTag: Schema.optionalKey(Schema.String),
});
export type Release = typeof Release.Type;

export const Access = Schema.Literals(["allowed", "denied", "unknown"]);
export type Access = typeof Access.Type;

export const UnreadableFile = Schema.Struct({ path: Schema.String, error: Schema.String });
export type UnreadableFile = typeof UnreadableFile.Type;

export const Snapshot = Schema.TaggedStruct("snapshot", {
  access: Access,
  release: Release,
  run: Schema.NullOr(Run),
  unreadable: Schema.optionalKey(Schema.Array(UnreadableFile)),
});
export type Snapshot = typeof Snapshot.Type;

/**
 * The top-level fields that changed. `items` holds only the items that changed or are new, and null
 * means that an optional field is gone. An item cannot be removed by a delta: send the full run.
 */
export const RunDelta = Schema.Struct({
  ...RunState.mapFields(Struct.map(Schema.optionalKey)).fields,
  ...RunOptionalState.mapFields(Struct.map(Schema.NullOr)).mapFields(Struct.map(Schema.optionalKey))
    .fields,
});
export type RunDelta = typeof RunDelta.Type;

export const Changed = Schema.TaggedStruct("changed", {
  /**
   * The run's revision after the event, 0 without a run. A saved change is one above the client's,
   * an event that saved nothing in the run equals it. Anything else is a gap: subscribe again.
   */
  revision: Schema.Int,
  release: Schema.optionalKey(Release),
  access: Schema.optionalKey(Access),
  /**
   * A full run replaces the client's at any revision; every new run starts with one. A delta with
   * `updatedAt` is a saved change, so a saved change always sends it. One without it is progress.
   * After either with status `closed` the project has no run.
   */
  run: Schema.optionalKey(Schema.Union([Run, RunDelta])),
});
export type Changed = typeof Changed.Type;

export const SubscriptionEvent = Schema.Union([Snapshot, Changed]);
export type SubscriptionEvent = typeof SubscriptionEvent.Type;

const mergeItems = (items: ReadonlyArray<Item>, changed: ReadonlyArray<Item>) => {
  const byPath = new Map(items.map((item) => [item.path, item]));
  for (const item of changed) byPath.set(item.path, item);
  return [...byPath.values()];
};

const applyDelta = (run: Run, revision: number, delta: RunDelta): Run => {
  const merged = {
    ...run,
    ...delta,
    revision,
    items: delta.items === undefined ? run.items : mergeItems(run.items, delta.items),
  };
  return Object.fromEntries(Object.entries(merged).filter(([, value]) => value !== null)) as Run;
};

/** The run after the event, or `gap` when an earlier event is missing. */
const nextRun = (run: Run | null, { revision, run: change }: Changed): Run | null | "gap" => {
  if (change !== undefined && "runId" in change) return change.status === "closed" ? null : change;
  const savedChange = change?.updatedAt !== undefined;
  const expected = (run?.revision ?? 0) + (savedChange ? 1 : 0);
  if (revision !== expected) return "gap";
  if (change === undefined) return run;
  if (run === null) return "gap";
  return change.status === "closed" ? null : applyDelta(run, revision, change);
};

/**
 * What a client holds after `event`, or null when it must subscribe again.
 * @public
 */
export const applyChanged = (snapshot: Snapshot, event: Changed): Snapshot | null => {
  const run = nextRun(snapshot.run, event);
  if (run === "gap") return null;
  return {
    ...snapshot,
    access: event.access ?? snapshot.access,
    release: event.release ?? snapshot.release,
    run,
  };
};

export class MergeFailure extends Schema.TaggedError<MergeFailure>()("MergeFailure", {
  code: Schema.Literals([
    "access_denied",
    "access_unknown",
    "invalid_tag",
    "project_not_found",
    "run_not_found",
    "run_active",
    "invalid_state",
    "stale",
    "locked",
    "blocked",
    "has_files",
    "save_failed",
    "operation_failed",
  ]),
  message: Schema.String,
}) {}

export const ProjectInput = Schema.Struct({ projectId: ProjectId });
export type ProjectInput = typeof ProjectInput.Type;

export const OfferTarget = Schema.Literals(["later", "skip", "show"]);
export type OfferTarget = typeof OfferTarget.Type;

export const SetOfferInput = Schema.Struct({
  projectId: ProjectId,
  tag: Schema.String,
  to: OfferTarget,
});
export type SetOfferInput = typeof SetOfferInput.Type;

export const FixBlockerInput = Schema.Struct({
  projectId: ProjectId,
  kind: BlockerKind,
  /** The `blocker.fileCount` the user was shown. */
  confirmFiles: Schema.optionalKey(Schema.Int),
  /** The blocker.files and blocker.commits the user was shown. */
  confirmed: Schema.optionalKey(
    Schema.Struct({
      files: Schema.Array(Schema.String).check(Schema.isMaxLength(LISTED_FILES_LIMIT)),
      commits: Schema.Array(Sha).check(Schema.isMaxLength(LISTED_FILES_LIMIT)),
    }),
  ),
});
export type FixBlockerInput = typeof FixBlockerInput.Type;

export const StartInput = Schema.Struct({ projectId: ProjectId, tag: Schema.String });
export type StartInput = typeof StartInput.Type;

export const RunInput = Schema.Struct({ runId: RunId });
export type RunInput = typeof RunInput.Type;

export const ItemInput = Schema.Struct({ runId: RunId, path: Schema.String });
export type ItemInput = typeof ItemInput.Type;

export const ChangeDecision = Schema.Struct({
  id: Schema.String,
  choice: ChangeChoice,
  text: Schema.optionalKey(Schema.String),
  /** Ticked lines, counted from 1 within the change's own `upstream` and `ours`. */
  upstreamLines: Schema.optionalKey(Schema.Array(Schema.Int)),
  oursLines: Schema.optionalKey(Schema.Array(Schema.Int)),
});
export type ChangeDecision = typeof ChangeDecision.Type;

export const Decision = Schema.Union(
  [
    Schema.Struct({ choice: Choice }),
    /** Patches the listed changes only. The others keep what they have. */
    Schema.Struct({ changes: Schema.Array(ChangeDecision) }),
    /** The whole result file. It is a draft until `complete`. */
    Schema.Struct({ text: Schema.String, complete: Schema.Boolean }),
    Schema.Struct({ leaveForAi: Schema.Literal(true) }),
    Schema.Struct({ clear: Schema.Literal(true) }),
  ],
  { mode: "oneOf" },
);
export type Decision = typeof Decision.Type;

export const DecideInput = Schema.Struct({
  runId: RunId,
  path: Schema.String,
  /** The item's `revision` the user decided on. */
  revision: Schema.Int,
  decision: Decision,
});
export type DecideInput = typeof DecideInput.Type;

export const DecideManyInput = Schema.Struct({
  runId: RunId,
  paths: Schema.Array(Schema.String),
  choice: Schema.Literals([...Choice.literals, "ai"]),
});
export type DecideManyInput = typeof DecideManyInput.Type;

export const AiInput = Schema.Struct({
  runId: RunId,
  model: Schema.optionalKey(ModelSelection),
});
export type AiInput = typeof AiInput.Type;

export const AnswerRequestInput = Schema.Struct({
  runId: RunId,
  requestId: Schema.String,
  answer: Schema.String,
});
export type AnswerRequestInput = typeof AnswerRequestInput.Type;

export const FixedFile = Schema.Struct({ path: Schema.String, text: Schema.String });
export type FixedFile = typeof FixedFile.Type;

export const SaveFixInput = Schema.Struct({ runId: RunId, files: Schema.Array(FixedFile) });
export type SaveFixInput = typeof SaveFixInput.Type;

export const ShaInput = Schema.Struct({ runId: RunId, sha: Sha });
export type ShaInput = typeof ShaInput.Type;

/** Lines without their line ending. */
const Lines = Schema.Array(Schema.String);
const ContextLines = Lines.check(Schema.isMaxLength(CONTEXT_LINES_LIMIT));

export const ItemContent = Schema.Struct({
  path: Schema.String,
  changes: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      label: Schema.String,
      line: Schema.Int,
      before: ContextLines,
      base: Lines,
      upstream: Lines,
      ours: Lines,
      after: ContextLines,
      /** The saved picks of a `custom` change, as in `ChangeDecision`. */
      text: Schema.optionalKey(Schema.String),
      upstreamLines: Schema.optionalKey(Schema.Array(Schema.Int)),
      oursLines: Schema.optionalKey(Schema.Array(Schema.Int)),
    }),
  ),
  /** The decided or drafted file. Null when there is none, the file is gone, or it cannot be shown. */
  result: Schema.NullOr(Schema.String),
  binary: Schema.Boolean,
  tooLarge: Schema.Boolean,
});
export type ItemContent = typeof ItemContent.Type;

/** What a run command answers. The state itself arrives through the subscription. */
export const RunRevision = Schema.Struct({ runId: RunId, revision: Schema.Int });
export type RunRevision = typeof RunRevision.Type;

/** At most 1 MiB; `truncated` when older output was dropped. */
export const StopOutput = Schema.Struct({ text: Schema.String, truncated: Schema.Boolean });
export type StopOutput = typeof StopOutput.Type;

export const UPSTREAM_MERGE_WS_METHODS = {
  subscribe: "plusplus.upstreamMerge.subscribe",
  checkRelease: "plusplus.upstreamMerge.checkRelease",
  setOffer: "plusplus.upstreamMerge.setOffer",
  fixBlocker: "plusplus.upstreamMerge.fixBlocker",
  cancelFix: "plusplus.upstreamMerge.cancelFix",
  start: "plusplus.upstreamMerge.start",
  itemContent: "plusplus.upstreamMerge.itemContent",
  decide: "plusplus.upstreamMerge.decide",
  decideMany: "plusplus.upstreamMerge.decideMany",
  finishItem: "plusplus.upstreamMerge.finishItem",
  handToAi: "plusplus.upstreamMerge.handToAi",
  answerRequest: "plusplus.upstreamMerge.answerRequest",
  takeBack: "plusplus.upstreamMerge.takeBack",
  continueToChecks: "plusplus.upstreamMerge.continueToChecks",
  runChecks: "plusplus.upstreamMerge.runChecks",
  saveFix: "plusplus.upstreamMerge.saveFix",
  askAiToFix: "plusplus.upstreamMerge.askAiToFix",
  commit: "plusplus.upstreamMerge.commit",
  continueToShip: "plusplus.upstreamMerge.continueToShip",
  push: "plusplus.upstreamMerge.push",
  openPullRequest: "plusplus.upstreamMerge.openPullRequest",
  mergeIntoMain: "plusplus.upstreamMerge.mergeIntoMain",
  cancel: "plusplus.upstreamMerge.cancel",
  continueRun: "plusplus.upstreamMerge.continueRun",
  rebuild: "plusplus.upstreamMerge.rebuild",
  discard: "plusplus.upstreamMerge.discard",
  close: "plusplus.upstreamMerge.close",
  markSeen: "plusplus.upstreamMerge.markSeen",
  stopOutput: "plusplus.upstreamMerge.stopOutput",
} as const;

const error = Schema.Union([MergeFailure, EnvironmentAuthorizationError]);

const releaseRpc = <const Method extends string, Payload extends Schema.Struct.Fields>(
  method: Method,
  payload: Schema.Struct<Payload>,
) => Rpc.make(method, { payload, success: Release, error });

const runRpc = <const Method extends string, Payload extends Schema.Struct.Fields>(
  method: Method,
  payload: Schema.Struct<Payload>,
) => Rpc.make(method, { payload, success: RunRevision, error });

export const UpstreamMergeRpcs = [
  Rpc.make(UPSTREAM_MERGE_WS_METHODS.subscribe, {
    payload: ProjectInput,
    success: SubscriptionEvent,
    error,
    stream: true,
  }),
  releaseRpc(UPSTREAM_MERGE_WS_METHODS.checkRelease, ProjectInput),
  releaseRpc(UPSTREAM_MERGE_WS_METHODS.setOffer, SetOfferInput),
  releaseRpc(UPSTREAM_MERGE_WS_METHODS.fixBlocker, FixBlockerInput),
  releaseRpc(UPSTREAM_MERGE_WS_METHODS.cancelFix, ProjectInput),
  runRpc(UPSTREAM_MERGE_WS_METHODS.start, StartInput),
  Rpc.make(UPSTREAM_MERGE_WS_METHODS.itemContent, {
    payload: ItemInput,
    success: ItemContent,
    error,
  }),
  runRpc(UPSTREAM_MERGE_WS_METHODS.decide, DecideInput),
  runRpc(UPSTREAM_MERGE_WS_METHODS.decideMany, DecideManyInput),
  runRpc(UPSTREAM_MERGE_WS_METHODS.finishItem, ItemInput),
  runRpc(UPSTREAM_MERGE_WS_METHODS.handToAi, AiInput),
  runRpc(UPSTREAM_MERGE_WS_METHODS.answerRequest, AnswerRequestInput),
  runRpc(UPSTREAM_MERGE_WS_METHODS.takeBack, RunInput),
  runRpc(UPSTREAM_MERGE_WS_METHODS.continueToChecks, RunInput),
  runRpc(UPSTREAM_MERGE_WS_METHODS.runChecks, RunInput),
  runRpc(UPSTREAM_MERGE_WS_METHODS.saveFix, SaveFixInput),
  runRpc(UPSTREAM_MERGE_WS_METHODS.askAiToFix, AiInput),
  runRpc(UPSTREAM_MERGE_WS_METHODS.commit, RunInput),
  runRpc(UPSTREAM_MERGE_WS_METHODS.continueToShip, RunInput),
  runRpc(UPSTREAM_MERGE_WS_METHODS.push, ShaInput),
  runRpc(UPSTREAM_MERGE_WS_METHODS.openPullRequest, RunInput),
  runRpc(UPSTREAM_MERGE_WS_METHODS.mergeIntoMain, ShaInput),
  runRpc(UPSTREAM_MERGE_WS_METHODS.cancel, RunInput),
  runRpc(UPSTREAM_MERGE_WS_METHODS.continueRun, RunInput),
  runRpc(UPSTREAM_MERGE_WS_METHODS.rebuild, RunInput),
  runRpc(UPSTREAM_MERGE_WS_METHODS.discard, RunInput),
  runRpc(UPSTREAM_MERGE_WS_METHODS.close, RunInput),
  runRpc(UPSTREAM_MERGE_WS_METHODS.markSeen, RunInput),
  Rpc.make(UPSTREAM_MERGE_WS_METHODS.stopOutput, {
    payload: RunInput,
    success: StopOutput,
    error,
  }),
] as const;

export const UPSTREAM_MERGE_SERVER_RPC_SCOPES = {
  [UPSTREAM_MERGE_WS_METHODS.subscribe]: AuthOrchestrationReadScope,
  [UPSTREAM_MERGE_WS_METHODS.itemContent]: AuthOrchestrationReadScope,
  [UPSTREAM_MERGE_WS_METHODS.stopOutput]: AuthOrchestrationReadScope,
} as const;

export const UPSTREAM_MERGE_GUARDED_RPC_SCOPES = {
  [UPSTREAM_MERGE_WS_METHODS.checkRelease]: AuthOrchestrationOperateScope,
  [UPSTREAM_MERGE_WS_METHODS.setOffer]: AuthOrchestrationOperateScope,
  [UPSTREAM_MERGE_WS_METHODS.fixBlocker]: AuthOrchestrationOperateScope,
  [UPSTREAM_MERGE_WS_METHODS.cancelFix]: AuthOrchestrationOperateScope,
  [UPSTREAM_MERGE_WS_METHODS.start]: AuthOrchestrationOperateScope,
  [UPSTREAM_MERGE_WS_METHODS.decide]: AuthOrchestrationOperateScope,
  [UPSTREAM_MERGE_WS_METHODS.decideMany]: AuthOrchestrationOperateScope,
  [UPSTREAM_MERGE_WS_METHODS.finishItem]: AuthOrchestrationOperateScope,
  [UPSTREAM_MERGE_WS_METHODS.handToAi]: AuthOrchestrationOperateScope,
  [UPSTREAM_MERGE_WS_METHODS.answerRequest]: AuthOrchestrationOperateScope,
  [UPSTREAM_MERGE_WS_METHODS.takeBack]: AuthOrchestrationOperateScope,
  [UPSTREAM_MERGE_WS_METHODS.continueToChecks]: AuthOrchestrationOperateScope,
  [UPSTREAM_MERGE_WS_METHODS.runChecks]: AuthOrchestrationOperateScope,
  [UPSTREAM_MERGE_WS_METHODS.saveFix]: AuthOrchestrationOperateScope,
  [UPSTREAM_MERGE_WS_METHODS.askAiToFix]: AuthOrchestrationOperateScope,
  [UPSTREAM_MERGE_WS_METHODS.commit]: AuthOrchestrationOperateScope,
  [UPSTREAM_MERGE_WS_METHODS.continueToShip]: AuthOrchestrationOperateScope,
  [UPSTREAM_MERGE_WS_METHODS.push]: AuthOrchestrationOperateScope,
  [UPSTREAM_MERGE_WS_METHODS.openPullRequest]: AuthOrchestrationOperateScope,
  [UPSTREAM_MERGE_WS_METHODS.mergeIntoMain]: AuthOrchestrationOperateScope,
  [UPSTREAM_MERGE_WS_METHODS.cancel]: AuthOrchestrationOperateScope,
  [UPSTREAM_MERGE_WS_METHODS.continueRun]: AuthOrchestrationOperateScope,
  [UPSTREAM_MERGE_WS_METHODS.rebuild]: AuthOrchestrationOperateScope,
  [UPSTREAM_MERGE_WS_METHODS.discard]: AuthOrchestrationOperateScope,
  [UPSTREAM_MERGE_WS_METHODS.close]: AuthOrchestrationOperateScope,
  [UPSTREAM_MERGE_WS_METHODS.markSeen]: AuthOrchestrationOperateScope,
} as const;
