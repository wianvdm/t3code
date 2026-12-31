// oxlint-disable effecttsgo/node-builtin-import -- Node creates junctions and resolves Windows 8.3 names.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { GitCommandError, ProjectId } from "@t3tools/contracts";
import { MergeFailure, type Run, RunId } from "@t3tools/contracts/plusplus/upstreamMerge";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { ServerConfig } from "../facade.ts";
import { GitVcsDriver } from "../facade.server.ts";
import * as LegacyRuns from "./legacyRuns.ts";
import { make } from "./leftovers.ts";
import { notBuilt, RunStore } from "./modules.ts";

const TAG = "v1.2.3";
const AT = "2026-01-01T00:00:00.000Z";

const activeRun = (worktreePath: string): Run => ({
  version: 2,
  revision: 0,
  runId: RunId.make("current"),
  projectId: ProjectId.make("project-1"),
  tag: TAG,
  forkCheckoutPath: "/fork",
  worktreePath,
  branch: `sync/upstream-${TAG}`,
  pins: { baseSha: "a", upstreamSha: "b", mergeBaseSha: "c" },
  step: "rules",
  status: "running",
  startedAt: AT,
  stepStartedAt: AT,
  updatedAt: AT,
  items: [],
  checks: { state: "not-run", results: [] },
  facts: {
    "no-conflicts": { state: "unknown" },
    "checks-pass": { state: "unknown" },
    "merge-commit": { state: "unknown" },
    "branch-pushed": { state: "unknown" },
    "pr-open": { state: "unknown" },
    "ci-green": { state: "unknown" },
    "tag-in-main": { state: "unknown" },
  },
  activity: [],
});

const runStore = (
  byWorktree: RunStore["Service"]["byWorktree"] = () => Effect.succeed(null),
): RunStore["Service"] => ({
  get: () => notBuilt(),
  current: () => Effect.succeed(null),
  byWorktree,
  create: () => notBuilt(),
  change: () => notBuilt(),
  report: () => Effect.void,
  putBlob: () => Effect.die("unused"),
  getBlob: () => Effect.die("unused"),
  appendOutput: () => Effect.void,
  trackChild: () => Effect.void,
  changes: () => Stream.empty,
  showUndeleted: () => Effect.void,
});

const provide = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  byWorktree?: RunStore["Service"]["byWorktree"],
) => {
  const services = Layer.mergeAll(LegacyRuns.layer, GitVcsDriver.layer).pipe(
    Layer.provideMerge(
      ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-leftovers-state-" }),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return effect.pipe(
    Effect.provide(Layer.mergeAll(services, Layer.succeed(RunStore, runStore(byWorktree)))),
  );
};

const runTest = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  byWorktree?: RunStore["Service"]["byWorktree"],
) => provide(Effect.scoped(effect), byWorktree);

const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    return yield* driver.execute({
      operation: "Leftovers.test.git",
      cwd,
      args,
      timeoutMs: 20_000,
    });
  });

const makeRepository = (root: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const checkout = path.join(root, "repo");
    yield* fileSystem.makeDirectory(checkout, { recursive: true });
    yield* git(checkout, ["init", "-b", "main"]);
    yield* git(checkout, ["config", "user.name", "Leftovers Test"]);
    yield* git(checkout, ["config", "user.email", "leftovers@example.test"]);
    yield* git(checkout, ["commit", "--allow-empty", "-m", "initial"]);
    return checkout;
  });

const mergePath = (checkout: string, tag = TAG) => `${checkout}-upstream-sync-${tag}`;

it.live("reports registered, locked, unregistered, and missing registered worktrees", () =>
  runTest(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-leftovers-git-" });
      const checkout = yield* makeRepository(root);
      const merge = mergePath(checkout);
      yield* git(checkout, ["worktree", "add", "-b", `sync/upstream-${TAG}`, merge]);
      const leftovers = yield* make;

      expect(yield* leftovers.mergeFolder(merge)).toEqual({
        path: merge,
        checkout,
        tag: TAG,
        branch: `sync/upstream-${TAG}`,
        tagRef: `refs/upstream-sync/${TAG}`,
      });
      const folder = (yield* leftovers.mergeFolder(merge))!;
      expect(yield* leftovers.registration(folder)).toBe("registered");
      expect((yield* leftovers.inspect(merge)).registered).toBe(true);

      yield* git(checkout, ["worktree", "lock", "--reason", "leftovers test", merge]);
      expect(yield* leftovers.registration(folder)).toBe("locked");
      expect((yield* leftovers.inspect(merge)).registered).toBe(true);
      yield* git(checkout, ["worktree", "unlock", merge]);

      const metadata = path.join(checkout, ".git", "worktrees", path.basename(merge));
      const heldMetadata = path.join(checkout, ".git", "held-worktree");
      yield* fileSystem.rename(metadata, heldMetadata);
      expect(yield* leftovers.registration(folder)).toBe("none");
      expect(yield* leftovers.inspect(merge)).toMatchObject({
        exists: true,
        registered: false,
        ownedBy: "pattern",
      });
      yield* fileSystem.rename(heldMetadata, metadata);

      yield* fileSystem.rename(merge, `${merge}-held`);
      expect(yield* leftovers.registration(folder)).toBe("registered");
      expect(yield* leftovers.inspect(merge)).toMatchObject({
        exists: false,
        registered: true,
        ownedBy: "pattern",
        realFiles: { paths: [], count: 0 },
      });
    }),
  ),
);

it.live("uses current-run ownership before old runs or the naming pattern", () =>
  runTest(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-leftovers-run-" });
      const checkout = yield* makeRepository(root);
      const merge = mergePath(checkout);
      yield* fileSystem.makeDirectory(merge);
      const leftovers = yield* make;

      expect(yield* leftovers.inspect(merge)).toMatchObject({ ownedBy: "run" });
    }),
    (worktreePath) => Effect.succeed(activeRun(worktreePath)),
  ),
);

it.live("inspects a branch-only leftover as pattern, old-run, and current-run ownership", () =>
  runTest(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-leftovers-branch-" });
      const checkout = yield* makeRepository(root);
      const merge = mergePath(checkout);
      yield* git(checkout, ["branch", `sync/upstream-${TAG}`]);
      expect(yield* fileSystem.exists(merge)).toBe(false);
      const leftovers = yield* make;

      expect(yield* leftovers.inspect(merge)).toMatchObject({
        exists: false,
        registered: false,
        ownedBy: "pattern",
        realFiles: { paths: [], count: 0 },
      });

      const { stateDir } = yield* ServerConfig.ServerConfig;
      const oldDirectory = path.join(stateDir, "plusplus", "upstream-sync");
      yield* fileSystem.makeDirectory(oldDirectory, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(oldDirectory, "branch-only.json"),
        JSON.stringify({
          runId: "branch-only",
          tag: TAG,
          status: "halted",
          worktreePath: merge,
          branch: `sync/upstream-${TAG}`,
        }),
      );
      expect(yield* leftovers.inspect(merge)).toMatchObject({
        exists: false,
        registered: false,
        ownedBy: "old-run",
        realFiles: { paths: [], count: 0 },
      });

      const currentLeftovers = yield* make.pipe(
        Effect.provideService(
          RunStore,
          runStore(() => Effect.succeed(activeRun(merge))),
        ),
      );
      expect(yield* currentLeftovers.inspect(merge)).toMatchObject({
        exists: false,
        registered: false,
        ownedBy: "run",
        realFiles: { paths: [], count: 0 },
      });
    }),
  ),
);

it.live("distinguishes old runs, patterns, and foreign paths without changing old files", () =>
  runTest(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-leftovers-old-" });
      const checkout = yield* makeRepository(root);
      const oldMerge = mergePath(checkout, "v2.0.0");
      const patternMerge = mergePath(checkout, "v3.0.0");
      yield* fileSystem.makeDirectory(oldMerge);
      yield* fileSystem.makeDirectory(patternMerge);
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const oldDirectory = path.join(stateDir, "plusplus", "upstream-sync");
      yield* fileSystem.makeDirectory(oldDirectory, { recursive: true });
      const goodFile = path.join(oldDirectory, "good.json");
      const badFile = path.join(oldDirectory, "bad.json");
      yield* fileSystem.writeFileString(
        goodFile,
        JSON.stringify({
          runId: "old",
          tag: "v2.0.0",
          status: "halted",
          worktreePath: oldMerge,
          branch: "sync/upstream-v2.0.0",
        }),
      );
      yield* fileSystem.writeFileString(badFile, "{ not json");
      const badBefore = yield* fileSystem.readFile(badFile);
      const goodBefore = yield* fileSystem.readFile(goodFile);
      const leftovers = yield* make;

      expect(yield* leftovers.inspect(oldMerge)).toMatchObject({ ownedBy: "old-run" });
      expect(yield* leftovers.inspect(patternMerge)).toMatchObject({ ownedBy: "pattern" });
      const foreign = path.join(root, "foreign");
      yield* fileSystem.makeDirectory(foreign);
      yield* fileSystem.writeFileString(path.join(foreign, "do-not-read.txt"), "foreign");
      expect(yield* leftovers.inspect(foreign)).toMatchObject({
        exists: true,
        ownedBy: null,
        registered: false,
        realFiles: { paths: [], count: 0 },
      });
      const old = yield* LegacyRuns.LegacyRuns;
      expect((yield* old.read).unreadable.map((file) => file.path)).toContain(badFile);
      expect(yield* fileSystem.readFile(badFile)).toEqual(badBefore);
      expect(yield* fileSystem.readFile(goodFile)).toEqual(goodBefore);
    }),
  ),
);

it.live("preserves current-run failures and includes Git diagnostics in new failures", () => {
  const storeFailure = new MergeFailure({
    code: "operation_failed",
    message: "Unreadable current run.",
  });
  return runTest(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-leftovers-error-" });
      const checkout = yield* makeRepository(root);
      const merge = mergePath(checkout);
      yield* fileSystem.makeDirectory(merge);
      const leftovers = yield* make;

      const error = yield* leftovers.inspect(merge).pipe(Effect.flip);
      expect(error).toBe(storeFailure);

      const folder = (yield* leftovers.mergeFolder(merge))!;
      const notRepository = path.join(root, "not-repository");
      yield* fileSystem.makeDirectory(notRepository);
      const gitError = yield* leftovers
        .registration({ ...folder, checkout: notRepository })
        .pipe(Effect.flip);
      expect(gitError.code).toBe("operation_failed");
      expect(gitError.message).toContain(merge);
      expect(gitError.message).toContain("Git command exited with a non-zero status.");

      const driver = yield* GitVcsDriver.GitVcsDriver;
      const diagnosticLeftovers = yield* make.pipe(
        Effect.provideService(GitVcsDriver.GitVcsDriver, {
          ...driver,
          execute: () =>
            Effect.fail(
              new GitCommandError({
                operation: "Leftovers.test",
                command: "git",
                cwd: checkout,
                detail: "fatal: fixture diagnostic",
              }),
            ),
        }),
      );
      const diagnosticError = yield* diagnosticLeftovers.registration(folder).pipe(Effect.flip);
      expect(diagnosticError.message).toContain(merge);
      expect(diagnosticError.message).toContain("fatal: fixture diagnostic");
    }),
    () => Effect.fail(storeFailure),
  );
});

it.live("fails unexpected link reads and counts special directory entries", () =>
  runTest(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-leftovers-special-" });
      const checkout = yield* makeRepository(root);
      const unreadable = mergePath(checkout, "v5.0.0");
      yield* fileSystem.makeDirectory(unreadable);
      const denied = PlatformError.systemError({
        _tag: "PermissionDenied",
        module: "FileSystem",
        method: "readLink",
        pathOrDescriptor: unreadable,
        description: "link permission denied",
        cause: { code: "EACCES" },
      });
      const failingLinks = FileSystem.FileSystem.of({
        ...fileSystem,
        readLink: (target) =>
          target === unreadable ? Effect.fail(denied) : fileSystem.readLink(target),
      });
      const failingLeftovers = yield* make.pipe(
        Effect.provideService(FileSystem.FileSystem, failingLinks),
      );

      const error = yield* failingLeftovers.inspect(unreadable).pipe(Effect.flip);
      expect(error.code).toBe("operation_failed");
      expect(error.message).toContain(unreadable);
      expect(error.message).toContain("link permission denied");

      const special = mergePath(checkout, "v6.0.0");
      const socket = path.join(special, "socket");
      yield* fileSystem.makeDirectory(special);
      const specialEntries = FileSystem.FileSystem.of({
        ...fileSystem,
        readDirectoryEntries: (target) =>
          target === special
            ? Effect.succeed([{ name: "socket", type: "Socket" as const }])
            : fileSystem.readDirectoryEntries(target),
        readLink: (target) =>
          target === socket
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "Unknown",
                  module: "FileSystem",
                  method: "readLink",
                  pathOrDescriptor: socket,
                  cause: { code: path.sep === "\\" ? "UNKNOWN" : "EINVAL" },
                }),
              )
            : fileSystem.readLink(target),
      });
      const specialLeftovers = yield* make.pipe(
        Effect.provideService(FileSystem.FileSystem, specialEntries),
      );

      expect(yield* specialLeftovers.inspect(special)).toMatchObject({
        realFiles: { paths: ["socket"], count: 1 },
      });
    }),
  ),
);

it.live("refuses checkout, parent, prefix, linked-parent, and linked-root paths", () =>
  runTest(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-leftovers-path-" });
      const checkout = yield* makeRepository(root);
      const merge = mergePath(checkout);
      yield* fileSystem.makeDirectory(merge);
      yield* fileSystem.writeFileString(path.join(merge, "file.txt"), "owned");
      const prefix = `${merge}-notes`;
      const missingCheckout = `${checkout}2-upstream-sync-${TAG}`;
      yield* fileSystem.makeDirectory(prefix);
      yield* fileSystem.makeDirectory(missingCheckout);
      const alias = path.join(root, "alias");
      yield* Effect.promise(() => NodeFSP.symlink(root, alias, "junction"));
      const linkedTarget = path.join(root, "linked-target");
      yield* fileSystem.makeDirectory(linkedTarget);
      yield* fileSystem.writeFileString(path.join(linkedTarget, "sentinel.txt"), "untouched");
      const linkedMerge = mergePath(checkout, "v4.0.0");
      yield* Effect.promise(() => NodeFSP.symlink(linkedTarget, linkedMerge, "junction"));
      const leftovers = yield* make;

      for (const candidate of [
        checkout,
        root,
        prefix,
        missingCheckout,
        path.join(alias, path.basename(merge)),
        linkedMerge,
      ]) {
        expect(yield* leftovers.inspect(candidate)).toMatchObject({ ownedBy: null });
      }
      expect(yield* leftovers.inspect(linkedMerge)).toMatchObject({
        realFiles: { paths: [], count: 0 },
      });
      expect(yield* fileSystem.readFileString(path.join(linkedTarget, "sentinel.txt"))).toBe(
        "untouched",
      );
    }),
  ),
);

it.live("counts real files without following junctions and caps only the returned paths", () =>
  runTest(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-leftovers-files-" });
      const checkout = yield* makeRepository(root);
      const merge = mergePath(checkout);
      yield* git(checkout, ["worktree", "add", "-b", `sync/upstream-${TAG}`, merge]);
      const external = path.join(root, "external");
      yield* fileSystem.makeDirectory(external);
      yield* fileSystem.writeFileString(path.join(external, "sentinel.txt"), "untouched");
      yield* fileSystem.makeDirectory(path.join(merge, "empty", "nested"), { recursive: true });
      yield* fileSystem.makeDirectory(path.join(merge, "links"), { recursive: true });
      yield* Effect.promise(() =>
        NodeFSP.symlink(external, path.join(merge, "links", "external"), "junction"),
      );
      const names = Array.from({ length: 55 }, (_, index) => {
        const directory = index % 2 === 0 ? "even" : "odd";
        return `${directory}/file-${String(index).padStart(2, "0")}.txt`;
      });
      for (const name of names) {
        const target = path.join(merge, ...name.split("/"));
        yield* fileSystem.makeDirectory(path.dirname(target), { recursive: true });
        yield* fileSystem.writeFileString(target, name);
      }
      const leftovers = yield* make;

      const inspected = yield* leftovers.inspect(merge);
      const repeated = yield* leftovers.inspect(merge);
      const reversedFileSystem = FileSystem.FileSystem.of({
        ...fileSystem,
        readDirectoryEntries: (target) =>
          fileSystem
            .readDirectoryEntries(target)
            .pipe(Effect.map((entries) => entries.toReversed())),
      });
      const reversedLeftovers = yield* make.pipe(
        Effect.provideService(FileSystem.FileSystem, reversedFileSystem),
      );
      const reversed = yield* reversedLeftovers.inspect(merge);
      expect(inspected.realFiles.count).toBe(55);
      expect(inspected.realFiles.paths).toEqual(names.toSorted().slice(0, 50));
      expect(repeated.realFiles).toEqual(inspected.realFiles);
      expect(reversed.realFiles).toEqual(inspected.realFiles);
      expect(inspected.realFiles.paths).not.toContain(".git");
      expect(yield* fileSystem.readFileString(path.join(external, "sentinel.txt"))).toBe(
        "untouched",
      );
    }),
  ),
);

it.live.runIf(NodePath.sep === "\\")("accepts a checkout addressed through its 8.3 name", () =>
  runTest(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-leftovers-short-" });
      const checkout = yield* makeRepository(root);
      const output = NodeChildProcess.execFileSync(
        "cmd.exe",
        ["/d", "/c", `for %I in ("${checkout}") do @echo %~sI`],
        { encoding: "utf8" },
      );
      const short =
        [...output.matchAll(/[a-zA-Z]:[\\/][^"\r\n]*/gu)]
          .map((match) => match[0])
          .sort((left, right) => right.length - left.length)[0] ?? "";
      if (short === "" || short.toLowerCase() === checkout.toLowerCase()) {
        yield* Effect.logWarning(
          "Skipping the 8.3 assertion: this volume has no short fixture name",
        );
        return;
      }
      const merge = mergePath(checkout);
      yield* git(checkout, ["worktree", "add", "-b", `sync/upstream-${TAG}`, merge]);
      const leftovers = yield* make;
      const folder = (yield* leftovers.mergeFolder(merge))!;
      expect(yield* leftovers.ownsGitMetadata({ ...folder, checkout: short })).toBe(true);
    }),
  ),
);

it.live("accepts git metadata when git and realPath use different spellings", () =>
  runTest(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-leftovers-spelling-" });
      const checkout = yield* makeRepository(root);
      const merge = mergePath(checkout);
      yield* git(checkout, ["worktree", "add", "-b", `sync/upstream-${TAG}`, merge]);
      const alias = path.join(root, "checkout-alias");
      yield* Effect.promise(() => NodeFSP.symlink(checkout, alias, "junction"));
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const alternateGit = GitVcsDriver.GitVcsDriver.of({
        ...driver,
        execute: (input) =>
          input.args[0] === "rev-parse"
            ? Effect.succeed({
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdout: `${path.join(alias, ".git")}\n`,
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              })
            : driver.execute(input),
      });
      const leftovers = yield* make.pipe(
        Effect.provideService(GitVcsDriver.GitVcsDriver, alternateGit),
      );
      const folder = (yield* leftovers.mergeFolder(merge))!;
      expect(yield* fileSystem.realPath(alias)).not.toBe(alias);
      expect(yield* leftovers.ownsGitMetadata({ ...folder, checkout: alias })).toBe(true);
    }),
  ),
);

it.live("refuses independent clones and gitfiles owned by another repository", () =>
  runTest(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-leftovers-clone-" });
      const checkout = yield* makeRepository(root);
      const clone = mergePath(checkout);
      yield* git(root, ["clone", checkout, clone]);
      const foreignCheckout = path.join(root, "foreign-checkout");
      yield* fileSystem.makeDirectory(foreignCheckout);
      yield* git(foreignCheckout, ["init"]);
      const foreignMerge = mergePath(checkout, "v2.0.0");
      yield* fileSystem.makeDirectory(foreignMerge);
      yield* fileSystem.writeFileString(
        path.join(foreignMerge, ".git"),
        `gitdir: ${path.join(foreignCheckout, ".git")}\n`,
      );
      const leftovers = yield* make;

      expect(yield* leftovers.inspect(clone)).toMatchObject({
        ownedBy: null,
        registered: false,
      });
      expect((yield* leftovers.inspect(clone)).realFiles.count).toBeGreaterThan(0);
      expect(yield* leftovers.inspect(foreignMerge)).toMatchObject({
        ownedBy: null,
        registered: false,
      });
    }),
  ),
);
