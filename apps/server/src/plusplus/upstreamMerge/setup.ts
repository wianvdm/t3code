import { MergeFailure, type Run, type Stop } from "@t3tools/contracts/plusplus/upstreamMerge";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { GitVcsDriver } from "../facade.server.ts";
import { findFolderStop } from "./folder.ts";
import { RunStore } from "./modules.ts";
import { failureLines, ProcessRunner } from "./process.ts";

// Halves the checkout time. Git starts one worker by default; many more than this saturate a Mac.
const DEFAULT_CHECKOUT_WORKERS = "6";

const REF_MISSING = 1;
const NO_COMMIT = "0".repeat(40);

/** The oldest reflog entry of a merge branch. Runs that already exist are recognised by it. */
const branchMark = (run: Run) => `upstream-merge run ${run.runId}`;

const operationFailed = (cause: { readonly message: string }) =>
  new MergeFailure({ code: "operation_failed", message: cause.message });

/** Git's answer, also when it is an exit code other than 0. Fails when git gives none. */
const askGit = Effect.fn("MergeSetup.askGit")(function* (cwd: string, args: ReadonlyArray<string>) {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  return yield* driver
    .execute({ operation: "MergeSetup.askGit", cwd, args, allowNonZeroExit: true })
    .pipe(Effect.mapError(operationFailed));
});

type NameState = "none" | "own" | "foreign";

interface MergeNames {
  readonly folder: NameState;
  readonly branch: NameState;
}

const branchRefOf = (run: Run) => `refs/heads/${run.branch}`;

/** Asked in `cwd`, so that a clone standing in the place of the merge folder has no mark. */
const readBranch = Effect.fn("MergeSetup.readBranch")(function* (
  run: Run,
  cwd: string,
): Effect.fn.Return<NameState, MergeFailure, GitVcsDriver.GitVcsDriver> {
  const ref = branchRefOf(run);
  const lookup = yield* askGit(cwd, ["show-ref", "--verify", "--quiet", ref]);
  if (Number(lookup.exitCode) === REF_MISSING) return "none";
  const reflog = yield* askGit(cwd, ["reflog", "show", "--format=%gs", ref, "--"]);
  if (lookup.exitCode !== 0 || reflog.exitCode !== 0) {
    return yield* operationFailed({ message: `Git could not read the branch ${run.branch}.` });
  }
  const oldest = reflog.stdout.trim().split(/\r?\n/).at(-1);
  return oldest === branchMark(run) ? "own" : "foreign";
});

const readFolder = Effect.fn("MergeSetup.readFolder")(function* (
  run: Run,
): Effect.fn.Return<NameState, MergeFailure, GitVcsDriver.GitVcsDriver | FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;
  const { worktreePath } = run;
  if (!(yield* fs.exists(worktreePath).pipe(Effect.mapError(operationFailed)))) return "none";
  const { type } = yield* fs.stat(worktreePath).pipe(Effect.mapError(operationFailed));
  if (type !== "Directory") return "foreign";
  const args = ["rev-parse", "--show-prefix", "--symbolic-full-name", "HEAD"];
  const { exitCode, stdout } = yield* askGit(worktreePath, args);
  // The prefix is empty only at the top of a working tree.
  const [prefix, head] = stdout.split(/\r?\n/);
  if (exitCode !== 0 || prefix !== "" || head !== branchRefOf(run)) return "foreign";
  return (yield* readBranch(run, worktreePath)) === "own" ? "own" : "foreign";
});

/**
 * Whether the folder and branch of a run are there, and whether this run made them. What cannot be
 * proven is `foreign` and must not be used or deleted. Fails when git gives no answer.
 */
export const readMergeNames = Effect.fn("MergeSetup.readMergeNames")(function* (run: Run) {
  return {
    folder: yield* readFolder(run),
    branch: yield* readBranch(run, run.forkCheckoutPath),
  } satisfies MergeNames;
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
    lines: names.map(
      (name) => `${name} was not made by this merge. Move or rename it, then rebuild the merge.`,
    ),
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
    branchMark(run),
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

/**
 * A full checkout: in a sparse one `git add`, `git rm` and `git checkout <commit> --` refuse or skip
 * the files that are left out, and the rules have to stage those. Runs outside the git driver,
 * which hides git's `fatal:` line. The branch must be the run's own.
 */
const addWorktree = Effect.fn("MergeSetup.addWorktree")(function* (run: Run) {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const runner = yield* ProcessRunner;
  const store = yield* RunStore;
  const { forkCheckoutPath: cwd, pins } = run;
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
        "--",
        run.worktreePath,
        run.branch,
      ],
      cwd,
      onSpawn: (child) => store.trackChild(run.runId, { ...child, label: "Create merge folder" }),
    }),
  ).pipe(Effect.mapError(operationFailed));
  if (result.exitCode === 0) return null;
  // The expected commit protects a branch that has moved since. The rebuild removes what is left.
  yield* askGit(cwd, ["update-ref", "-d", branchRefOf(run), pins.baseSha]);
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

/** Null when the folder is ready. Keeps the run's own folder, also with the merge already begun. */
export const createMergeFolder = Effect.fn("MergeSetup.createMergeFolder")(function* (run: Run) {
  const names = yield* readMergeNames(run);
  const foreign = foreignNamesStop(run, names);
  if (foreign !== null) return foreign;
  const refStop = yield* restoreReleaseRef(run);
  if (refStop !== null) return refStop;
  if (names.folder === "none") {
    const branchStop = names.branch === "none" ? yield* createBranch(run) : null;
    return branchStop ?? (yield* addWorktree(run));
  }
  // A rebuild can start from a later step, whose merge commit is not in the new folder.
  const { commit: _commit, ...uncommitted } = run;
  return yield* findFolderStop({ ...uncommitted, step: "rules" });
});
