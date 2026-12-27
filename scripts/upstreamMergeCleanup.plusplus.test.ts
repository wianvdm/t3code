// oxlint-disable effecttsgo/node-builtin-import -- Junctions, lstat and directory events need node:fs.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../apps/server/src/config.ts";
import * as Cleanup from "../apps/server/src/plusplus/upstreamMerge/cleanup.ts";
import * as LegacyRuns from "../apps/server/src/plusplus/upstreamMerge/legacyRuns.ts";
import * as MergeConfig from "../apps/server/src/plusplus/upstreamMerge/mergeConfig.ts";
import {
  CleanupModule,
  notBuilt,
  RunStore,
} from "../apps/server/src/plusplus/upstreamMerge/modules.ts";
import { acceptCommand, createRun } from "../apps/server/src/plusplus/upstreamMerge/runMachine.ts";
import * as Store from "../apps/server/src/plusplus/upstreamMerge/runStore.ts";
import * as ProcessRunner from "../apps/server/src/processRunner.ts";
import * as ProjectService from "../apps/server/src/project/ProjectService.ts";
import * as GitVcsDriver from "../apps/server/src/vcs/GitVcsDriver.ts";

const TAG = "v9.9.9";
const BRANCH = `sync/upstream-${TAG}`;
const TAG_REF = `refs/upstream-sync/${TAG}`;
const SENTINEL = "must survive the removal\n";
const NOW = "2026-01-01T00:00:00.000Z";
// Real run ids are UUIDs, and the hyphens matter to whatever reads an aside's name.
const RUN_ID = "7c9e1f40-2b8a-4c63-9d17-e5a0b4c82f31";

const assertInside = (root: string, target: string) => {
  const relative = NodePath.relative(root, NodeFS.realpathSync.native(target));
  expect(relative !== "" && !relative.startsWith("..") && !NodePath.isAbsolute(relative)).toBe(
    true,
  );
};

/** Removes every link first, so that no recursive removal can reach through one. */
const unlinkAll = (root: string, directory: string) => {
  for (const entry of NodeFS.readdirSync(directory, { withFileTypes: true })) {
    const entryPath = NodePath.join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      assertInside(root, directory === root ? entryPath : directory);
      NodeFS.unlinkSync(entryPath);
    } else if (entry.isDirectory()) {
      unlinkAll(root, entryPath);
    }
  }
};

const removeFixture = (root: string) =>
  Effect.sync(() => {
    unlinkAll(root, root);
    const relative = NodePath.relative(NodeFS.realpathSync.native(NodeOS.tmpdir()), root);
    expect(relative.startsWith("t3-merge-cleanup-")).toBe(true);
    NodeFS.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

// The CI temp directory is an 8.3 name, which git reports in its long form.
const makeRoot = Effect.acquireRelease(
  Effect.sync(() =>
    NodeFS.realpathSync.native(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-merge-cleanup-")),
    ),
  ),
  removeFixture,
);

const git = Effect.fn("test.git")(function* (cwd: string, args: ReadonlyArray<string>) {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const result = yield* driver.execute({ operation: "test.git", cwd, args: [...args] });
  return result.stdout;
});

const listedWorktrees = Effect.fn("test.listedWorktrees")(function* (repo: string) {
  const output = yield* git(repo, ["worktree", "list", "--porcelain", "-z"]);
  return output
    .split("\0")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => NodePath.resolve(line.slice("worktree ".length)));
});

const createRepository = Effect.fn("test.createRepository")(function* (root: string) {
  const repo = NodePath.join(root, "repo");
  const origin = NodePath.join(root, "origin.git");
  yield* git(root, ["init", "--bare", "-b", "main", origin]);
  yield* git(root, ["init", "-b", "main", repo]);
  NodeFS.writeFileSync(NodePath.join(repo, "readme.txt"), "fixture\n");
  yield* git(repo, ["add", "readme.txt"]);
  yield* git(repo, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.test",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-m",
    "initial",
  ]);
  yield* git(repo, ["remote", "add", "origin", origin]);
  yield* git(repo, ["push", "origin", "main"]);
  yield* git(repo, ["update-ref", TAG_REF, "HEAD"]);
  return repo;
});

/** A second worktree of the repository whose folder someone moved away by hand. */
const createMovedWorktree = Effect.fn("test.createMovedWorktree")(function* (repo: string) {
  const moved = `${repo}-other`;
  yield* git(repo, ["worktree", "add", "-b", "other", moved]);
  yield* Effect.promise(() => NodeFSP.rename(moved, `${moved}-elsewhere`));
  return moved;
});

/** Links inside the merge folder, at several depths, to a directory outside it. */
const linkExternal = Effect.fn("test.linkExternal")(function* (root: string, folder: string) {
  const external = NodePath.join(root, "external");
  const sentinel = NodePath.join(external, "sentinel.txt");
  NodeFS.mkdirSync(external);
  NodeFS.writeFileSync(sentinel, SENTINEL);
  const links = [
    ["linked"],
    ["node_modules", "dependency"],
    ["apps", "web", "node_modules", ".pnpm", "package", "node_modules", "dependency"],
  ];
  for (const parts of links) {
    const alias = NodePath.join(folder, ...parts);
    NodeFS.mkdirSync(NodePath.dirname(alias), { recursive: true });
    yield* Effect.promise(() => NodeFSP.symlink(external, alias, "junction"));
  }
  return sentinel;
});

/** Resolves on the directory event that takes the last aside away. */
const asidesGone = (folder: string) =>
  Effect.callback<void>((resume) => {
    const parent = NodePath.dirname(folder);
    const prefix = `${NodePath.basename(folder)}.removing-`;
    const watcher = NodeFS.watch(parent);
    const check = () => {
      if (NodeFS.readdirSync(parent).some((name) => name.startsWith(prefix))) return;
      watcher.close();
      resume(Effect.void);
    };
    watcher.on("change", check);
    watcher.on("error", (error) => resume(Effect.die(error)));
    check();
    return Effect.sync(() => watcher.close());
  });

const layerTest = (root: string) => {
  const layerStore = Store.layer.pipe(
    Layer.provide(
      Layer.succeed(Store.ChildProcesses, {
        isAlive: () => Effect.succeed(false),
        processStartedAt: () => Effect.succeed(null),
        end: notBuilt,
      }),
    ),
    Layer.provideMerge(LegacyRuns.layer),
  );
  // Only resumeDeletes reads the projects, and a discard never calls it.
  const layerProjects = Layer.succeed(ProjectService.ProjectService, {
    listShells: () => Effect.succeed([]),
  } as unknown as ProjectService.ProjectService["Service"]);
  return Cleanup.layer.pipe(
    Layer.provide(layerProjects),
    Layer.provideMerge(Layer.mergeAll(layerStore, GitVcsDriver.layer, MergeConfig.layer)),
    Layer.provideMerge(ProcessRunner.layer),
    Layer.provideMerge(ServerConfig.layerTest(root, NodePath.join(root, "server"))),
    Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
  );
};

const discardMergeFolder = Effect.fn("test.discardMergeFolder")(function* (root: string) {
  const repo = yield* createRepository(root);
  const folder = `${repo}-upstream-sync-${TAG}`;
  yield* git(repo, ["worktree", "add", "-b", BRANCH, folder]);
  const mark = `upstream-merge run ${RUN_ID}`;
  yield* git(repo, ["reflog", "expire", "--expire=all", BRANCH]);
  yield* git(repo, ["update-ref", "-d", `refs/heads/${BRANCH}`]);
  yield* git(repo, ["update-ref", "--create-reflog", "-m", mark, `refs/heads/${BRANCH}`, "HEAD"]);
  const gitFile = NodePath.join(folder, ".git");
  const admin = NodePath.resolve(
    folder,
    NodeFS.readFileSync(gitFile, "utf8")
      .replace(/^gitdir: /u, "")
      .trim(),
  );
  NodeFS.writeFileSync(NodePath.join(admin, "upstream-merge-run"), `${mark}\n`);
  const sentinel = yield* linkExternal(root, folder);
  const moved = yield* createMovedWorktree(repo);

  const created = createRun({
    runId: RUN_ID,
    projectId: ProjectId.make("project-1"),
    forkCheckoutPath: repo,
    tag: TAG,
    release: { state: "ready", attention: "new", skipped: [] },
    pins: { baseSha: "a", upstreamSha: "b", mergeBaseSha: "c" },
    now: NOW,
  });
  expect(created.worktreePath).toBe(folder);
  const runs = yield* RunStore;
  const run = yield* runs.create(
    acceptCommand({ name: "discard", input: { runId: created.runId } }, created, NOW),
  );

  assertInside(root, folder);
  const cleanup = yield* CleanupModule;
  const outcome = yield* cleanup.remove(run, "discard");

  expect(NodeFS.readFileSync(sentinel, "utf8")).toBe(SENTINEL);
  expect(outcome).toMatchObject({ status: "discarded" });
  expect(NodeFS.existsSync(folder)).toBe(false);
  const worktrees = yield* listedWorktrees(repo);
  expect(worktrees).not.toContain(folder);
  expect(worktrees).toContain(moved);
  expect(yield* git(repo, ["for-each-ref", `refs/heads/${BRANCH}`, TAG_REF])).toBe("");

  yield* git(repo, ["worktree", "add", "-b", BRANCH, folder]);
  expect(yield* listedWorktrees(repo)).toContain(folder);

  yield* asidesGone(folder);
  expect(NodeFS.readFileSync(sentinel, "utf8")).toBe(SENTINEL);
});

it.live("discarding a merge folder with junctions removes it and leaves their targets alone", () =>
  Effect.gen(function* () {
    const root = yield* makeRoot;
    yield* discardMergeFolder(root).pipe(Effect.provide(layerTest(root)));
  }).pipe(Effect.scoped),
);
