import { MergeFailure, type Run, type Stop } from "@t3tools/contracts/plusplus/upstreamMerge";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { GitVcsDriver } from "../facade.server.ts";
import {
  findFolderStop,
  findOwnFolder,
  FOLDER_MARK_FILE,
  foreignLine,
  mergeMark,
} from "./folder.ts";
import { RunStore } from "./modules.ts";
import { failureLines, ProcessRunner } from "./process.ts";

// Halves the checkout time. Git starts one worker by default; many more than this saturate a Mac.
const DEFAULT_CHECKOUT_WORKERS = "6";

const REF_MISSING = 1;
const NO_COMMIT = "0".repeat(40);

const operationFailed = (cause: { readonly message: string }) =>
  new MergeFailure({ code: "operation_failed", message: cause.message });

/** Git's answer, also when it is an exit code other than 0. Fails when git gives none. */
const askGit = Effect.fn("MergeSetup.askGit")(function* (cwd: string, args: ReadonlyArray<string>) {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  return yield* driver
    .execute({ operation: "MergeSetup.askGit", cwd, args, allowNonZeroExit: true })
    .pipe(Effect.mapError(operationFailed));
});

// What git writes for work on a branch that exists. "commit (initial)" makes a branch, so it is none.
const WORK_ON_BRANCH =
  /^(?:commit(?: \((?!initial\))[^)]*\))?:|(?:merge|reset|rebase|cherry-pick|revert|pull|am)[ :])/;

type NameState = "none" | "own" | "foreign";

interface MergeNames {
  readonly folder: NameState;
  readonly branch: NameState;
}

const branchRefOf = (run: Run) => `refs/heads/${run.branch}`;

/**
 * The oldest reflog entry names the run that made the branch. `unmarked` is what git leaves once it
 * has dropped old entries: it proves nothing, and it does not name another maker either.
 */
const readBranch = Effect.fn("MergeSetup.readBranch")(function* (
  run: Run,
): Effect.fn.Return<NameState | "unmarked", MergeFailure, GitVcsDriver.GitVcsDriver> {
  const cwd = run.forkCheckoutPath;
  const ref = branchRefOf(run);
  const lookup = yield* askGit(cwd, ["show-ref", "--verify", "--quiet", ref]);
  if (Number(lookup.exitCode) === REF_MISSING) return "none";
  const reflog = yield* askGit(cwd, ["reflog", "show", "--format=%gs", ref, "--"]);
  if (lookup.exitCode !== 0 || reflog.exitCode !== 0) {
    return yield* operationFailed({ message: `Git could not read the branch ${run.branch}.` });
  }
  if (reflog.stdout === "") return "unmarked";
  // An entry without a message is an empty line, so only the last line ending may go.
  const oldest =
    reflog.stdout
      .replace(/\r?\n$/, "")
      .split(/\r?\n/)
      .at(-1) ?? "";
  if (oldest === mergeMark(run)) return "own";
  return WORK_ON_BRANCH.test(oldest) ? "unmarked" : "foreign";
});

const hasFolder = Effect.fn("MergeSetup.hasFolder")(function* (run: Run) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.exists(run.worktreePath).pipe(Effect.mapError(operationFailed));
});

const isDirectory = Effect.fn("MergeSetup.isDirectory")(function* (run: Run) {
  const fs = yield* FileSystem.FileSystem;
  const { type } = yield* fs.stat(run.worktreePath).pipe(Effect.mapError(operationFailed));
  return type === "Directory";
});

/**
 * Whether the folder and branch of a run are there, and whether this run made them. What cannot be
 * proven is `foreign` and must not be used or deleted. Fails when git gives no answer.
 */
export const readMergeNames = Effect.fn("MergeSetup.readMergeNames")(function* (run: Run) {
  const found = yield* readBranch(run);
  const branch = found === "unmarked" ? "foreign" : found;
  if (!(yield* hasFolder(run))) return { folder: "none", branch } satisfies MergeNames;
  const folder = (yield* isDirectory(run)) ? yield* findOwnFolder(run) : null;
  if (folder === null) return { folder: "foreign", branch } satisfies MergeNames;
  // The folder may stand in for a mark that is missing, never for one that says otherwise.
  const provesBranch = found === "unmarked" && folder.branch === branchRefOf(run);
  return { folder: "own", branch: provesBranch ? "own" : branch } satisfies MergeNames;
});

/** Null when the run may go on. A rebuild asks again first, so offering it is safe. */
export const foreignNamesStop = (run: Run, { folder, branch }: MergeNames): Stop | null => {
  const names = [
    ...(folder === "foreign" ? [`The folder ${run.worktreePath}`] : []),
    ...(branch === "foreign" ? [`The branch ${run.branch}`] : []),
  ];
  if (names.length === 0) return null;
  return {
    step: "rules",
    code: "folder",
    lines: names.map(foreignLine),
    action: "rebuild",
    hasOutput: false,
  };
};

const gitLines = (stderr: string) => stderr.split(/\r?\n/).filter((line) => line !== "");

/** Atomic: fails when the branch exists. The reflog is written whatever the user's settings say. */
const createBranch = Effect.fn("MergeSetup.createBranch")(function* (run: Run) {
  const result = yield* askGit(run.forkCheckoutPath, [
    "update-ref",
    "--create-reflog",
    "-m",
    mergeMark(run),
    branchRefOf(run),
    run.pins.baseSha,
    NO_COMMIT,
  ]);
  if (result.exitCode === 0) return null;
  const stop: Stop = {
    step: "rules",
    code: "git",
    lines: gitLines(result.stderr),
    action: "rebuild",
    hasOutput: false,
  };
  return stop;
});

/** Cleanup deletes the ref. The pinned commit is already here, so no fetch can move the pin. */
const restoreReleaseRef = Effect.fn("MergeSetup.restoreReleaseRef")(function* (run: Run) {
  const result = yield* askGit(run.forkCheckoutPath, [
    "update-ref",
    `refs/upstream-sync/${run.tag}`,
    run.pins.upstreamSha,
  ]);
  if (result.exitCode === 0) return null;
  const pinnedCommit = `${run.pins.upstreamSha}^{commit}`;
  const lookup = yield* askGit(run.forkCheckoutPath, ["cat-file", "-e", pinnedCommit]);
  const stop: Stop = {
    step: "rules",
    code: "git",
    lines: gitLines(result.stderr),
    // A rebuild keeps the pins, so it cannot succeed without the commit.
    action: lookup.exitCode === 0 ? "rebuild" : "none",
    hasOutput: false,
  };
  return stop;
});

/** Until this is done the folder stays locked, which shows a creation that was cut off. */
const markFolder = Effect.fn("MergeSetup.markFolder")(function* (run: Run) {
  const fs = yield* FileSystem.FileSystem;
  const { forkCheckoutPath, worktreePath } = run;
  const args = ["rev-parse", "--path-format=absolute", "--git-path", FOLDER_MARK_FILE];
  const markPath = yield* askGit(worktreePath, args);
  if (markPath.exitCode !== 0) {
    return yield* operationFailed({ message: "Git could not read the new merge folder." });
  }
  yield* fs
    .writeFileString(markPath.stdout.trim(), `${mergeMark(run)}\n`)
    .pipe(Effect.mapError(operationFailed));
  const unlocked = yield* askGit(forkCheckoutPath, ["worktree", "unlock", worktreePath]);
  if (unlocked.exitCode === 0) return;
  return yield* operationFailed({ message: "Git could not unlock the new merge folder." });
});

/**
 * A full checkout: in a sparse one `git add`, `git rm` and `git checkout <commit> --` refuse or skip
 * the files that are left out, and the rules have to stage those. Runs outside the git driver,
 * which hides git's `fatal:` line. The branch must be the run's own.
 */
const addWorktree = Effect.fn("MergeSetup.addWorktree")(function* (run: Run) {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const runner = yield* ProcessRunner;
  const store = yield* RunStore;
  const { forkCheckoutPath: cwd } = run;
  const checkoutWorkers = yield* driver
    .readConfigValue(cwd, "checkout.workers")
    .pipe(Effect.mapError(operationFailed));
  const result = yield* Effect.scoped(
    runner.run({
      command: "git",
      args: [
        "-c",
        "core.longpaths=true",
        "-c",
        `checkout.workers=${checkoutWorkers ?? DEFAULT_CHECKOUT_WORKERS}`,
        "worktree",
        "add",
        "--lock",
        "--reason",
        mergeMark(run),
        "--",
        run.worktreePath,
        run.branch,
      ],
      cwd,
      onSpawn: (child) => store.trackChild(run.runId, { ...child, label: "Create merge folder" }),
    }),
  ).pipe(Effect.mapError(operationFailed));
  if (result.exitCode === 0) {
    yield* markFolder(run);
    return null;
  }
  const lines = failureLines(result);
  const stop: Stop = {
    step: "rules",
    code: "folder",
    lines: lines.length > 0 ? lines : [`git worktree add ended with code ${result.exitCode}.`],
    action: "rebuild",
    hasOutput: false,
  };
  return stop;
});

const addWithNewBranch = Effect.fn("MergeSetup.addWithNewBranch")(function* (run: Run) {
  const branchStop = yield* createBranch(run);
  if (branchStop !== null) return branchStop;
  const stop = yield* addWorktree(run);
  // Git can fail and still leave the folder, as it does for a failing hook. Then it keeps its branch.
  if (stop === null || (yield* hasFolder(run))) return stop;
  // The expected commit protects a branch that has moved since.
  yield* askGit(run.forkCheckoutPath, ["update-ref", "-d", branchRefOf(run), run.pins.baseSha]);
  return stop;
});

const checkFolder = (run: Run) => {
  // A rebuild can start from a later step, whose merge commit is not in the new folder.
  const { commit: _commit, ...uncommitted } = run;
  return findFolderStop({ ...uncommitted, step: "rules" });
};

/** Null when the folder is ready. Keeps the run's own folder, also with the merge already begun. */
export const createMergeFolder = Effect.fn("MergeSetup.createMergeFolder")(function* (run: Run) {
  const names = yield* readMergeNames(run);
  const foreign = foreignNamesStop(run, names);
  if (foreign !== null) return foreign;
  const refStop = yield* restoreReleaseRef(run);
  if (refStop !== null) return refStop;
  if (names.folder === "own") return yield* checkFolder(run);
  if (names.branch === "none") return yield* addWithNewBranch(run);
  // The branch of an earlier attempt may stand elsewhere, which the check afterwards shows.
  return (yield* addWorktree(run)) ?? (yield* checkFolder(run));
});
