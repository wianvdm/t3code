// oxlint-disable effecttsgo/node-builtin-import -- Real Git repositories and their conflicts are the fixture.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import type { Item, Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import { finishUpstreamSync } from "../../../../../scripts/upstreamSync/finish.ts";
import { mergeStateGate } from "../../../../../scripts/upstreamSync/mergeState.ts";
import * as ServerConfig from "../../config.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as KeptWork from "./keptWork.ts";
import { RunStore } from "./modules.ts";
import { createRun } from "./runMachine.ts";

const TAG = "v1.2.3";
const RUN_ID = "run-1";
const RULES = `refs/upstream-sync-run/${RUN_ID}/rules`;
const KEPT = `refs/upstream-sync-run/${RUN_ID}/kept`;

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

const gitInput = (cwd: string, input: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    input,
  }).trim();

const write = (cwd: string, path: string, text: string) => {
  const target = NodePath.join(cwd, path);
  NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
  NodeFS.writeFileSync(target, text);
};

const makeRepository = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-kept-work-" });
  git(cwd, "init", "--quiet", "--initial-branch=main");
  git(cwd, "config", "user.name", "Kept Work Test");
  git(cwd, "config", "user.email", "kept@example.invalid");
  git(cwd, "config", "commit.gpgsign", "false");
  git(cwd, "config", "core.autocrlf", "false");
  write(cwd, "tracked.txt", "base\n");
  write(cwd, "deleted.txt", "delete me\n");
  write(cwd, ".gitignore", "ignored.txt\n");
  write(
    cwd,
    "plusplus/seams.json",
    '{"version":2,"upstreamRef":"1111111111111111111111111111111111111111","features":{},"files":{},"siblings":[]}\n',
  );
  for (const app of ["apps/web", "apps/mobile"]) {
    write(
      cwd,
      `${app}/gt.plusplus.config.json`,
      '{"defaultLocale":"en","locales":[],"files":{"gt":{"output":"src/plusplus/i18n/translations/[locale].json"}}}\n',
    );
  }
  git(cwd, "add", ".");
  git(cwd, "commit", "--quiet", "-m", "base");
  write(
    cwd,
    "plusplus/seams.json",
    JSON.stringify({
      version: 2,
      upstreamRef: git(cwd, "rev-parse", "HEAD"),
      features: {},
      files: {},
      siblings: [],
    }),
  );
  git(cwd, "add", "plusplus/seams.json");
  git(cwd, "commit", "--quiet", "--amend", "--no-edit");
  return cwd;
});

const item = (path: string): Item => ({
  path,
  kind: "both-changed",
  area: "web",
  title: path,
  summary: path,
  inputs: { base: "base", ours: "ours", theirs: "theirs" },
  changes: [],
  revision: 0,
});

const makeRun = (cwd: string): Run => ({
  ...createRun({
    runId: RUN_ID,
    projectId: ProjectId.make("project-1"),
    forkCheckoutPath: cwd,
    tag: TAG,
    release: { state: "ready", tag: TAG, attention: "new", skipped: [] },
    pins: {
      baseSha: git(cwd, "rev-parse", "HEAD"),
      upstreamSha: git(cwd, "rev-parse", "HEAD"),
      mergeBaseSha: git(cwd, "rev-parse", "HEAD"),
    },
    now: "2026-01-01T00:00:00.000Z",
  }),
  worktreePath: cwd,
});

const layerGit = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-kept-work-config-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const live = <A, E, R>(work: Effect.Effect<A, E, R>) =>
  Effect.scoped(work).pipe(Effect.provide(Layer.mergeAll(layerGit, NodeServices.layer)));

it.live("saves tracked, deleted and untracked work without touching the real index", () =>
  live(
    Effect.gen(function* () {
      const cwd = yield* makeRepository();
      const run = makeRun(cwd);
      yield* KeptWork.saveRules(run);
      const rules = git(cwd, "rev-parse", RULES);
      expect(git(cwd, "show", `${rules}:tracked.txt`)).toBe("base");

      write(cwd, "tracked.txt", "edited\n");
      write(cwd, "new.txt", "new\n");
      write(cwd, "ignored.txt", "ignored\n");
      git(cwd, "rm", "--quiet", "deleted.txt");
      const indexBefore = git(cwd, "write-tree");

      const first = yield* KeptWork.saveKept(run);
      const kept = git(cwd, "rev-parse", KEPT);
      expect(first).toBe(kept);
      expect(git(cwd, "rev-parse", `${KEPT}^1`)).toBe(rules);
      expect(git(cwd, "rev-parse", `${KEPT}^2`)).toBe(git(cwd, "rev-parse", "HEAD"));
      expect(git(cwd, "show", `${KEPT}:tracked.txt`)).toBe("edited");
      expect(git(cwd, "show", `${KEPT}:new.txt`)).toBe("new");
      expect(git(cwd, "ls-tree", "--name-only", KEPT)).not.toContain("ignored.txt");
      expect(git(cwd, "ls-tree", "--name-only", KEPT)).not.toContain("deleted.txt");
      expect(git(cwd, "write-tree")).toBe(indexBefore);
      expect(yield* KeptWork.saveKept(run)).toBe(kept);

      write(cwd, "new.txt", "newer\n");
      const second = yield* KeptWork.saveKept(run);
      expect(second).not.toBe(kept);
      expect(git(cwd, "rev-parse", `${KEPT}^3`)).toBe(kept);
      expect(git(cwd, "show", `${KEPT}:new.txt`)).toBe("newer");
      write(cwd, "new.txt", "written after deletion began\n");
      NodeFS.mkdirSync(`${cwd}.removing-abc123`);
      expect(yield* KeptWork.saveKept(run)).toBe(second);
      NodeFS.rmSync(`${cwd}.removing-abc123`, { recursive: true });
      expect(git(cwd, "show", `${KEPT}:new.txt`)).toBe("newer");
    }),
  ),
);

const storeFor = (current: Ref.Ref<Run>) =>
  ({
    get: () => Ref.get(current),
    current: () => Ref.get(current),
    byWorktree: () => Effect.succeed(null),
    create: (created: Run) => Ref.set(current, created).pipe(Effect.as(created)),
    change: (_runId: string, _allowed: unknown, change: (run: Run) => Run) =>
      Ref.updateAndGet(current, change),
    report: () => Effect.void,
    putBlob: () => Effect.die("unused"),
    getBlob: () => Effect.die("unused"),
    appendOutput: () => Effect.void,
    trackChild: () => Effect.void,
    changes: () => Stream.empty,
  }) as unknown as RunStore["Service"];

const withStore = <A, E, R>(run: Run, work: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const current = yield* Ref.make(run);
    const result = yield* work.pipe(Effect.provideService(RunStore, storeFor(current)));
    return { result, run: yield* Ref.get(current) };
  });

it.live("leaves rules unmerged paths out and drops only private refs", () =>
  live(
    Effect.gen(function* () {
      const cwd = yield* makeRepository();
      const run = makeRun(cwd);
      const base = git(cwd, "rev-parse", "HEAD");
      write(cwd, "tracked.txt", "ours\n");
      git(cwd, "add", "tracked.txt");
      const ours = git(cwd, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "ours");
      write(cwd, "tracked.txt", "theirs\n");
      git(cwd, "add", "tracked.txt");
      const theirs = git(cwd, "commit-tree", "HEAD^{tree}", "-p", base, "-m", "theirs");
      git(cwd, "reset", "--hard", "--quiet", ours);
      const entries = [base, ours, theirs].flatMap((commit, index) => {
        const blob = git(cwd, "rev-parse", `${commit}:tracked.txt`);
        return `100644 ${blob} ${index + 1}\ttracked.txt\0`;
      });
      gitInput(
        cwd,
        `0 ${"0".repeat(40)}\ttracked.txt\0${entries.join("")}`,
        "update-index",
        "-z",
        "--index-info",
      );
      expect(git(cwd, "diff", "--name-only", "--diff-filter=U")).toBe("tracked.txt");

      yield* KeptWork.saveRules(run);
      expect(git(cwd, "ls-tree", "--name-only", RULES)).not.toContain("tracked.txt");
      yield* KeptWork.saveKept(run);
      git(cwd, "branch", `keep-${git(cwd, "rev-parse", "--short=7", KEPT)}`, KEPT);
      yield* withStore(run, KeptWork.dropPrivateRefs(run));
      expect(
        NodeChildProcess.spawnSync("git", ["-C", cwd, "show-ref", "--verify", "--quiet", RULES])
          .status,
      ).toBe(1);
      expect(
        NodeChildProcess.spawnSync("git", ["-C", cwd, "show-ref", "--verify", "--quiet", KEPT])
          .status,
      ).toBe(1);
      expect(git(cwd, "branch", "--list", "keep-*")).not.toBe("");
    }),
  ),
);

it.live("carries clean non-item changes and stages new files, idempotently", () =>
  live(
    Effect.gen(function* () {
      const cwd = yield* makeRepository();
      write(cwd, "tracked.txt", "one\ntwo\nthree\n");
      git(cwd, "add", "tracked.txt");
      git(cwd, "commit", "--quiet", "-m", "lines");
      const run = makeRun(cwd);
      yield* KeptWork.saveRules(run);
      write(cwd, "tracked.txt", "one\ntwo\nthree-user\n");
      write(cwd, "new.txt", "new work\n");
      const kept = yield* KeptWork.saveKept(run);

      write(cwd, "tracked.txt", "one-main\ntwo\nthree\n");
      NodeFS.unlinkSync(NodePath.join(cwd, "new.txt"));
      git(cwd, "add", "tracked.txt");
      const { result, run: saved } = yield* withStore(run, KeptWork.carry(run));
      expect(result).toMatchObject({ carried: 2, conflicts: [] });
      expect(git(cwd, "show", ":tracked.txt")).toBe("one-main\ntwo\nthree-user");
      expect(git(cwd, "show", ":new.txt")).toBe("new work");
      expect(git(cwd, "diff", "--name-only")).toBe("");
      expect(git(cwd, "ls-files", "--others", "--exclude-standard")).toBe("");
      expect(saved.activity.at(-1)?.text).toBe(
        "Carried over your and AI's changes in 2 files that are not on the list.",
      );
      expect(git(cwd, "branch", "--list", "keep-*")).toBe("");
      expect(
        NodeChildProcess.spawnSync("git", ["-C", cwd, "show-ref", "--verify", "--quiet", KEPT])
          .status,
      ).toBe(1);

      const again = yield* withStore(saved, KeptWork.carry(saved));
      expect(again.result.carried).toBe(0);
      expect(again.run.activity).toEqual(saved.activity);
      expect(kept).not.toBeNull();
    }),
  ),
);

it.live(
  "stages text markers, leaves binary and modify-delete paths unmerged, and keeps a branch",
  () =>
    live(
      Effect.gen(function* () {
        const cwd = yield* makeRepository();
        write(cwd, "binary.dat", "base\0binary");
        write(cwd, "delete.txt", "base\n");
        write(cwd, "ours-delete.txt", "base\n");
        git(cwd, "add", ".");
        git(cwd, "commit", "--quiet", "-m", "conflict inputs");
        const run = makeRun(cwd);
        yield* KeptWork.saveRules(run);
        write(cwd, "tracked.txt", "user\n");
        write(cwd, "binary.dat", "user\0binary");
        git(cwd, "rm", "--quiet", "delete.txt");
        write(cwd, "ours-delete.txt", "user changed\n");
        const kept = yield* KeptWork.saveKept(run);

        write(cwd, "tracked.txt", "ours\n");
        write(cwd, "binary.dat", "ours\0binary");
        write(cwd, "delete.txt", "ours changed\n");
        git(cwd, "add", ".");
        git(cwd, "rm", "--force", "--quiet", "ours-delete.txt");
        const { result, run: saved } = yield* withStore(run, KeptWork.carry(run));
        expect(new Set(result.conflicts)).toEqual(
          new Set(["tracked.txt", "binary.dat", "delete.txt", "ours-delete.txt"]),
        );
        expect(git(cwd, "show", ":tracked.txt")).toContain("<<<<<<<");
        expect(git(cwd, "diff", "--name-only", "--diff-filter=U", "--", "tracked.txt")).toBe("");
        const unmerged = git(cwd, "diff", "--name-only", "--diff-filter=U").split("\n").sort();
        expect(unmerged).toEqual(["binary.dat", "delete.txt", "ours-delete.txt"]);
        expect(NodeFS.existsSync(NodePath.join(cwd, "ours-delete.txt"))).toBe(false);
        expect(NodeFS.readFileSync(NodePath.join(cwd, "binary.dat"), "utf8")).toBe("ours\0binary");
        const branch = `keep-${kept!.slice(0, 7)}`;
        expect(git(cwd, "rev-parse", branch)).toBe(kept);
        expect(saved.activity.at(-1)?.text).toContain("binary.dat");
        expect(saved.activity.at(-1)?.text).toContain(branch);

        const subject = {
          kind: "pending",
          baseSha: run.pins.baseSha,
          upstreamSha: run.pins.upstreamSha,
        } as const;
        const gate = yield* mergeStateGate(cwd, TAG, subject);
        expect(gate.halt).not.toBeUndefined();
        expect(gate.findings.map((finding) => finding.path)).toContain("binary.dat");
        git(cwd, "config", "remote.origin.url", "https://github.com/WianVDM/t3code.git");
        write(cwd, ".git/MERGE_HEAD", `${run.pins.upstreamSha}\n`);
        const unmergedRefusal = yield* finishUpstreamSync(
          { cwd, tag: TAG },
          { shas: run.pins },
        ).pipe(Effect.flip);
        expect(unmergedRefusal.message).toContain("Unmerged paths remain");
        const secondRun = { ...run, activity: saved.activity };
        yield* KeptWork.saveRules(secondRun);
        yield* KeptWork.saveKept(secondRun);
        yield* withStore(secondRun, KeptWork.carry(secondRun));
        expect(git(cwd, "diff", "--name-only", "--diff-filter=U").split("\n").sort()).toEqual([
          "binary.dat",
          "delete.txt",
          "ours-delete.txt",
        ]);
        expect(git(cwd, "rev-parse", KEPT)).not.toBe("");
        git(cwd, "add", "binary.dat");
        git(cwd, "rm", "--force", "--quiet", "delete.txt", "ours-delete.txt");
        const markerGate = yield* mergeStateGate(cwd, TAG, subject);
        expect(markerGate.findings.map((finding) => finding.path)).toContain("tracked.txt");
        const markerRefusal = yield* finishUpstreamSync(
          { cwd, tag: TAG },
          { shas: run.pins, amend: true },
        ).pipe(Effect.flip);
        expect(markerRefusal.message).toContain("Conflict markers remain");

        write(cwd, "tracked.txt", "settled\n");
        git(cwd, "add", "tracked.txt");
        expect(git(cwd, "diff", "--name-only", "--diff-filter=U")).toBe("");
        expect((yield* mergeStateGate(cwd, TAG, subject)).halt).toBeUndefined();
      }),
    ),
);

it.live("carries a renamed-file port and a non-item check fix", () =>
  live(
    Effect.gen(function* () {
      const cwd = yield* makeRepository();
      write(cwd, "ClaudeAdapterV2.ts", "base\n");
      write(cwd, "checks.txt", "base\n");
      git(cwd, "add", ".");
      git(cwd, "commit", "--quiet", "-m", "before rename");
      git(cwd, "mv", "ClaudeAdapterV2.ts", "ClaudeAdapter.ts");
      git(cwd, "commit", "--quiet", "-m", "upstream rename");
      const run = makeRun(cwd);
      yield* KeptWork.saveRules(run);
      write(cwd, "ClaudeAdapter.ts", "base\nported change\n");
      write(cwd, "checks.txt", "base\ncheck fix\n");
      yield* KeptWork.saveKept(run);
      write(cwd, "ClaudeAdapter.ts", "base\n");
      write(cwd, "checks.txt", "base\n");
      git(cwd, "add", ".");

      const { result } = yield* withStore(run, KeptWork.carry(run));
      expect(result.carried).toBe(2);
      expect(git(cwd, "show", ":ClaudeAdapter.ts")).toBe("base\nported change");
      expect(git(cwd, "show", ":checks.txt")).toBe("base\ncheck fix");
    }),
  ),
);

it.live("carries the oldest work through two rebuilds", () =>
  live(
    Effect.gen(function* () {
      const cwd = yield* makeRepository();
      write(cwd, "tracked.txt", "one\ntwo\nthree\n");
      git(cwd, "add", "tracked.txt");
      git(cwd, "commit", "--quiet", "-m", "lines");
      const run = makeRun(cwd);
      yield* KeptWork.saveRules(run);
      write(cwd, "tracked.txt", "one\ntwo\nuser\n");
      const first = yield* KeptWork.saveKept(run);

      write(cwd, "tracked.txt", "main\ntwo\nthree\n");
      git(cwd, "add", "tracked.txt");
      yield* KeptWork.saveRules(run);
      const second = yield* KeptWork.saveKept(run);
      expect(git(cwd, "rev-parse", `${KEPT}^3`)).toBe(first);
      expect(second).not.toBe(first);

      const { result } = yield* withStore(run, KeptWork.carry(run));
      expect(result.carried).toBe(1);
      expect(git(cwd, "show", ":tracked.txt")).toBe("main\ntwo\nuser");
    }),
  ),
);

it.live("keeps a fix made after the app's merge commit", () =>
  live(
    Effect.gen(function* () {
      const cwd = yield* makeRepository();
      const run = makeRun(cwd);
      yield* KeptWork.saveRules(run);
      git(cwd, "commit", "--quiet", "--allow-empty", "-m", "app merge commit");
      const committed = git(cwd, "rev-parse", "HEAD");
      write(cwd, "tracked.txt", "fix after commit\n");
      const kept = yield* KeptWork.saveKept(run);
      expect(git(cwd, "rev-parse", `${KEPT}^2`)).toBe(committed);
      write(cwd, "tracked.txt", "base\n");
      git(cwd, "add", "tracked.txt");

      const { result } = yield* withStore(run, KeptWork.carry(run));
      expect(result.carried).toBe(1);
      expect(git(cwd, "show", ":tracked.txt")).toBe("fix after commit");
      expect(kept).not.toBeNull();
    }),
  ),
);

it.live("keeps an old run on a branch when it has no RULES ref", () =>
  live(
    Effect.gen(function* () {
      const cwd = yield* makeRepository();
      const run = makeRun(cwd);
      write(cwd, "tracked.txt", "old work\n");
      git(cwd, "add", "tracked.txt");
      const head = git(cwd, "rev-parse", "HEAD");
      const kept = git(
        cwd,
        "commit-tree",
        "HEAD^{tree}",
        "-p",
        head,
        "-m",
        "Keep upstream merge work\n\nBase: none\nPrevious: none\nActivity: 0\nItems: []",
      );
      git(cwd, "update-ref", KEPT, kept);
      const { result, run: saved } = yield* withStore(run, KeptWork.carry(run));
      expect(result).toMatchObject({
        carried: 0,
        conflicts: [],
        branch: `keep-${kept!.slice(0, 7)}`,
      });
      expect(git(cwd, "show", ":tracked.txt")).toBe("old work");
      expect(saved.activity.at(-1)?.text).toContain("no saved rules result");
      expect(saved.activity.at(-1)?.text).toContain(`keep-${kept!.slice(0, 7)}`);
    }),
  ),
);

it.live("records the same carried count again on a second rebuild", () =>
  live(
    Effect.gen(function* () {
      const cwd = yield* makeRepository();
      const run = makeRun(cwd);
      yield* KeptWork.saveRules(run);
      write(cwd, "tracked.txt", "work\n");
      yield* KeptWork.saveKept(run);
      write(cwd, "tracked.txt", "base\n");
      git(cwd, "add", "tracked.txt");
      const first = yield* withStore(run, KeptWork.carry(run));

      write(cwd, "tracked.txt", "base\n");
      git(cwd, "add", "tracked.txt");
      yield* KeptWork.saveRules(first.run);
      write(cwd, "tracked.txt", "work\n");
      yield* KeptWork.saveKept(first.run);
      write(cwd, "tracked.txt", "base\n");
      git(cwd, "add", "tracked.txt");
      const second = yield* withStore(first.run, KeptWork.carry(first.run));
      expect(second.run.activity.map((entry) => entry.text)).toEqual([
        "Carried over your and AI's changes in 1 files that are not on the list.",
        "Carried over your and AI's changes in 1 files that are not on the list.",
      ]);
    }),
  ),
);

it.live("keeps an edit when its path becomes an item in the rebuild", () =>
  live(
    Effect.gen(function* () {
      const cwd = yield* makeRepository();
      const first = makeRun(cwd);
      yield* KeptWork.saveRules(first);
      write(cwd, "tracked.txt", "user edit\n");
      const kept = yield* KeptWork.saveKept(first);
      write(cwd, "tracked.txt", "base\n");
      git(cwd, "add", "tracked.txt");
      const run = { ...first, items: [item("tracked.txt")] };

      const { result, run: saved } = yield* withStore(run, KeptWork.carry(run));
      expect(result.branch).toBe(`keep-${kept!.slice(0, 7)}`);
      expect(git(cwd, "show", ":tracked.txt")).toBe("base");
      expect(git(cwd, "rev-parse", KEPT)).toBe(kept);
      expect(saved.activity.at(-1)?.text).toContain("now on the list to decide");
    }),
  ),
);

it.live("refuses to snapshot an untracked nested repository", () =>
  live(
    Effect.gen(function* () {
      const cwd = yield* makeRepository();
      const run = makeRun(cwd);
      yield* KeptWork.saveRules(run);
      git(cwd, "init", "--quiet", "--initial-branch=main", "nested");
      write(cwd, "nested/work.txt", "work\n");
      const nested = NodePath.join(cwd, "nested");
      git(nested, "add", "work.txt");
      git(
        nested,
        "-c",
        "user.name=Nested",
        "-c",
        "user.email=nested@example.invalid",
        "commit",
        "--quiet",
        "-m",
        "nested",
      );
      const error = yield* KeptWork.saveKept(run).pipe(Effect.flip);
      expect(error.message).toContain("nested");
      expect(error.message).toContain("nested repository");
    }),
  ),
);

it.live("rehashes a same-size edit with the same timestamp", () =>
  live(
    Effect.gen(function* () {
      const cwd = yield* makeRepository();
      const run = makeRun(cwd);
      yield* KeptWork.saveRules(run);
      const file = NodePath.join(cwd, "tracked.txt");
      NodeFS.utimesSync(file, 1, 1);
      git(cwd, "add", "tracked.txt");
      write(cwd, "tracked.txt", "edit\n");
      NodeFS.utimesSync(file, 1, 1);
      yield* KeptWork.saveKept(run);
      expect(git(cwd, "show", `${KEPT}:tracked.txt`)).toBe("edit");
    }),
  ),
);

it.live("protects hundreds of literal item paths without pathspec expansion", () =>
  live(
    Effect.gen(function* () {
      const cwd = yield* makeRepository();
      const bracketed = "apps/web/src/routes/[id].tsx";
      write(cwd, bracketed, "item base\n");
      write(cwd, "non-item.txt", "base\n");
      git(cwd, "add", ".");
      git(cwd, "commit", "--quiet", "-m", "protected paths");
      const items = [
        bracketed,
        ...Array.from({ length: 599 }, (_, index) => `items/file-${index}.tsx`),
      ];
      const run = { ...makeRun(cwd), items: items.map(item) };
      yield* KeptWork.saveRules(run);
      write(cwd, bracketed, "user item\n");
      write(cwd, "non-item.txt", "user non-item\n");
      yield* KeptWork.saveKept(run);
      write(cwd, bracketed, "item base\n");
      write(cwd, "non-item.txt", "base\n");
      git(cwd, "add", ".");

      yield* withStore(run, KeptWork.carry(run));
      expect(git(cwd, "show", `:${bracketed}`)).toBe("item base");
      expect(git(cwd, "show", ":non-item.txt")).toBe("user non-item");
    }),
  ),
);

it.live("repeats a completed carry when deleting KEPT was interrupted", () =>
  live(
    Effect.gen(function* () {
      const cwd = yield* makeRepository();
      const run = makeRun(cwd);
      yield* KeptWork.saveRules(run);
      write(cwd, "tracked.txt", "saved work\n");
      yield* KeptWork.saveKept(run);
      write(cwd, "tracked.txt", "base\n");
      git(cwd, "add", "tracked.txt");
      const driver = yield* GitVcsDriver.GitVcsDriver;
      let refuse = true;
      const flaky: GitVcsDriver.GitVcsDriver["Service"] = {
        ...driver,
        execute: (input) => {
          if (
            refuse &&
            input.args[0] === "update-ref" &&
            input.args[1] === "-d" &&
            input.args[2] === KEPT
          ) {
            refuse = false;
            return Effect.succeed({
              exitCode: 128 as GitVcsDriver.ExecuteGitResult["exitCode"],
              stdout: "",
              stderr: "injected ref deletion interruption",
              stdoutTruncated: false,
              stderrTruncated: false,
            });
          }
          return driver.execute(input);
        },
      };
      const current = yield* Ref.make(run);
      const first = yield* KeptWork.carry(run).pipe(
        Effect.provideService(RunStore, storeFor(current)),
        Effect.provideService(GitVcsDriver.GitVcsDriver, flaky),
        Effect.flip,
      );
      expect(first.message).toContain("injected ref deletion interruption");
      expect(git(cwd, "show", ":tracked.txt")).toBe("saved work");
      expect(git(cwd, "rev-parse", KEPT)).not.toBe("");
      const interrupted = yield* Ref.get(current);
      expect(interrupted.activity).toHaveLength(1);

      const { result, run: saved } = yield* withStore(
        interrupted,
        KeptWork.carry(interrupted).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, flaky)),
      );
      expect(result.carried).toBe(0);
      expect(saved.activity).toEqual(interrupted.activity);
      expect(
        NodeChildProcess.spawnSync("git", ["-C", cwd, "show-ref", "--verify", "--quiet", KEPT])
          .status,
      ).toBe(1);
      expect(git(cwd, "show", ":tracked.txt")).toBe("saved work");
    }),
  ),
);
