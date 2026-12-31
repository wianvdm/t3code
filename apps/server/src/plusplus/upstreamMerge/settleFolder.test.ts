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
import type * as Scope from "effect/Scope";

import * as ServerConfig from "../../config.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { GitVcsDriver, ProcessRunner } from "../facade.server.ts";
import { applyResults, lockItems, readFolder, restorePrepared } from "./applyDecisions.ts";
import { RunStore, Script, ScriptFailed, type SpawnedChild } from "./modules.ts";
import {
  type Column,
  reapply,
  reopenForAi,
  reopenForUser,
  type Row,
  settleFromFolder,
} from "./settleFolder.ts";

const AT = "2026-01-01T00:00:00.000Z";
/** The lines that count only for the step the run is in, as the merge page picks them. */
const stepLines = ({ activity, stepStartedAt }: Run) =>
  activity
    .filter(({ at, text }) => isImportantActivity(text) === "step" && at >= stepStartedAt)
    .map(({ text }) => text);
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

/** Going on to the checks, and every pass of them, locks all first: it says the reason and stops. */
const expectLockRefused = Effect.fnUntraced(function* (world: World, run: Run, reason: string) {
  expect(git(world.folder, "ls-files", "--unmerged", "pnpm-lock.yaml")).not.toBe("");
  const refusal = yield* provide(world, lockItems(run, "all")).pipe(
    Effect.provideService(Script, failingScript(reason)),
    Effect.flip,
  );
  expect(refusal.message).toContain(reason);
});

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
        const listed = { whole: false, labels: ["upstream"] };
        const cases = [
          {
            purpose: "items",
            fix: "AI fix\n",
            before: undefined,
            after: undefined,
            state: "working",
          },
          {
            purpose: "checks",
            fix: "AI fix\n",
            before: undefined,
            after: listed,
            state: "working",
          },
          { purpose: "ci", fix: "upstream\nAI fix\n", before: listed, after: undefined },
          {
            purpose: "checks",
            fix: "a fix by hand\n",
            before: undefined,
            after: listed,
            state: "waiting",
          },
        ] as const;
        for (const { purpose, fix, before, after, ...more } of cases) {
          const state = "state" in more ? more.state : "finished";
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settle-locked-" });
          const world = yield* makeWorld(
            root,
            { "a.txt": "base\n" },
            { "a.txt": "ours\n" },
            { "a.txt": "upstream\n" },
            (fork) => [itemAt(fork, "a.txt")],
          );
          const original = yield* put(world, "original decision\n");
          const plain = decided(world.run.items[0]!, original);
          const decision = { ...plain.decision!, ...(before ? { skipped: before } : {}) };
          const item = { ...plain, decision, locked: true as const };
          const check = {
            id: "check",
            label: "server tests",
            state: "failed" as const,
            findings: [{ path: "a.txt", message: "failed here" }],
          };
          const run: Run = {
            ...world.run,
            items: [item],
            ai: { threadId: "thread-1" as never, purpose, state, requests: [] },
            checks: { state: "failed", results: [check] },
            ship: { stage: "ci-failed", requiredChecks: [check] },
          };
          yield* provide(world, applyResults(world.run, [{ path: "a.txt", result: original }]));
          writeFiles(world.folder, { "a.txt": fix });
          const settled = yield* settle(world, run);
          const fixed = yield* put(world, fix);
          const expected = purpose === "items" ? original : fixed;
          expect(settled.items[0]?.decision).toMatchObject({
            by: "you",
            choice: "custom",
            result: expected,
          });
          expect(settled.items[0]?.decision?.skipped, purpose).toEqual(after);
          expect(NodeFS.readFileSync(NodePath.join(world.folder, "a.txt"), "utf8")).toBe(
            purpose === "items" ? "original decision\n" : fix,
          );
          const [first, second, ...others] = settled.activity;
          const [entry, overruled] = purpose === "items" ? [second, first] : [first, second];
          expect(others).toEqual([]);
          expect(entry?.text).toContain("a.txt");
          expect(entry?.by).toBe(purpose === "items" ? "app" : "ai");
          if (purpose === "items") {
            expect(overruled?.text).toContain("put its saved state back over an edit");
            continue;
          }
          expect(entry?.text).toContain("server tests");
          const id = /a\.txt \(git show ([0-9a-f]+)\)/u.exec(overruled?.text ?? "")?.[1] ?? "none";
          expect(overruled?.text).toBe(
            activityText.decidedChanged(`a.txt (git show ${id})`, {
              checkout: world.fork,
              inAiTurn: state === "working",
            }),
          );
          expect(isImportantActivity(overruled?.text ?? "")).toBe("always");
          expect(git(world.fork, "show", id)).toBe("original decision");
          expect((yield* settle(world, settled)).activity).toHaveLength(2);

          writeFiles(world.folder, { "a.txt": `${fix}again\n` });
          const again = (yield* settle(world, settled)).activity.at(-1)?.text ?? "";
          const next = /a\.txt \(git show ([0-9a-f]+)\)/u.exec(again)?.[1] ?? "none";
          expect(git(world.fork, "show", next)).toBe(fix.trim());
        }
      }),
    ),
  ),
);

it.live("keeps listing a deleted file that was kept, after AI edited it", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const skipped = { whole: true, labels: ["Upstream removed this file"] };
        for (const by of ["ai", "you"] as const) {
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settle-kept-deleted-" });
          const world = yield* makeWorld(
            root,
            { "a.txt": "base\n" },
            { "a.txt": "ours\n" },
            { "a.txt": null },
            (fork) => [itemAt(fork, "a.txt")],
          );
          const ours = yield* put(world, "ours\n");
          const kept = decided(world.run.items[0]!, ours, "you", "ours");
          const locked = {
            ...kept,
            decision: { ...kept.decision!, skipped },
            locked: true as const,
          };
          // Undecided: AI keeps the file itself. Locked: AI edits it for a check.
          const item = by === "ai" ? world.run.items[0]! : locked;
          const purpose = by === "ai" ? ("items" as const) : ("checks" as const);
          const step = by === "ai" ? ("ai" as const) : ("checks" as const);
          writeFiles(world.folder, { "a.txt": "AI kept it\n" });
          const run = { ...world.run, step, ai: { ...AI_RUN, purpose }, items: [item] };
          const settled = yield* settle(world, run);
          expect(settled.items[0]?.decision, by).toMatchObject({ by, skipped });
        }
      }),
    ),
  ),
);

it.live("keeps what a file locked as ours left out of upstream, after AI's check fix", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cases = [
          {
            sides: ["a\nb\nc\n", "a\nfork\nc\n", "a\nc\n"],
            fix: "a\nfork\nc\nfixed\n",
            label: "fork",
            whole: false,
          },
          {
            sides: ["base\0", "ours\0", "upstream\0"],
            fix: "fixed\0",
            label: "a binary change",
            whole: true,
          },
        ];
        for (const { sides, fix, label, whole } of cases) {
          const [base = "", ours = "", upstream = ""] = sides;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settle-locked-ours-" });
          const world = yield* makeWorld(
            root,
            { "a.txt": base },
            { "a.txt": ours },
            { "a.txt": upstream },
            (fork) => [itemAt(fork, "a.txt")],
          );
          const kept = decided(world.run.items[0]!, yield* put(world, ours), "you", "ours");
          const decision = { ...kept.decision!, skipped: { whole: true, labels: [label] } };
          const item = { ...kept, decision, locked: true as const };
          writeFiles(world.folder, { "a.txt": fix });
          const ai = { ...AI_RUN, purpose: "checks" as const };
          const run = { ...world.run, step: "checks" as const, ai, items: [item] };
          const settled = yield* settle(world, run);
          expect(settled.items[0]?.decision?.result, label).toBe(yield* put(world, fix));
          expect(settled.items[0]?.decision?.skipped).toEqual({ whole, labels: [label] });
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
          expect.stringMatching(/^The app put its saved state back .*a\.txt/u),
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

it.live.each([
  { name: "without an AI turn", state: "finished", step: "checks" },
  { name: "in AI's own turn", state: "working", step: "ai" },
] as const)("names a decided file that is back at the fork's version $name", ({ state, step }) =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settle-back-" });
        const paths = ["changed.txt", "first.txt", "kept.txt", "removed.txt"];
        const filled = (text: string) => Object.fromEntries(paths.map((path) => [path, text]));
        const world = yield* makeWorld(
          root,
          filled("base\n"),
          filled("ours\n"),
          filled("upstream\n"),
          (fork) => paths.map((path) => itemAt(fork, path)),
        );
        writeFiles(world.folder, {
          "changed.txt": "AI's text\n",
          "first.txt": "ours\n",
          "kept.txt": "AI's text\n",
          "removed.txt": null,
        });
        const first = yield* settle(world, world.run);
        expect(first.items.every(({ decision }) => decision?.by === "ai")).toBe(true);
        expect(first.activity).toEqual([]);

        git(world.folder, "checkout", "HEAD", "--", "changed.txt", "removed.txt");
        const ai = { threadId: ThreadId.make("thread-1"), purpose: "items", requests: [] } as const;
        const settled = yield* settle(world, { ...first, step, ai: { ...ai, state } });
        const choices = settled.items.map(({ decision }) => decision?.choice);
        expect(choices).toEqual(["ours", "ours", "custom", "ours"]);
        const [line, ...others] = settled.activity.map(({ text }) => text);
        expect(others).toEqual([]);
        if (state === "working") {
          expect(line).toBe(activityText.nowOurs("changed.txt, removed.txt"));
          return;
        }
        const id = /changed\.txt \(git show ([0-9a-f]+)\)/u.exec(line ?? "")?.[1] ?? "none";
        const files = `changed.txt (git show ${id}), removed.txt (there was no file before)`;
        expect(line).toBe(activityText.backAtOurs(files, world.fork));
        expect(git(world.fork, "show", id)).toBe("AI's text");
        expect((yield* settle(world, settled)).activity).toHaveLength(1);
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
            expect(stepLines(settled)).toEqual([
              "Could not rebuild pnpm-lock.yaml: registry unavailable",
            ]);
            // Open again, and in conflict for the merge state check and the merge commit.
            expect(git(world.folder, "ls-files", "--unmerged", "pnpm-lock.yaml")).not.toBe("");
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
        expect(stepLines(settled)).toEqual(["Some decisions could not be locked: offline"]);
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
              // Due: the choice stays and holds no result until a rebuild works.
              expect(lockfile?.decision?.result).toBeNull();
              expect(lockfile?.revision).toBe(2);
              expect(stepLines(reapplied)).toEqual([
                "Could not rebuild pnpm-lock.yaml: cannot rebuild",
              ]);
              yield* expectLockRefused(world, reapplied, "cannot rebuild");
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
              expect(stepLines(settled)).toEqual([
                "Could not refresh the lockfile: refresh offline",
              ]);
              expect(settled.items[1]?.decision?.result).toBeNull();
              yield* expectLockRefused(world, settled, "refresh offline");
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
          ai: { ...AI_RUN, purpose: "items" as const, state: "working" as const },
        };
        writeFiles(world.folder, { "package.json": "ours\n", "pnpm-lock.yaml": "AI lock\n" });
        yield* Ref.set(world.current, run);
        const calls = yield* Ref.make(0);
        const settled = yield* runWith(world, countingScript(world, calls), settleFromFolder(run));
        expect(settled.items[1]?.decision).toMatchObject({ by: "ai", choice: "rebuild" });
        expect(readLock(world)).toBe("rebuilt lock\n");
        expect(yield* Ref.get(calls)).toBe(1);
        expect(settled.items[1]?.revision).toBe(1);
        expect(settled.activity).toEqual([]);

        // Outside its turn the text is not from an install of AI's.
        const waiting: Run = { ...settled, ai: { ...AI_RUN, purpose: "items" } };
        writeFiles(world.folder, { "pnpm-lock.yaml": "by hand\n" });
        const later = yield* runWith(world, countingScript(world, calls), settle(world, waiting));
        const line = later.activity.at(-1)?.text ?? "";
        const id = /pnpm-lock\.yaml \(git show ([0-9a-f]+)\)/u.exec(line)?.[1] ?? "none";
        expect(git(world.fork, "show", id)).toBe("by hand");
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
          // The user's locked one is saved as due with the manifest, then saved again when made.
          expect(settled.items[1]?.revision).toBe(by === "you" ? 2 : 1);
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
          expect(second.items).toEqual(first.items);
          expect(second.activity).toEqual(first.activity);
          expect(yield* Ref.get(world.saves)).toBe(saves);
          // The user's rebuild choice is a standing request, so it is tried again, silently.
          expect(yield* Ref.get(calls)).toBe(by === "you" ? 2 : 1);

          if (by !== "you") continue;
          const old = second.activity.map((entry) => ({
            ...entry,
            at: "2025-12-31T00:00:00.000Z",
          }));
          const later: Run = { ...second, step: "checks", activity: old };
          expect(stepLines(later)).toEqual([]);
          yield* Ref.set(world.current, later);
          const third = yield* runWith(world, script, settleFromFolder(later));
          expect(stepLines(third)).toEqual(["Some decisions could not be locked: offline"]);
          expect(third.activity).toHaveLength(old.length + 1);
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

/** A check pass that ran to its end is on record. */
const PASSED_ONCE = {
  state: "failed" as const,
  results: [{ id: "test", label: "tests", state: "failed" as const, endedAt: AT, findings: [] }],
};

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
        const run = { ...filled, step: "ai" as const, items: [partly] };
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

const failingSaveOnce = (world: World): RunStore["Service"] => {
  let failed = false;
  return {
    ...world.store,
    change: (...args) => {
      if (failed) return world.store.change(...args);
      failed = true;
      return Effect.fail(new MergeFailure({ code: "operation_failed", message: "injected" }));
    },
  };
};

const cutOffLock = (world: World, run: Run, cut: "update-index" | "checkout-index" | "save") => {
  const lock = lockItems(run, "all");
  if (cut === "save") {
    return lock.pipe(Effect.provideService(RunStore, failingSaveOnce(world)), Effect.flip);
  }
  return provide(world, lock).pipe(
    Effect.provideService(GitVcsDriver.GitVcsDriver, failingOnce(world, cut)),
    Effect.flip,
  );
};

it.live("does not take the result of a cut-off lock for AI's after the user took it back", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cases = (["update-index", "checkout-index", "save"] as const).flatMap((cut) =>
          (["cleared", "left for AI"] as const).map((takenBack) => ({ cut, takenBack })),
        );
        for (const { cut, takenBack } of cases) {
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
          yield* cutOffLock(world, run, cut);
          const item = world.run.items[0]!;
          const open = takenBack === "cleared" ? item : { ...item, assigned: "ai" as const };
          const settled = yield* settle(world, { ...run, items: [open] });
          expect(settled.items[0], cut).toEqual(open);
          expect(indexState(world.folder, "a.txt"), cut).toBe("unmerged");
          expect(settled.activity.at(-1)?.text, cut).toContain("a.txt");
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
        const cutAfterCheckout: World["driver"] = {
          ...world.driver,
          execute: (input) => {
            const isCut = input.args.includes("checkout") && input.args.includes("b.txt");
            const error = new GitCommandError({
              operation: "test",
              command: "git checkout",
              cwd: input.cwd,
              detail: "injected kill",
            });
            return world.driver
              .execute(input)
              .pipe(Effect.tap(() => (isCut ? Effect.fail(error) : Effect.void)));
          },
        };
        yield* provide(world, settleFromFolder(run)).pipe(
          Effect.provideService(GitVcsDriver.GitVcsDriver, cutAfterCheckout),
          Effect.flip,
        );
        const stored = yield* Ref.get(world.current);
        // The second restore wrote over its file and then failed.
        expect(NodeFS.readFileSync(NodePath.join(world.folder, "b.txt"), "utf8")).not.toBe(
          "AI b\n",
        );
        expect(stored.activity.map((entry) => entry.text)).toEqual([
          expect.stringMatching(/^The app put its saved state back .*a\.txt/u),
          expect.stringMatching(/^The app put its saved state back .*b\.txt/u),
          expect.stringContaining("a.txt"),
        ]);
      }),
    ),
  ),
);

it.live("keeps picks alone while their changes all survive moved inputs", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const { world, item, run } = yield* makePartlyLocked(conflictsInTwoPlaces, "ours");
        const moved = { ...item, inputs: { ...item.inputs, base: item.inputs.ours } };
        const before = { ...run, items: [moved] };
        yield* Ref.set(world.current, before);
        const after = (yield* provide(world, reapply(before))).items[0]!;
        expect(after.changes.map((change) => change.choice)).toEqual(["ours", undefined]);
        const saved = world.blobs.get(after.picks ?? "");
        expect(Object.keys(JSON.parse(String(Buffer.from(saved ?? []))))).toEqual([
          item.changes[0]!.id,
        ]);
      }),
    ),
  ),
);

const conflictsInTwoPlaces = {
  base: twoChanges("base1", "base2"),
  ours: twoChanges("ours1", "ours2"),
  upstream: twoChanges("up1", "up2"),
};

/** One file with two conflicts, the first chosen as given and locked, while AI resolves. */
const makePartlyLocked = Effect.fnUntraced(function* (
  sides: typeof conflictsInTwoPlaces,
  choice: "ours" | "upstream",
) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settle-partly-locked-" });
  const world = yield* makeWorld(
    root,
    { "a.txt": sides.base },
    { "a.txt": sides.ours },
    { "a.txt": sides.upstream },
    (fork) => [itemAt(fork, "a.txt")],
  );
  yield* Ref.set(world.current, world.run);
  const filled = yield* provide(world, reapply(world.run));
  const [first, second] = filled.items[0]!.changes;
  const picks = yield* put(world, JSON.stringify({ [first!.id]: { id: first!.id, choice } }));
  const item = {
    ...filled.items[0]!,
    picks,
    changes: [{ ...first!, choice, locked: true as const }, second!],
  };
  return { world, item, run: { ...filled, step: "ai" as const, items: [item] } };
});

it.live("keeps a check fix that replaces a locked line, by AI and by the user", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        for (const fixedBy of ["ai", "you"] as const) {
          const { world, run } = yield* makePartlyLocked(conflictsInTwoPlaces, "ours");
          writeFiles(world.folder, { "a.txt": twoChanges("ours1", "AI2") });
          const resolved = yield* settle(world, run);
          expect(resolved.items[0]?.decision?.by).toBe("ai");

          const fix = twoChanges("fixed1", "AI2");
          writeFiles(world.folder, { "a.txt": fix });
          // The user's saved fix makes the item theirs before it is written; AI's does not.
          const saved = yield* put(world, fix);
          const item = resolved.items[0]!;
          const items = fixedBy === "ai" ? [item] : [decided(item, saved)];
          const purpose = fixedBy === "ai" ? ("checks" as const) : ("items" as const);
          const checking = {
            ...resolved,
            items,
            step: "checks" as const,
            ai: { ...AI_RUN, purpose },
            checks: PASSED_ONCE,
          };
          const settled = yield* settle(world, checking);
          const after = NodeFS.readFileSync(NodePath.join(world.folder, "a.txt"), "utf8");
          expect(after, fixedBy).toBe(fix);
          expect(settled.items[0]?.decision?.by).toBe(fixedBy);
          const result = world.blobs.get(settled.items[0]?.decision?.result ?? "");
          expect(String(Buffer.from(result ?? []))).toBe(fix);
        }
      }),
    ),
  ),
);

it.live("refuses an AI result that holds more of a locked change than the pick", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const cases = [
          {
            name: "both kept where one side was locked",
            sides: conflictsInTwoPlaces,
            choice: "ours" as const,
            written: twoChanges("up1\nours1", "AI2"),
          },
          {
            name: "lines an empty pick removed",
            sides: { ...conflictsInTwoPlaces, upstream: "k1\nk2\nk3\nup2\n" },
            choice: "upstream" as const,
            written: twoChanges("ours1", "AI2"),
          },
        ];
        for (const { name, sides, choice, written } of cases) {
          const { world, item, run } = yield* makePartlyLocked(sides, choice);
          writeFiles(world.folder, { "a.txt": written });
          const settled = yield* settle(world, run);
          expect(settled.items[0], name).toEqual(item);
          expect(indexState(world.folder, "a.txt"), name).toBe("unmerged");
        }
      }),
    ),
  ),
);

it.live("accepts AI's result when a line of the refused side stands in another change too", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const sides = {
          base: twoChanges("base1", "base2"),
          ours: twoChanges("ours1", "ours2\n}"),
          upstream: twoChanges("}", "up2\n}"),
        };
        const { world, run } = yield* makePartlyLocked(sides, "ours");
        writeFiles(world.folder, { "a.txt": twoChanges("ours1", "AI2\n}") });
        const settled = yield* settle(world, run);
        expect(settled.items[0]?.decision?.by).toBe("ai");
      }),
    ),
  ),
);

it.live("names only changes upstream made when AI kept the fork's file", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settle-skipped-ours-" });
        const world = yield* makeWorld(
          root,
          { "a.txt": twoChanges("base1", "base2") },
          { "a.txt": twoChanges("fork only", "base2") },
          { "a.txt": twoChanges("base1", "upstream only") },
          (fork) => [itemAt(fork, "a.txt")],
        );
        yield* Ref.set(world.current, world.run);
        const filled = yield* provide(world, reapply(world.run));
        expect(filled.items[0]!.changes).toHaveLength(2);
        writeFiles(world.folder, { "a.txt": twoChanges("fork only", "base2") });
        const settled = yield* settle(world, filled);
        expect(settled.items[0]?.decision).toMatchObject({
          choice: "ours",
          skipped: { whole: true, labels: ["upstream only"] },
        });
      }),
    ),
  ),
);

/** A commit on the fork's branch, which the next rebuild merges from. */
const moveMain = (world: World, run: Run, text: string): Run => {
  writeFiles(world.fork, { "a.txt": text });
  git(world.fork, "commit", "-q", "-m", "main moved");
  return { ...run, pins: { ...run.pins, baseSha: git(world.fork, "rev-parse", "HEAD") } };
};

it.live("keeps the typed text of a change that moved inputs altered, as the draft", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const { world, item, run } = yield* makePartlyLocked(conflictsInTwoPlaces, "ours");
        const [first, second] = item.changes;
        const typed = { [second!.id]: { id: second!.id, choice: "custom", text: "foo" } };
        const picks = yield* put(world, JSON.stringify(typed));
        const changes = [
          Struct.omit(first!, ["choice", "locked"]),
          { ...second!, choice: "custom" as const },
        ];
        const before = moveMain(
          world,
          { ...run, items: [{ ...item, picks, changes }] },
          twoChanges("ours1", "moved2"),
        );
        yield* Ref.set(world.current, before);
        const after = (yield* provide(world, reapply(before))).items[0]!;
        expect(after.decision).toBeUndefined();
        expect(after.picks).toBeUndefined();
        expect(after.changes.map((change) => change.choice)).toEqual([undefined, undefined]);
        const draft = world.blobs.get(after.draft ?? "");
        // The first change was still open, so it reads as the fork had it.
        expect(String(Buffer.from(draft ?? []))).toBe(twoChanges("ours1", "foo"));
      }),
    ),
  ),
);

it.live("makes the picks the draft when moved inputs leave no change open", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const { world, item, run } = yield* makePartlyLocked(conflictsInTwoPlaces, "ours");
        const [first, second] = item.changes;
        const chosen = {
          [first!.id]: { id: first!.id, choice: "custom", text: "typed" },
          [second!.id]: { id: second!.id, choice: "upstream" },
        };
        const picks = yield* put(world, JSON.stringify(chosen));
        const changes = [
          { ...first!, choice: "custom" as const },
          { ...second!, choice: "upstream" as const },
        ];
        // Main moves a line outside both changes, which the draft must not take over.
        const before = moveMain(
          world,
          { ...run, items: [{ ...item, picks, changes }] },
          "ours1\nk1\nmoved\nk3\nours2\n",
        );
        yield* Ref.set(world.current, before);
        const after = (yield* provide(world, reapply(before))).items[0]!;
        expect(after.decision).toBeUndefined();
        expect(after.picks).toBeUndefined();
        expect(after.changes.map((change) => change.choice)).toEqual([undefined, undefined]);
        expect(after.changes.some((change) => change.locked)).toBe(false);
        const draft = world.blobs.get(after.draft ?? "");
        expect(String(Buffer.from(draft ?? []))).toBe(twoChanges("typed", "up2"));
      }),
    ),
  ),
);

it.live("drops the old picks when moved inputs turn a decision into the draft", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const { world, item, run } = yield* makePartlyLocked(conflictsInTwoPlaces, "upstream");
        const fix = yield* put(world, twoChanges("fixed1", "fixed2"));
        const chosen = item.changes.map(({ id }) => [id, { id, choice: "upstream" }]);
        const picks = yield* put(world, JSON.stringify(Object.fromEntries(chosen)));
        const changes = item.changes.map((change) => ({ ...change, choice: "upstream" as const }));
        const fixed = { ...decided(item, fix), picks, changes };
        const before = moveMain(world, { ...run, items: [fixed] }, twoChanges("ours1", "moved2"));
        yield* Ref.set(world.current, before);
        const after = (yield* provide(world, reapply(before))).items[0]!;
        expect(after.draft).toBe(fix);
        expect(after.picks).toBeUndefined();
        expect(after.changes.map((change) => change.choice)).toEqual([undefined, undefined]);
        expect(after.changes.some((change) => change.locked)).toBe(false);
      }),
    ),
  ),
);

it.live("regenerates the lockfile once after a fix replaced a locked manifest", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const world = yield* makeLockWorld("t3-settle-fixed-manifest-");
        const calls = yield* Ref.make(0);
        const script = countingScript(world, calls);
        const mine = yield* put(world, "mine\n");
        const run = {
          ...world.run,
          items: [
            decided(world.run.items[0]!, mine),
            decided(world.run.items[1]!, null, "you", "rebuild"),
          ],
        };
        yield* Ref.set(world.current, run);
        const locked = yield* runWith(world, script, lockItems(run, "all"));
        yield* Ref.set(calls, 0);

        // What saveFix of the checks leaves: the new result saved, written and staged.
        const fixed = yield* put(world, "fixed\n");
        const [manifest, lockfile] = locked.items;
        const items = [
          { ...manifest!, decision: { ...manifest!.decision!, result: fixed } },
          lockfile!,
        ];
        const saved = { ...locked, step: "checks" as const, items };
        writeFiles(world.folder, { "package.json": "fixed\n" });
        yield* Ref.set(world.current, saved);
        const settled = yield* runWith(world, script, settleFromFolder(saved));
        expect(yield* Ref.get(calls)).toBe(1);
        yield* runWith(world, script, settleFromFolder(settled));
        expect(yield* Ref.get(calls)).toBe(1);
      }),
    ),
  ),
);

/** a.txt locked on "mine" and in the folder, as the lock left it. */
const readA = (world: World) => NodeFS.readFileSync(NodePath.join(world.folder, "a.txt"), "utf8");

const makeLockedWorld = Effect.fnUntraced(function* (by: "you" | "ai") {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settle-cut-off-fix-" });
  const world = yield* makeWorld(
    root,
    { "a.txt": "base\n" },
    { "a.txt": "ours\n" },
    { "a.txt": "upstream\n" },
    (fork) => [itemAt(fork, "a.txt")],
  );
  const mine = yield* put(world, "mine\n");
  const run = { ...world.run, items: [decided(world.run.items[0]!, mine)] };
  yield* Ref.set(world.current, run);
  const locked = yield* provide(world, lockItems(run, "all"));
  const item = locked.items[0]!;
  const decision = { ...item.decision!, by };
  const items = [{ ...item, decision }];
  return { world, run: { ...locked, step: "checks" as const, items } };
});

/** What saveFix of the checks saves before it writes anything. */
const withSavedResult = (run: Run, path: string, result: Sha): Run => ({
  ...run,
  items: run.items.map((item) =>
    item.path === path ? { ...item, decision: { ...item.decision!, result } } : item,
  ),
});

it.live("writes a saved fix that was cut off before the file when locking", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        for (const by of ["you", "ai"] as const) {
          const { world, run } = yield* makeLockedWorld(by);
          const fixed = yield* put(world, "fixed\n");
          const saved = withSavedResult(run, "a.txt", fixed);
          yield* Ref.set(world.current, saved);
          const locked = yield* provide(world, lockItems(saved, "all"));
          expect(readA(world), by).toBe("fixed\n");
          expect(git(world.folder, "show", ":a.txt"), by).toBe("fixed");
          expect(locked.items, by).toEqual(saved.items);
        }
      }),
    ),
  ),
);

it.live("keeps a saved fix that was cut off before the file when settling a check", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        for (const purpose of ["checks", "ci"] as const) {
          const { world, run } = yield* makeLockedWorld("you");
          const fixed = yield* put(world, "fixed\n");
          const saved = {
            ...withSavedResult(run, "a.txt", fixed),
            ai: { ...AI_RUN, purpose },
          };
          const settled = yield* settle(world, saved);
          expect(settled.items, purpose).toEqual(saved.items);
          expect(readA(world), purpose).toBe("fixed\n");
          expect(git(world.folder, "show", ":a.txt"), purpose).toBe("fixed");
        }
      }),
    ),
  ),
);

it.live("leaves AI's edit of a locked file alone when locking, and settles it", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const { world, run } = yield* makeLockedWorld("you");
        NodeFS.writeFileSync(NodePath.join(world.folder, "a.txt"), "AI fix\n");
        yield* Ref.set(world.current, run);
        const locked = yield* provide(world, lockItems(run, "all"));
        expect(readA(world)).toBe("AI fix\n");
        const settled = yield* settle(world, { ...locked, ai: { ...AI_RUN, purpose: "checks" } });
        const saved = world.blobs.get(settled.items[0]?.decision?.result ?? "");
        expect(String(Buffer.from(saved ?? []))).toBe("AI fix\n");
        expect(readA(world)).toBe("AI fix\n");
      }),
    ),
  ),
);

it.live("keeps AI's accepted fix when the save of the settle is cut off", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const { world, run } = yield* makeLockedWorld("you");
        const checking = { ...run, ai: { ...AI_RUN, purpose: "checks" as const } };
        writeFiles(world.folder, { "a.txt": "AI fix\n" });
        yield* Ref.set(world.current, checking);
        yield* settleFromFolder(checking).pipe(
          Effect.provideService(RunStore, failingSaveOnce(world)),
          Effect.flip,
        );
        const settled = yield* settle(world, checking);
        const saved = world.blobs.get(settled.items[0]?.decision?.result ?? "");
        expect(String(Buffer.from(saved ?? []))).toBe("AI fix\n");
        expect(readA(world)).toBe("AI fix\n");
      }),
    ),
  ),
);

it.live("regenerates the lockfile once after writing back a cut-off manifest fix", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        for (const through of ["lock", "settle"] as const) {
          const world = yield* makeLockWorld("t3-settle-cut-off-manifest-");
          const calls = yield* Ref.make(0);
          const script = countingScript(world, calls);
          const mine = yield* put(world, "mine\n");
          const run = {
            ...world.run,
            items: [
              decided(world.run.items[0]!, mine),
              decided(world.run.items[1]!, null, "you", "rebuild"),
            ],
          };
          yield* Ref.set(world.current, run);
          const locked = yield* runWith(world, script, lockItems(run, "all"));
          yield* Ref.set(calls, 0);
          const fixed = yield* put(world, "fixed\n");
          const saved = withSavedResult(locked, "package.json", fixed);
          yield* Ref.set(world.current, saved);
          yield* through === "lock"
            ? runWith(world, script, lockItems(saved, "all"))
            : runWith(world, script, settleFromFolder({ ...saved, step: "checks" }));
          expect(git(world.folder, "show", ":package.json"), through).toBe("fixed");
          expect(yield* Ref.get(calls), through).toBe(1);
        }
      }),
    ),
  ),
);

/** The first save happens, and the process dies before anything after it. */
const dyingAfterSave = (world: World): RunStore["Service"] => {
  let died = false;
  return {
    ...world.store,
    change: (...args) => {
      if (died) return world.store.change(...args);
      died = true;
      return world.store
        .change(...args)
        .pipe(
          Effect.andThen(
            Effect.fail(new MergeFailure({ code: "operation_failed", message: "injected" })),
          ),
        );
    },
  };
};

it.live("rebuilds the lockfile after a cut right after the save that changed a manifest", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const world = yield* makeLockWorld("t3-settle-due-lock-");
        const calls = yield* Ref.make(0);
        const script = countingScript(world, calls);
        const mine = yield* put(world, "mine\n");
        const run = {
          ...world.run,
          items: [
            decided(world.run.items[0]!, mine),
            decided(world.run.items[1]!, null, "you", "rebuild"),
          ],
        };
        yield* Ref.set(world.current, run);
        const locked = yield* runWith(world, script, lockItems(run, "all"));
        yield* Ref.set(calls, 0);
        writeFiles(world.folder, { "package.json": "AI fix\n" });
        const checking = { ...locked, ai: { ...AI_RUN, purpose: "checks" as const } };
        yield* Ref.set(world.current, checking);
        yield* settleFromFolder(checking).pipe(
          Effect.provideService(RunStore, dyingAfterSave(world)),
          Effect.provideService(Script, script),
          Effect.flip,
        );
        const cut = yield* Ref.get(world.current);
        expect(cut.items[1]?.decision?.result).toBeNull();
        expect(cut.items[1]?.locked).toBeUndefined();
        const settled = yield* runWith(world, script, settleFromFolder(cut));
        expect(yield* Ref.get(calls)).toBe(1);
        expect(settled.items[1]?.locked).toBe(true);
        expect(readLock(world)).toBe("rebuilt lock\n");
        const saved = world.blobs.get(settled.items[1]?.decision?.result ?? "");
        expect(String(Buffer.from(saved ?? []))).toBe("rebuilt lock\n");
      }),
    ),
  ),
);

it.live("leaves an item another save changed in the meantime, and writes nothing for it", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settle-moved-item-" });
        const world = yield* makeWorld(
          root,
          { "a.txt": "base\n" },
          { "a.txt": "ours\n" },
          { "a.txt": "upstream\n" },
          (fork) => [itemAt(fork, "a.txt")],
        );
        writeFiles(world.folder, { "a.txt": "AI\n" });
        yield* Ref.set(world.current, world.run);
        const theirs = { ...world.run.items[0]!, assigned: "you" as const, revision: 1 };
        const overtaken: RunStore["Service"] = {
          ...world.store,
          change: (...args) =>
            Ref.update(world.current, (run) => ({ ...run, items: [theirs] })).pipe(
              Effect.andThen(world.store.change(...args)),
            ),
        };
        const settled = yield* settleFromFolder(world.run).pipe(
          Effect.provideService(RunStore, overtaken),
        );
        expect(settled.items[0]).toEqual(theirs);
        const gitDir = git(world.folder, "rev-parse", "--absolute-git-dir");
        expect(NodeFS.existsSync(NodePath.join(gitDir, "upstream-merge-applied.json"))).toBe(false);
      }),
    ),
  ),
);

it.live("writes the saved result after a cut between index and file, but keeps an edit", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        for (const scenario of ["settle", "lock", "cut twice", "AI result", "edited after"]) {
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settle-half-written-" });
          const world = yield* makeWorld(
            root,
            { "a.txt": "base\n" },
            { "a.txt": "ours\n" },
            { "a.txt": "upstream\n" },
            (fork) => [itemAt(fork, "a.txt")],
          );
          const byAi = scenario === "AI result";
          if (!byAi) {
            const mine = yield* put(world, "mine\n");
            yield* provide(world, applyResults(world.run, [{ path: "a.txt", result: mine }]));
          }
          const saved = yield* put(world, "fix\n");
          const item = decided(world.run.items[0]!, saved, byAi ? "ai" : "you");
          const run: Run = {
            ...world.run,
            step: "checks",
            ai: { ...AI_RUN, purpose: "checks" },
            checks: PASSED_ONCE,
            items: [byAi ? item : { ...item, locked: true }],
          };
          yield* Ref.set(world.current, run);
          const cut = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
            effect.pipe(
              Effect.provideService(GitVcsDriver.GitVcsDriver, failingOnce(world, "update-index")),
              Effect.flip,
            );
          yield* cut(provide(world, applyResults(run, [{ path: "a.txt", result: saved }])));
          if (scenario === "edited after") writeFiles(world.folder, { "a.txt": "other\n" });
          if (scenario === "cut twice") yield* cut(provide(world, lockItems(run, "all")));
          const locks = scenario === "lock" || scenario === "cut twice";
          const after = locks
            ? yield* provide(world, lockItems(run, "all"))
            : yield* settle(world, run);
          const expected = scenario === "edited after" ? "other\n" : "fix\n";
          expect(readA(world), scenario).toBe(expected);
          const result = world.blobs.get(after.items[0]?.decision?.result ?? "");
          expect(String(Buffer.from(result ?? [])), scenario).toBe(expected);
          expect(after.items[0]?.decision?.by, scenario).toBe(byAi ? "ai" : "you");
        }
      }),
    ),
  ),
);

it.live("writes the saved result over the clean merge a cut-off restore left", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settle-cut-off-restore-" });
        const world = yield* makeWorld(
          root,
          { "a.txt": twoChanges("base1", "base2") },
          { "a.txt": twoChanges("ours1", "base2") },
          { "a.txt": twoChanges("base1", "up2") },
          (fork) => [itemAt(fork, "a.txt")],
        );
        const mine = yield* put(world, "mine\n");
        yield* provide(world, applyResults(world.run, [{ path: "a.txt", result: mine }]));
        const item = { ...decided(world.run.items[0]!, mine), locked: true as const };
        const ai = { ...AI_RUN, purpose: "checks" as const };
        const run = { ...world.run, step: "checks" as const, ai, items: [item] };
        // What a restore of the decision leaves when it dies before writing the result.
        yield* provide(world, restorePrepared(run, ["a.txt"]));
        expect(readA(world)).toBe(twoChanges("ours1", "up2"));
        const settled = yield* settle(world, run);
        expect(settled.items).toEqual(run.items);
        expect(readA(world)).toBe("mine\n");
        expect(git(world.folder, "show", ":a.txt")).toBe("mine");
      }),
    ),
  ),
);

const MINE = twoChanges("ours1", "mine2");
const NEWER = twoChanges("ours1", "newer2");
/** Drops the locked line "ours1". */
const EDIT = twoChanges("up1", "edit2");

/** The columns, and a finished check pass that no fix was asked for. */
type Situation = Column | "checked";

it.live("names the edits it replaces for half a merge, a lost lock and a reopened file", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const marked = "<<<<<<< HEAD\nmine\n=======\nhalf done\n>>>>>>> upstream\n";
        const replacedText = (world: World, run: Run) => {
          const texts = run.activity.map(({ text }) => text);
          const line =
            texts.find((text) => text.startsWith("The app put its saved state back")) ?? "";
          const id = /a\.txt \(git show ([0-9a-f]+)\)/u.exec(line)?.[1] ?? "none";
          return `${git(world.fork, "show", id)}\n`;
        };
        for (const [row, edit] of [
          ["open", marked],
          ["locked-changes", EDIT],
        ] as const) {
          const { world, item } = yield* makePartlyLocked(conflictsInTwoPlaces, "ours");
          const result = yield* put(world, MINE);
          yield* provide(world, applyResults(world.run, [{ path: "a.txt", result }]));
          NodeFS.writeFileSync(NodePath.join(world.folder, "a.txt"), edit);
          const items = [itemOfRow(row, item, { plain: world.run.items[0]!, result })];
          const settled = yield* settle(world, { ...world.run, ...DURING.checked, items });
          expect(readA(world), row).toBe(MINE);
          expect(replacedText(world, settled), row).toBe(edit);

          writeFiles(world.folder, { "a.txt": NEWER });
          NodeFS.writeFileSync(NodePath.join(world.folder, "a.txt"), MINE);
          const undone = yield* settle(world, { ...settled, activity: [] });
          expect(git(world.folder, "show", ":a.txt"), row).toBe(MINE.trim());
          expect(replacedText(world, undone), row).toBe(NEWER);
        }

        const { world, item } = yield* makePartlyLocked(conflictsInTwoPlaces, "ours");
        const result = yield* put(world, MINE);
        yield* provide(world, applyResults(world.run, [{ path: "a.txt", result }]));
        const run = { ...world.run, items: [{ ...decided(item, result), locked: true as const }] };
        yield* Ref.set(world.current, run);
        const clean = yield* provide(world, reopenForUser(run, "a.txt"));
        expect(clean.activity).toEqual([]);

        yield* provide(world, applyResults(world.run, [{ path: "a.txt", result }]));
        yield* Ref.set(world.current, run);
        NodeFS.writeFileSync(NodePath.join(world.folder, "a.txt"), EDIT);
        const reopened = yield* provide(world, reopenForUser(run, "a.txt"));
        expect(replacedText(world, reopened)).toBe(EDIT);
      }),
    ),
  ),
);

const DURING: Readonly<Record<Situation, Partial<Run>>> = {
  "ai-items": { step: "ai", ai: { ...AI_RUN, purpose: "items" } },
  fix: { step: "checks", ai: { ...AI_RUN, purpose: "checks" }, checks: PASSED_ONCE },
  "cut-off": { step: "checks", ai: { ...AI_RUN, purpose: "checks" }, checks: PASSED_ONCE },
  checked: { step: "checks", ai: { ...AI_RUN, purpose: "items" }, checks: PASSED_ONCE },
};

/** What a cell leaves: a.txt ("prepared" = as after the rules), the item's decision, a note. */
interface Cell {
  readonly row: Row;
  readonly column: Situation;
  readonly file: string;
  readonly by: "you" | "ai" | undefined;
  readonly noted: boolean;
}

const cell = (row: Row, column: Situation, left: Omit<Cell, "row" | "column">): Cell => ({
  row,
  column,
  ...left,
});

const CELLS: ReadonlyArray<Cell> = [
  cell("locked", "ai-items", { file: MINE, by: "you", noted: true }),
  cell("locked", "fix", { file: EDIT, by: "you", noted: true }),
  cell("locked", "cut-off", { file: NEWER, by: "you", noted: true }),
  cell("locked-changes", "ai-items", { file: MINE, by: "ai", noted: true }),
  cell("locked-changes", "fix", { file: EDIT, by: "ai", noted: false }),
  cell("locked-changes", "cut-off", { file: NEWER, by: "ai", noted: true }),
  cell("decided", "ai-items", { file: MINE, by: "you", noted: true }),
  cell("decided", "fix", { file: MINE, by: "you", noted: true }),
  cell("decided", "cut-off", { file: MINE, by: "you", noted: false }),
  cell("yours", "ai-items", { file: "prepared", by: undefined, noted: true }),
  cell("yours", "fix", { file: "prepared", by: undefined, noted: true }),
  cell("yours", "cut-off", { file: "prepared", by: undefined, noted: true }),
  cell("open", "ai-items", { file: EDIT, by: "ai", noted: false }),
  cell("open", "fix", { file: EDIT, by: "ai", noted: false }),
  cell("open", "cut-off", { file: NEWER, by: "ai", noted: true }),
  cell("draft", "ai-items", { file: EDIT, by: undefined, noted: false }),
  cell("draft", "fix", { file: EDIT, by: undefined, noted: false }),
  cell("draft", "cut-off", { file: MINE, by: undefined, noted: false }),
  cell("locked", "checked", { file: MINE, by: "you", noted: true }),
  cell("locked-changes", "checked", { file: MINE, by: "ai", noted: true }),
];

/** The item of a row, as the run holds it; `result` is what it says the file holds. */
const itemOfRow = (
  row: Row,
  item: Item,
  { plain, result }: { readonly plain: Item; readonly result: Sha },
): Item => {
  if (row === "locked") return { ...decided(plain, result), locked: true };
  if (row === "locked-changes") return decided(item, result, "ai");
  if (row === "decided") return decided(plain, result);
  if (row === "yours") return { ...plain, assigned: "you", draft: result };
  if (row === "open") return decided(plain, result, "ai");
  return { ...plain, draft: result };
};

it.live.each(["locked", "decided", "yours"] as const)(
  "keeps an edit in git before it puts back a %s file outside a turn of AI",
  (row) =>
    live(
      Effect.scoped(
        Effect.gen(function* () {
          const { world, item } = yield* makePartlyLocked(conflictsInTwoPlaces, "ours");
          const result = yield* put(world, MINE);
          yield* provide(world, applyResults(world.run, [{ path: "a.txt", result }]));
          // Git then stores the edit without its carriage returns, unless asked for the exact bytes.
          git(world.fork, "config", "core.autocrlf", "input");
          writeFiles(world.folder, { "a.txt": EDIT });
          const byHand = `${EDIT}by hand\r\n`;
          // Not staged, as an editor leaves it.
          NodeFS.writeFileSync(NodePath.join(world.folder, "a.txt"), byHand);
          const items = [itemOfRow(row, item, { plain: world.run.items[0]!, result })];
          const run: Run = { ...world.run, step: "checks", checks: PASSED_ONCE, items };

          const refused = yield* Ref.set(world.current, run).pipe(
            Effect.andThen(provide(world, settleFromFolder(run))),
            Effect.provideService(GitVcsDriver.GitVcsDriver, {
              ...world.driver,
              execute: (input) =>
                input.args.includes("hash-object")
                  ? Effect.fail(
                      new GitCommandError({
                        operation: "test",
                        command: "git hash-object",
                        cwd: input.cwd,
                        detail: "the disk is full",
                      }),
                    )
                  : world.driver.execute(input),
            }),
            Effect.flip,
          );
          expect(refused.message).toBe(
            "Git could not read or update the merge folder. the disk is full",
          );
          expect(readA(world)).toBe(byHand);

          const settled = yield* settle(world, run);
          expect(readA(world)).not.toContain("by hand");
          const lines = settled.activity.filter(({ text }) => isImportantActivity(text) !== null);
          expect(lines).toHaveLength(1);
          const shownIn = (text: string) =>
            [...text.matchAll(/a\.txt \(git show ([0-9a-f]+)\)/gu)].map(([, id]) =>
              NodeChildProcess.execFileSync("git", ["-C", world.fork, "show", id!], {
                encoding: "utf8",
              }),
            );
          // The staged text is an older one, and is lost with its index entry.
          expect(shownIn(lines[0]!.text)).toEqual([byHand, EDIT]);
          const next = yield* settle(world, settled);
          expect(next.activity).toHaveLength(settled.activity.length);

          const own = readA(world);
          writeFiles(world.folder, { "a.txt": NEWER });
          NodeFS.writeFileSync(NodePath.join(world.folder, "a.txt"), own);
          const undone = yield* settle(world, { ...next, activity: [] });
          expect(shownIn(undone.activity[0]?.text ?? "")).toEqual([NEWER]);
        }),
      ),
    ),
);

it.live.each(CELLS)("$row / $column", ({ row, column, file, by, noted }) =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const { world, item } = yield* makePartlyLocked(conflictsInTwoPlaces, "ours");
        const mine = yield* put(world, MINE);
        const newer = yield* put(world, NEWER);
        const cut = column === "cut-off";
        // Only a user's decision that was never locked has not reached the folder.
        if (!(cut && row === "decided")) {
          yield* provide(world, applyResults(world.run, [{ path: "a.txt", result: mine }]));
        }
        if (!cut) writeFiles(world.folder, { "a.txt": EDIT });
        const moved = cut && (row === "locked" || row === "locked-changes" || row === "open");
        const plain = world.run.items[0]!;
        const before = itemOfRow(row, item, { plain, result: moved ? newer : mine });
        const run = { ...world.run, ...DURING[column], items: [before] };
        yield* Ref.set(world.current, run);
        const settled = yield* provide(world, settleFromFolder(run));
        // A restore writes other marker labels than the rules, so the index says it is as prepared.
        if (file === "prepared") expect(indexState(world.folder, "a.txt")).toBe("unmerged");
        else expect(readA(world)).toBe(file);
        expect(settled.items[0]?.decision?.by).toBe(by);
        expect(settled.activity.some((entry) => entry.text.includes("a.txt"))).toBe(noted);
      }),
    ),
  ),
);

/** A locked manifest and a rebuilt lockfile, both written by the app. */
const makeRebuiltWorld = Effect.fnUntraced(function* () {
  const world = yield* makeLockWorld("t3-settle-cell-lockfile-");
  const calls = yield* Ref.make(0);
  const script = countingScript(world, calls);
  const mine = yield* put(world, "mine\n");
  const items = [
    decided(world.run.items[0]!, mine),
    decided(world.run.items[1]!, null, "you", "rebuild"),
  ];
  const run = { ...world.run, items };
  yield* Ref.set(world.current, run);
  const locked = yield* runWith(world, script, lockItems(run, "all"));
  return { world, run: locked };
});

it.live.each([
  { column: "ai-items" as const, lock: "rebuilt lock\n" },
  { column: "fix" as const, lock: "AI lock\n" },
  { column: "cut-off" as const, lock: "regenerated lock\n" },
])("lockfile / $column", ({ column, lock }) =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const { world, run } = yield* makeRebuiltWorld();
        // Other text than the first build, so that put back and regenerated differ.
        const script = scriptService(
          Effect.sync(() => writeFiles(world.folder, { "pnpm-lock.yaml": "regenerated lock\n" })),
        );
        const [manifest, lockfile] = run.items;
        // Cut off: the save said the lockfile is due, and the process died before making it.
        const due = {
          ...Struct.omit(lockfile!, ["locked"]),
          decision: { ...lockfile!.decision!, by: "ai" as const, result: null },
        };
        if (column !== "cut-off") writeFiles(world.folder, { "pnpm-lock.yaml": "AI lock\n" });
        const items = [manifest!, column === "cut-off" ? due : lockfile!];
        const during = { ...run, ...DURING[column], items };
        yield* Ref.set(world.current, during);
        const settled = yield* runWith(world, script, settleFromFolder(during));
        expect(readLock(world)).toBe(lock);
        const saved = world.blobs.get(settled.items[1]?.decision?.result ?? "");
        expect(String(Buffer.from(saved ?? []))).toBe(lock);
        const named = settled.activity.flatMap(
          ({ text }) =>
            /^The app put .*pnpm-lock\.yaml \(git show ([0-9a-f]+)\)/u.exec(text)?.[1] ?? [],
        );
        expect(named.map((id) => git(world.fork, "show", id))).toEqual(
          column === "ai-items" ? ["AI lock"] : [],
        );
      }),
    ),
  ),
);

it.live("refuses every user commit before changing the index, files, or run", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        for (const kind of ["ai-merge", "plain-on-top", "amended"] as const) {
          const root = yield* fs.makeTempDirectoryScoped({ prefix: `t3-settle-${kind}-` });
          const world = yield* makeWorld(
            root,
            { "a.txt": "base\n" },
            { "a.txt": "ours\n" },
            { "a.txt": "upstream\n" },
            (fork) => [itemAt(fork, "a.txt")],
          );
          writeFiles(world.folder, { "a.txt": "merged\n" });
          git(world.folder, "commit", "-q", "-m", "agent merge");
          const sha = git(world.folder, "rev-parse", "HEAD");
          const tree = git(world.folder, "rev-parse", "HEAD^{tree}");
          const run: Run = {
            ...world.run,
            ai: { threadId: "thread-1" as never, purpose: "items", state: "working", requests: [] },
            ...(kind === "amended"
              ? {
                  commit: {
                    sha,
                    tree,
                    parents: [world.run.pins.baseSha, world.run.pins.upstreamSha] as const,
                  },
                }
              : {}),
          };
          if (kind === "plain-on-top") {
            writeFiles(world.folder, { "a.txt": "plain commit\n" });
            git(world.folder, "commit", "-q", "-m", "plain commit");
          }
          if (kind === "amended") git(world.folder, "commit", "-q", "--amend", "-m", "amended");
          writeFiles(world.folder, { "a.txt": "AI result\n" });
          const status = git(world.folder, "status", "--porcelain=v1");
          const index = indexState(world.folder, "a.txt");
          yield* Ref.set(world.current, run);
          const before = yield* Ref.get(world.current);
          const error = yield* provide(world, settleFromFolder(run)).pipe(Effect.flip);
          expect(error.code).toBe("invalid_state");
          expect(yield* Ref.get(world.saves)).toBe(0);
          expect(yield* Ref.get(world.current)).toEqual(before);
          expect(git(world.folder, "status", "--porcelain=v1")).toBe(status);
          expect(indexState(world.folder, "a.txt")).toBe(index);
          expect(NodeFS.readFileSync(NodePath.join(world.folder, "a.txt"), "utf8")).toBe(
            "AI result\n",
          );
        }
      }),
    ),
  ),
);

it.live("decided / saved by the user's fix", () =>
  live(
    Effect.scoped(
      Effect.gen(function* () {
        const { world } = yield* makePartlyLocked(conflictsInTwoPlaces, "ours");
        const mine = yield* put(world, MINE);
        yield* provide(world, applyResults(world.run, [{ path: "a.txt", result: mine }]));
        // What saveFix leaves: the user's text saved as theirs, written and staged.
        writeFiles(world.folder, { "a.txt": NEWER });
        const newer = yield* put(world, NEWER);
        const items = [decided(world.run.items[0]!, newer)];
        const run = { ...world.run, ...DURING.fix, items };
        yield* Ref.set(world.current, run);
        const settled = yield* provide(world, settleFromFolder(run));
        expect(readA(world)).toBe(NEWER);
        expect(settled.items[0]).toMatchObject({ locked: true, decision: { result: newer } });
        expect(settled.activity).toEqual(run.activity);
      }),
    ),
  ),
);
