import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { Item, Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { GitVcsDriver, ProcessRunner } from "../facade.server.ts";
import {
  CONTENT_LIMIT_BYTES,
  contentOf,
  loadItem,
  readInputs,
  readPicks,
  savePicks,
  withChanges,
} from "./itemContent.ts";
import { layerChildProcesses } from "./layers.ts";
import { LegacyRuns } from "./legacyRuns.ts";
import { RunStore } from "./modules.ts";
import * as Process from "./process.ts";
import * as Store from "./runStore.ts";

const TIMEOUT_MS = 120_000;
const COMMITTER = "committer Test <test@example.com> 1700000000 +0000";
const BOM = "\ufeff";

const layerStore = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-merge-content-store-" });
    return Store.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerConfig.layerTest(root, root),
          Layer.succeed(LegacyRuns, { read: Effect.succeed({ runs: [], unreadable: [] }) }),
          layerChildProcesses.pipe(Layer.provide(Process.layer)),
          Digest.layerWebCrypto,
        ),
      ),
    );
  }),
);

const layerTest = Layer.mergeAll(layerStore, ProcessRunner.layer).pipe(
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-merge-content-test-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

type Files = Record<string, string | Buffer | null>;

const lines = (count: number, changed: Record<number, string> = {}) =>
  Array.from(
    { length: count },
    (_, index) => `${changed[index + 1] ?? `line ${index + 1}`}\n`,
  ).join("");

const everyFifth = (side: string) =>
  lines(100, Object.fromEntries(Array.from({ length: 20 }, (_, i) => [i * 5 + 1, `${side} ${i}`])));

const large = "x".repeat(CONTENT_LIMIT_BYTES + 1);

const BASE: Files = {
  "clean.txt": lines(12),
  "twenty.txt": lines(100),
  "old.txt": lines(12),
  "binary.dat": Buffer.from("a\0b\n"),
  "large.txt": lines(3),
  "gone.txt": lines(3),
  "crlf.txt": lines(12),
  "bom.txt": lines(12),
  "latin.txt": Buffer.from("a\nb\nc\n", "latin1"),
};

const FORK: Files = {
  "clean.txt": lines(12, { 2: "fork two" }),
  "twenty.txt": everyFifth("fork"),
  "old.txt": lines(12, { 2: "fork two" }),
  "binary.dat": Buffer.from("a\0fork\n"),
  "large.txt": large,
  "gone.txt": lines(3, { 2: "fork two" }),
  "crlf.txt": lines(12, { 2: "fork two" }).replaceAll("\n", "\r\n"),
  "bom.txt": BOM + lines(12, { 2: "fork two" }),
  "latin.txt": Buffer.from("a\nfork \xff\nc\n", "latin1"),
};

const UPSTREAM: Files = {
  "clean.txt": lines(12, { 9: "upstream nine" }),
  "twenty.txt": everyFifth("upstream"),
  "old.txt": null,
  "new.txt": lines(12, { 9: "upstream nine" }),
  "binary.dat": Buffer.from("a\0upstream\n"),
  "large.txt": lines(3, { 2: "upstream two" }),
  "gone.txt": null,
  "crlf.txt": lines(12, { 9: "upstream nine" }),
  "bom.txt": lines(12, { 9: "upstream nine" }),
  "latin.txt": Buffer.from("a\nb\nupstream\n", "latin1"),
};

const PATHS = [
  "clean.txt",
  "twenty.txt",
  "new.txt",
  "binary.dat",
  "large.txt",
  "gone.txt",
  "crlf.txt",
  "bom.txt",
  "latin.txt",
];

const commit = (branch: string, files: Files, parent?: string) =>
  Buffer.concat([
    Buffer.from(
      `commit refs/heads/${branch}\n${COMMITTER}\ndata ${branch.length}\n${branch}\n` +
        (parent === undefined ? "" : `from refs/heads/${parent}\n`),
    ),
    ...Object.entries(files).flatMap(([path, content]) => {
      if (content === null) return [Buffer.from(`D ${path}\n`)];
      const bytes = Buffer.from(content);
      return [
        Buffer.from(`M 100644 inline ${path}\ndata ${bytes.length}\n`),
        bytes,
        Buffer.from("\n"),
      ];
    }),
  ]);

const git = Effect.fn("contentTest.git")(function* (cwd: string, ...args: ReadonlyArray<string>) {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const result = yield* driver.execute({ operation: "contentTest.git", cwd, args });
  return result.stdout.trim();
});

/** One import instead of a commit command each, because every git process is slow on Windows. */
const makeRun = Effect.fn("contentTest.makeRun")(function* (
  files: { readonly base: Files; readonly fork: Files; readonly upstream: Files },
  paths: ReadonlyArray<string>,
) {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-merge-content-" });
  const fork = path.join(root, "fork");
  yield* fs.makeDirectory(fork);
  yield* git(fork, "init", "-q", "-b", "main", "--template=");
  yield* driver.execute({
    operation: "contentTest.import",
    cwd: fork,
    args: ["fast-import", "--quiet"],
    stdin: Buffer.concat([
      commit("main", files.base),
      commit("fork", files.fork, "main"),
      commit("upstream", files.upstream, "main"),
    ]),
  });
  const shas = yield* git(fork, "rev-parse", "main", "fork", "upstream");
  const [mergeBaseSha = "", baseSha = "", upstreamSha = ""] = shas.split(/\r?\n/);
  const run = {
    runId: "run-1",
    forkCheckoutPath: fork,
    worktreePath: path.join(root, "merge"),
    pins: { mergeBaseSha, baseSha, upstreamSha },
    items: [],
  } as unknown as Run;
  const inputs = yield* readInputs(run, paths);
  const items = paths.map((file): Item => ({
    path: file,
    kind: "both-changed",
    area: "test",
    title: file,
    summary: "",
    inputs: inputs.get(file)!,
    changes: [],
    revision: 0,
  }));
  return { ...run, items };
});

const makeFixture = makeRun({ base: BASE, fork: FORK, upstream: UPSTREAM }, PATHS);

const itemOf = (run: Run, path: string) => run.items.find((item) => item.path === path)!;

const withItem = (run: Run, path: string, patch: Partial<Item>): Run => ({
  ...run,
  items: run.items.map((item) => (item.path === path ? { ...item, ...patch } : item)),
});

const idsOf = (content: { readonly changes: ReadonlyArray<{ readonly id: string }> }) =>
  content.changes.map((change) => change.id);

it.layer(layerTest, { excludeTestServices: true })("item content", (it) => {
  it.effect(
    "gives the same changes again and without the merge folder",
    () =>
      Effect.gen(function* () {
        const run = yield* makeFixture;
        const fs = yield* FileSystem.FileSystem;
        yield* git(run.forkCheckoutPath, "worktree", "add", "-q", run.worktreePath, "fork");
        const first = yield* contentOf(run, "twenty.txt");
        const second = yield* contentOf(run, "twenty.txt");
        yield* fs.remove(run.worktreePath, { recursive: true });
        const without = yield* contentOf(run, "twenty.txt");

        expect(first.changes).toHaveLength(20);
        expect(first.changes[1]).toMatchObject({
          line: 6,
          base: ["line 6"],
          upstream: ["upstream 1"],
          ours: ["fork 1"],
        });
        expect(second).toEqual(first);
        expect(without).toEqual(first);
      }),
    TIMEOUT_MS,
  );

  it.effect(
    "reads each side of an item",
    () =>
      Effect.gen(function* () {
        const run = yield* makeFixture;
        const blobAt = (rev: string) => git(run.forkCheckoutPath, "rev-parse", rev);
        expect(itemOf(run, "new.txt").inputs).toEqual({
          base: yield* blobAt("main:old.txt"),
          ours: yield* blobAt("fork:old.txt"),
          theirs: yield* blobAt("upstream:new.txt"),
        });
        const sidesOf = (path: string) =>
          contentOf(run, path).pipe(
            Effect.map(({ changes }) => changes.map(({ ours, upstream }) => ({ ours, upstream }))),
          );
        const twoSided = [
          { ours: ["fork two"], upstream: ["line 2"] },
          { ours: ["line 9"], upstream: ["upstream nine"] },
        ];
        expect(yield* sidesOf("clean.txt")).toEqual(twoSided);
        expect(yield* sidesOf("new.txt")).toEqual(twoSided);
        expect(yield* sidesOf("crlf.txt")).toEqual(twoSided);
        expect(yield* sidesOf("bom.txt")).toEqual(twoSided);

        expect(yield* contentOf(run, "binary.dat")).toMatchObject({
          binary: true,
          tooLarge: false,
          changes: [],
          result: null,
        });
        expect(yield* contentOf(run, "large.txt")).toMatchObject({
          binary: false,
          tooLarge: true,
          changes: [],
          result: null,
        });
        expect((yield* loadItem(run, itemOf(run, "large.txt"))).kind).toBe("tooLarge");

        const gone = yield* contentOf(run, "gone.txt");
        expect(gone.changes).toHaveLength(1);
        expect(gone.changes[0]).toMatchObject({
          label: "Upstream removed this file",
          upstream: [],
          ours: ["line 1", "fork two", "line 3"],
        });

        const invalid = yield* loadItem(run, itemOf(run, "latin.txt"));
        expect(invalid).toMatchObject({ kind: "text", isUtf8: false });
      }),
    TIMEOUT_MS,
  );

  it.effect(
    "returns the draft as the result and the custom picks",
    () =>
      Effect.gen(function* () {
        const run = yield* makeFixture;
        const store = yield* RunStore;
        const loaded = yield* loadItem(run, itemOf(run, "clean.txt"));
        const [first, second] = withChanges(loaded).changes;
        const picks = yield* savePicks(
          run.runId,
          new Map([
            [first!.id, { id: first!.id, choice: "custom" as const, text: "typed" }],
            [second!.id, { id: second!.id, choice: "upstream" as const }],
          ]),
        );
        const draft = yield* store.putBlob(run.runId, Buffer.from("draft \u00e9\n"));
        const saved = withItem(run, "clean.txt", { picks: picks!, draft });
        const content = yield* contentOf(saved, "clean.txt");

        expect(content.result).toBe("draft \u00e9\n");
        expect(content.changes[0]?.text).toBe("typed");
        expect(content.changes[1]).not.toHaveProperty("text");
        expect((yield* readPicks(run.runId, itemOf(saved, "clean.txt"))).size).toBe(2);
        expect(yield* savePicks(run.runId, new Map())).toBeUndefined();

        const chosen = {
          ...loaded,
          item: { ...loaded.item, changes: [{ ...first!, choice: "ours" as const }] },
        };
        expect(withChanges(chosen).changes.map((change) => change.choice)).toEqual([
          "ours",
          undefined,
        ]);
        expect(idsOf(content)).toEqual([first!.id, second!.id]);
      }),
    TIMEOUT_MS,
  );
});
