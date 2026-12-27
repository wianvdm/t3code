import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import type { Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { GitVcsDriver } from "../facade.server.ts";
import { layerChildProcesses } from "./layers.ts";
import * as LegacyRuns from "./legacyRuns.ts";
import { RunStore } from "./modules.ts";
import * as Process from "./process.ts";
import * as Store from "./runStore.ts";
import { createMergeFolder, readMergeNames } from "./setup.ts";

const AT = "2026-01-01T00:00:00.000Z";
const TAG = "v1.2.3";
const BRANCH = `sync/upstream-${TAG}`;
const RELEASE_REF = `refs/upstream-sync/${TAG}`;
// Longer than the 260 characters Windows allows without core.longpaths.
const LONG_NAME = `${"d".repeat(130)}/${"f".repeat(130)}`;
const MISSING_SHA = "1".repeat(40);
const fact = { state: "unknown" } as const;

// The shared test setup and the user can turn core.longpaths on, which would hide that the code has
// to do it. Git for Windows ignores a later "false", so the setting must not be there at all.
const layerEnvironment = Layer.succeed(HostProcess.Environment, {
  ...HostProcess.Environment.defaultValue(),
  GIT_CONFIG_COUNT: "0",
  GIT_CONFIG_GLOBAL: "/dev/null",
});

const layerStore = Store.layer.pipe(
  Layer.provide(Layer.mergeAll(LegacyRuns.layer, layerChildProcesses, Digest.layerWebCrypto)),
  Layer.provide(Process.layer),
);

const layerSetup = Layer.mergeAll(GitVcsDriver.layer, Process.layer, layerStore).pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-merge-setup-test-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, layerEnvironment)),
);

const git = Effect.fn("setupTest.git")(function* (cwd: string, ...args: ReadonlyArray<string>) {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const result = yield* driver.execute({ operation: "setupTest.git", cwd, args });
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
const initRepository = Effect.fn("setupTest.initRepository")(function* (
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
    operation: "setupTest.import",
    cwd,
    args: ["fast-import", "--quiet"],
    stdin: records.join(""),
  });
});

/** A fork whose base branch, release tag and release ref have all moved since the run was pinned. */
const makeDriftedFork = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-merge-setup-" });
  const fork = path.join(root, "fork");
  yield* fs.makeDirectory(fork);
  yield* initRepository(fork, [
    importedCommit("main", "base"),
    importedCommit("upstream", "upstream", "refs/heads/main"),
    importedCommit("main", LONG_NAME),
  ]);
  const shas = yield* git(fork, "rev-parse", "main~", "main", "upstream");
  const [mergeBaseSha = "", baseSha = "", upstreamSha = ""] = shas.split(/\r?\n/);
  const driver = yield* GitVcsDriver.GitVcsDriver;
  yield* driver.execute({
    operation: "setupTest.drift",
    cwd: fork,
    args: ["fast-import", "--quiet"],
    stdin: [
      importedCommit("main", "fork-moved", "refs/heads/main^0"),
      importedCommit("upstream", "upstream-moved", "refs/heads/upstream^0"),
      "reset refs/remotes/origin/main\nfrom refs/heads/main\n\n",
      `reset refs/tags/${TAG}\nfrom refs/heads/upstream\n\n`,
      `reset ${RELEASE_REF}\nfrom refs/heads/upstream\n\n`,
    ].join(""),
  });
  const folder = path.join(root, `fork-upstream-sync-${TAG}`);
  const run: Run = {
    version: 2,
    revision: 0,
    runId: path.basename(root),
    projectId: ProjectId.make("project-1"),
    tag: TAG,
    forkCheckoutPath: fork,
    worktreePath: folder,
    branch: BRANCH,
    pins: { baseSha, upstreamSha, mergeBaseSha },
    step: "rules",
    status: "running",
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
  const store = yield* RunStore;
  yield* store.create(run);
  return { run, fork, folder };
});

it.layer(layerSetup, { excludeTestServices: true })("createMergeFolder", (it) => {
  it.effect("creates the folder at the pins after base, tag and release ref moved", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { run, fork, folder } = yield* makeDriftedFork;
      const configPath = path.join(fork, ".git", "config");
      const configBefore = yield* fs.readFileString(configPath);

      expect(yield* createMergeFolder(run)).toBeNull();

      expect(yield* git(folder, "rev-parse", "HEAD")).toBe(run.pins.baseSha);
      expect(yield* fs.exists(path.join(folder, `${LONG_NAME}.txt`))).toBe(true);
      expect(yield* git(folder, "branch", "--show-current")).toBe(BRANCH);
      expect(yield* git(fork, "rev-parse", RELEASE_REF)).toBe(run.pins.upstreamSha);
      expect(yield* git(folder, "status", "--porcelain=v1", "--untracked-files=all")).toBe("");
      expect(yield* fs.readFileString(configPath)).toBe(configBefore);
    }),
  );

  it.effect("keeps a folder that is already right, also for a rebuild from a later step", () =>
    Effect.gen(function* () {
      const { run, folder } = yield* makeDriftedFork;
      const { baseSha, upstreamSha } = run.pins;
      yield* createMergeFolder(run);
      const rebuilding: Run = {
        ...run,
        step: "ship",
        commit: { sha: MISSING_SHA, parents: [baseSha, upstreamSha], tree: MISSING_SHA },
      };
      expect(yield* createMergeFolder(rebuilding)).toBeNull();

      yield* git(folder, "merge", "-q", "--no-commit", "--no-ff", upstreamSha);
      expect(yield* createMergeFolder(run)).toBeNull();
      expect(yield* git(folder, "rev-parse", "MERGE_HEAD")).toBe(upstreamSha);
    }),
  );

  it.effect("never uses a folder or branch that another made, and leaves both alone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { run, fork, folder } = yield* makeDriftedFork;
      const line = (name: string) =>
        `${name} was not made by this merge. Move or rename it, then rebuild the merge.`;
      const stop = { step: "rules", code: "folder", action: "rebuild", hasOutput: false };
      yield* git(fork, "branch", BRANCH, "main");
      const foreignSha = yield* git(fork, "rev-parse", BRANCH);

      expect(yield* readMergeNames(run)).toEqual({ folder: "none", branch: "foreign" });
      expect(yield* createMergeFolder(run)).toEqual({
        ...stop,
        lines: [line(`The branch ${BRANCH}`)],
      });
      expect(yield* fs.exists(folder)).toBe(false);

      const keptFile = path.join(folder, "kept.txt");
      yield* fs.makeDirectory(folder);
      yield* fs.writeFileString(keptFile, "kept");
      expect(yield* readMergeNames(run)).toEqual({ folder: "foreign", branch: "foreign" });
      expect(yield* createMergeFolder(run)).toEqual({
        ...stop,
        lines: [line(`The folder ${folder}`), line(`The branch ${BRANCH}`)],
      });
      expect(yield* fs.readFileString(keptFile)).toBe("kept");
      expect(yield* git(fork, "rev-parse", BRANCH)).toBe(foreignSha);
    }),
  );

  it.effect("marks its branch without reflog settings, for good, and goes on with only that", () =>
    Effect.gen(function* () {
      const { run, fork, folder } = yield* makeDriftedFork;
      const { baseSha, upstreamSha } = run.pins;
      yield* git(fork, "config", "core.logAllRefUpdates", "false");

      expect(yield* readMergeNames(run)).toEqual({ folder: "none", branch: "none" });
      expect(yield* createMergeFolder(run)).toBeNull();
      yield* git(folder, "merge", "-q", "--no-ff", "-m", "merge", upstreamSha);
      yield* git(folder, "commit", "-q", "--amend", "-m", "amended");
      expect(yield* readMergeNames(run)).toEqual({ folder: "own", branch: "own" });
      const other = { ...run, runId: "another-run" };
      expect(yield* readMergeNames(other)).toEqual({ folder: "foreign", branch: "foreign" });

      // As left by a server that died between the branch and the folder. The mark is a saved format.
      yield* git(fork, "worktree", "remove", "--force", folder);
      yield* git(fork, "update-ref", "-d", `refs/heads/${BRANCH}`);
      const mark = ["--create-reflog", "-m", `upstream-merge run ${run.runId}`];
      yield* git(fork, "update-ref", ...mark, `refs/heads/${BRANCH}`, baseSha);
      expect(yield* readMergeNames(run)).toEqual({ folder: "none", branch: "own" });
      expect(yield* createMergeFolder(run)).toBeNull();
      expect(yield* readMergeNames(run)).toEqual({ folder: "own", branch: "own" });
      expect(yield* git(folder, "rev-parse", "HEAD")).toBe(baseSha);
    }),
  );

  it.effect("takes a branch without a reflog, and a clone in the folder's place, for foreign", () =>
    Effect.gen(function* () {
      const { run, fork, folder } = yield* makeDriftedFork;
      yield* createMergeFolder(run);
      yield* git(fork, "worktree", "remove", "--force", folder);
      yield* git(fork, "clone", "-q", "--no-checkout", "--branch", BRANCH, fork, folder);
      expect(yield* readMergeNames(run)).toEqual({ folder: "foreign", branch: "own" });

      yield* git(fork, "reflog", "delete", `${BRANCH}@{0}`);
      expect(yield* readMergeNames(run)).toEqual({ folder: "foreign", branch: "foreign" });
    }),
  );

  it.effect("fails when git cannot answer, instead of calling the names free", () =>
    Effect.gen(function* () {
      const { run, fork } = yield* makeDriftedFork;
      const unreadable = { ...run, forkCheckoutPath: `${fork}-gone` };
      const error = yield* Effect.flip(readMergeNames(unreadable));
      expect(error).toMatchObject({ _tag: "MergeFailure", code: "operation_failed" });
    }),
  );

  it.effect("removes the branch it made when the checkout fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { run, fork } = yield* makeDriftedFork;
      const infoDir = path.join(fork, ".git", "info");
      yield* fs.makeDirectory(infoDir, { recursive: true });
      yield* fs.writeFileString(path.join(infoDir, "attributes"), "base.txt filter=broken\n");
      yield* git(fork, "config", "filter.broken.smudge", "false");
      yield* git(fork, "config", "filter.broken.required", "true");

      const stop = yield* createMergeFolder(run);
      expect(stop).toMatchObject({ code: "folder", action: "rebuild" });
      expect(stop?.lines.join("\n")).toMatch(/^fatal: .*smudge filter broken failed/m);
      expect(yield* git(fork, "for-each-ref", "--format=%(refname)", "refs/heads/sync")).toBe("");
    }),
  );

  it.effect("offers a rebuild when another git command holds the release ref", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { run, fork } = yield* makeDriftedFork;
      yield* fs.writeFileString(path.join(fork, ".git", `${RELEASE_REF}.lock`), "");

      const stop = yield* createMergeFolder(run);
      expect(stop).toMatchObject({ step: "rules", code: "git", action: "rebuild" });
      expect(stop?.lines[0]).toMatch(/^fatal: /);
    }),
  );

  it.effect("offers no repair when the pinned release commit is gone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { run, folder } = yield* makeDriftedFork;
      const pins = { ...run.pins, upstreamSha: MISSING_SHA };

      const stop = yield* createMergeFolder({ ...run, pins });
      expect(stop).toMatchObject({ step: "rules", code: "git", action: "none" });
      expect(stop?.lines[0]).toMatch(/^fatal: /);
      expect(yield* fs.exists(folder)).toBe(false);
    }),
  );
});
