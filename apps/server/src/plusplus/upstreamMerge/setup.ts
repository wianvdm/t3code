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

const operationFailed = (cause: { readonly message: string }) =>
  new MergeFailure({ code: "operation_failed", message: cause.message });

/** The exit code of a git command that answers with it. */
const gitExitCode = Effect.fn("MergeSetup.gitExitCode")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
) {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const result = yield* driver
    .execute({ operation: "MergeSetup.gitExitCode", cwd, args, allowNonZeroExit: true })
    .pipe(Effect.mapError(operationFailed));
  return Number(result.exitCode);
});

/** Cleanup deletes the ref. The pinned commit is already here, so no fetch can move the pin. */
const restoreReleaseRef = Effect.fn("MergeSetup.restoreReleaseRef")(function* (run: Run) {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const result = yield* driver
    .execute({
      operation: "MergeSetup.restoreReleaseRef",
      cwd: run.forkCheckoutPath,
      args: ["update-ref", `refs/upstream-sync/${run.tag}`, run.pins.upstreamSha],
      allowNonZeroExit: true,
    })
    .pipe(Effect.mapError(operationFailed));
  if (result.exitCode === 0) return null;
  const pinnedCommit = `${run.pins.upstreamSha}^{commit}`;
  const lookup = yield* gitExitCode(run.forkCheckoutPath, ["cat-file", "-e", pinnedCommit]);
  const stop: Stop = {
    step: "rules",
    code: "git",
    lines: result.stderr.split(/\r?\n/).filter((line) => line !== ""),
    // A rebuild keeps the pins, so it cannot succeed without the commit.
    action: lookup === 0 ? "rebuild" : "none",
    hasOutput: false,
  };
  return stop;
});

/**
 * A full checkout: in a sparse one `git add`, `git rm` and `git checkout <commit> --` refuse or skip
 * the files that are left out, and the rules have to stage those. Runs outside the git driver,
 * which hides git's `fatal:` line.
 */
const addWorktree = Effect.fn("MergeSetup.addWorktree")(function* (run: Run) {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const runner = yield* ProcessRunner;
  const store = yield* RunStore;
  const { forkCheckoutPath: cwd, pins } = run;
  const branchRef = `refs/heads/${run.branch}`;
  const branchLookup = yield* gitExitCode(cwd, ["show-ref", "--verify", "--quiet", branchRef]);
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
        "-b",
        run.branch,
        "--",
        run.worktreePath,
        pins.baseSha,
      ],
      cwd,
      onSpawn: (child) => store.trackChild(run.runId, { ...child, label: "Create merge folder" }),
    }),
  ).pipe(Effect.mapError(operationFailed));
  if (result.exitCode === 0) return null;
  // Git leaves the branch it made. The expected commit protects one that has moved since, and the
  // rebuild removes what cannot be deleted here.
  if (branchLookup === REF_MISSING) {
    yield* gitExitCode(cwd, ["update-ref", "-d", branchRef, pins.baseSha]);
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

/** Null when the folder is ready. Keeps a sound folder, also one with the merge already begun. */
export const createMergeFolder = Effect.fn("MergeSetup.createMergeFolder")(function* (run: Run) {
  const fs = yield* FileSystem.FileSystem;
  const refStop = yield* restoreReleaseRef(run);
  if (refStop !== null) return refStop;
  const exists = yield* fs.exists(run.worktreePath).pipe(Effect.mapError(operationFailed));
  if (!exists) return yield* addWorktree(run);
  // A rebuild can start from a later step, whose merge commit is not in the new folder.
  const { commit: _commit, ...uncommitted } = run;
  return yield* findFolderStop({ ...uncommitted, step: "rules" });
});
