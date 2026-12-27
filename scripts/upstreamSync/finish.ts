import * as Effect from "effect/Effect";
import { Command, Flag } from "effect/cli";

import {
  type UpstreamSyncOptions,
  UpstreamSyncError,
  GitCommandError,
  runGit,
  runProcess,
  runWithSharedOptions,
  upstreamReleaseRef,
} from "./core.ts";
import { IsV2Run, runGate, say, scriptEvents } from "./events.ts";
import {
  type CheckedMerge,
  type VerifiedMergeRecord,
  SCRIPT_VERSION,
  readUsableVerifiedRecord,
  readVerifiedMergeRecord,
  recordMatches,
} from "./records.ts";
import { type GateOutcome, requireClear, runCheck } from "./gates.ts";
import {
  type MergeShas,
  type MergeSubject,
  folderLeftovers,
  readCommitIdentity,
  readMergeSubject,
  requestedShas,
  requireSeamRefresh,
  resolveContext,
  shaFlags,
  verifyMergeState,
  writeTree,
} from "./mergeState.ts";

export interface FinishRequest {
  readonly shas?: MergeShas | undefined;
  /** Puts a verified fix into the merge commit that already exists. */
  readonly amend?: boolean;
}

interface FinishRun extends FinishRequest {
  readonly options: UpstreamSyncOptions;
  readonly cwd: string;
  readonly tag: string;
}

// `commit --amend` takes its parents as a grafts line rewrites them, so it reads no grafts file.
const NO_GRAFTS = { GIT_GRAFT_FILE: "/dev/null" };

type CommitIdentity = Effect.Success<ReturnType<typeof readCommitIdentity>>;

// finish prints no gate lines, so only the machine reader gets gate results.
const finishGate = <A, E extends { readonly message: string; readonly detail?: string }, R>(
  options: UpstreamSyncOptions,
  gate: string,
  check: Effect.Effect<A, E, R>,
) => (options.events === "jsonl" ? runGate(options, gate, check) : check);

function driftOf(record: VerifiedMergeRecord, merge: CheckedMerge): Array<string> {
  const drift: Array<string> = [];
  if (record.head !== merge.head) drift.push(`HEAD moved from ${record.head} to ${merge.head}`);
  if (record.mergeHead !== merge.mergeHead)
    drift.push(`MERGE_HEAD changed from ${record.mergeHead} to ${merge.mergeHead}`);
  if (record.tree !== merge.tree)
    drift.push(`the staged tree changed from ${record.tree} to ${merge.tree}`);
  if (record.scriptVersion !== SCRIPT_VERSION)
    drift.push("the record comes from another version of the sync script");
  return drift;
}

const requireVerifiedState = Effect.fn("upstream-sync.requireVerifiedState")(function* (input: {
  readonly tag: string;
  readonly record: VerifiedMergeRecord;
  readonly state: CheckedMerge;
}) {
  const { tag, record, state } = input;
  const drift = driftOf(record, state);
  if (drift.length === 0) return;
  const message = `The pending merge no longer matches the verified resolution: ${drift.join("; ")}. Run verify --tag ${tag} again before finish.`;
  return yield* new UpstreamSyncError({ message, detail: message });
});

// rev-list lists every parent, so an octopus merge never passes for the two-parent one.
const isCommitOf = (commit: CommitIdentity, record: CheckedMerge): boolean =>
  commit.parents.length === 2 &&
  commit.parents[0] === record.head &&
  commit.parents[1] === record.mergeHead &&
  commit.tree === record.tree;

const tagCommitOf = Effect.fn("upstream-sync.tagCommitOf")(function* (cwd: string, tag: string) {
  const result = yield* runGit(cwd, [
    "rev-parse",
    "--verify",
    `${upstreamReleaseRef(tag)}^{commit}`,
  ]);
  return result.exitCode === 0 ? result.stdout.trim() : undefined;
});

// Exit 1 also covers an unmerged index, which holds no tree at all.
const indexHolds = Effect.fn("upstream-sync.indexHolds")(function* (cwd: string, tree: string) {
  const args = ["diff-index", "--cached", "--quiet", tree, "--"];
  const result = yield* runGit(cwd, args);
  if (result.exitCode > 1) return yield* new GitCommandError({ args, ...result });
  return result.exitCode === 0;
});

// The verified merge commit, when HEAD already is it: a run that was killed after committing.
// A staged change on top of it was not verified, so that is not adopted.
const earlierCommit = Effect.fn("upstream-sync.earlierCommit")(function* (run: FinishRun) {
  const record = yield* readUsableVerifiedRecord(run.cwd);
  if (record === undefined || record.scriptVersion !== SCRIPT_VERSION) return undefined;
  const commit = yield* readCommitIdentity(run.cwd);
  if (!isCommitOf(commit, record) || !(yield* indexHolds(run.cwd, record.tree))) return undefined;
  if (run.shas !== undefined && record.head !== run.shas.baseSha) return undefined;
  const upstreamSha = run.shas?.upstreamSha ?? (yield* tagCommitOf(run.cwd, run.tag));
  return record.mergeHead === upstreamSha ? commit : undefined;
});

const reportCommit = Effect.fn("upstream-sync.reportCommit")(function* (
  options: UpstreamSyncOptions,
  commit: CommitIdentity,
  text: string,
) {
  if (!(yield* IsV2Run)) return yield* say(options, text);
  const [baseSha = "", upstreamSha = ""] = commit.parents;
  yield* scriptEvents.committed({
    sha: commit.commit,
    parents: [baseSha, upstreamSha],
    tree: commit.tree,
  });
});

const adopt = Effect.fn("upstream-sync.adopt")(function* (run: FinishRun, commit: CommitIdentity) {
  yield* finishGate(run.options, "finish-state", Effect.void);
  yield* finishGate(run.options, "finish-commit", Effect.void);
  yield* reportCommit(
    run.options,
    commit,
    `The merge of ${run.tag} is already committed as ${commit.commit}.`,
  );
});

const commitVerified = Effect.fn("upstream-sync.commitVerified")(function* (
  run: FinishRun,
  subject: MergeSubject,
  merge: CheckedMerge,
) {
  const { cwd, tag, options } = run;
  const amend = subject.kind === "committed" ? ["--amend"] : [];
  // Hooks off through an empty hooksPath: the commit must be the verified merge, not what a clone's hooks make of it.
  // An amend takes its parents from HEAD, so a refs/replace entry must not stand in for it.
  const settings = ["-c", "core.hooksPath=", "-c", "advice.graftFileDeprecated=false"];
  const args = ["--no-replace-objects", ...settings, "commit", ...amend, "--no-edit"];
  const committed = yield* runProcess(cwd, { command: "git", args, env: NO_GRAFTS });
  if (committed.exitCode !== 0) return yield* new GitCommandError({ args, ...committed });

  // On mismatch the record stays, so a later finish cannot hide the drift.
  const commit = yield* readCommitIdentity(cwd);
  const mismatch = `The commit ${commit.commit} is not the verified merge of ${tag} (expected parents ${merge.head} and ${merge.mergeHead} with tree ${merge.tree}). Inspect the repository before retrying.`;
  yield* finishGate(
    options,
    "finish-commit",
    isCommitOf(commit, merge)
      ? Effect.void
      : Effect.fail(new UpstreamSyncError({ message: mismatch, detail: mismatch })),
  );
  yield* reportCommit(
    options,
    commit,
    committed.stdout.trimEnd() || `Created merge commit for ${tag}.`,
  );
});

const headDiffersMessage = (tree: string) =>
  `HEAD's tree differs from the verified tree ${tree}. Run finish with --amend to put it into the merge commit.`;

function unverifiedOutcome(
  record: VerifiedMergeRecord | undefined,
  merge: CheckedMerge,
): GateOutcome {
  const drift = record === undefined ? [] : driftOf(record, merge);
  const missing = "No verified record of this merge was found. Check it again before finishing.";
  const changed = drift.map((change) => `Check the merge again before finishing: ${change}.`);
  const reasons = record === undefined ? [missing] : changed;
  const messages = reasons.length > 0 ? reasons : [headDiffersMessage(merge.tree)];
  return {
    findings: messages.map((message) => ({ message })),
    halt: new UpstreamSyncError({ message: messages.join("\n") }),
  };
}

const refusalOf = Effect.fn("upstream-sync.refusalOf")(function* (
  run: FinishRun,
  subject: MergeSubject,
  leftovers: GateOutcome,
) {
  // An unmerged index has no tree to compare.
  if (leftovers.halt !== undefined) return leftovers;
  const tree = yield* writeTree(run.cwd);
  const merge = { head: subject.baseSha, mergeHead: subject.upstreamSha, tree };
  return unverifiedOutcome(yield* readUsableVerifiedRecord(run.cwd), merge);
});

// The merge state is checked again before the record, which may restore what verify saw.
const recheckThenCommit = Effect.fn("upstream-sync.recheckThenCommit")(function* (
  run: FinishRun,
  subject: MergeSubject,
) {
  const { cwd, tag, options } = run;
  const state = yield* verifyMergeState(cwd, tag, subject);
  yield* requireSeamRefresh(tag, state.seamProblems);
  const record = yield* readVerifiedMergeRecord(cwd, tag);
  yield* finishGate(options, "finish-state", requireVerifiedState({ tag, record, state }));
  yield* commitVerified(run, subject, state);
});

// A v2 run reports what differs as a failed check. The other modes check again what they may
// commit, and print no event for a commit they were not asked to amend.
const finishUnverified = Effect.fn("upstream-sync.finishUnverified")(function* (
  run: FinishRun,
  subject: MergeSubject,
  leftovers: GateOutcome,
) {
  const isV2Run = yield* IsV2Run;
  const mayRecheck = !isV2Run && (subject.kind === "pending" || run.amend === true);
  if (mayRecheck) return yield* recheckThenCommit(run, subject);
  const refusal = Effect.succeed(yield* refusalOf(run, subject, leftovers));
  if (!isV2Run) return yield* requireClear({}, refusal);
  yield* runCheck("merge-state", refusal);
});

const commitSubject = Effect.fn("upstream-sync.commitSubject")(function* (
  run: FinishRun,
  subject: MergeSubject,
) {
  const leftovers = yield* folderLeftovers(run.cwd);
  // An unmerged index has no tree, and HEAD is only rewritten when asked.
  const mayCommit =
    leftovers.halt === undefined && (subject.kind === "pending" || run.amend === true);
  if (!mayCommit) return yield* finishUnverified(run, subject, leftovers);
  const tree = yield* writeTree(run.cwd);
  const merge = { head: subject.baseSha, mergeHead: subject.upstreamSha, tree };
  if (!recordMatches(yield* readUsableVerifiedRecord(run.cwd), merge)) {
    return yield* finishUnverified(run, subject, leftovers);
  }
  yield* finishGate(run.options, "finish-state", Effect.void);
  yield* commitVerified(run, subject, merge);
});

export const finishUpstreamSync = Effect.fn("upstream-sync.finish")(function* (
  options: UpstreamSyncOptions,
  request: FinishRequest = {},
) {
  const run = { ...request, options, ...(yield* resolveContext(options)) };
  const earlier = yield* earlierCommit(run);
  if (earlier !== undefined) return yield* adopt(run, earlier);

  const subject = yield* readMergeSubject(run.cwd, run).pipe(
    Effect.map((value) => ({ found: true, value }) as const),
    Effect.catchTags({
      UpstreamSyncError: (halt) => Effect.succeed({ found: false, halt } as const),
    }),
  );
  if (subject.found) return yield* commitSubject(run, subject.value);
  if (!(yield* IsV2Run)) return yield* subject.halt;
  const findings = [{ message: subject.halt.message }];
  yield* runCheck("merge-state", Effect.succeed({ findings, halt: subject.halt }));
});

export const finishCommand = Command.make("finish", {
  ...shaFlags,
  amend: Flag.Boolean("amend").pipe(
    Flag.withDescription("Amend the existing merge commit with the verified staged fix."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Commit the verified upstream merge."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const request = { shas: yield* requestedShas(flags), amend: flags.amend };
      yield* runWithSharedOptions((options) => finishUpstreamSync(options, request));
    }),
  ),
);
