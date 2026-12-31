// oxlint-disable effecttsgo/node-builtin-import -- Real Git repositories and exact file bytes are under test.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCryptoServices from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { GitCommandError, ProjectId, ThreadId } from "@t3tools/contracts";
import {
  type Item,
  MergeFailure,
  type Run,
  type Sha,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import type { ScriptEvent } from "@t3tools/contracts/plusplus/upstreamMergeScript";
import { activityText, isImportantActivity } from "@t3tools/plusplus/upstreamMergeActivity";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Struct from "effect/Struct";

import * as ServerConfig from "../../config.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { GitVcsDriver, ProcessRunner } from "../facade.server.ts";
import {
  applyResults,
  isManifest,
  isRebuildDue,
  lockItems,
  readFolder,
  refreshLockfile,
  restorePrepared,
  stagePaths,
  trimActivity,
} from "./applyDecisions.ts";
import { RunStore, Script, ScriptFailed } from "./modules.ts";

const AT = "2026-01-01T00:00:00.000Z";
const RUN_ID = "run-1";
const BRANCH = "sync/upstream-v1.2.3";
const fact = { state: "unknown" } as const;

type FileSpec =
  | string
  | Uint8Array
  | { readonly bytes: string | Uint8Array; readonly executable?: boolean };
type Files = Readonly<Record<string, FileSpec | null>>;

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

const gitMayFail = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

const writeFiles = (cwd: string, files: Files) => {
  for (const [path, spec] of Object.entries(files)) {
    const target = NodePath.join(cwd, path);
    if (spec === null) {
      NodeFS.rmSync(target, { force: true });
      continue;
    }
    const value = typeof spec === "object" && "bytes" in spec ? spec : { bytes: spec };
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.writeFileSync(target, value.bytes);
  }
  git(cwd, "add", "-A");
  for (const [path, spec] of Object.entries(files)) {
    if (spec !== null && typeof spec === "object" && "bytes" in spec && spec.executable) {
      git(cwd, "update-index", "--chmod=+x", "--", path);
    }
  }
};

const blobAt = (cwd: string, ref: string, path: string): Sha | null => {
  const result = gitMayFail(cwd, "rev-parse", "--verify", `${ref}:${path}`);
  return result.status === 0 ? result.stdout.trim() : null;
};

const itemAt = (
  cwd: string,
  path: string,
  oldName = path,
  overrides: Partial<Item> = {},
): Item => ({
  path,
  kind: "both-changed",
  area: "server",
  title: path,
  summary: path,
  inputs: {
    base: blobAt(cwd, "merge-base", oldName),
    ours: blobAt(cwd, "fork", oldName),
    theirs: blobAt(cwd, "upstream", path),
  },
  changes: [],
  revision: 0,
  ...overrides,
});

const makeRun = (fork: string, folder: string, items: ReadonlyArray<Item>): Run => ({
  version: 2,
  revision: 0,
  runId: RUN_ID,
  projectId: ProjectId.make("project-1"),
  tag: "v1.2.3",
  forkCheckoutPath: fork,
  worktreePath: folder,
  branch: BRANCH,
  pins: {
    baseSha: git(fork, "rev-parse", "fork"),
    upstreamSha: git(fork, "rev-parse", "upstream"),
    mergeBaseSha: git(fork, "rev-parse", "merge-base"),
  },
  step: "decide",
  status: "waiting",
  startedAt: AT,
  stepStartedAt: AT,
  updatedAt: AT,
  items: [...items],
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
});

const indexState = (cwd: string, path: string) => {
  const records = git(cwd, "ls-files", "-s", "-z", "--", path).split("\0").filter(Boolean);
  if (records.length === 0) return "absent";
  if (records.some((record) => record.slice(0, record.indexOf("\t")).split(" ")[2] !== "0")) {
    return "unmerged";
  }
  const [mode, sha] = records[0]!.split(" ");
  return `${mode} ${sha}`;
};

const worktreeHash = (cwd: string, path: string) =>
  NodeFS.existsSync(NodePath.join(cwd, path)) ? git(cwd, "hash-object", "--", path) : "absent";

const writeRecord = (folder: string, items: ReadonlyArray<Item>) => {
  const gitDir = git(folder, "rev-parse", "--absolute-git-dir");
  const paths = Object.fromEntries(
    items.map((item) => [
      item.path,
      {
        index: indexState(folder, item.path),
        halted: true,
        worktree: worktreeHash(folder, item.path),
      },
    ]),
  );
  NodeFS.writeFileSync(
    NodePath.join(gitDir, "upstream-sync.resolver.json"),
    `${JSON.stringify({ paths })}\n`,
  );
};

const makeFixture = (root: string, base: Files, ours: Files, upstream: Files) => {
  const fork = NodePath.join(root, "fork");
  const folder = NodePath.join(root, "merge folder");
  NodeFS.mkdirSync(fork, { recursive: true });
  git(fork, "init", "-q", "-b", "main", "--template=");
  git(fork, "config", "user.name", "Test");
  git(fork, "config", "user.email", "test@example.invalid");
  git(fork, "config", "core.autocrlf", "false");
  writeFiles(fork, base);
  git(fork, "commit", "-q", "-m", "base");
  git(fork, "branch", "merge-base");
  git(fork, "checkout", "-q", "-b", "upstream");
  writeFiles(fork, upstream);
  gitMayFail(fork, "commit", "-q", "-m", "upstream");
  git(fork, "checkout", "-q", "-b", "fork", "merge-base");
  writeFiles(fork, ours);
  gitMayFail(fork, "commit", "-q", "-m", "fork");
  git(fork, "worktree", "add", "-q", "-b", BRANCH, "--", folder, "fork");
  gitMayFail(folder, "merge", "--no-commit", "--no-ff", "upstream");
  return { fork, folder };
};

const gitLayer = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-apply-decisions-test-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCryptoServices.layer)),
);

const unexpectedScript = Layer.succeed(
  Script,
  Script.of({ run: () => Effect.die("this test expects no script run") }),
);

const liveLayer = Layer.mergeAll(
  ProcessRunner.layer.pipe(Layer.provideMerge(gitLayer)),
  unexpectedScript,
);

const live = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provide(liveLayer));

interface World {
  readonly run: Run;
  readonly fork: string;
  readonly folder: string;
  readonly store: RunStore["Service"];
  readonly driver: GitVcsDriver.GitVcsDriver["Service"];
  readonly saves: Ref.Ref<number>;
  readonly current: Ref.Ref<Run>;
  readonly failNextSave: Ref.Ref<boolean>;
  readonly blobs: Map<string, Uint8Array>;
}

const makeWorld = Effect.fnUntraced(function* (
  root: string,
  base: Files,
  ours: Files,
  upstream: Files,
  makeItems: (fork: string) => ReadonlyArray<Item>,
) {
  const { fork, folder } = makeFixture(root, base, ours, upstream);
  const run = makeRun(fork, folder, makeItems(fork));
  writeRecord(folder, run.items);
  const current = yield* Ref.make(run);
  const saves = yield* Ref.make(0);
  const failNextSave = yield* Ref.make(false);
  const blobs = new Map<string, Uint8Array>();
  const store = {
    get: () => Ref.get(current),
    change: (_runId: string, _allowed: unknown, f: (run: Run) => Run) =>
      Effect.gen(function* () {
        if (yield* Ref.getAndSet(failNextSave, false)) {
          return yield* new MergeFailure({ code: "save_failed", message: "injected save failure" });
        }
        const next = f(yield* Ref.get(current));
        yield* Ref.set(current, { ...next, revision: next.revision + 1 });
        yield* Ref.update(saves, (count) => count + 1);
        return { ...next, revision: next.revision + 1 };
      }),
    putBlob: (_runId: string, bytes: Uint8Array) =>
      Effect.sync(() => {
        const sha = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
        blobs.set(sha, bytes);
        return sha;
      }),
    getBlob: (_runId: string, sha: string) =>
      Effect.suspend(() => {
        const bytes = blobs.get(sha);
        return bytes === undefined
          ? Effect.fail(new MergeFailure({ code: "operation_failed", message: "missing blob" }))
          : Effect.succeed(bytes);
      }),
  } as unknown as RunStore["Service"];
  const driver = yield* GitVcsDriver.GitVcsDriver;
  return { run, fork, folder, store, driver, saves, current, failNextSave, blobs } satisfies World;
});

const failingDriver = (
  world: World,
  failAfter: string,
  events?: Array<unknown>,
): GitVcsDriver.GitVcsDriver["Service"] => ({
  ...world.driver,
  execute: (input) => {
    if (events !== undefined && input.args[0] === "update-index") {
      const stdin =
        typeof input.stdin === "string" ? input.stdin : new TextDecoder().decode(input.stdin);
      const paths = stdin.split("\0").flatMap((line) => {
        const tab = line.indexOf("\t");
        return tab < 0 ? [] : [line.slice(tab + 1)];
      });
      if (paths.length > 0) events.push(paths);
    }
    return world.driver.execute(input).pipe(
      Effect.tap(() =>
        input.args.includes(failAfter)
          ? Effect.fail(
              new GitCommandError({
                operation: "test",
                command: `git ${failAfter}`,
                cwd: input.cwd,
                detail: "injected interruption",
              }),
            )
          : Effect.void,
      ),
    );
  },
});

const provide = <A, E, R>(
  world: World,
  effect: Effect.Effect<A, E, R | RunStore | GitVcsDriver.GitVcsDriver>,
  driver = world.driver,
) =>
  effect.pipe(
    Effect.provideService(RunStore, world.store),
    Effect.provideService(GitVcsDriver.GitVcsDriver, driver),
  );

const decided = (
  item: Item,
  result: Sha | null,
  choice: NonNullable<Item["decision"]>["choice"] = "custom",
): Item => ({
  ...item,
  decision: { by: "you", choice, result, at: AT },
});

const gitSha = (bytes: Uint8Array) =>
  NodeCrypto.createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");

it("recognises manifests by file name in nested folders", () => {
  expect(isManifest("package.json")).toBe(true);
  expect(isManifest("packages/app/package.json")).toBe(true);
  expect(isManifest("packages/app/package.json5")).toBe(false);
  expect(isManifest("patches/pkg.patch")).toBe(true);
});

it.live("retries each interrupted write and locks exactly once without changing result bytes", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const bytes = Uint8Array.from([0xef, 0xbb, 0xbf, 0x41, 0x0d, 0x0a, 0xff, 0x00, 0x42]);
        for (const interrupted of [
          "ls-files",
          "hash-object",
          "update-index",
          "checkout-index",
          "save",
          "none",
        ]) {
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-apply-retry-" });
          const world = yield* makeWorld(
            root,
            { "a.txt": "base\n" },
            { "a.txt": "ours\n" },
            { "a.txt": "upstream\n" },
            (fork) => [itemAt(fork, "a.txt")],
          );
          const result = yield* world.store.putBlob(RUN_ID, bytes);
          const run = { ...world.run, items: [decided(world.run.items[0]!, result)] };
          yield* Ref.set(world.current, run);
          const local = { ...world, run };
          const driver =
            interrupted === "none" || interrupted === "save"
              ? world.driver
              : failingDriver(world, interrupted);
          if (interrupted === "save") yield* Ref.set(world.failNextSave, true);
          let retry: Run = run;
          if (interrupted === "none") {
            retry = yield* provide(local, lockItems(run, ["a.txt"]), driver);
          } else {
            yield* provide(local, lockItems(run, ["a.txt"]), driver).pipe(Effect.flip);
          }
          const locked = yield* provide(local, lockItems(retry, ["a.txt"]));
          const tree = git(world.folder, "write-tree");
          const beforeSaves = yield* Ref.get(world.saves);
          yield* provide(local, lockItems(locked, ["a.txt"]));
          expect(yield* Ref.get(world.saves)).toBe(beforeSaves);
          expect(git(world.folder, "write-tree")).toBe(tree);
          expect(NodeFS.readFileSync(NodePath.join(world.folder, "a.txt"))).toEqual(
            Buffer.from(bytes),
          );
          expect(git(world.folder, "ls-files", "-s", "--", "a.txt")).toContain(gitSha(bytes));
          expect(
            NodeChildProcess.execFileSync("git", [
              "-C",
              world.folder,
              "cat-file",
              "blob",
              gitSha(bytes),
            ]),
          ).toEqual(Buffer.from(bytes));
          const gitDir = git(world.folder, "rev-parse", "--absolute-git-dir");
          expect(
            NodeFS.readdirSync(gitDir).filter((name) =>
              name.startsWith(`upstream-merge-${RUN_ID}-`),
            ),
          ).toEqual([]);
        }
      }),
    ),
  ),
);

it.live("refuses index drift before changing the index or worktree", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-apply-drift-" });
        const world = yield* makeWorld(
          root,
          { "a.txt": "base\n" },
          { "a.txt": "ours\n" },
          { "a.txt": "upstream\n" },
          (fork) => [itemAt(fork, "a.txt")],
        );
        git(world.folder, "checkout", "--ours", "--", "a.txt");
        git(world.folder, "add", "--", "a.txt");
        const beforeIndex = git(world.folder, "ls-files", "-s", "-z");
        const beforeFile = NodeFS.readFileSync(NodePath.join(world.folder, "a.txt"));
        const result = yield* world.store.putBlob(RUN_ID, new TextEncoder().encode("result\n"));
        const failure = yield* provide(
          world,
          applyResults(world.run, [{ path: "a.txt", result }]),
        ).pipe(Effect.flip);
        expect(failure.code).toBe("operation_failed");
        expect(failure.message).toBe(
          "a.txt was changed in the merge folder by something else. Wait until AI is finished, then decide it again.",
        );
        expect(git(world.folder, "ls-files", "-s", "-z")).toBe(beforeIndex);
        expect(NodeFS.readFileSync(NodePath.join(world.folder, "a.txt"))).toEqual(beforeFile);
        expect(
          gitMayFail(world.folder, "cat-file", "-e", gitSha(new TextEncoder().encode("result\n")))
            .status,
        ).not.toBe(0);
      }),
    ),
  ),
);

it.live("applies removals, executable modes and literal non-ASCII paths", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-apply-paths-" });
        const base = {
          ".gitattributes": "*.cmd text eol=crlf\n",
          "exec.sh": "base\n",
          "gone.txt": "base\n",
          "space é.txt": "base\n",
          "script.cmd": "base\r\n",
        };
        const ours = {
          ".gitattributes": "*.cmd text eol=crlf\n",
          "exec.sh": { bytes: "ours\n", executable: true },
          "gone.txt": "ours\n",
          "space é.txt": "ours\n",
          "script.cmd": "ours\r\n",
        };
        const upstream = {
          ".gitattributes": "*.cmd text eol=crlf\n",
          "exec.sh": "upstream\n",
          "gone.txt": null,
          "space é.txt": "upstream\n",
          "script.cmd": "upstream\r\n",
        };
        const world = yield* makeWorld(root, base, ours, upstream, (fork) => [
          itemAt(fork, "exec.sh"),
          itemAt(fork, "gone.txt"),
          itemAt(fork, "space é.txt"),
          itemAt(fork, "script.cmd"),
        ]);
        const executable = yield* world.store.putBlob(
          RUN_ID,
          new TextEncoder().encode("exec result\n"),
        );
        const unicode = yield* world.store.putBlob(
          RUN_ID,
          new TextEncoder().encode("unicode result\n"),
        );
        const command = yield* world.store.putBlob(RUN_ID, new TextEncoder().encode("command\n"));
        yield* provide(
          world,
          applyResults(world.run, [
            { path: "exec.sh", result: executable, side: "ours" },
            { path: "gone.txt", result: null },
            { path: "space é.txt", result: unicode },
            { path: "script.cmd", result: command },
          ]),
        );
        expect(git(world.folder, "ls-files", "-s", "--", "exec.sh")).toMatch(/^100755 /);
        expect(NodeFS.existsSync(NodePath.join(world.folder, "gone.txt"))).toBe(false);
        expect(NodeFS.readFileSync(NodePath.join(world.folder, "space é.txt"), "utf8")).toBe(
          "unicode result\n",
        );
        expect(NodeFS.readFileSync(NodePath.join(world.folder, "script.cmd"), "utf8")).toBe(
          "command\r\n",
        );
        const decidedRun = {
          ...world.run,
          items: world.run.items.map((item) => {
            if (item.path === "exec.sh") return decided(item, executable, "ours");
            if (item.path === "gone.txt") return decided(item, null);
            if (item.path === "script.cmd") return decided(item, command);
            return decided(item, unicode);
          }),
        };
        let hashProcesses = 0;
        const driver = {
          ...world.driver,
          execute: (input: Parameters<World["driver"]["execute"]>[0]) => {
            if (input.args[0] === "hash-object") hashProcesses++;
            return world.driver.execute(input);
          },
        };
        const states = yield* provide(world, readFolder(decidedRun, decidedRun.items), driver);
        expect(states.get("gone.txt")?.index).toBe("result");
        expect(states.get("script.cmd")?.bytes).toEqual(Buffer.from("command\n"));
        expect(states.get("script.cmd")?.worktreeChanged).toBe(false);
        expect(hashProcesses).toBe(1);
      }),
    ),
  ),
);

it.live("restores conflict, clean, renamed and deleted entries with their original file text", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-restore-" });
        const base = {
          "conflict.txt": "base\n",
          "clean.txt": "a\nb\nc\n",
          "old.txt": "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n",
          "deleted.txt": "base\n",
        };
        const ours = {
          "conflict.txt": "ours\n",
          "clean.txt": "a\nours\nc\n",
          "old.txt": "one\ntwo\nthree\nfour\nfive\nsix\nseven\nours\n",
          "deleted.txt": "ours\n",
        };
        const upstream = {
          "conflict.txt": "upstream\n",
          "clean.txt": "a\nb\nupstream\n",
          "old.txt": null,
          "new name é.txt": "one\ntwo\nthree\nfour\nfive\nsix\nseven\nupstream\n",
          "deleted.txt": null,
        };
        const world = yield* makeWorld(root, base, ours, upstream, (fork) => [
          itemAt(fork, "conflict.txt"),
          itemAt(fork, "clean.txt"),
          itemAt(fork, "new name é.txt", "old.txt"),
          itemAt(fork, "deleted.txt"),
        ]);
        const paths = world.run.items.map((item) => item.path);
        const expected = new Map(
          paths.map((path) => [path, NodeFS.readFileSync(NodePath.join(world.folder, path))]),
        );
        for (const path of paths) {
          NodeFS.writeFileSync(NodePath.join(world.folder, path), "damage\n");
          gitMayFail(world.folder, "add", "-f", "--", path);
        }
        const commands: Array<ReadonlyArray<string>> = [];
        const driver = {
          ...world.driver,
          execute: (input: Parameters<World["driver"]["execute"]>[0]) => {
            commands.push(input.args);
            return world.driver.execute(input);
          },
        };
        const restored = yield* provide(world, restorePrepared(world.run, paths), driver);
        expect(restored).toEqual(new Set(paths));
        const after = new Map<string, Buffer>();
        for (const path of paths) {
          const original = expected.get(path)!.toString();
          const expectedText = original
            .replaceAll(/^<{7} .*$/gm, "<<<<<<< ours")
            .replaceAll(/^>{7} .*$/gm, ">>>>>>> theirs");
          const bytes = NodeFS.readFileSync(NodePath.join(world.folder, path));
          expect(bytes).toEqual(Buffer.from(expectedText));
          expect(indexState(world.folder, path)).toBe("unmerged");
          after.set(path, bytes);
        }
        expect(commands.filter((args) => args[0] === "ls-tree")).toHaveLength(3);
        expect(commands.filter((args) => args[0] === "hash-object")).toHaveLength(3);
        expect(yield* provide(world, restorePrepared(world.run, paths))).toEqual(new Set());
        for (const path of paths) {
          expect(NodeFS.readFileSync(NodePath.join(world.folder, path))).toEqual(after.get(path));
        }
      }),
    ),
  ),
);

const fakeScript = (
  run: <E, R>(
    onEvent: (event: ScriptEvent) => Effect.Effect<void, E, R>,
  ) => Effect.Effect<void, E | ScriptFailed, R>,
) =>
  Script.of({
    run: (_command, _args, options) => run(options.onEvent).pipe(Effect.as({})),
  });

it.live("locks manifests and sources before generated files and rebuilds the lockfile last", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lock-order-" });
        const files = {
          "package.json": "{}\n",
          "generated.txt": "old\n",
          "pnpm-lock.yaml": "old\n",
        };
        const world = yield* makeWorld(root, files, files, files, (fork) => [
          itemAt(fork, "package.json"),
          itemAt(fork, "generated.txt", "generated.txt", { kind: "generated" }),
          itemAt(fork, "pnpm-lock.yaml", "pnpm-lock.yaml", { kind: "generated" }),
          itemAt(fork, "package.json", "package.json", { path: "partial.txt" }),
          itemAt(fork, "package.json", "package.json", { path: "untouched.txt" }),
        ]);
        const manifestResult = yield* world.store.putBlob(
          RUN_ID,
          new TextEncoder().encode('{"new":true}\n'),
        );
        const generatedResult = yield* world.store.putBlob(
          RUN_ID,
          new TextEncoder().encode("generated\n"),
        );
        const items = world.run.items.map((item): Item => {
          if (item.path === "package.json") return decided(item, manifestResult);
          if (item.path === "generated.txt") return decided(item, generatedResult);
          if (item.path === "pnpm-lock.yaml")
            return { ...item, decision: { by: "you", choice: "rebuild", result: null, at: AT } };
          if (item.path === "partial.txt") {
            return {
              ...item,
              inputs: { base: null, ours: null, theirs: null },
              changes: [{ id: "1", label: "partial", line: 1, choice: "ours" }],
            };
          }
          return { ...item, inputs: { base: null, ours: null, theirs: null } };
        });
        const run = { ...world.run, items };
        yield* Ref.set(world.current, run);
        NodeFS.writeFileSync(NodePath.join(world.folder, "partial.txt"), "partial\n");
        const recordPath = NodePath.join(
          git(world.folder, "rev-parse", "--absolute-git-dir"),
          "upstream-sync.resolver.json",
        );
        const record = JSON.parse(NodeFS.readFileSync(recordPath, "utf8"));
        record.paths["partial.txt"] = { index: "absent", halted: true, worktree: "absent" };
        NodeFS.writeFileSync(recordPath, JSON.stringify(record));
        const local = { ...world, run };
        const events: Array<unknown> = [];
        const driver = failingDriver(world, "never", events);
        const script = fakeScript((onEvent) =>
          Effect.gen(function* () {
            events.push("script");
            NodeFS.writeFileSync(NodePath.join(world.folder, "pnpm-lock.yaml"), "new lock\n");
            git(world.folder, "add", "--", "pnpm-lock.yaml");
            NodeFS.writeFileSync(NodePath.join(world.folder, "pnpm-lock.yaml"), "tampered disk\n");
            yield* onEvent({ _tag: "done" });
          }),
        );
        expect(record.paths["package.json"].index).toBe(indexState(world.folder, "package.json"));
        const before = yield* provide(local, readFolder(run, [run.items[0]!]), driver);
        expect(before.get("package.json")?.index).toBe("prepared");
        const locked = yield* provide(local, lockItems(run, "all"), driver).pipe(
          Effect.provideService(Script, script),
        );
        expect(events).toEqual([["package.json"], ["generated.txt"], "script", ["pnpm-lock.yaml"]]);
        expect(locked.items.find((item) => item.path === "package.json")?.locked).toBe(true);
        expect(locked.items.find((item) => item.path === "generated.txt")?.locked).toBe(true);
        expect(locked.items.find((item) => item.path === "pnpm-lock.yaml")?.locked).toBe(true);
        expect(locked.items.find((item) => item.path === "pnpm-lock.yaml")?.decision?.result).toBe(
          NodeCrypto.createHash("sha256").update("new lock\n").digest("hex"),
        );
        expect(locked.items.find((item) => item.path === "partial.txt")?.changes[0]?.locked).toBe(
          true,
        );
        expect(Object.fromEntries(locked.items.map((item) => [item.path, item.revision]))).toEqual({
          "package.json": 1,
          "generated.txt": 1,
          "pnpm-lock.yaml": 1,
          "partial.txt": 1,
          "untouched.txt": 0,
        });
      }),
    ),
  ),
);

it.live("waits for an undecided manifest and leaves the lockfile unlocked when rebuild fails", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lock-failure-" });
        const files = { "package.json": "{}\n", "pnpm-lock.yaml": "old\n" };
        const world = yield* makeWorld(root, files, files, files, (fork) => [
          itemAt(fork, "package.json"),
          itemAt(fork, "pnpm-lock.yaml", "pnpm-lock.yaml", { kind: "generated" }),
        ]);
        const run = {
          ...world.run,
          items: world.run.items.map((item) =>
            item.path === "pnpm-lock.yaml"
              ? ({
                  ...item,
                  decision: { by: "you", choice: "rebuild", result: null, at: AT },
                } satisfies Item)
              : item,
          ),
        };
        const local = { ...world, run };
        let calls = 0;
        const failing = fakeScript(() => {
          calls++;
          return Effect.fail(
            new ScriptFailed({ code: "tool", lines: ["offline store is missing a package"] }),
          );
        });
        const waiting = yield* provide(local, lockItems(run, "all")).pipe(
          Effect.provideService(Script, failing),
        );
        expect(calls).toBe(0);
        expect(
          waiting.items.find((item) => item.path === "pnpm-lock.yaml")?.locked,
        ).toBeUndefined();
        const manifestResult = yield* world.store.putBlob(RUN_ID, new TextEncoder().encode("{}\n"));
        const ready = {
          ...waiting,
          items: waiting.items.map((item) =>
            item.path === "package.json" ? decided(item, manifestResult) : item,
          ),
        };
        yield* Ref.set(world.current, ready);
        const readyWorld = { ...local, run: ready };
        const failure = yield* provide(readyWorld, lockItems(ready, "all")).pipe(
          Effect.provideService(Script, failing),
          Effect.flip,
        );
        expect(failure.message).toContain("offline store");
        const saved = yield* world.store.get(RUN_ID);
        expect(saved.items.find((item) => item.path === "package.json")?.locked).toBe(true);
        expect(saved.items.find((item) => item.path === "pnpm-lock.yaml")?.locked).toBeUndefined();
        expect(calls).toBe(1);
        // One save for the manifest's lock; the failed rebuild changed nothing more.
        expect(yield* Ref.get(world.saves)).toBe(1);
      }),
    ),
  ),
);

it.live("accepts restored unmerged inputs when the resolver record names a staged lockfile", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-restored-stage-zero-" });
        const world = yield* makeWorld(
          root,
          { "pnpm-lock.yaml": "base\n" },
          { "pnpm-lock.yaml": "ours\n" },
          { "pnpm-lock.yaml": "upstream\n" },
          (fork) => [itemAt(fork, "pnpm-lock.yaml")],
        );
        git(world.folder, "checkout", "--ours", "--", "pnpm-lock.yaml");
        git(world.folder, "add", "--", "pnpm-lock.yaml");
        writeRecord(world.folder, world.run.items);
        yield* provide(world, restorePrepared(world.run, ["pnpm-lock.yaml"]));
        const result = yield* world.store.putBlob(RUN_ID, new TextEncoder().encode("resolved\n"));
        yield* provide(world, applyResults(world.run, [{ path: "pnpm-lock.yaml", result }]));
        expect(NodeFS.readFileSync(NodePath.join(world.folder, "pnpm-lock.yaml"), "utf8")).toBe(
          "resolved\n",
        );
      }),
    ),
  ),
);

it.live("waits for a decided but unlocked manifest before rebuilding", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-unlocked-manifest-" });
        const files = { "package.json": "{}\n", "pnpm-lock.yaml": "old\n" };
        const world = yield* makeWorld(root, files, files, files, (fork) => [
          itemAt(fork, "package.json"),
          itemAt(fork, "pnpm-lock.yaml", "pnpm-lock.yaml", { kind: "generated" }),
        ]);
        const manifestResult = yield* world.store.putBlob(RUN_ID, new TextEncoder().encode("{}\n"));
        const run = {
          ...world.run,
          items: [
            decided(world.run.items[0]!, manifestResult),
            {
              ...world.run.items[1]!,
              decision: { by: "you", choice: "rebuild", result: null, at: AT },
            },
          ],
        } satisfies Run;
        const local = { ...world, run };
        let calls = 0;
        const script = fakeScript(() => {
          calls++;
          return Effect.void;
        });
        const waited = yield* provide(local, lockItems(run, ["pnpm-lock.yaml"])).pipe(
          Effect.provideService(Script, script),
        );
        expect(calls).toBe(0);
        expect(waited.items[0]?.locked).toBeUndefined();
        expect(waited.items[1]?.locked).toBeUndefined();
      }),
    ),
  ),
);

it.live("accepts a changed choice after an interrupted index, checkout, or save", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        for (const interrupted of ["update-index", "checkout-index", "save"]) {
          const root = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-change-after-interruption-",
          });
          const world = yield* makeWorld(
            root,
            { "a.txt": "base\n" },
            { "a.txt": "ours\n" },
            { "a.txt": "upstream\n" },
            (fork) => [itemAt(fork, "a.txt")],
          );
          const first = yield* world.store.putBlob(RUN_ID, new TextEncoder().encode("ours\n"));
          const second = yield* world.store.putBlob(RUN_ID, new TextEncoder().encode("upstream\n"));
          const firstRun = { ...world.run, items: [decided(world.run.items[0]!, first, "ours")] };
          yield* Ref.set(world.current, firstRun);
          const local = { ...world, run: firstRun };
          const driver = interrupted === "save" ? world.driver : failingDriver(world, interrupted);
          if (interrupted === "save") yield* Ref.set(world.failNextSave, true);
          yield* provide(local, lockItems(firstRun, "all"), driver).pipe(Effect.flip);
          const changedRun = {
            ...world.run,
            items: [decided(world.run.items[0]!, second, "upstream")],
          };
          yield* Ref.set(world.current, changedRun);
          const locked = yield* provide(
            { ...world, run: changedRun },
            lockItems(changedRun, "all"),
          );
          expect(locked.items[0]?.locked).toBe(true);
          expect(locked.items[0]?.decision?.result).toBe(second);
          expect(NodeFS.readFileSync(NodePath.join(world.folder, "a.txt"), "utf8")).toBe(
            "upstream\n",
          );
        }
      }),
    ),
  ),
);

it.live("maps result blob write failures to MergeFailure", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-write-failure-" });
        const world = yield* makeWorld(
          root,
          { "a.txt": "base\n" },
          { "a.txt": "ours\n" },
          { "a.txt": "upstream\n" },
          (fork) => [itemAt(fork, "a.txt")],
        );
        const bytes = new TextEncoder().encode("result\n");
        const result = yield* world.store.putBlob(RUN_ID, bytes);
        const gitDir = git(world.folder, "rev-parse", "--absolute-git-dir");
        NodeFS.mkdirSync(NodePath.join(gitDir, `upstream-merge-${RUN_ID}-${gitSha(bytes)}.tmp`));
        const failure = yield* provide(
          world,
          applyResults(world.run, [{ path: "a.txt", result }]),
        ).pipe(Effect.flip);
        expect(failure).toBeInstanceOf(MergeFailure);
      }),
    ),
  ),
);

it.live("refreshes a rebuilt lockfile after a later manifest and unresolves it on failure", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        for (const scenario of ["refreshed", "user failure", "AI failure"]) {
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-refresh-lockfile-" });
          const files = { "package.json": "{}\n", "pnpm-lock.yaml": "old\n" };
          const world = yield* makeWorld(root, files, files, files, (fork) => [
            itemAt(fork, "package.json"),
            itemAt(fork, "pnpm-lock.yaml", "pnpm-lock.yaml", { kind: "generated" }),
          ]);
          const manifestResult = yield* world.store.putBlob(
            RUN_ID,
            new TextEncoder().encode("{}\n"),
          );
          const oldResult = yield* world.store.putBlob(RUN_ID, new TextEncoder().encode("old\n"));
          const manifest = {
            ...decided(world.run.items[0]!, manifestResult),
            locked: true,
            revision: 2,
            decision: {
              by: "you",
              choice: "custom",
              result: manifestResult,
              at: "2026-01-02T00:00:00.000Z",
            },
          } satisfies Item;
          const rebuildDecision = { choice: "rebuild", result: oldResult, at: AT } as const;
          const lockfile: Item =
            scenario === "AI failure"
              ? {
                  ...world.run.items[1]!,
                  assigned: "ai",
                  revision: 3,
                  decision: { ...rebuildDecision, by: "ai" },
                }
              : {
                  ...world.run.items[1]!,
                  locked: true,
                  revision: 3,
                  decision: { ...rebuildDecision, by: "you" },
                };
          const run = { ...world.run, items: [manifest, lockfile] };
          yield* Ref.set(world.current, run);
          const local = { ...world, run };
          let calls = 0;
          const script = fakeScript(() =>
            Effect.gen(function* () {
              calls++;
              if (scenario !== "refreshed")
                return yield* new ScriptFailed({ code: "tool", lines: ["refresh failed"] });
              NodeFS.writeFileSync(NodePath.join(world.folder, "pnpm-lock.yaml"), "refreshed\n");
              git(world.folder, "add", "--", "pnpm-lock.yaml");
            }),
          );
          const undecided = { ...world.run.items[0]!, path: "other/package.json" };
          const unsettled = { ...run, items: [...run.items, undecided] };
          const waited = yield* provide(local, refreshLockfile(unsettled)).pipe(
            Effect.provideService(Script, script),
          );
          expect(waited).toBe(unsettled);
          expect(calls).toBe(0);
          if (scenario !== "refreshed") {
            const failure = yield* provide(local, refreshLockfile(run)).pipe(
              Effect.provideService(Script, script),
              Effect.flip,
            );
            expect(failure.message).toBe("refresh failed");
            const entries = git(world.folder, "ls-files", "-s", "--", "pnpm-lock.yaml");
            expect(entries.split("\n").map((entry) => entry.split(/\s/)[2])).toEqual([
              "1",
              "2",
              "3",
            ]);
            const saved = yield* world.store.get(RUN_ID);
            expect(saved.items[0]).toEqual(manifest);
            expect(saved.items[1]?.locked).toBeUndefined();
            expect(saved.items[1]?.decision?.choice).toBe(
              scenario === "AI failure" ? undefined : "rebuild",
            );
            expect(saved.items[1]?.assigned).toBeUndefined();
            expect(saved.items[1]?.revision).toBe(4);
            continue;
          }
          const refreshed = yield* provide(local, refreshLockfile(run)).pipe(
            Effect.provideService(Script, script),
          );
          expect(refreshed.items[0]).toEqual(manifest);
          expect(refreshed.items[1]?.locked).toBe(true);
          expect(refreshed.items[1]?.revision).toBe(4);
          expect(refreshed.items[1]?.decision?.result).toBe(
            NodeCrypto.createHash("sha256").update("refreshed\n").digest("hex"),
          );
          expect(NodeFS.readFileSync(NodePath.join(world.folder, "pnpm-lock.yaml"), "utf8")).toBe(
            "refreshed\n",
          );
        }
      }),
    ),
  ),
);

/** The real driver, with a real index.lock that goes away after the first write that meets it. */
const lockedOnce = (world: World, command: string) => {
  const gitDir = git(world.folder, "rev-parse", "--absolute-git-dir");
  const lock = NodePath.join(gitDir, "index.lock");
  NodeFS.writeFileSync(lock, "");
  const attempts = { count: 0 };
  const driver: World["driver"] = {
    ...world.driver,
    execute: (input) => {
      if (!input.args.includes(command)) return world.driver.execute(input);
      attempts.count++;
      return world.driver
        .execute(input)
        .pipe(Effect.ensuring(Effect.sync(() => NodeFS.rmSync(lock, { force: true }))));
    },
  };
  return { driver, attempts };
};

it.live("retries a write that meets a real index.lock", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-index-lock-retry-" });
        const world = yield* makeWorld(
          root,
          { "a.txt": "base\n" },
          { "a.txt": "ours\n" },
          { "a.txt": "upstream\n" },
          (fork) => [itemAt(fork, "a.txt")],
        );
        const result = yield* world.store.putBlob(RUN_ID, new TextEncoder().encode("result\n"));
        const update = lockedOnce(world, "update-index");
        yield* provide(world, applyResults(world.run, [{ path: "a.txt", result }]), update.driver);
        expect(update.attempts.count).toBe(2);
        expect(NodeFS.readFileSync(NodePath.join(world.folder, "a.txt"), "utf8")).toBe("result\n");

        NodeFS.writeFileSync(NodePath.join(world.folder, "a.txt"), "edited\n");
        const add = lockedOnce(world, "add");
        yield* provide(world, stagePaths(world.run, ["a.txt"]), add.driver);
        expect(add.attempts.count).toBe(2);
        expect(git(world.folder, "show", ":a.txt")).toBe("edited");
      }),
    ),
  ),
);

it.live("puts back what a cut-off lock left when the user takes the choice back", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cases = ["update-index", "checkout-index", "save"].flatMap((cut) =>
          ["cleared", "left for AI"].map((takenBack) => ({ cut, takenBack })),
        );
        for (const { cut, takenBack } of cases) {
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cut-off-lock-" });
          const world = yield* makeWorld(
            root,
            { "a.txt": "base\n" },
            { "a.txt": "ours\n" },
            { "a.txt": "upstream\n" },
            (fork) => [itemAt(fork, "a.txt")],
          );
          const prepared = NodeFS.readFileSync(NodePath.join(world.folder, "a.txt"), "utf8");
          const result = yield* world.store.putBlob(RUN_ID, new TextEncoder().encode("mine\n"));
          const run = { ...world.run, items: [decided(world.run.items[0]!, result)] };
          yield* Ref.set(world.current, run);
          const driver = cut === "save" ? world.driver : failingDriver(world, cut);
          if (cut === "save") yield* Ref.set(world.failNextSave, true);
          yield* provide({ ...world, run }, lockItems(run, ["a.txt"]), driver).pipe(Effect.flip);
          expect(indexState(world.folder, "a.txt")).not.toBe("unmerged");

          const item = world.run.items[0]!;
          const undone = {
            ...world.run,
            items: [takenBack === "cleared" ? item : { ...item, assigned: "ai" as const }],
          };
          yield* Ref.set(world.current, undone);
          yield* provide({ ...world, run: undone }, lockItems(undone, "all"));
          expect(indexState(world.folder, "a.txt")).toBe("unmerged");
          expect(NodeFS.readFileSync(NodePath.join(world.folder, "a.txt"), "utf8")).toContain(
            "<<<<<<< ",
          );
          const states = yield* provide(world, readFolder(undone, undone.items));
          expect(states.get("a.txt")).toMatchObject({ index: "prepared", worktreeChanged: false });
          expect(prepared).toContain("<<<<<<< ");
        }
      }),
    ),
  ),
);

it.live("does not count a restored file as changed", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-restored-baseline-" });
        const world = yield* makeWorld(
          root,
          { "a.txt": "a\nb\nc\n" },
          { "a.txt": "ours\nb\nc\n" },
          { "a.txt": "a\nb\nupstream\n" },
          (fork) => [itemAt(fork, "a.txt")],
        );
        // What prepare recorded need not be what a restore writes back.
        NodeFS.writeFileSync(NodePath.join(world.folder, "a.txt"), "as the rules left it\n");
        writeRecord(world.folder, world.run.items);
        yield* provide(world, restorePrepared(world.run, ["a.txt"]));
        const restored = yield* provide(world, readFolder(world.run, world.run.items));
        expect(restored.get("a.txt")).toMatchObject({ index: "prepared", worktreeChanged: false });
        NodeFS.writeFileSync(NodePath.join(world.folder, "a.txt"), "edited by AI\n");
        const edited = yield* provide(world, readFolder(world.run, world.run.items));
        expect(edited.get("a.txt")?.worktreeChanged).toBe(true);
      }),
    ),
  ),
);

it.live("locks a CRLF result under text=auto without it looking changed", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-crlf-auto-" });
        const attributes = { ".gitattributes": "* text=auto\n" };
        const world = yield* makeWorld(
          root,
          { ...attributes, "a.txt": "base\n" },
          { ...attributes, "a.txt": "ours\n" },
          { ...attributes, "a.txt": "upstream\n" },
          (fork) => [itemAt(fork, "a.txt")],
        );
        const bytes = new TextEncoder().encode("one\r\ntwo\r\n");
        const result = yield* world.store.putBlob(RUN_ID, bytes);
        const run = { ...world.run, items: [decided(world.run.items[0]!, result)] };
        yield* Ref.set(world.current, run);
        const locked = yield* provide({ ...world, run }, lockItems(run, ["a.txt"]));
        const states = yield* provide(world, readFolder(locked, locked.items));
        expect(states.get("a.txt")).toMatchObject({ index: "result", worktreeChanged: false });
        expect(states.get("a.txt")?.bytes).toEqual(Buffer.from(bytes));
        expect(locked.activity).toEqual([]);
        // Decided on the page during a turn of AI, over a file that somebody has begun to edit.
        NodeFS.writeFileSync(NodePath.join(world.folder, "a.txt"), "half done\r\n");
        const working = { ...run, ai: { ...aiWork, state: "working" as const } };
        const over = yield* provide({ ...world, run }, lockItems(working, ["a.txt"]));
        expect(over.activity.map(({ text }) => text)).toEqual([
          activityText.editReplaced(
            `a.txt (git show ${gitSha(Buffer.from("half done\r\n")).slice(0, 12)})`,
            world.fork,
          ),
        ]);
      }),
    ),
  ),
);

it.live("rebuilds after a script that wrote the lockfile and then failed", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-rebuild-retry-" });
        const world = yield* makeWorld(
          root,
          { "pnpm-lock.yaml": "base\n" },
          { "pnpm-lock.yaml": "ours\n" },
          { "pnpm-lock.yaml": "upstream\n" },
          (fork) => [itemAt(fork, "pnpm-lock.yaml", "pnpm-lock.yaml", { kind: "generated" })],
        );
        const run = {
          ...world.run,
          items: [
            {
              ...world.run.items[0]!,
              decision: { by: "you", choice: "rebuild", result: null, at: AT },
            },
          ],
        } satisfies Run;
        yield* Ref.set(world.current, run);
        const local = { ...world, run };
        const lockfile = NodePath.join(world.folder, "pnpm-lock.yaml");
        let calls = 0;
        const script = fakeScript(() =>
          Effect.gen(function* () {
            calls++;
            NodeFS.writeFileSync(lockfile, "upstream\n");
            if (calls === 1) {
              return yield* new ScriptFailed({ code: "tool", lines: ["install failed"] });
            }
            NodeFS.writeFileSync(lockfile, "rebuilt\n");
            git(world.folder, "add", "--", "pnpm-lock.yaml");
          }),
        );
        const attempt = provide(local, lockItems(run, "all")).pipe(
          Effect.provideService(Script, script),
        );
        expect((yield* attempt.pipe(Effect.flip)).message).toBe("install failed");
        expect((yield* attempt).items[0]?.locked).toBe(true);
        expect(NodeFS.readFileSync(lockfile, "utf8")).toBe("rebuilt\n");
      }),
    ),
  ),
);

it.live("finishes a restore that was cut off, but leaves a later edit alone", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        for (const scenario of ["cut off", "CRLF under text=auto", "edited by AI"]) {
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cut-off-restore-" });
          const attributes: Files =
            scenario === "CRLF under text=auto" ? { ".gitattributes": "* text=auto\n" } : {};
          const world = yield* makeWorld(
            root,
            { ...attributes, "a.txt": "base\n" },
            { ...attributes, "a.txt": "ours\n" },
            { ...attributes, "a.txt": "upstream\n" },
            (fork) => [itemAt(fork, "a.txt")],
          );
          const file = NodePath.join(world.folder, "a.txt");
          const result = yield* world.store.putBlob(RUN_ID, new TextEncoder().encode("mine\r\n"));
          const run = { ...world.run, items: [decided(world.run.items[0]!, result)] };
          yield* Ref.set(world.current, run);
          yield* provide({ ...world, run }, lockItems(run, ["a.txt"]));
          yield* provide(
            world,
            restorePrepared(run, ["a.txt"]),
            failingDriver(world, "update-index"),
          ).pipe(Effect.flip);
          expect(indexState(world.folder, "a.txt")).toBe("unmerged");
          if (scenario === "edited by AI") NodeFS.writeFileSync(file, "AI's work\n");

          yield* Ref.set(world.current, world.run);
          yield* provide(world, lockItems(world.run, "all"));
          const states = yield* provide(world, readFolder(world.run, world.run.items));
          expect(states.get("a.txt")).toMatchObject({
            index: "prepared",
            worktreeChanged: scenario === "edited by AI",
          });
          expect(NodeFS.readFileSync(file, "utf8")).toContain(
            scenario === "edited by AI" ? "AI's work" : "<<<<<<< ",
          );
        }
      }),
    ),
  ),
);

it.live("leaves an unstaged edit on top of a cut-off lock alone", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-edited-leftover-" });
        const world = yield* makeWorld(
          root,
          { "a.txt": "base\n" },
          { "a.txt": "ours\n" },
          { "a.txt": "upstream\n" },
          (fork) => [itemAt(fork, "a.txt")],
        );
        const file = NodePath.join(world.folder, "a.txt");
        const result = yield* world.store.putBlob(RUN_ID, new TextEncoder().encode("mine\n"));
        const run = { ...world.run, items: [decided(world.run.items[0]!, result)] };
        yield* Ref.set(world.current, run);
        yield* provide(
          { ...world, run },
          lockItems(run, ["a.txt"]),
          failingDriver(world, "update-index"),
        ).pipe(Effect.flip);
        const staged = indexState(world.folder, "a.txt");
        NodeFS.writeFileSync(file, "AI's work\n");

        yield* Ref.set(world.current, world.run);
        yield* provide(world, lockItems(world.run, "all"));
        expect(NodeFS.readFileSync(file, "utf8")).toBe("AI's work\n");
        expect(indexState(world.folder, "a.txt")).toBe(staged);
      }),
    ),
  ),
);

/** A git command that never runs, as after a kill right before it. */
const refusingDriver = (world: World, command: string): World["driver"] => ({
  ...world.driver,
  execute: (input) =>
    input.args.includes(command)
      ? Effect.fail(
          new GitCommandError({
            operation: "test",
            command: `git ${command}`,
            cwd: input.cwd,
            detail: "injected kill",
          }),
        )
      : world.driver.execute(input),
});

const aiWork = {
  threadId: ThreadId.make("thread-1"),
  purpose: "items",
  state: "waiting",
  requests: [],
} satisfies Run["ai"];

const put = (world: World, text: string) =>
  world.store.putBlob(RUN_ID, new TextEncoder().encode(text));

const read = (world: World, path: string) =>
  NodeFS.readFileSync(NodePath.join(world.folder, path), "utf8");

const conflictedWorld = Effect.fnUntraced(function* (prefix: string) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix });
  return yield* makeWorld(
    root,
    { "a.txt": "base\n" },
    { "a.txt": "ours\n" },
    { "a.txt": "upstream\n" },
    (fork) => [itemAt(fork, "a.txt")],
  );
});

it("trims history first, then lines for one step, then lines that always matter", () => {
  const line = (text: string) => ({ at: AT, by: "app", text }) as const;
  const history = Array.from({ length: 50 }, (_, index) => line(`old ${index}`));
  const step = activityText.lockfileNotRefreshed("offline");
  const moved = activityText.tagMoved("v9.9.0", "sha");
  const trimmed = trimActivity([line(moved), line(step), ...history]);
  expect(trimmed).toEqual([line(moved), line(step), ...history.slice(2)]);

  const branches = Array.from({ length: 49 }, () =>
    line(activityText.folderSaved("keep-08bd351", "/work/app")),
  );
  expect(trimActivity([line(moved), ...branches, line(step), line("new")])).toEqual([
    line(moved),
    ...branches,
  ]);
});

it.live("locks the user's choice over a result AI staged, once AI is not working", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const world = yield* conflictedWorld("t3-lock-over-ai-");
        NodeFS.writeFileSync(NodePath.join(world.folder, "a.txt"), "AI\n");
        git(world.folder, "add", "--", "a.txt");
        const items = [decided(world.run.items[0]!, yield* put(world, "mine\n"))];
        const working: Run = { ...world.run, ai: { ...aiWork, state: "working" }, items };
        yield* Ref.set(world.current, working);
        const refused = yield* provide(world, lockItems(working, "all")).pipe(Effect.flip);
        expect(refused.message).toContain("a.txt was changed in the merge folder");
        expect(read(world, "a.txt")).toBe("AI\n");

        const waiting: Run = { ...working, ai: aiWork };
        yield* Ref.set(world.current, waiting);
        const locked = yield* provide(world, lockItems(waiting, "all"));
        expect(locked.items[0]?.locked).toBe(true);
        expect(read(world, "a.txt")).toBe("mine\n");
        expect(git(world.folder, "show", ":a.txt")).toBe("mine");
        expect(locked.activity.map((entry) => entry.text).join()).toContain("a.txt");
      }),
    ),
  ),
);

/** Texts that are lost with the file unless the lock keeps them; `null` deletes the file. */
const HAND_EDITS: Readonly<Record<string, { readonly text: string | null; readonly how: string }>> =
  {
    "big.txt": { text: "a long line of text\n".repeat(40_000), how: "unstaged" },
    "binary.bin": { text: "\u0000\u0001by hand", how: "unstaged" },
    "crlf.txt": { text: "by hand\r\n", how: "staged" },
    "deleted.txt": { text: null, how: "unstaged" },
    "equal.txt": { text: "decided\n", how: "unstaged" },
    "staged.txt": { text: "staged\n", how: "staged" },
    "twice.txt": { text: "newer\n", how: "staged, then edited" },
    "unstaged.txt": { text: "unstaged\n", how: "unstaged" },
    "untouched.txt": { text: null, how: "not at all" },
  };

const editByHand = (folder: string) => {
  for (const [path, { text, how }] of Object.entries(HAND_EDITS)) {
    if (how === "not at all") continue;
    const target = NodePath.join(folder, path);
    if (text === null) NodeFS.rmSync(target);
    else NodeFS.writeFileSync(target, how === "staged, then edited" ? "older\n" : text);
    if (how !== "unstaged") git(folder, "add", "--", path);
    if (how === "staged, then edited") NodeFS.writeFileSync(target, text!);
  }
};

it.live("keeps and names every edit that a lock writes over, and nothing else", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const paths = Object.keys(HAND_EDITS);
        const filesOf = (text: string) => Object.fromEntries(paths.map((path) => [path, text]));
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lock-over-edits-" });
        const world = yield* makeWorld(
          root,
          filesOf("base\n"),
          filesOf("ours\n"),
          filesOf("upstream\n"),
          (fork) => paths.map((path) => itemAt(fork, path)),
        );
        const result = yield* put(world, "decided\n");
        const run = { ...world.run, items: world.run.items.map((item) => decided(item, result)) };
        yield* Ref.set(world.current, run);
        editByHand(world.folder);

        const locked = yield* provide(world, lockItems(run, "all"));
        expect(locked.items.every((item) => item.locked)).toBe(true);
        for (const path of paths) expect(read(world, path), path).toBe("decided\n");
        const lines = locked.activity.filter(({ text }) => isImportantActivity(text) !== null);
        const named = lines.flatMap(({ text }) => [
          ...text.matchAll(/([a-z]+\.(?:txt|bin)) \(([^)]+)\)/gu),
        ]);
        const shown = named.map(([, path, command]) => {
          if (!command!.startsWith("git show ")) return `${path}: ${command}`;
          const id = command!.slice("git show ".length);
          const kept = NodeChildProcess.execFileSync("git", ["-C", world.fork, "show", id]);
          return `${path}: ${kept.toString("utf8")}`;
        });
        expect(shown.toSorted()).toEqual([
          `big.txt: ${HAND_EDITS["big.txt"]!.text}`,
          "binary.bin: \u0000\u0001by hand",
          "crlf.txt: by hand\r\n",
          "deleted.txt: there was no file",
          "staged.txt: staged\n",
          "twice.txt: newer\n",
          "twice.txt: older\n",
          "unstaged.txt: unstaged\n",
        ]);

        const again = { ...locked, items: run.items };
        yield* Ref.set(world.current, again);
        const relocked = yield* provide(world, lockItems(again, "all"));
        expect(relocked.activity).toEqual(locked.activity);
      }),
    ),
  ),
);

it.live("stops before a lock writes over a file that git cannot keep", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const world = yield* conflictedWorld("t3-lock-unreadable-");
        const target = NodePath.join(world.folder, "a.txt");
        NodeFS.rmSync(target);
        NodeFS.mkdirSync(target);
        const run = {
          ...world.run,
          items: [decided(world.run.items[0]!, yield* put(world, "mine\n"))],
        };
        yield* Ref.set(world.current, run);
        const refused = yield* provide(world, lockItems(run, "all")).pipe(Effect.flip);
        // The rest is git's own reason, which differs between systems.
        expect(refused.message).toMatch(
          /^Git could not read or update the merge folder\. .*a\.txt/u,
        );
        expect(NodeFS.statSync(target).isDirectory()).toBe(true);
        expect(indexState(world.folder, "a.txt")).toBe("unmerged");
        expect(yield* Ref.get(world.current)).toEqual(run);
      }),
    ),
  ),
);

it.live("locks a changed choice after the index update itself never ran", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        for (const next of ["second\n", "third\n"]) {
          const world = yield* conflictedWorld("t3-journal-before-index-");
          const apply = (result: Sha) => applyResults(world.run, [{ path: "a.txt", result }]);
          yield* provide(world, apply(yield* put(world, "first\n")));
          yield* provide(
            world,
            apply(yield* put(world, "second\n")),
            refusingDriver(world, "update-index"),
          ).pipe(Effect.flip);
          yield* provide(world, apply(yield* put(world, next)));
          expect(read(world, "a.txt")).toBe(next);
        }
        const world = yield* conflictedWorld("t3-journal-taken-back-");
        const apply = (result: Sha) => applyResults(world.run, [{ path: "a.txt", result }]);
        yield* provide(world, apply(yield* put(world, "first\n")));
        yield* provide(
          world,
          apply(yield* put(world, "second\n")),
          refusingDriver(world, "update-index"),
        ).pipe(Effect.flip);
        yield* provide(world, lockItems(world.run, "all"));
        expect(indexState(world.folder, "a.txt")).toBe("unmerged");
      }),
    ),
  ),
);

it.live("writes back a saved result that was cut off before the file, never over an edit", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        for (const scenario of ["locked", "AI's", "removed", "edited"]) {
          const world = yield* conflictedWorld("t3-write-back-");
          const first = yield* put(world, "first\n");
          yield* provide(world, applyResults(world.run, [{ path: "a.txt", result: first }]));
          if (scenario === "edited") {
            NodeFS.writeFileSync(NodePath.join(world.folder, "a.txt"), "fix\n");
          }
          const saved = scenario === "removed" ? null : yield* put(world, "second\n");
          const item = decided(world.run.items[0]!, saved);
          const items: Array<Item> =
            scenario === "AI's"
              ? [{ ...item, decision: { ...item.decision!, by: "ai" } }]
              : [{ ...item, locked: true }];
          const run = { ...world.run, items };
          yield* Ref.set(world.current, run);
          yield* provide(world, lockItems(run, "all"));
          if (scenario === "removed") {
            expect(indexState(world.folder, "a.txt")).toBe("absent");
            expect(NodeFS.existsSync(NodePath.join(world.folder, "a.txt"))).toBe(false);
            continue;
          }
          const expected = scenario === "edited" ? "fix" : "second";
          expect(read(world, "a.txt")).toBe(`${expected}\n`);
          expect(git(world.folder, "show", ":a.txt")).toBe(
            scenario === "edited" ? "first" : "second",
          );
        }
      }),
    ),
  ),
);

it.live("keeps a rebuilt lockfile due when a manifest change is cut off before the rebuild", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cases = ["lock", "write back"].flatMap((change) =>
          (["you", "ai"] as const).map((by) => ({ change, by })),
        );
        for (const { change, by } of cases) {
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-due-lockfile-" });
          const files = { "package.json": "{}\n", "pnpm-lock.yaml": "old\n" };
          const world = yield* makeWorld(root, files, files, files, (fork) => [
            itemAt(fork, "package.json"),
            itemAt(fork, "pnpm-lock.yaml", "pnpm-lock.yaml", { kind: "generated" }),
          ]);
          const before = yield* put(world, "{}\n");
          const after = yield* put(world, '{"name":"new"}\n');
          const old = yield* put(world, "old\n");
          yield* provide(
            world,
            applyResults(world.run, [{ path: "package.json", result: before }]),
          );
          const manifest = decided(world.run.items[0]!, after);
          const lockfile: Item = {
            ...world.run.items[1]!,
            ...(by === "you" ? { locked: true as const } : {}),
            decision: { by, choice: "rebuild", result: old, at: AT },
          };
          const run: Run = {
            ...world.run,
            items: [change === "lock" ? manifest : { ...manifest, locked: true }, lockfile],
          };
          yield* Ref.set(world.current, run);
          const killed = fakeScript(() => Effect.die("injected kill"));
          yield* provide(world, lockItems(run, "all")).pipe(
            Effect.provideService(Script, killed),
            Effect.exit,
          );
          const cut = yield* world.store.get(RUN_ID);
          expect(read(world, "package.json")).toBe('{"name":"new"}\n');
          expect(cut.items[0]?.locked).toBe(true);
          expect(cut.items[1]?.locked).toBeUndefined();
          expect(isRebuildDue(cut.items[1]!)).toBe(true);
          expect(read(world, "pnpm-lock.yaml")).toBe("old\n");

          const rebuild = fakeScript(() =>
            Effect.sync(() => {
              NodeFS.writeFileSync(NodePath.join(world.folder, "pnpm-lock.yaml"), "new\n");
              git(world.folder, "add", "--", "pnpm-lock.yaml");
            }),
          );
          const done = yield* provide(world, lockItems(cut, "all")).pipe(
            Effect.provideService(Script, rebuild),
          );
          expect(isRebuildDue(done.items[1]!)).toBe(false);
          expect(done.items[1]?.locked).toBe(by === "you" ? true : undefined);
          expect(done.items[1]?.decision?.by).toBe(by);
          expect(read(world, "pnpm-lock.yaml")).toBe("new\n");
        }
      }),
    ),
  ),
);

/** A merge committed by the run, whose lock still has "first" down as what it wrote to `a.txt`. */
const makeCommitted = Effect.fnUntraced(function* (root: string) {
  const world = yield* makeWorld(
    root,
    { "a.txt": "base\n" },
    { "a.txt": "ours\n" },
    { "a.txt": "upstream\n" },
    (fork) => [itemAt(fork, "a.txt")],
  );
  const result = (text: string) => world.store.putBlob(RUN_ID, new TextEncoder().encode(text));
  const first = decided(world.run.items[0]!, yield* result("first\n"));
  const run = { ...world.run, items: [first] };
  yield* Ref.set(world.current, run);
  const locked = yield* provide(world, lockItems(run, ["a.txt"]));
  const commitAll = (...args: ReadonlyArray<string>) => {
    git(world.folder, "add", "-A");
    git(world.folder, "commit", "-q", "--no-edit", ...args);
    return git(world.folder, "rev-parse", "HEAD");
  };
  const write = (text: string) => NodeFS.writeFileSync(NodePath.join(world.folder, "a.txt"), text);
  const read = () => NodeFS.readFileSync(NodePath.join(world.folder, "a.txt"), "utf8");
  /** The run as it holds the commit `sha` and `text` as the decided result of `a.txt`. */
  const holding = Effect.fnUntraced(function* (sha: string, text: string) {
    const item = locked.items[0]!;
    const decision = { ...item.decision!, result: yield* result(text) };
    const { baseSha, upstreamSha } = locked.pins;
    const tree = git(world.folder, "rev-parse", `${sha}^{tree}`);
    const next: Run = {
      ...locked,
      step: "checks",
      commit: { sha, parents: [baseSha, upstreamSha], tree },
      items: [{ ...item, decision }],
    };
    yield* Ref.set(world.current, next);
    return next;
  });
  return { world, commitAll, write, read, holding };
});

it.live("writes nothing over a commit the user made in the merge folder", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-user-commit-" });
        const { world, commitAll, write, read, holding } = yield* makeCommitted(root);
        // A saved CI fix that the app amended in, and that the user then took back by hand.
        write("fixed\n");
        const recorded = commitAll();
        write("first\n");
        const own = commitAll("--amend");
        const run = yield* holding(recorded, "fixed\n");
        const unlocked = { ...run, items: [Struct.omit(run.items[0]!, ["locked"])] };

        // A commit that was never saved: the merge starts at the base.
        const unrecorded = Struct.omit(run, ["commit"]);

        for (const held of [run, unlocked, unrecorded]) {
          const saves = yield* Ref.get(world.saves);
          const after = yield* provide(world, lockItems(held, "all"));
          expect(git(world.folder, "status", "--porcelain")).toBe("");
          expect(read()).toBe("first\n");
          expect(git(world.folder, "rev-parse", "HEAD")).toBe(own);
          expect(after).toBe(held);
          expect(yield* Ref.get(world.saves)).toBe(saves);
        }
      }),
    ),
  ),
);

it.live("locks a pending merge without any commit, also after main moved", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pending-merge-" });
        const world = yield* makeWorld(
          root,
          { "a.txt": "base\n" },
          { "a.txt": "ours\n" },
          { "a.txt": "upstream\n" },
          (fork) => [itemAt(fork, "a.txt")],
        );
        git(world.fork, "commit", "-q", "--allow-empty", "-m", "main moved");
        const result = yield* world.store.putBlob(RUN_ID, new TextEncoder().encode("first\n"));
        const run = { ...world.run, items: [decided(world.run.items[0]!, result)] };
        yield* Ref.set(world.current, run);

        const locked = yield* provide(world, lockItems(run, ["a.txt"]));

        expect(locked.items[0]?.locked).toBe(true);
        expect(git(world.folder, "show", ":a.txt")).toBe("first");
      }),
    ),
  ),
);

it.live("finishes a cut-off write while HEAD is the recorded commit", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-recorded-commit-" });
        const { world, commitAll, read, holding } = yield* makeCommitted(root);
        // Saved in the run and not written to the folder.
        const run = yield* holding(commitAll(), "later\n");

        yield* provide(world, lockItems(run, "all"));

        expect(read()).toBe("later\n");
        expect(git(world.folder, "show", ":a.txt")).toBe("later");
      }),
    ),
  ),
);
