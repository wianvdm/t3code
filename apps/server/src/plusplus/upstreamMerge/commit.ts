import {
  type Finding,
  type MergeCommit,
  MergeFailure,
  type Run,
  type Stop,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import type { ScriptEvent } from "@t3tools/contracts/plusplus/upstreamMergeScript";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Struct from "effect/Struct";

import { GitVcsDriver } from "../facade.server.ts";
import { isMergeOfPins, readRawCommit, runGit, type Subject } from "./checkList.ts";
import { type Outcome, RunStore, runTrackedScript, type Script, ScriptFailed } from "./modules.ts";

const FINISH_LIMIT = Duration.minutes(10);
// A replace ref can give any commit the parents, or the tree, of the merge.
const REAL_OBJECTS = "--no-replace-objects";
// MERGE_HEAD goes last: while it is there, a removal that was cut off is found and finished.
const MERGE_STATE_FILES = ["MERGE_MODE", "MERGE_MSG", "MERGE_HEAD"];

type GitServices = GitVcsDriver.GitVcsDriver | FileSystem.FileSystem | Path.Path;
type CommitServices = GitServices | RunStore | Script;
type RunCommit = NonNullable<Run["commit"]>;

const operationFailed = (cause: { readonly message: string }) =>
  new MergeFailure({ code: "operation_failed", message: cause.message });

const git = (cwd: string, args: ReadonlyArray<string>) =>
  runGit({ cwd, args: [REAL_OBJECTS, ...args] }).pipe(Effect.map(({ stdout }) => stdout.trim()));

const readHead = Effect.fn("upstreamMerge.commit.readHead")(function* (cwd: string) {
  const sha = yield* git(cwd, ["rev-parse", "--verify", "HEAD"]);
  const { parents } = yield* readRawCommit(cwd, sha);
  return { sha, parents };
});

const userCommitLines = (run: Run, head: string, isTakenOver: boolean) => {
  if (isTakenOver) {
    return [
      `The merge commit changed outside the app: the merge folder is at ${head}.`,
      "The app takes that commit over by itself within a minute, then asks for the checks again.",
    ];
  }
  const expected = run.commit?.sha ?? run.pins.baseSha;
  return [
    `The merge folder is at commit ${head}, not at ${expected} where this merge left it.`,
    `Keep it on another branch: \`git -C "${run.worktreePath}" branch <name> ${head}\`.`,
    `Then point the branch back: \`git -C "${run.worktreePath}" reset --keep ${expected}\`.`,
  ];
};

/**
 * The stop for a HEAD that this merge did not leave there, or null. Such a commit is the user's:
 * nothing may write over it, and no rebuild may remove its folder.
 */
export const readUserCommit: (
  run: Run,
) => Effect.Effect<{ readonly stopped: Stop } | null, MergeFailure, GitServices> = Effect.fn(
  "upstreamMerge.readUserCommit",
)(function* (run: Run) {
  const head = yield* readHead(run.worktreePath);
  if (head.sha === (run.commit?.sha ?? run.pins.baseSha)) return null;
  const ref = `refs/heads/${run.branch}`;
  const args = [REAL_OBJECTS, "rev-parse", "--verify", "--quiet", ref];
  const tip = yield* runGit({ cwd: run.worktreePath, args, answer: 1 });
  // The app takes over only what the run's branch points at.
  const isTakenOver = tip.stdout.trim() === head.sha && isMergeOfPins(run.pins, head.parents);
  const lines = userCommitLines(run, head.sha, isTakenOver);
  return {
    stopped: { step: run.step, code: "git", lines, action: "retry", hasOutput: false },
  };
});

const gitFile = (cwd: string, name: string) =>
  git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", name]);

/** The file, not `rev-parse`, which names only the first commit of an octopus merge. */
const readMergeHeads = Effect.fn("upstreamMerge.commit.readMergeHeads")(function* (cwd: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const file = yield* gitFile(cwd, "MERGE_HEAD");
  return yield* fileSystem.readFileString(file).pipe(
    Effect.map((text) => text.split(/\r?\n/).filter((line) => line !== "")),
    Effect.catch((cause) =>
      cause.reason._tag === "NotFound" ? Effect.succeed([]) : Effect.fail(operationFailed(cause)),
    ),
  );
});

/** Whether MERGE_HEAD names this release and nothing else. */
const isOfRelease = ({ pins }: Run, mergeHeads: ReadonlyArray<string>) =>
  mergeHeads.join(" ") === pins.upstreamSha;

const rebuildStop = (run: Run, line: string): { readonly stopped: Stop } => ({
  stopped: { step: run.step, code: "git", lines: [line], action: "rebuild", hasOutput: false },
});

/** What the merge folder holds. Writes nothing. */
export const readSubject: (
  run: Run,
) => Effect.Effect<Subject | { readonly stopped: Stop }, MergeFailure, GitServices> = Effect.fn(
  "upstreamMerge.readSubject",
)(function* (run: Run) {
  const head = yield* readHead(run.worktreePath);
  const mergeHeads = yield* readMergeHeads(run.worktreePath);
  // A commit killed after it moved HEAD leaves MERGE_HEAD behind.
  const isLeftover = mergeHeads.length === 0 || isOfRelease(run, mergeHeads);
  if (isLeftover && isMergeOfPins(run.pins, head.parents)) return "committed";
  if (head.sha === run.pins.baseSha && isOfRelease(run, mergeHeads)) return "pending";
  return rebuildStop(run, "The merge folder holds neither this merge nor its merge commit.");
});

const hasStagedChanges = Effect.fn("upstreamMerge.commit.hasStagedChanges")(function* (
  cwd: string,
) {
  const args = [REAL_OBJECTS, "diff-index", "--cached", "--quiet", "HEAD"];
  const { exitCode } = yield* runGit({ cwd, args, answer: 1 });
  return exitCode === 1;
});

interface Finished {
  readonly commit?: MergeCommit;
  /** Why the script refused: the staged tree is not the one the checks passed on. */
  readonly refused?: ReadonlyArray<Finding>;
}

const finishArguments = (run: Run) => [
  "--cwd",
  run.worktreePath,
  "--tag",
  run.tag,
  "--base-sha",
  run.pins.baseSha,
  "--upstream-sha",
  run.pins.upstreamSha,
];

const timedOut = () =>
  Effect.fail(
    new ScriptFailed({
      code: "timeout",
      lines: [`Committing the merge took longer than ${Duration.format(FINISH_LIMIT)}.`],
    }),
  );

const runFinish = Effect.fn("upstreamMerge.commit.runFinish")(function* (
  run: Run,
  args: ReadonlyArray<string>,
) {
  let finished: Finished = {};
  const onEvent = (event: ScriptEvent) =>
    Effect.sync(() => {
      if (event._tag === "committed") finished = { commit: Struct.omit(event, ["_tag"]) };
      if (event._tag !== "check") return;
      const { id, state, findings } = event.check;
      if (id === "merge-state" && state === "failed") finished = { refused: findings };
    });
  yield* runTrackedScript({
    runId: run.runId,
    label: "finish",
    command: "finish",
    args,
    onEvent,
  }).pipe(Effect.timeoutOrElse({ duration: FINISH_LIMIT, orElse: timedOut }));
  return finished;
});

/** A pushed merge commit that changed has to be pushed again. */
const pushAgain = ({ ship }: Run, sha: string): Partial<Run> => {
  if (ship?.pushedSha === undefined || ship.pushedSha === sha) return {};
  return { ship: { ...ship, stage: "push-fix", requiredChecks: [] } };
};

const commitPatch = (run: Run, commit: RunCommit): Partial<Run> => ({
  commit,
  ...pushAgain(run, commit.sha),
});

const committedOutcome = (run: Run, commit: RunCommit): Outcome => {
  if (!isMergeOfPins(run.pins, commit.parents)) {
    return rebuildStop(run, `The commit ${commit.sha} does not merge this release into its base.`);
  }
  return { next: "commit", status: "waiting", patch: commitPatch(run, commit) };
};

const readMergeCommit = Effect.fn("upstreamMerge.commit.readMergeCommit")(function* (
  run: Run,
  sha: string,
) {
  const { tree } = yield* readRawCommit(run.worktreePath, sha);
  const parents = [run.pins.baseSha, run.pins.upstreamSha] as const;
  return { sha, parents, tree } satisfies MergeCommit;
});

const foundCommit = (run: Run, commit: MergeCommit): RunCommit => {
  const byUser = run.commit?.sha === commit.sha ? run.commit.byUser : true;
  return { ...commit, ...(byUser === true ? { byUser: true as const } : {}) };
};

const amendedCommit = (run: Run, commit: MergeCommit): RunCommit => ({
  ...commit,
  ...(run.commit === undefined || run.commit.byUser === true ? { byUser: true as const } : {}),
});

/** A merge commit made or amended outside the app stays, and the checks judge it again. */
const backToChecks = Effect.fn("upstreamMerge.commit.backToChecks")(function* (
  run: Run,
  refused: ReadonlyArray<Finding>,
) {
  const store = yield* RunStore;
  const lines = refused.map((finding) => finding.message);
  yield* store.appendOutput(run.runId, "checks", `${lines.join("\n")}\n`);

  const { sha, parents } = yield* readHead(run.worktreePath);
  const { fixed } = run.checks;
  const counts = fixed === undefined ? {} : { fixed };
  const checks: Run["checks"] = { state: "not-run", results: [], ...counts };
  if (!isMergeOfPins(run.pins, parents)) {
    return { next: "checks", status: "waiting", patch: { checks } } satisfies Outcome;
  }
  const commit = foundCommit(run, yield* readMergeCommit(run, sha));
  return { next: "checks", status: "waiting", patch: { checks, commit } } satisfies Outcome;
});

const retryStop = Effect.fn("upstreamMerge.commit.retryStop")(function* (
  run: Run,
  { code, lines }: Pick<Stop, "code" | "lines">,
) {
  const store = yield* RunStore;
  yield* store.appendOutput(run.runId, "commit", `${lines.join("\n")}\n`);
  return {
    stopped: { step: "commit", code, lines, action: "retry", hasOutput: true },
  } satisfies Outcome;
});

/** What differs between the commit and the index or the folder. */
const readChanges = Effect.fn("upstreamMerge.commit.readChanges")(function* (
  cwd: string,
  sha: string,
) {
  const outputs = yield* Effect.all([
    git(cwd, ["diff", "--cached", "--name-only", sha, "--"]),
    git(cwd, ["diff", "--name-only", "--"]),
    git(cwd, ["ls-files", "--others", "--exclude-standard"]),
  ]);
  return [
    ...new Set(outputs.flatMap((output) => output.split("\n")).filter((line) => line !== "")),
  ];
});

/**
 * Removes the merge state that a killed commit left, so that git no longer calls the merge
 * unfinished. Nothing is removed while the folder holds work the commit does not.
 */
const clearMergeState = Effect.fn("upstreamMerge.commit.clearMergeState")(function* (
  run: Run,
  commit: RunCommit,
) {
  const store = yield* RunStore;
  const fileSystem = yield* FileSystem.FileSystem;
  const allowed = { step: ["commit"], status: ["running"] } as const;
  yield* store.change(run.runId, allowed, (latest) => ({
    ...latest,
    ...commitPatch(run, commit),
  }));

  const changes = yield* readChanges(run.worktreePath, commit.sha);
  if (changes.length > 0) {
    return yield* retryStop(run, {
      code: "folder",
      lines: [
        "The merge is committed, but git still marks it as unfinished.",
        "Put these staged or changed files away first, then retry:",
        ...changes,
      ],
    });
  }
  for (const name of MERGE_STATE_FILES) {
    const file = yield* gitFile(run.worktreePath, name);
    yield* fileSystem.remove(file, { force: true }).pipe(Effect.mapError(operationFailed));
  }
  return committedOutcome(run, commit);
});

const settleCommit = Effect.fn("upstreamMerge.commit.settleCommit")(function* (
  run: Run,
  commit: RunCommit,
) {
  const isUnfinished =
    isMergeOfPins(run.pins, commit.parents) &&
    isOfRelease(run, yield* readMergeHeads(run.worktreePath));
  return isUnfinished ? yield* clearMergeState(run, commit) : committedOutcome(run, commit);
});

const finishMerge = Effect.fn("upstreamMerge.commit.finishMerge")(function* (
  run: Run,
  subject: Subject,
) {
  const amend = subject === "committed" && (yield* hasStagedChanges(run.worktreePath));
  // git refuses to amend while MERGE_HEAD exists.
  if (amend && (yield* readMergeHeads(run.worktreePath)).length > 0) {
    const { sha } = yield* readHead(run.worktreePath);
    return yield* clearMergeState(run, foundCommit(run, yield* readMergeCommit(run, sha)));
  }
  // Read again: an amend may replace only the commit this run recorded.
  if (amend) {
    const refused = yield* readUserCommit(run);
    if (refused !== null) return refused;
  }
  const args = [...finishArguments(run), ...(amend ? ["--amend"] : [])];
  const { commit, refused } = yield* runFinish(run, args);
  if (refused !== undefined) return yield* backToChecks(run, refused);
  if (commit !== undefined) {
    const saved = amend
      ? amendedCommit(run, commit)
      : subject === "committed"
        ? foundCommit(run, commit)
        : commit;
    return yield* settleCommit(run, saved);
  }
  return yield* retryStop(run, {
    code: "tool",
    lines: ["The script ended without making or finding the merge commit."],
  });
});

/** Makes, adopts or amends the merge commit. Safe to repeat. */
export const commitMerge: (run: Run) => Effect.Effect<Outcome, MergeFailure, CommitServices> =
  Effect.fn("upstreamMerge.commitMerge")(function* (run: Run) {
    if (run.commit !== undefined) {
      const refused = yield* readUserCommit(run);
      if (refused !== null) return refused;
    }
    const subject = yield* readSubject(run);
    if (typeof subject !== "string") return subject;
    return yield* finishMerge(run, subject).pipe(
      Effect.catchTags({ ScriptFailed: (failed) => retryStop(run, failed) }),
    );
  });
