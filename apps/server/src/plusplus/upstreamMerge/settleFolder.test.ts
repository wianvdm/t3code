// oxlint-disable effecttsgo/node-builtin-import -- Real Git repositories and exact file bytes are under test.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCryptoServices from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { GitCommandError, ProjectId } from "@t3tools/contracts";
import {
  type Item,
  MergeFailure,
  type Run,
  type Sha,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import type { ScriptEvent } from "@t3tools/contracts/plusplus/upstreamMergeScript";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Struct from "effect/Struct";
import type * as Scope from "effect/Scope";

import * as ServerConfig from "../../config.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { GitVcsDriver, ProcessRunner } from "../facade.server.ts";
import { lockItems, readFolder } from "./applyDecisions.ts";
import { RunStore, Script, ScriptFailed, type SpawnedChild } from "./modules.ts";
import { reapply, reopenForAi, reopenForUser, settleFromFolder } from "./settleFolder.ts";

const AT = "2026-01-01T00:00:00.000Z";
const RUN_ID = "run-1";
const BRANCH = "sync/upstream-v1.2.3";
const fact = { state: "unknown" } as const;

type Files = Readonly<Record<string, string | Uint8Array | null>>;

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
  for (const [path, bytes] of Object.entries(files)) {
    const target = NodePath.join(cwd, path);
    if (bytes === null) {
      NodeFS.rmSync(target, { force: true });
      continue;
    }
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.writeFileSync(target, bytes);
  }
  git(cwd, "add", "-A");
};

const blobAt = (cwd: string, ref: string, path: string): Sha | null => {
  const result = gitMayFail(cwd, "rev-parse", "--verify", `${ref}:${path}`);
  return result.status === 0 ? result.stdout.trim() : null;
};

const itemAt = (cwd: string, path: string, overrides: Partial<Item> = {}): Item => ({
  path,
  kind: "both-changed",
  area: "server",
  title: path,
  summary: path,
  inputs: {
    base: blobAt(cwd, "merge-base", path),
    ours: blobAt(cwd, "fork", path),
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
  return records[0]!.split(" ").slice(0, 2).join(" ");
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

const scriptService = (body: Effect.Effect<void, ScriptFailed>) =>
  Script.of({
    run: <E = never, R = never>(
      _command: string,
      _args: ReadonlyArray<string>,
      options: {
        readonly onEvent: (event: ScriptEvent) => Effect.Effect<void, E, R>;
        readonly onSpawn: (child: SpawnedChild) => Effect.Effect<void, E, R>;
      },
    ) => body.pipe(Effect.andThen(options.onEvent({ _tag: "done" })), Effect.as({})),
  });

const failingScript = (line: string) =>
  scriptService(Effect.fail(new ScriptFailed({ code: "tool", lines: [line] })));

const testLayer = Layer.mergeAll(
  GitVcsDriver.layer,
  ProcessRunner.layer,
  // Tests that rebuild provide their own.
  Layer.succeed(Script, failingScript("no script in this test")),
).pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-settle-folder-test-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCryptoServices.layer)),
);

const live = <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof testLayer> | Scope.Scope>) =>
  effect.pipe(Effect.provide(Layer.mergeAll(testLayer, NodeServices.layer)));

interface World {
  readonly run: Run;
  readonly fork: string;
  readonly folder: string;
  readonly store: RunStore["Service"];
  readonly driver: GitVcsDriver.GitVcsDriver["Service"];
  readonly saves: Ref.Ref<number>;
  readonly current: Ref.Ref<Run>;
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
  const blobs = new Map<string, Uint8Array>();
  const store = {
    get: () => Ref.get(current),
    change: (_runId: string, _allowed: unknown, f: (run: Run) => Run) =>
      Effect.gen(function* () {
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
  return { run, fork, folder, store, driver, saves, current, blobs } satisfies World;
});

const provide = <A, E, R>(world: World, effect: Effect.Effect<A, E, R | RunStore>) =>
  effect.pipe(Effect.provideService(RunStore, world.store));

const put = (world: World, text: string | Uint8Array) =>
  world.store.putBlob(RUN_ID, typeof text === "string" ? new TextEncoder().encode(text) : text);

const decided = (
  item: Item,
  result: Sha | null,
  by: "you" | "ai" = "you",
  choice: NonNullable<Item["decision"]>["choice"] = "custom",
): Item => ({
  ...item,
  decision: { by, choice, result, at: AT },
});

const settle = (world: World, run: Run) =>
  Ref.set(world.current, run).pipe(Effect.andThen(provide(world, settleFromFolder(run))));

/** Git fails after it ran the first command that names `command`. */
const failingOnce = (world: World, command: string): GitVcsDriver.GitVcsDriver["Service"] => {
  let failed = false;
  return {
    ...world.driver,
    execute: (input) =>
      world.driver.execute(input).pipe(
        Effect.tap(() => {
          if (failed || !input.args.includes(command)) return Effect.void;
          failed = true;
          return Effect.fail(
            new GitCommandError({
              operation: "test",
              command: `git ${command}`,
              cwd: input.cwd,
              detail: "injected cut-off",
            }),
          );
        }),
      ),
  };
};

it.live("test first: a user's ticked and typed decisions are locked as the user's after AI", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        for (const typed of [false, true]) {
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settle-user-first-" });
          const world = yield* makeWorld(
            root,
            { "a.txt": "base\n" },
            { "a.txt": "ours\n" },
            { "a.txt": "upstream\n" },
            (fork) => [itemAt(fork, "a.txt")],
          );
          const result = yield* put(world, typed ? "typed by user\n" : "ours\n");
          const item = decided(world.run.items[0]!, result);
          const run = {
            ...world.run,
            items: [
              {
                ...item,
                changes: typed
                  ? []
                  : [{ id: "change", label: "base", line: 1, choice: "ours" as const }],
              },
            ],
          };
          writeFiles(world.folder, { "a.txt": "AI must not win\n" });
          const settled = yield* settle(world, run);
          expect(settled.items[0]).toMatchObject({
            locked: true,
            decision: { by: "you", result },
            revision: 1,
          });
          expect(NodeFS.readFileSync(NodePath.join(world.folder, "a.txt"), "utf8")).toBe(
            typed ? "typed by user\n" : "ours\n",
          );
        }
      }),
    ),
  ),
);

it.live("test first: an item with only a draft stays open and keeps AI's folder text", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settle-draft-first-" });
        const world = yield* makeWorld(
          root,
          { "a.txt": "base\n" },
          { "a.txt": "ours\n" },
          { "a.txt": "upstream\n" },
          (fork) => [itemAt(fork, "a.txt")],
        );
        const draft = yield* put(world, "unfinished\n");
        const run = {
          ...world.run,
          items: [{ ...world.run.items[0]!, draft, assigned: "ai" as const }],
        };
        writeFiles(world.folder, { "a.txt": "AI draft surroundings\n" });
        const settled = yield* settle(world, run);
        expect(settled.items[0]).toMatchObject({ draft, assigned: "ai" });
        expect(settled.items[0]?.decision).toBeUndefined();
        expect(NodeFS.readFileSync(NodePath.join(world.folder, "a.txt"), "utf8")).toBe(
          "AI draft surroundings\n",
        );
      }),
    ),
  ),
);

it.live("restores locked item decisions, but accepts clean check and CI fixes", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        for (const purpose of ["items", "checks", "ci"] as const) {
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settle-locked-" });
          const world = yield* makeWorld(
            root,
            { "a.txt": "base\n" },
            { "a.txt": "ours\n" },
            { "a.txt": "upstream\n" },
            (fork) => [itemAt(fork, "a.txt")],
          );
          const original = yield* put(world, "original decision\n");
          const item = { ...decided(world.run.items[0]!, original), locked: true as const };
          const check = {
            id: "check",
            label: "server tests",
            state: "failed" as const,
            findings: [{ path: "a.txt", message: "failed here" }],
          };
          const run: Run = {
            ...world.run,
            items: [item],
            ai: { threadId: "thread-1" as never, purpose, state: "finished", requests: [] },
            checks: { state: "failed", results: [check] },
            ship: { stage: "ci-failed", requiredChecks: [check] },
          };
          writeFiles(world.folder, { "a.txt": "AI fix\n" });
          const settled = yield* settle(world, run);
          const fixed = yield* put(world, "AI fix\n");
          const expected = purpose === "items" ? original : fixed;
          expect(settled.items[0]?.decision).toMatchObject({ by: "you", result: expected });
          expect(NodeFS.readFileSync(NodePath.join(world.folder, "a.txt"), "utf8")).toBe(
            purpose === "items" ? "original decision\n" : "AI fix\n",
          );
          const entry = settled.activity.at(-1);
          expect(entry?.text).toContain("a.txt");
          expect(entry?.by).toBe(purpose === "items" ? "app" : "ai");
          if (purpose !== "items") expect(entry?.text).toContain("server tests");
        }
      }),
    ),
  ),
);

it.live("does not take a check fix that still has conflict markers", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settle-marked-fix-" });
        const world = yield* makeWorld(
          root,
          { "a.txt": "base\n" },
          { "a.txt": "ours\n" },
          { "a.txt": "upstream\n" },
          (fork) => [itemAt(fork, "a.txt")],
        );
        const original = yield* put(world, "original decision\n");
        const run: Run = {
          ...world.run,
          items: [{ ...decided(world.run.items[0]!, original), locked: true }],
          ai: { threadId: "thread-1" as never, purpose: "checks", state: "finished", requests: [] },
        };
        writeFiles(world.folder, {
          "a.txt": "<<<<<<< HEAD\nours\n=======\nfix\n>>>>>>> upstream\n",
        });
        const settled = yield* settle(world, run);
        expect(settled.items[0]?.decision?.result).toBe(original);
        expect(NodeFS.readFileSync(NodePath.join(world.folder, "a.txt"), "utf8")).toBe(
          "original decision\n",
        );
      }),
    ),
  ),
);

it.live("restores assigned-you edits once and leaves untouched unmerged items unresolved", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settle-assigned-" });
        const world = yield* makeWorld(
          root,
          { "a.txt": "base\n", "b.txt": "base\n" },
          { "a.txt": "ours\n", "b.txt": "ours\n" },
          { "a.txt": "upstream\n", "b.txt": "upstream\n" },
          (fork) => [
            itemAt(fork, "a.txt", { assigned: "you" }),
            itemAt(fork, "b.txt", { assigned: "you" }),
          ],
        );
        NodeFS.writeFileSync(NodePath.join(world.folder, "a.txt"), "AI must not edit this\n");
        const before = yield* provide(world, readFolder(world.run, world.run.items));
        expect(before.get("b.txt")).toMatchObject({ index: "prepared", worktreeChanged: false });
        const settled = yield* settle(world, world.run);
        const restored = NodeFS.readFileSync(NodePath.join(world.folder, "a.txt"), "utf8");
        expect(restored).toContain("ours\n");
        expect(restored).toContain("upstream\n");
        expect(restored).not.toContain("AI must not edit this");
        expect(
          settled.items.every((item) => item.decision === undefined && item.assigned === "you"),
        ).toBe(true);
        expect(settled.activity.map((entry) => entry.text)).toEqual([
          expect.stringContaining("a.txt"),
        ]);
        const saves = yield* Ref.get(world.saves);
        const second = yield* settle(world, settled);
        expect(second).toEqual(settled);
        expect(yield* Ref.get(world.saves)).toBe(saves);
      }),
    ),
  ),
);

it.live("records clean AI results by side, handles deletion, and leaves markers open", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settle-ai-results-" });
        const paths = [
          "upstream.txt",
          "ours.txt",
          "custom.txt",
          "gone.txt",
          "markers.txt",
          "untouched.txt",
        ];
        const base = Object.fromEntries(paths.map((path) => [path, "base\n"]));
        const ours = Object.fromEntries(paths.map((path) => [path, "ours\n"]));
        const upstream = Object.fromEntries(paths.map((path) => [path, "upstream\n"]));
        const world = yield* makeWorld(root, base, ours, upstream, (fork) =>
          paths.map((path) => itemAt(fork, path, { assigned: "ai", picks: "saved-picks" })),
        );
        writeFiles(world.folder, {
          "upstream.txt": "upstream\n",
          "ours.txt": "ours\n",
          "custom.txt": "custom AI result\n",
          "gone.txt": null,
          "markers.txt": "<<<<<<< HEAD\nours\n=======\nupstream\n>>>>>>> upstream\n",
        });
        const settled = yield* settle(world, world.run);
        const byPath = new Map(settled.items.map((item) => [item.path, item]));
        expect(byPath.get("upstream.txt")?.decision).toMatchObject({
          by: "ai",
          choice: "upstream",
        });
        expect(byPath.get("ours.txt")?.decision).toMatchObject({
          by: "ai",
          choice: "ours",
          skipped: { whole: true },
        });
        expect(byPath.get("custom.txt")?.decision).toMatchObject({
          by: "ai",
          choice: "custom",
          skipped: { whole: false, labels: ["upstream"] },
        });
        expect(byPath.get("gone.txt")?.decision).toMatchObject({
          by: "ai",
          choice: "custom",
          result: null,
        });
        expect(byPath.get("markers.txt")?.decision).toBeUndefined();
        expect(byPath.get("untouched.txt")?.decision).toBeUndefined();
        for (const path of ["upstream.txt", "ours.txt", "custom.txt", "gone.txt"]) {
          expect(byPath.get(path)?.assigned).toBeUndefined();
          expect(byPath.get(path)?.picks).toBeUndefined();
          expect(byPath.get(path)?.locked).toBeUndefined();
          expect(byPath.get(path)?.revision).toBe(1);
        }
        expect(byPath.get("markers.txt")?.revision).toBe(0);
        expect(byPath.get("untouched.txt")?.revision).toBe(0);
      }),
    ),
  ),
);

it.live("rebuilds an AI-changed lockfile only after manifests, or records failure", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        for (const succeeds of [true, false]) {
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settle-rebuild-" });
          const files = { "package.json": "base\n", "pnpm-lock.yaml": "base\n" };
          const world = yield* makeWorld(
            root,
            files,
            { "package.json": "ours\n", "pnpm-lock.yaml": "ours\n" },
            { "package.json": "upstream\n", "pnpm-lock.yaml": "upstream\n" },
            (fork) => [
              itemAt(fork, "package.json"),
              itemAt(fork, "pnpm-lock.yaml", { kind: "generated", canRebuild: true }),
            ],
          );
          writeFiles(world.folder, {
            "package.json": "manifest from AI\n",
            "pnpm-lock.yaml": "untrusted AI lock\n",
          });
          const script = scriptService(
            Effect.gen(function* () {
              expect(NodeFS.readFileSync(NodePath.join(world.folder, "package.json"), "utf8")).toBe(
                "manifest from AI\n",
              );
              if (!succeeds) {
                return yield* new ScriptFailed({ code: "tool", lines: ["registry unavailable"] });
              }
              writeFiles(world.folder, { "pnpm-lock.yaml": "rebuilt lock\n" });
            }),
          );
          yield* Ref.set(world.current, world.run);
          const settled = yield* provide(world, settleFromFolder(world.run)).pipe(
            Effect.provideService(Script, script),
          );
          const manifest = settled.items.find((item) => item.path === "package.json");
          const lockfile = settled.items.find((item) => item.path === "pnpm-lock.yaml");
          expect(manifest?.decision).toMatchObject({ by: "ai", choice: "custom" });
          if (succeeds) {
            expect(lockfile?.decision).toMatchObject({ by: "ai", choice: "rebuild" });
            expect(lockfile?.decision?.result).not.toBeNull();
            expect(NodeFS.readFileSync(NodePath.join(world.folder, "pnpm-lock.yaml"), "utf8")).toBe(
              "rebuilt lock\n",
            );
          } else {
            expect(lockfile?.decision).toBeUndefined();
            expect(settled.activity.at(-1)?.text).toContain("registry unavailable");
          }
        }
      }),
    ),
  ),
);

it.live("turns a lock failure into activity, retains partial locks, and still settles AI", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settle-lock-failure-" });
        const files = { "user.txt": "base\n", "ai.txt": "base\n", "pnpm-lock.yaml": "base\n" };
        const world = yield* makeWorld(root, files, files, files, (fork) => [
          itemAt(fork, "user.txt"),
          itemAt(fork, "ai.txt"),
          itemAt(fork, "pnpm-lock.yaml", { kind: "generated", canRebuild: true }),
        ]);
        const result = yield* put(world, "user result\n");
        const run = {
          ...world.run,
          items: [
            decided(world.run.items[0]!, result),
            world.run.items[1]!,
            decided(world.run.items[2]!, null, "you", "rebuild"),
          ],
        };
        writeFiles(world.folder, { "ai.txt": "AI result\n" });
        const failing = failingScript("offline");
        yield* Ref.set(world.current, run);
        const settled = yield* provide(world, settleFromFolder(run)).pipe(
          Effect.provideService(Script, failing),
        );
        expect(settled.items.find((item) => item.path === "user.txt")?.locked).toBe(true);
        expect(settled.items.find((item) => item.path === "ai.txt")?.decision?.by).toBe("ai");
        expect(settled.activity.some((entry) => entry.text.includes("offline"))).toBe(true);
      }),
    ),
  ),
);

it.live("keeps only the newest activity entries and saves no second identical settle", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settle-activity-" });
        const world = yield* makeWorld(
          root,
          { "a.txt": "base\n" },
          { "a.txt": "ours\n" },
          { "a.txt": "upstream\n" },
          (fork) => [itemAt(fork, "a.txt")],
        );
        const run = {
          ...world.run,
          activity: Array.from({ length: 55 }, (_, index) => ({
            at: AT,
            by: "app" as const,
            text: `old ${index}`,
          })),
        };
        writeFiles(world.folder, { "a.txt": "AI result\n" });
        const settled = yield* settle(world, run);
        expect(settled.activity).toHaveLength(50);
        expect(settled.activity[0]?.text).toBe("old 5");
        expect(settled.activity.at(-1)?.text).toBe("old 54");
        const saves = yield* Ref.get(world.saves);
        const second = yield* settle(world, settled);
        expect(second).toEqual(settled);
        expect(yield* Ref.get(world.saves)).toBe(saves);
      }),
    ),
  ),
);

const revisions = (run: Run) =>
  Object.fromEntries(run.items.map((item) => [item.path, item.revision]));

it.live(
  "reapply fills changes once, reopens moved inputs, and never touches a first-run folder",
  () =>
    live(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-reapply-revisions-" });
          const world = yield* makeWorld(
            root,
            { "a.txt": "base\n", "same.txt": "same\n" },
            { "a.txt": "ours\n", "same.txt": "same\n" },
            { "a.txt": "upstream\n", "same.txt": "same\n" },
            (fork) => [itemAt(fork, "a.txt"), itemAt(fork, "same.txt")],
          );
          const beforeIndex = git(world.folder, "ls-files", "-s", "-z");
          const beforeFile = NodeFS.readFileSync(NodePath.join(world.folder, "a.txt"));
          yield* Ref.set(world.current, world.run);
          const first = yield* provide(world, reapply(world.run));
          expect(revisions(first)).toEqual({ "a.txt": 1, "same.txt": 0 });
          expect(first.items[0]?.changes.length).toBeGreaterThan(0);
          expect(git(world.folder, "ls-files", "-s", "-z")).toBe(beforeIndex);
          expect(NodeFS.readFileSync(NodePath.join(world.folder, "a.txt"))).toEqual(beforeFile);

          yield* Ref.set(world.current, first);
          const same = yield* provide(world, reapply(first));
          expect(revisions(same)).toEqual(revisions(first));
          const oldResult = yield* put(world, "old decision\n");
          const movedInput = {
            ...same.items[0]!,
            inputs: { ...same.items[0]!.inputs, base: same.items[0]!.inputs.ours },
            decision: { by: "ai" as const, choice: "custom" as const, result: oldResult, at: AT },
            assigned: "ai" as const,
            locked: true as const,
            picks: "saved-picks",
            changes: same.items[0]!.changes.map((change) => ({
              ...change,
              choice: "ours" as const,
              locked: true as const,
            })),
          };
          const movedRun = { ...same, items: [movedInput, same.items[1]!] };
          yield* Ref.set(world.current, movedRun);
          const moved = yield* provide(world, reapply(movedRun));
          expect(revisions(moved)).toEqual({ "a.txt": 2, "same.txt": 0 });
          expect(moved.items[0]).toMatchObject({ draft: oldResult });
          expect(moved.items[0]?.assigned).toBeUndefined();
          expect(moved.items[0]?.decision).toBeUndefined();
          expect(moved.items[0]?.locked).toBeUndefined();
          expect(moved.items[0]?.picks).toBeUndefined();
          expect(
            moved.items[0]?.changes.every(
              (change) => change.choice === undefined && change.locked === undefined,
            ),
          ).toBe(true);
          expect(moved.activity.at(-1)?.text).toContain("a.txt");
        }),
      ),
    ),
);

it.live(
  "reapply applies locked and AI decisions with manifests before sources and rebuild last",
  () =>
    live(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          for (const succeeds of [true, false]) {
            const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-reapply-choices-" });
            const paths = ["nested/package.json", "source.txt", "unlocked.txt", "pnpm-lock.yaml"];
            const base = Object.fromEntries(paths.map((path) => [path, "base\n"]));
            const ours = Object.fromEntries(paths.map((path) => [path, "ours\n"]));
            const upstream = Object.fromEntries(paths.map((path) => [path, "upstream\n"]));
            const world = yield* makeWorld(root, base, ours, upstream, (fork) =>
              paths.map((path) =>
                itemAt(
                  fork,
                  path,
                  path === "pnpm-lock.yaml" ? { kind: "generated", canRebuild: true } : {},
                ),
              ),
            );
            const manifest = yield* put(world, "manifest result\n");
            const source = yield* put(world, "AI source\n");
            const unlocked = yield* put(world, "user data only\n");
            const oldLock = yield* put(world, "old lock\n");
            const items = [
              { ...decided(world.run.items[0]!, manifest), locked: true as const },
              decided(world.run.items[1]!, source, "ai"),
              decided(world.run.items[2]!, unlocked),
              { ...decided(world.run.items[3]!, oldLock, "you", "rebuild"), locked: true as const },
            ];
            const run = { ...world.run, items };
            const events: unknown[] = [];
            const driver: GitVcsDriver.GitVcsDriver["Service"] = {
              ...world.driver,
              execute: (input) => {
                if (input.args[0] === "update-index") {
                  const stdin =
                    typeof input.stdin === "string"
                      ? input.stdin
                      : Buffer.from(input.stdin ?? []).toString("utf8");
                  events.push(
                    stdin.split("\0").flatMap((line) => {
                      const tab = line.indexOf("\t");
                      return tab < 0 ? [] : [line.slice(tab + 1)];
                    }),
                  );
                }
                return world.driver.execute(input);
              },
            };
            const script = scriptService(
              Effect.gen(function* () {
                events.push("rebuild");
                if (!succeeds)
                  return yield* new ScriptFailed({ code: "tool", lines: ["cannot rebuild"] });
                writeFiles(world.folder, { "pnpm-lock.yaml": "new lock\n" });
              }),
            );
            yield* Ref.set(world.current, run);
            const reapplied = yield* provide(world, reapply(run)).pipe(
              Effect.provideService(GitVcsDriver.GitVcsDriver, driver),
              Effect.provideService(Script, script),
            );
            expect(events).toEqual([
              ["nested/package.json", "source.txt"],
              "rebuild",
              // A failed rebuild puts the four index lines of the unmerged lockfile back.
              Array.from({ length: succeeds ? 1 : 4 }, () => "pnpm-lock.yaml"),
            ]);
            expect(
              NodeFS.readFileSync(NodePath.join(world.folder, "nested/package.json"), "utf8"),
            ).toBe("manifest result\n");
            expect(NodeFS.readFileSync(NodePath.join(world.folder, "source.txt"), "utf8")).toBe(
              "AI source\n",
            );
            expect(
              NodeFS.readFileSync(NodePath.join(world.folder, "unlocked.txt"), "utf8"),
            ).toContain("<<<<<<<");
            const lockfile = reapplied.items.find((item) => item.path === "pnpm-lock.yaml");
            expect(lockfile?.decision?.choice).toBe("rebuild");
            if (succeeds) {
              expect(lockfile?.locked).toBe(true);
              expect(lockfile?.decision?.result).not.toBe(oldLock);
              expect(lockfile?.revision).toBe(2);
            } else {
              expect(lockfile?.locked).toBeUndefined();
              expect(lockfile?.decision?.result).toBe(oldLock);
              expect(lockfile?.revision).toBe(2);
              expect(reapplied.activity.at(-1)?.text).toContain("cannot rebuild");
            }
          }
        }),
      ),
    ),
);

it.live("reopens for AI and user with exactly one revision and no other item changes", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-reopen-" });
        const world = yield* makeWorld(
          root,
          { "a.txt": "base\n", "b.txt": "base\n" },
          { "a.txt": "ours\n", "b.txt": "ours\n" },
          { "a.txt": "upstream\n", "b.txt": "upstream\n" },
          (fork) => [itemAt(fork, "a.txt"), itemAt(fork, "b.txt")],
        );
        const aResult = yield* put(world, "a result\n");
        const bResult = yield* put(world, "b result\n");
        const items = [
          {
            ...decided(world.run.items[0]!, aResult),
            locked: true as const,
            picks: "picks",
            draft: "old draft",
            changes: [
              { id: "1", label: "change", line: 1, choice: "ours" as const, locked: true as const },
            ],
          },
          { ...decided(world.run.items[1]!, bResult, "ai"), locked: true as const },
        ];
        const run = { ...world.run, items };
        yield* Ref.set(world.current, run);
        const forAi = yield* provide(world, reopenForAi(run, "a.txt"));
        expect(revisions(forAi)).toEqual({ "a.txt": 1, "b.txt": 0 });
        expect(forAi.items[0]).toMatchObject({ assigned: "ai", revision: 1 });
        expect(forAi.items[0]?.decision).toBeUndefined();
        expect(forAi.items[0]?.locked).toBeUndefined();
        expect(forAi.items[0]?.picks).toBeUndefined();
        expect(forAi.items[0]?.draft).toBeUndefined();
        expect(forAi.items[0]?.changes).toEqual([{ id: "1", label: "change", line: 1 }]);
        expect(forAi.items[1]).toEqual(items[1]);

        yield* Ref.set(world.current, forAi);
        const forUser = yield* provide(world, reopenForUser(forAi, "b.txt"));
        expect(revisions(forUser)).toEqual({ "a.txt": 1, "b.txt": 1 });
        expect(forUser.items[1]).toMatchObject({ assigned: "you", draft: bResult, revision: 1 });
        expect(forUser.items[1]?.decision).toBeUndefined();
        expect(forUser.items[1]?.locked).toBeUndefined();
        expect(forUser.items[0]).toEqual(forAi.items[0]);
        expect(indexState(world.folder, "a.txt")).toBe("unmerged");
        expect(indexState(world.folder, "b.txt")).toBe("unmerged");
        const unknown = yield* provide(world, reopenForAi(forUser, "missing.txt")).pipe(
          Effect.flip,
        );
        expect(unknown.code).toBe("invalid_state");
        const undecided = yield* provide(world, reopenForUser(forUser, "a.txt")).pipe(Effect.flip);
        expect(undecided.code).toBe("invalid_state");
      }),
    ),
  ),
);

it.live("restores a locked result when AI staged other content but put the file back", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settle-staged-drift-" });
        const world = yield* makeWorld(
          root,
          { "a.txt": "base\n" },
          { "a.txt": "ours\n" },
          { "a.txt": "upstream\n" },
          (fork) => [itemAt(fork, "a.txt")],
        );
        const original = yield* put(world, "original decision\n");
        const run = {
          ...world.run,
          items: [{ ...decided(world.run.items[0]!, original), locked: true as const }],
        };
        writeFiles(world.folder, { "a.txt": "original decision\n" });
        writeFiles(world.folder, { "a.txt": "other staged content\n" });
        NodeFS.writeFileSync(NodePath.join(world.folder, "a.txt"), "original decision\n");
        const settled = yield* settle(world, run);
        expect(indexState(world.folder, "a.txt")).toBe(
          `100644 ${git(world.folder, "hash-object", "--", "a.txt")}`,
        );
        expect(settled.items[0]?.decision?.result).toBe(original);
        expect(settled.items[0]?.revision).toBe(0);
      }),
    ),
  ),
);

it.live("restores a locked ours lockfile whose prepared record is stage zero", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settle-stage-zero-lock-" });
        const world = yield* makeWorld(
          root,
          { "pnpm-lock.yaml": "base\n" },
          { "pnpm-lock.yaml": "ours\n" },
          { "pnpm-lock.yaml": "ours\n" },
          (fork) => [itemAt(fork, "pnpm-lock.yaml", { kind: "generated", canRebuild: true })],
        );
        expect(indexState(world.folder, "pnpm-lock.yaml")).not.toBe("unmerged");
        const ours = yield* put(world, "ours\n");
        const run = {
          ...world.run,
          items: [{ ...decided(world.run.items[0]!, ours, "you", "ours"), locked: true as const }],
        };
        writeFiles(world.folder, { "pnpm-lock.yaml": "AI rewrote the lockfile\n" });
        const settled = yield* settle(world, run);
        expect(settled.items[0]?.decision).toMatchObject({
          by: "you",
          choice: "ours",
          result: ours,
        });
        expect(NodeFS.readFileSync(NodePath.join(world.folder, "pnpm-lock.yaml"), "utf8")).toBe(
          "ours\n",
        );
      }),
    ),
  ),
);

it.live(
  "refreshes the lockfile after a settled manifest and turns refresh failure into activity",
  () =>
    live(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          for (const succeeds of [true, false]) {
            const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settle-refresh-" });
            const files = { "nested/package.json": "base\n", "pnpm-lock.yaml": "base\n" };
            const world = yield* makeWorld(
              root,
              files,
              { "nested/package.json": "ours\n", "pnpm-lock.yaml": "ours\n" },
              { "nested/package.json": "upstream\n", "pnpm-lock.yaml": "upstream\n" },
              (fork) => [
                itemAt(fork, "nested/package.json"),
                itemAt(fork, "pnpm-lock.yaml", { kind: "generated", canRebuild: true }),
              ],
            );
            const oldLock = yield* put(world, "old lock\n");
            const lockItem = {
              ...decided(world.run.items[1]!, oldLock, "you", "rebuild"),
              locked: true as const,
              decision: {
                by: "you" as const,
                choice: "rebuild" as const,
                result: oldLock,
                at: "2000-01-01T00:00:00.000Z",
              },
            };
            const run = { ...world.run, items: [world.run.items[0]!, lockItem] };
            writeFiles(world.folder, { "nested/package.json": "AI manifest\n" });
            let calls = 0;
            const script = scriptService(
              Effect.gen(function* () {
                calls++;
                if (!succeeds)
                  return yield* new ScriptFailed({ code: "tool", lines: ["refresh offline"] });
                writeFiles(world.folder, { "pnpm-lock.yaml": "refreshed lock\n" });
              }),
            );
            yield* Ref.set(world.current, run);
            const settled = yield* provide(world, settleFromFolder(run)).pipe(
              Effect.provideService(Script, script),
            );
            expect(calls).toBe(1);
            expect(settled.items[0]?.decision?.by).toBe("ai");
            expect(settled.items[1]?.decision?.choice).toBe("rebuild");
            if (succeeds) {
              expect(settled.items[1]?.locked).toBe(true);
              expect(settled.items[1]?.decision?.result).not.toBe(oldLock);
            } else {
              expect(settled.items[1]?.locked).toBeUndefined();
              expect(settled.activity.at(-1)?.text).toContain("refresh offline");
            }
          }
        }),
      ),
    ),
);

it.live("never overwrites unstaged AI text before staging when any write is cut off", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        for (const cutOff of ["hash-object", "update-index", "checkout-index"]) {
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settle-cut-off-" });
          const world = yield* makeWorld(
            root,
            { "a.txt": "base\n" },
            { "a.txt": "ours\n" },
            { "a.txt": "upstream\n" },
            (fork) => [itemAt(fork, "a.txt", { assigned: "ai" })],
          );
          writeFiles(world.folder, { "a.txt": "precious unstaged AI text\n" });
          const driver = failingOnce(world, cutOff);
          yield* Ref.set(world.current, world.run);
          yield* provide(world, settleFromFolder(world.run)).pipe(
            Effect.provideService(GitVcsDriver.GitVcsDriver, driver),
            Effect.flip,
          );
          expect(NodeFS.readFileSync(NodePath.join(world.folder, "a.txt"), "utf8")).toBe(
            "precious unstaged AI text\n",
          );
          const settled = yield* settle(world, yield* Ref.get(world.current));
          expect(settled.items[0]?.decision).toMatchObject({ by: "ai", choice: "custom" });
          expect(NodeFS.readFileSync(NodePath.join(world.folder, "a.txt"), "utf8")).toBe(
            "precious unstaged AI text\n",
          );
        }
      }),
    ),
  ),
);

const lockfileFiles = (text: string) => ({ "package.json": text, "pnpm-lock.yaml": text });

const makeLockWorld = Effect.fnUntraced(function* (prefix: string) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix });
  return yield* makeWorld(
    root,
    lockfileFiles("base\n"),
    lockfileFiles("ours\n"),
    lockfileFiles("upstream\n"),
    (fork) => [
      itemAt(fork, "package.json"),
      itemAt(fork, "pnpm-lock.yaml", { kind: "generated", canRebuild: true }),
    ],
  );
});

const countingScript = (world: World, calls: Ref.Ref<number>) =>
  scriptService(
    Ref.update(calls, (count) => count + 1).pipe(
      Effect.andThen(
        Effect.sync(() => writeFiles(world.folder, { "pnpm-lock.yaml": "rebuilt lock\n" })),
      ),
    ),
  );

const runWith = <A, E>(
  world: World,
  script: Script["Service"],
  effect: Effect.Effect<A, E, Layer.Success<typeof testLayer> | RunStore | Script>,
) => provide(world, effect).pipe(Effect.provideService(Script, script));

it.live("leaves no resolved lockfile after a failed regeneration in reapply", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        for (const by of ["you", "ai"] as const) {
          const world = yield* makeLockWorld("t3-reapply-failed-lock-");
          const oldLock = yield* put(world, "old lock\n");
          const decision = decided(world.run.items[1]!, oldLock, by, "rebuild");
          const item = by === "you" ? { ...decision, locked: true as const } : decision;
          const run = { ...world.run, items: [item] };
          writeFiles(world.folder, { "pnpm-lock.yaml": "old lock\n" });
          yield* Ref.set(world.current, run);
          const reapplied = yield* runWith(world, failingScript("offline"), reapply(run));
          expect(indexState(world.folder, "pnpm-lock.yaml")).toBe("unmerged");
          expect(reapplied.items[0]?.locked).toBeUndefined();
          expect(reapplied.items[0]?.assigned).toBeUndefined();
          expect(reapplied.items[0]?.decision?.choice).toBe(by === "you" ? "rebuild" : undefined);
          // One for the changes reapply fills, one for the failed rebuild.
          expect(reapplied.items[0]?.revision).toBe(2);
          expect(reapplied.activity.at(-1)?.text).toContain("offline");
        }
      }),
    ),
  ),
);

it.live("leaves no resolved lockfile after a failed regeneration in settle", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const world = yield* makeLockWorld("t3-settle-failed-lock-");
        const run = { ...world.run, items: [world.run.items[1]!] };
        writeFiles(world.folder, { "pnpm-lock.yaml": "AI lock\n" });
        yield* Ref.set(world.current, run);
        const settled = yield* runWith(world, failingScript("offline"), settleFromFolder(run));
        expect(indexState(world.folder, "pnpm-lock.yaml")).toBe("unmerged");
        expect(settled.items[0]?.decision).toBeUndefined();
      }),
    ),
  ),
);

it.live("accepts a check fix that AI staged and then edited without staging", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settle-staged-then-edit-" });
        const world = yield* makeWorld(
          root,
          { "a.txt": "base\n" },
          { "a.txt": "ours\n" },
          { "a.txt": "upstream\n" },
          (fork) => [itemAt(fork, "a.txt")],
        );
        const original = yield* put(world, "original decision\n");
        const run: Run = {
          ...world.run,
          items: [{ ...decided(world.run.items[0]!, original), locked: true }],
          ai: { threadId: "thread-1" as never, purpose: "checks", state: "finished", requests: [] },
        };
        writeFiles(world.folder, { "a.txt": "AI version A\n" });
        NodeFS.writeFileSync(NodePath.join(world.folder, "a.txt"), "AI version B\n");
        const settled = yield* settle(world, run);
        const result = settled.items[0]?.decision?.result ?? "";
        expect(new TextDecoder().decode(world.blobs.get(result))).toBe("AI version B\n");
        expect(indexState(world.folder, "a.txt")).toBe(
          `100644 ${git(world.folder, "hash-object", "--", "a.txt")}`,
        );
      }),
    ),
  ),
);

it.live("reapply drops the lockfile lock or AI decision while a manifest is not settled", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        for (const by of ["you", "ai"] as const) {
          const world = yield* makeLockWorld("t3-reapply-waiting-lock-");
          const manifest = yield* put(world, "manifest result\n");
          const oldLock = yield* put(world, "old lock\n");
          const moved = {
            ...decided(world.run.items[0]!, manifest, "ai"),
            inputs: { ...world.run.items[0]!.inputs, base: world.run.items[0]!.inputs.ours },
          };
          const decision = decided(world.run.items[1]!, oldLock, by, "rebuild");
          const lockfile = by === "you" ? { ...decision, locked: true as const } : decision;
          const run = { ...world.run, items: [moved, lockfile] };
          yield* Ref.set(world.current, run);
          const calls = yield* Ref.make(0);
          const reapplied = yield* runWith(world, countingScript(world, calls), reapply(run));
          expect(yield* Ref.get(calls)).toBe(0);
          expect(reapplied.items[1]?.locked).toBeUndefined();
          expect(reapplied.items[1]?.decision?.choice).toBe(by === "you" ? "rebuild" : undefined);
          expect(reapplied.items[1]?.revision).toBe(2);
          expect(indexState(world.folder, "pnpm-lock.yaml")).toBe("unmerged");
        }
      }),
    ),
  ),
);

it.live("settle does not regenerate the lockfile while a manifest is undecided", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const world = yield* makeLockWorld("t3-settle-waiting-lock-");
        writeFiles(world.folder, { "pnpm-lock.yaml": "AI lock\n" });
        yield* Ref.set(world.current, world.run);
        const calls = yield* Ref.make(0);
        const settled = yield* runWith(
          world,
          countingScript(world, calls),
          settleFromFolder(world.run),
        );
        expect(yield* Ref.get(calls)).toBe(0);
        expect(settled.items[1]).toEqual(world.run.items[1]);
      }),
    ),
  ),
);

it.live("regenerates the lockfile once when AI changed it and a manifest", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const world = yield* makeLockWorld("t3-settle-one-rebuild-");
        writeFiles(world.folder, {
          "package.json": "AI manifest\n",
          "pnpm-lock.yaml": "AI lock\n",
        });
        yield* Ref.set(world.current, world.run);
        const calls = yield* Ref.make(0);
        const settled = yield* runWith(
          world,
          countingScript(world, calls),
          settleFromFolder(world.run),
        );
        expect(yield* Ref.get(calls)).toBe(1);
        expect(settled.items[1]?.decision).toMatchObject({ by: "ai", choice: "rebuild" });
      }),
    ),
  ),
);

it.live("reapply writes activity only for items that lost a decision, draft or choice", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-reapply-quiet-" });
        const paths = ["empty.txt", "draft.txt", "choice.txt", "decided.txt"];
        const world = yield* makeWorld(
          root,
          Object.fromEntries(paths.map((path) => [path, "base\n"])),
          Object.fromEntries(paths.map((path) => [path, "ours\n"])),
          Object.fromEntries(paths.map((path) => [path, "upstream\n"])),
          (fork) => paths.map((path) => itemAt(fork, path)),
        );
        const stored = yield* put(world, "stored\n");
        const [empty, draft, choice, done] = world.run.items.map((item) => ({
          ...item,
          inputs: { ...item.inputs, base: item.inputs.ours },
        }));
        const items = [
          empty!,
          { ...draft!, draft: stored },
          { ...choice!, changes: [{ id: "1", label: "change", line: 1, choice: "ours" as const }] },
          decided(done!, stored),
        ];
        const run = { ...world.run, items };
        yield* Ref.set(world.current, run);
        const reapplied = yield* provide(world, reapply(run));
        expect(reapplied.activity.map((entry) => entry.text)).toEqual([
          expect.stringContaining("draft.txt"),
          expect.stringContaining("choice.txt"),
          expect.stringContaining("decided.txt"),
        ]);
      }),
    ),
  ),
);

it.live("drops unlocked change choices and keeps locked ones when AI settles an item", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settle-locked-picks-" });
        const world = yield* makeWorld(
          root,
          { "a.txt": "base\n", "b.txt": "base\n" },
          { "a.txt": "ours\n", "b.txt": "ours\n" },
          { "a.txt": "upstream\n", "b.txt": "upstream\n" },
          (fork) => [itemAt(fork, "a.txt"), itemAt(fork, "b.txt")],
        );
        const result = yield* put(world, "user result\n");
        const picks = yield* put(
          world,
          JSON.stringify({
            locked: { id: "locked", choice: "ours" },
            open: { id: "open", choice: "upstream" },
          }),
        );
        const change = { label: "change", line: 1 };
        const run = {
          ...world.run,
          items: [
            decided(world.run.items[1]!, result),
            {
              ...world.run.items[0]!,
              picks,
              changes: [
                { ...change, id: "locked", choice: "ours" as const, locked: true as const },
                { ...change, id: "open", choice: "upstream" as const },
              ],
            },
          ],
        };
        // Unstaged: `writeFiles` would stage b.txt too, and that is drift of the user's item.
        NodeFS.writeFileSync(NodePath.join(world.folder, "a.txt"), "AI result\n");
        // Locking fails, so the open change still has its choice when AI's result is settled.
        const driver = failingOnce(world, "update-index");
        yield* Ref.set(world.current, run);
        const settled = yield* provide(world, settleFromFolder(run)).pipe(
          Effect.provideService(GitVcsDriver.GitVcsDriver, driver),
        );
        const item = settled.items.find((candidate) => candidate.path === "a.txt");
        expect(item?.changes).toEqual([
          { ...change, id: "locked", choice: "ours", locked: true },
          { ...change, id: "open" },
        ]);
        const kept = new TextDecoder().decode(world.blobs.get(item?.picks ?? ""));
        expect(JSON.parse(kept)).toEqual({ locked: { id: "locked", choice: "ours" } });
      }),
    ),
  ),
);

const readLock = (world: World) =>
  NodeFS.readFileSync(NodePath.join(world.folder, "pnpm-lock.yaml"), "utf8");

const AI_RUN = { threadId: "thread-1" as never, state: "finished" as const, requests: [] };

it.live("never takes AI's text for a lockfile it already rebuilt", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const world = yield* makeLockWorld("t3-settle-rebuilt-edit-");
        const manifest = yield* put(world, "ours\n");
        const oldLock = yield* put(world, "old lock\n");
        const run = {
          ...world.run,
          items: [
            decided(world.run.items[0]!, manifest, "ai", "ours"),
            decided(world.run.items[1]!, oldLock, "ai", "rebuild"),
          ],
        };
        writeFiles(world.folder, { "package.json": "ours\n", "pnpm-lock.yaml": "AI lock\n" });
        yield* Ref.set(world.current, run);
        const calls = yield* Ref.make(0);
        const settled = yield* runWith(world, countingScript(world, calls), settleFromFolder(run));
        expect(settled.items[1]?.decision).toMatchObject({ by: "ai", choice: "rebuild" });
        expect(readLock(world)).toBe("rebuilt lock\n");
        expect(yield* Ref.get(calls)).toBe(1);
        expect(settled.items[1]?.revision).toBe(1);
      }),
    ),
  ),
);

it.live("regenerates the lockfile in the settle in which AI fixes a locked manifest", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        for (const lock of ["locked, untouched", "locked, edited", "AI, edited"] as const) {
          const world = yield* makeLockWorld("t3-settle-fixed-manifest-");
          const manifest = yield* put(world, "old manifest\n");
          const oldLock = yield* put(world, "old lock\n");
          const by = lock === "AI, edited" ? "ai" : "you";
          const lockfile = decided(world.run.items[1]!, oldLock, by, "rebuild");
          const run: Run = {
            ...world.run,
            ai: { ...AI_RUN, purpose: "checks" },
            items: [
              { ...decided(world.run.items[0]!, manifest), locked: true },
              by === "you" ? { ...lockfile, locked: true } : lockfile,
            ],
          };
          writeFiles(world.folder, {
            "package.json": "AI manifest fix\n",
            "pnpm-lock.yaml": lock === "locked, untouched" ? "old lock\n" : "AI lock\n",
          });
          yield* Ref.set(world.current, run);
          const calls = yield* Ref.make(0);
          const settled = yield* runWith(
            world,
            countingScript(world, calls),
            settleFromFolder(run),
          );
          expect(yield* Ref.get(calls)).toBe(1);
          expect(settled.items[1]?.decision).toMatchObject({ by, choice: "rebuild" });
          expect(settled.items[1]?.locked).toBe(by === "you" ? true : undefined);
          expect(readLock(world)).toBe("rebuilt lock\n");
          expect(settled.items[1]?.revision).toBe(1);
        }
      }),
    ),
  ),
);

it.live("leaves a lockfile the user kept as their own when AI fixes a manifest", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const world = yield* makeLockWorld("t3-settle-kept-lock-");
        const manifest = yield* put(world, "old manifest\n");
        const ownLock = yield* put(world, "own lock\n");
        const run: Run = {
          ...world.run,
          ai: { ...AI_RUN, purpose: "checks" },
          items: [
            { ...decided(world.run.items[0]!, manifest), locked: true },
            { ...decided(world.run.items[1]!, ownLock), locked: true },
          ],
        };
        writeFiles(world.folder, {
          "package.json": "AI manifest fix\n",
          "pnpm-lock.yaml": "own lock\n",
        });
        yield* Ref.set(world.current, run);
        const calls = yield* Ref.make(0);
        const settled = yield* runWith(world, countingScript(world, calls), settleFromFolder(run));
        expect(yield* Ref.get(calls)).toBe(0);
        expect(settled.items[1]).toEqual(run.items[1]);
      }),
    ),
  ),
);

it.live("does not repeat a failed regeneration on the next settle", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        for (const by of ["nobody", "ai", "you"] as const) {
          const world = yield* makeLockWorld("t3-settle-failed-twice-");
          const manifest = yield* put(world, "ours\n");
          const oldLock = yield* put(world, "old lock\n");
          const lockfile =
            by === "nobody"
              ? world.run.items[1]!
              : decided(world.run.items[1]!, oldLock, by, "rebuild");
          const run = {
            ...world.run,
            items: [decided(world.run.items[0]!, manifest, "ai", "ours"), lockfile],
          };
          writeFiles(world.folder, { "package.json": "ours\n", "pnpm-lock.yaml": "AI lock\n" });
          yield* Ref.set(world.current, run);
          const calls = yield* Ref.make(0);
          const script = scriptService(
            Ref.update(calls, (count) => count + 1).pipe(
              Effect.andThen(new ScriptFailed({ code: "tool", lines: ["offline"] })),
            ),
          );
          const first = yield* runWith(world, script, settleFromFolder(run));
          expect(first.activity.at(-1)?.text).toContain("offline");
          const saves = yield* Ref.get(world.saves);
          const second = yield* runWith(world, script, settleFromFolder(first));
          expect(second).toEqual(first);
          expect(yield* Ref.get(world.saves)).toBe(saves);
          // The user's rebuild choice is a standing request, so it is tried again, silently.
          expect(yield* Ref.get(calls)).toBe(by === "you" ? 2 : 1);
        }
      }),
    ),
  ),
);

it.live("puts AI's edit back on an item reopened for the user, so it can still be locked", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settle-reopened-draft-" });
        const world = yield* makeWorld(
          root,
          { "a.txt": "base\n" },
          { "a.txt": "ours\n" },
          { "a.txt": "upstream\n" },
          (fork) => [itemAt(fork, "a.txt")],
        );
        const result = yield* put(world, "mine\n");
        const run = { ...world.run, items: [decided(world.run.items[0]!, result)] };
        yield* Ref.set(world.current, run);
        const reopened = yield* provide(world, reopenForUser(run, "a.txt"));
        writeFiles(world.folder, { "a.txt": "AI edit\n" });
        const settled = yield* settle(world, reopened);
        expect(indexState(world.folder, "a.txt")).toBe("unmerged");
        expect(settled.items[0]).toMatchObject({ assigned: "you", draft: result });
        expect(settled.activity.at(-1)?.text).toContain("a.txt");

        const item = Struct.omit(settled.items[0]!, ["draft", "assigned"]);
        const done = { ...settled, items: [decided(item, result)] };
        yield* Ref.set(world.current, done);
        const locked = yield* provide(world, lockItems(done, "all"));
        expect(locked.items[0]?.locked).toBe(true);
        expect(NodeFS.readFileSync(NodePath.join(world.folder, "a.txt"), "utf8")).toBe("mine\n");
      }),
    ),
  ),
);

const twoChanges = (first: string, second: string) => `${first}\nk1\nk2\nk3\n${second}\n`;

it.live("puts back an AI result that lost the lines of a locked change", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settle-lost-pick-" });
        const world = yield* makeWorld(
          root,
          { "a.txt": twoChanges("base1", "base2") },
          { "a.txt": twoChanges("ours1", "ours2") },
          { "a.txt": twoChanges("up1", "up2") },
          (fork) => [itemAt(fork, "a.txt")],
        );
        yield* Ref.set(world.current, world.run);
        const filled = yield* provide(world, reapply(world.run));
        const [first, second] = filled.items[0]!.changes;
        const picks = yield* put(
          world,
          JSON.stringify({ [first!.id]: { id: first!.id, choice: "ours" } }),
        );
        const partly = {
          ...filled.items[0]!,
          picks,
          changes: [{ ...first!, choice: "ours" as const, locked: true as const }, second!],
        };
        const run = { ...filled, items: [partly] };
        const readFile = () => NodeFS.readFileSync(NodePath.join(world.folder, "a.txt"), "utf8");

        writeFiles(world.folder, { "a.txt": twoChanges("up1", "AI2") });
        const refused = yield* settle(world, run);
        expect(refused.items[0]).toEqual(partly);
        expect(indexState(world.folder, "a.txt")).toBe("unmerged");
        expect(refused.activity.at(-1)?.text).toContain("a.txt");

        writeFiles(world.folder, { "a.txt": twoChanges("ours1", "AI2") });
        const accepted = yield* settle(world, run);
        expect(accepted.items[0]?.decision).toMatchObject({ by: "ai", choice: "custom" });

        writeFiles(world.folder, { "a.txt": twoChanges("up1", "AI2") });
        const again = yield* settle(world, accepted);
        expect(again.items[0]).toEqual(accepted.items[0]);
        expect(readFile()).toBe(twoChanges("ours1", "AI2"));
      }),
    ),
  ),
);

it.live("does not take the result of a cut-off lock for AI's after the user took it back", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        for (const takenBack of ["cleared", "left for AI"] as const) {
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settle-cut-off-lock-" });
          const world = yield* makeWorld(
            root,
            { "a.txt": "base\n" },
            { "a.txt": "ours\n" },
            { "a.txt": "upstream\n" },
            (fork) => [itemAt(fork, "a.txt")],
          );
          const result = yield* put(world, "mine\n");
          const run = { ...world.run, items: [decided(world.run.items[0]!, result)] };
          yield* Ref.set(world.current, run);
          yield* provide(world, lockItems(run, "all")).pipe(
            Effect.provideService(GitVcsDriver.GitVcsDriver, failingOnce(world, "update-index")),
            Effect.flip,
          );
          const item = world.run.items[0]!;
          const open = takenBack === "cleared" ? item : { ...item, assigned: "ai" as const };
          const settled = yield* settle(world, { ...run, items: [open] });
          expect(settled.items[0]).toEqual(open);
          expect(indexState(world.folder, "a.txt")).toBe("unmerged");
        }
      }),
    ),
  ),
);

it.live("keeps the entries of the restores it did when a settle fails halfway", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settle-halfway-" });
        const world = yield* makeWorld(
          root,
          { "a.txt": "base\n", "b.txt": "base\n" },
          { "a.txt": "ours\n", "b.txt": "ours\n" },
          { "a.txt": "upstream\n", "b.txt": "upstream\n" },
          (fork) => [itemAt(fork, "a.txt"), itemAt(fork, "b.txt")],
        );
        const result = yield* put(world, "mine\n");
        const items = world.run.items.map((item) => ({
          ...decided(item, result),
          locked: true as const,
        }));
        const run = { ...world.run, items };
        writeFiles(world.folder, { "a.txt": "AI a\n", "b.txt": "AI b\n" });
        yield* Ref.set(world.current, run);
        yield* provide(world, settleFromFolder(run)).pipe(
          Effect.provideService(GitVcsDriver.GitVcsDriver, failingOnce(world, "b.txt")),
          Effect.flip,
        );
        const stored = yield* Ref.get(world.current);
        expect(stored.activity.map((entry) => entry.text)).toEqual([
          expect.stringContaining("a.txt"),
        ]);
      }),
    ),
  ),
);

it.live("keeps picks of changes that survive moved inputs while one is still open", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        for (const picked of [1, 2]) {
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-reapply-kept-picks-" });
          const world = yield* makeWorld(
            root,
            { "a.txt": twoChanges("base1", "base2") },
            { "a.txt": twoChanges("ours1", "ours2") },
            { "a.txt": twoChanges("up1", "up2") },
            (fork) => [itemAt(fork, "a.txt")],
          );
          yield* Ref.set(world.current, world.run);
          const filled = yield* provide(world, reapply(world.run));
          const item = filled.items[0]!;
          const chosen = item.changes.slice(0, picked);
          const picks = yield* put(
            world,
            JSON.stringify(
              Object.fromEntries(chosen.map(({ id }) => [id, { id, choice: "ours" }])),
            ),
          );
          const moved = {
            ...item,
            picks,
            inputs: { ...item.inputs, base: item.inputs.ours },
            changes: item.changes.map((change, index) =>
              index < picked ? { ...change, choice: "ours" as const } : change,
            ),
          };
          const run = { ...filled, items: [moved] };
          yield* Ref.set(world.current, run);
          const reapplied = yield* provide(world, reapply(run));
          const after = reapplied.items[0]!;
          expect(after.changes.map((change) => change.choice)).toEqual(
            picked === 1 ? ["ours", undefined] : [undefined, undefined],
          );
          const saved = world.blobs.get(after.picks ?? "");
          const ids =
            saved === undefined ? [] : Object.keys(JSON.parse(String(Buffer.from(saved))));
          expect(ids).toEqual(picked === 1 ? [chosen[0]!.id] : []);
        }
      }),
    ),
  ),
);
