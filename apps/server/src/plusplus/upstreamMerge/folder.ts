import { MergeFailure, type Run, type Stop } from "@t3tools/contracts/plusplus/upstreamMerge";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { GitVcsDriver } from "../facade.server.ts";
import { FolderModule } from "./modules.ts";

/** In git's own folder for the worktree, so it lives as long as the merge folder is registered. */
export const FOLDER_MARK_FILE = "upstream-merge-run";
const UNBORN_HEAD = /^0+$/;
const INDEX_LOCK_GRACE = Duration.seconds(1);
const ABANDONED_LOCK_AGE_MS = Duration.toMillis(Duration.minutes(10));
const GIT_TIMEOUT_MS = Duration.toMillis(Duration.minutes(2));

/** Names the run that made a merge folder or branch. A saved format: older runs must match it. */
export const mergeMark = ({ runId }: Run) => `upstream-merge run ${runId}`;

export const foreignLine = (name: string) =>
  `${name} was not made by this merge. Move or rename it, then rebuild the merge.`;

class FolderProblem extends Schema.TaggedError<FolderProblem>()("FolderProblem", {
  reason: Schema.String,
}) {}

interface Worktree {
  readonly path: string;
  readonly head: string | undefined;
  readonly branch: string | undefined;
  readonly locked: string | undefined;
}

interface MergeFolder extends Worktree {
  readonly gitDir: string;
}

const operationFailed = (cause: { readonly message: string }) =>
  new MergeFailure({ code: "operation_failed", message: cause.message });

const git = Effect.fn("FolderModule.git")(function* (cwd: string, args: ReadonlyArray<string>) {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const result = yield* driver
    .execute({ operation: "FolderModule.git", cwd, args, timeoutMs: GIT_TIMEOUT_MS })
    .pipe(Effect.mapError(operationFailed));
  return result.stdout;
});

const fileExists = Effect.fn("FolderModule.fileExists")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.exists(file).pipe(Effect.mapError(operationFailed));
});

const parseWorktree = (record: string): Worktree => {
  const fields = new Map(
    record.split("\0").map((line) => {
      const [name = ""] = line.split(" ", 1);
      return [name, line.slice(name.length + 1)];
    }),
  );
  return {
    path: fields.get("worktree") ?? "",
    head: fields.get("HEAD"),
    branch: fields.get("branch"),
    locked: fields.get("locked"),
  };
};

const listWorktrees = Effect.fn("FolderModule.listWorktrees")(function* (cwd: string) {
  const output = yield* git(cwd, ["worktree", "list", "--porcelain", "-z"]);
  return output
    .split("\0\0")
    .filter((record) => record !== "")
    .map(parseWorktree);
});

/** Compares paths printed by git, in which short names and links are already resolved. */
const makeSamePath = Effect.gen(function* () {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const normalize = (value: string) => {
    const resolved = path.resolve(value);
    return platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return (left: string, right: string) => normalize(left) === normalize(right);
});

const findMergeFolder = Effect.fn("FolderModule.findMergeFolder")(function* (run: Run) {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const path = yield* Path.Path;
  const samePath = yield* makeSamePath;
  if (!(yield* fileExists(run.worktreePath))) {
    return yield* new FolderProblem({ reason: "The merge folder was deleted." });
  }
  const repositoryDir = (yield* git(run.forkCheckoutPath, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ])).trim();
  const worktrees = yield* listWorktrees(run.forkCheckoutPath);
  if (!(yield* fileExists(path.join(run.worktreePath, ".git")))) {
    return yield* new FolderProblem({ reason: "The merge folder has lost its .git file." });
  }

  const links = yield* driver
    .execute({
      operation: "FolderModule.readLinks",
      cwd: run.worktreePath,
      args: [
        "rev-parse",
        "--path-format=absolute",
        "--show-toplevel",
        "--git-common-dir",
        "--git-dir",
      ],
      allowNonZeroExit: true,
    })
    .pipe(Effect.mapError(operationFailed));
  const notRegistered = new FolderProblem({
    reason: "The merge folder is not registered with this repository.",
  });
  if (links.exitCode !== 0) return yield* notRegistered;
  const [topLevel = "", commonDir = "", gitDir = ""] = links.stdout.split(/\r?\n/);
  if (!samePath(commonDir, repositoryDir)) return yield* notRegistered;
  const worktree = worktrees.find((candidate) => samePath(candidate.path, topLevel));
  if (worktree === undefined) return yield* notRegistered;
  return { ...worktree, gitDir };
});

const readGitDirFile = Effect.fn("FolderModule.readGitDirFile")(function* (
  gitDir: string,
  name: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.readFileString(path.join(gitDir, name)).pipe(
    Effect.map((text) => text.trim()),
    Effect.catch((cause) =>
      cause.reason._tag === "NotFound" ? Effect.succeed(null) : Effect.fail(operationFailed(cause)),
    ),
  );
});

/** The folder is made locked, with the mark as the reason, until its mark file is written. */
const isUnfinished = (run: Run, folder: MergeFolder) => folder.locked === mergeMark(run);

const hasMark = Effect.fn("FolderModule.hasMark")(function* (run: Run, { gitDir }: MergeFolder) {
  return (yield* readGitDirFile(gitDir, FOLDER_MARK_FILE)) === mergeMark(run);
});

/** Null when nothing proves that this run made what stands at the path of the merge folder. */
export const findOwnFolder = Effect.fn("FolderModule.findOwnFolder")(function* (run: Run) {
  const folder = yield* findMergeFolder(run).pipe(
    Effect.catchTags({ FolderProblem: () => Effect.succeed(null) }),
  );
  if (folder === null) return null;
  return isUnfinished(run, folder) || (yield* hasMark(run, folder)) ? folder : null;
});

const requireOwn = Effect.fn("FolderModule.requireOwn")(function* (run: Run, folder: MergeFolder) {
  if (isUnfinished(run, folder)) {
    return yield* new FolderProblem({
      reason: "Git was stopped before it finished creating the merge folder.",
    });
  }
  if (yield* hasMark(run, folder)) return;
  return yield* new FolderProblem({ reason: foreignLine(`The folder ${run.worktreePath}`) });
});

const isAbandoned = Effect.fn("FolderModule.isAbandoned")(function* (lock: string) {
  const fs = yield* FileSystem.FileSystem;
  const { mtime } = yield* fs.stat(lock).pipe(Effect.mapError(operationFailed));
  const now = yield* Clock.currentTimeMillis;
  return Option.exists(mtime, (date) => now - date.getTime() > ABANDONED_LOCK_AGE_MS);
});

const requireNoLocks = Effect.fn("FolderModule.requireNoLocks")(function* (
  run: Run,
  folder: MergeFolder,
) {
  const path = yield* Path.Path;
  const indexLock = path.join(folder.gitDir, "index.lock");
  if (!(yield* fileExists(indexLock))) return;
  // An editor's refresh holds the same file for a moment.
  yield* Effect.sleep(INDEX_LOCK_GRACE);
  if (!(yield* fileExists(indexLock))) return;
  // Only the rules use the folder in their step. Later an agent or the user can run git in it.
  if (run.step !== "rules" && !(yield* isAbandoned(indexLock))) {
    return yield* new MergeFailure({
      code: "operation_failed",
      message: "Git is busy in the merge folder. Try again in a moment.",
    });
  }
  return yield* new FolderProblem({
    reason: "A Git command in the merge folder was cut off and left index.lock behind.",
  });
});

const requireBranch = Effect.fn("FolderModule.requireBranch")(function* (
  run: Run,
  folder: MergeFolder,
) {
  if (folder.branch === `refs/heads/${run.branch}`) return;
  const actual = folder.branch?.replace("refs/heads/", "") ?? "no branch";
  return yield* new FolderProblem({
    reason: `The merge folder is on ${actual} instead of ${run.branch}.`,
  });
});

const requireClean = Effect.fn("FolderModule.requireClean")(function* (worktreePath: string) {
  const status = yield* git(worktreePath, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=normal",
  ]);
  if (status === "") return;
  return yield* new FolderProblem({
    reason: "The merge folder has changed files although the merge has not begun.",
  });
});

const wrongBase = new FolderProblem({
  reason: "The merge folder is not at the commit this merge started from.",
});

const requirePendingMerge = Effect.fn("FolderModule.requirePendingMerge")(function* (
  { pins, worktreePath }: Run,
  { head, mergeHead }: { readonly head: string; readonly mergeHead: string },
) {
  if (mergeHead !== pins.upstreamSha) {
    return yield* new FolderProblem({
      reason: "The merge folder is merging something other than this release.",
    });
  }
  if (head === pins.baseSha) return;
  // A commit killed after it moved HEAD leaves MERGE_HEAD behind.
  const history = yield* git(worktreePath, ["rev-list", "--parents", "-n", "1", "HEAD"]);
  if (history.trim() !== `${head} ${pins.baseSha} ${pins.upstreamSha}`) return yield* wrongBase;
});

const requirePinnedCommits = Effect.fn("FolderModule.requirePinnedCommits")(function* (
  run: Run,
  { gitDir, head }: MergeFolder,
) {
  const { baseSha, upstreamSha } = run.pins;
  if (head === undefined || UNBORN_HEAD.test(head)) return yield* wrongBase;
  const mergeHead = run.commit === undefined ? yield* readGitDirFile(gitDir, "MERGE_HEAD") : null;
  if (mergeHead !== null) return yield* requirePendingMerge(run, { head, mergeHead });
  if (head === run.commit?.sha) return;

  const history = yield* git(run.worktreePath, ["rev-list", "--parents", "-n", "1", "HEAD"]);
  const [, ...parents] = history.trim().split(" ");
  // The merge commit may be made or amended outside the app, before the run records it.
  if (parents.join(" ") === `${baseSha} ${upstreamSha}`) return;
  if (run.commit !== undefined) {
    return yield* new FolderProblem({
      reason: "The merge folder no longer holds the merge commit.",
    });
  }
  if (head !== baseSha) return yield* wrongBase;
  if (run.step === "rules") return yield* requireClean(run.worktreePath);
  return yield* new FolderProblem({
    reason: "The merge in this folder was ended outside the app.",
  });
});

const checkFolder = Effect.fn("FolderModule.checkFolder")(function* (run: Run) {
  const folder = yield* findMergeFolder(run);
  yield* requireOwn(run, folder);
  yield* requireNoLocks(run, folder);
  yield* requireBranch(run, folder);
  yield* requirePinnedCommits(run, folder);
  return null;
});

/** Null when the folder is sound for the step of the run. Writes nothing. */
export const findFolderStop = Effect.fn("FolderModule.findFolderStop")(function* (run: Run) {
  return yield* checkFolder(run).pipe(
    Effect.catchTags({
      FolderProblem: ({ reason }) =>
        Effect.succeed<Stop>({
          step: run.step,
          code: "folder",
          lines: [reason],
          action: "rebuild",
          hasOutput: false,
        }),
    }),
  );
});

const make = Effect.gen(function* () {
  const context = yield* Effect.context<
    GitVcsDriver.GitVcsDriver | FileSystem.FileSystem | Path.Path
  >();
  return FolderModule.of({
    validate: Effect.fn("FolderModule.validate")(function* (run) {
      return yield* findFolderStop(run).pipe(Effect.provideContext(context));
    }),
  });
});

export const layer = Layer.effect(FolderModule, make);
