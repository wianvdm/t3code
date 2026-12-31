import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import type { Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { GitVcsDriver } from "../facade.server.ts";
import * as Folder from "./folder.ts";
import { FolderModule } from "./modules.ts";

const AT = "2026-01-01T00:00:00.000Z";
const BRANCH = "sync/upstream-v1.2.3";
/** Saved formats: the proof that a folder belongs to the run. */
const MARK = "upstream-merge run run-1";
const MARK_FILE = "upstream-merge-run";
const OLD_LOCK_UNIX_SECONDS = 1_700_000_000;
const fact = { state: "unknown" } as const;

const layerFolder = Folder.layer.pipe(
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-merge-folder-test-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const git = Effect.fn("folderTest.git")(function* (cwd: string, ...args: ReadonlyArray<string>) {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const result = yield* driver.execute({ operation: "folderTest.git", cwd, args });
  return result.stdout.trim();
});

const COMMITTER = "committer Test <test@example.com> 1700000000 +0000";

const importedCommit = (branch: string, name: string, parent?: string) =>
  [
    `commit refs/heads/${branch}`,
    COMMITTER,
    `data ${name.length}`,
    name,
    ...(parent === undefined ? [] : [`from ${parent}`]),
    `M 100644 inline ${name}.txt`,
    `data ${name.length}`,
    name,
    "",
  ].join("\n");

/** One import instead of a commit command each, because every git process is slow on Windows. */
const initRepository = Effect.fn("folderTest.initRepository")(function* (
  cwd: string,
  records: ReadonlyArray<string>,
) {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* git(cwd, "init", "-q", "-b", "main", "--template=");
  const configPath = path.join(cwd, ".git", "config");
  const config = yield* fs.readFileString(configPath);
  yield* fs.writeFileString(
    configPath,
    `${config}[user]\n\tname = Test\n\temail = test@example.com\n`,
  );
  yield* driver.execute({
    operation: "folderTest.import",
    cwd,
    args: ["fast-import", "--quiet"],
    stdin: records.join(""),
  });
});

/** A fork with a merge folder in which the merge of `upstreamSha` is pending. */
const makeMerge = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-merge-folder-" });
  const fork = path.join(root, "fork");
  const folder = path.join(root, "fork-upstream-sync-v1.2.3");
  yield* fs.makeDirectory(fork);
  yield* initRepository(fork, [
    importedCommit("main", "base"),
    importedCommit("upstream", "upstream", "refs/heads/main"),
    importedCommit("other", "other", "refs/heads/upstream"),
    importedCommit("main", "fork"),
  ]);
  const shas = yield* git(fork, "rev-parse", "main~", "main", "upstream", "other");
  const [mergeBaseSha = "", baseSha = "", upstreamSha = "", otherSha = ""] = shas.split(/\r?\n/);
  yield* git(fork, "worktree", "add", "-q", "-b", BRANCH, "--", folder, baseSha);
  yield* git(folder, "merge", "-q", "--no-commit", "--no-ff", upstreamSha);
  const adminDir = path.join(fork, ".git", "worktrees", path.basename(folder));
  yield* fs.writeFileString(path.join(adminDir, MARK_FILE), `${MARK}\n`);
  const run: Run = {
    version: 2,
    revision: 0,
    runId: "run-1",
    projectId: ProjectId.make("project-1"),
    tag: "v1.2.3",
    forkCheckoutPath: fork,
    worktreePath: folder,
    branch: BRANCH,
    pins: { baseSha, upstreamSha, mergeBaseSha },
    step: "decide",
    status: "waiting",
    startedAt: AT,
    stepStartedAt: AT,
    updatedAt: AT,
    items: [],
    checks: { state: "not-run", results: [] },
    facts: {
      "no-conflicts": fact,
      "checks-pass": fact,
      "merge-commit": fact,
      "branch-pushed": fact,
      "pr-open": fact,
      "ci-green": fact,
      "tag-in-main": fact,
    },
    activity: [],
  };
  return { run, fork, folder, adminDir, baseSha, upstreamSha, otherSha };
});

type Merge = Effect.Success<typeof makeMerge>;

const validate = Effect.fn("folderTest.validate")(function* (run: Run) {
  const module = yield* FolderModule;
  return yield* module.validate(run);
});

const commitMerge = Effect.fn("folderTest.commitMerge")(function* ({ folder, run }: Merge) {
  yield* git(folder, "commit", "-q", "-m", "merge");
  const sha = yield* git(folder, "rev-parse", "HEAD");
  const tree = yield* git(folder, "rev-parse", "HEAD^{tree}");
  const parents = [run.pins.baseSha, run.pins.upstreamSha] as const;
  return { ...run, step: "ship", commit: { sha, parents, tree } } satisfies Run;
});

const replaceWithForeignRepository = Effect.fn("folderTest.replaceWithForeignRepository")(
  function* ({ folder, run }: Merge) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.remove(path.join(folder, ".git"));
    yield* initRepository(folder, [importedCommit(BRANCH, "foreign")]);
    yield* git(folder, "symbolic-ref", "HEAD", `refs/heads/${BRANCH}`);
    return run;
  },
);

const lockIndex = Effect.fn("folderTest.lockIndex")(function* ({ adminDir }: Merge) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const indexLock = path.join(adminDir, "index.lock");
  yield* fs.writeFileString(indexLock, "");
  return indexLock;
});

/** A commit that was killed after it moved HEAD leaves MERGE_HEAD behind. */
const commitLeavingMergeHead = Effect.fn("folderTest.commitLeavingMergeHead")(function* (
  merge: Merge,
  mergeHead: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* commitMerge(merge);
  yield* fs.writeFileString(path.join(merge.adminDir, "MERGE_HEAD"), `${mergeHead}\n`);
  return merge.run;
});

/** Breaks the folder and returns the run to validate. */
const broken = {
  "a folder deleted by hand": {
    reason: "was deleted",
    arrange: Effect.fnUntraced(function* ({ folder, run }: Merge) {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.remove(folder, { recursive: true });
      return run;
    }),
  },
  "a folder that is no longer registered": {
    reason: "not registered",
    arrange: Effect.fnUntraced(function* ({ adminDir, run }: Merge) {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.remove(adminDir, { recursive: true });
      return run;
    }),
  },
  "a creation that was cut off": {
    reason: "before it finished creating",
    arrange: Effect.fnUntraced(function* ({ adminDir, run }: Merge) {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.writeFileString(path.join(adminDir, "locked"), MARK);
      return run;
    }),
  },
  "a worktree that something else made on the same branch": {
    reason: "was not made by this merge",
    arrange: Effect.fnUntraced(function* ({ folder, fork, run, upstreamSha }: Merge) {
      yield* git(fork, "worktree", "remove", "--force", folder);
      yield* git(fork, "worktree", "add", "-q", folder, BRANCH);
      yield* git(folder, "merge", "-q", "--no-commit", "--no-ff", upstreamSha);
      return { ...run, step: "checks" as const };
    }),
  },
  "a missing .git file": {
    reason: "lost its .git file",
    arrange: Effect.fnUntraced(function* ({ folder, run }: Merge) {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.remove(path.join(folder, ".git"));
      return run;
    }),
  },
  "another repository at the same path": {
    reason: "not registered",
    arrange: replaceWithForeignRepository,
  },
  "an old index lock": {
    reason: "index.lock",
    arrange: Effect.fnUntraced(function* (merge: Merge) {
      const fs = yield* FileSystem.FileSystem;
      const indexLock = yield* lockIndex(merge);
      yield* fs.utimes(indexLock, OLD_LOCK_UNIX_SECONDS, OLD_LOCK_UNIX_SECONDS);
      return merge.run;
    }),
  },
  "a new index lock that stays while the rules own the folder": {
    reason: "index.lock",
    arrange: Effect.fnUntraced(function* (merge: Merge) {
      yield* lockIndex(merge);
      return { ...merge.run, step: "rules" as const };
    }),
  },
  "another branch": {
    reason: `on feature instead of ${BRANCH}`,
    arrange: Effect.fnUntraced(function* ({ folder, run }: Merge) {
      yield* git(folder, "branch", "feature");
      yield* git(folder, "symbolic-ref", "HEAD", "refs/heads/feature");
      return run;
    }),
  },
  "a merge aborted outside the app": {
    reason: "ended outside the app",
    arrange: Effect.fnUntraced(function* ({ folder, run }: Merge) {
      yield* git(folder, "merge", "--abort");
      return run;
    }),
  },
  "a pending merge of another commit": {
    reason: "something other than this release",
    arrange: Effect.fnUntraced(function* ({ folder, otherSha, run }: Merge) {
      yield* git(folder, "merge", "--abort");
      yield* git(folder, "merge", "-q", "--no-commit", "--no-ff", otherSha);
      return run;
    }),
  },
  "a pending merge onto another commit": {
    reason: "not at the commit this merge started from",
    arrange: Effect.fnUntraced(function* ({ folder, run, upstreamSha }: Merge) {
      yield* git(folder, "merge", "--abort");
      yield* git(folder, "commit", "-q", "--allow-empty", "-m", "extra");
      yield* git(folder, "merge", "-q", "--no-commit", "--no-ff", upstreamSha);
      return run;
    }),
  },
  "a deleted branch": {
    reason: "not at the commit this merge started from",
    arrange: Effect.fnUntraced(function* ({ fork, run }: Merge) {
      yield* git(fork, "update-ref", "-d", `refs/heads/${BRANCH}`);
      return run;
    }),
  },
  "a recorded merge commit that is gone": {
    reason: "no longer holds the merge commit",
    arrange: Effect.fnUntraced(function* (merge: Merge) {
      const committed = yield* commitMerge(merge);
      yield* git(merge.folder, "reset", "-q", "--hard", merge.baseSha);
      return committed;
    }),
  },
  "another commit in MERGE_HEAD after the merge commit": {
    reason: "something other than this release",
    arrange: (merge: Merge) => commitLeavingMergeHead(merge, merge.otherSha),
  },
  "changed files before the merge began": {
    reason: "has changed files",
    arrange: Effect.fnUntraced(function* ({ folder, run }: Merge) {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* git(folder, "merge", "--abort");
      yield* fs.writeFileString(path.join(folder, "base.txt"), "changed");
      return { ...run, step: "rules" as const };
    }),
  },
};

/** Leaves the folder usable and returns the run to validate. */
const sound = {
  "a merge commit with its MERGE_HEAD left behind": (merge: Merge) =>
    commitLeavingMergeHead(merge, merge.upstreamSha),
  "a pending merge of the pinned commit": Effect.fnUntraced(function* ({ run }: Merge) {
    return yield* Effect.succeed(run);
  }),
  "the rules step before the merge began": Effect.fnUntraced(function* ({ folder, run }: Merge) {
    yield* git(folder, "merge", "--abort");
    return { ...run, step: "rules" as const };
  }),
  "the recorded merge commit": commitMerge,
  "a merge commit the run has not recorded": Effect.fnUntraced(function* (merge: Merge) {
    yield* commitMerge(merge);
    return merge.run;
  }),
  "a merge commit amended outside the app": Effect.fnUntraced(function* (merge: Merge) {
    const committed = yield* commitMerge(merge);
    yield* git(merge.folder, "commit", "-q", "--amend", "-m", "amended");
    return committed;
  }),
};

it.layer(layerFolder, { excludeTestServices: true })("FolderModule.validate", (it) => {
  it.effect.each(Object.entries(broken))("stops with rebuild on %s", ([, { arrange, reason }]) =>
    Effect.gen(function* () {
      const merge = yield* makeMerge;
      const run = yield* arrange(merge);
      const stop = yield* validate(run);
      expect(stop).toEqual({
        step: run.step,
        code: "folder",
        action: "rebuild",
        lines: [expect.stringContaining(reason)],
        hasOutput: false,
      });
    }),
  );

  it.effect.each(Object.entries(sound))("accepts %s", ([, arrange]) =>
    Effect.gen(function* () {
      const run = yield* arrange(yield* makeMerge);
      expect(yield* validate(run)).toBeNull();
    }),
  );

  it.effect("asks to try again while a new index lock may belong to a live git command", () =>
    Effect.gen(function* () {
      const merge = yield* makeMerge;
      yield* lockIndex(merge);
      const failure = yield* Effect.flip(validate(merge.run));
      expect(failure).toMatchObject({
        code: "operation_failed",
        message: expect.stringContaining("Git is busy in the merge folder"),
      });
    }),
  );

  it.effect("fails when git cannot read the fork checkout", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { run, fork } = yield* makeMerge;
      const forkCheckoutPath = path.join(fork, "missing");
      const failure = yield* Effect.flip(validate({ ...run, forkCheckoutPath }));
      expect(failure.code).toBe("operation_failed");
    }),
  );
});
