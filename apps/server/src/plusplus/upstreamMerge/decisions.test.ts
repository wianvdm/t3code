import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import type {
  ChangeDecision,
  DecideInput,
  Item,
  Run,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { GitVcsDriver, ProcessRunner } from "../facade.server.ts";
import * as Decisions from "./decisions.ts";
import { CONTENT_LIMIT_BYTES, readInputs, savePicks } from "./itemContent.ts";
import { layerChildProcesses } from "./layers.ts";
import { LegacyRuns } from "./legacyRuns.ts";
import { DecisionsModule, RunStore, Script } from "./modules.ts";
import * as Process from "./process.ts";
import * as Store from "./runStore.ts";

const AT = "2026-01-01T00:00:00.000Z";
const COMMITTER = "committer Test <test@example.com> 1700000000 +0000";
const fact = { state: "unknown" } as const;

const layerStore = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-merge-decisions-store-" });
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

const layerTest = Decisions.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(layerStore, ProcessRunner.layer)),
  Layer.provide(Layer.succeed(Script, { run: () => Effect.die("no script in these tests") })),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-merge-decisions-test-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

type Files = Record<string, string | null>;

const numbered = (changed: Record<number, string> = {}) =>
  Array.from({ length: 12 }, (_, index) => `${changed[index + 1] ?? index + 1}\n`).join("");

const large = (side: string) => `${side}\n`.padEnd(CONTENT_LIMIT_BYTES + 1, "x");

const BASE: Files = {
  "two.txt": "a\nb\nc\n",
  "apart.txt": "a\nb\nc\nd\ne\n",
  "crlf.txt": "a\nb\nc\n",
  "nonl.txt": "a\nb\nc",
  "pair.txt": numbered(),
  "place.txt": "a\nb\nc\n",
  "gone.txt": "a\nb\n",
  "conflict.test.ts": numbered(),
  "clean.test.ts": numbered(),
  "gen.txt": "a\nb\nc\n",
  "hand.txt": "a\nb\nc\n",
  "bin.dat": "a\0b\n",
  "latin.txt": "a\nb\nc\n",
  "dropped.txt": "x\n",
  "endings.txt": "a\nb\n",
  "binary.test.ts": "a\0b\n",
  "large.test.ts": large("base"),
};

const FORK: Files = {
  "two.txt": "a\nY\nc\n",
  "apart.txt": "A\nb\nc\nd\ne\n",
  "crlf.txt": "a\r\nY\r\nc\r\n",
  "nonl.txt": "a\nY\nc",
  "pair.txt": numbered({ 2: "F2", 6: "F6" }),
  "place.txt": "a\nY\nc\n",
  "gone.txt": "a\nmine\n",
  "conflict.test.ts": numbered({ 2: "F2" }),
  "clean.test.ts": numbered({ 2: "F2" }),
  "gen.txt": "a\nY\nc\n",
  "hand.txt": "a\nY\nc\n",
  "bin.dat": "a\0fork\n",
  // Written as latin1, so the byte is not UTF-8.
  "latin.txt": "a\n\xff\nc\n",
  "dropped.txt": null,
  "endings.txt": "a\r\nb\r\n",
  "binary.test.ts": "a\0fork\n",
  "large.test.ts": large("fork"),
};

const UPSTREAM: Files = {
  "two.txt": "a\nX\nc\n",
  "apart.txt": "a\nb\nc\nd\nE\n",
  "crlf.txt": "a\nX\nc\n",
  "nonl.txt": "a\nX\nc",
  "pair.txt": numbered({ 2: "U2", 6: "U6", 10: "U10" }),
  "place.txt": "a\nX\nc\n",
  "gone.txt": null,
  "conflict.test.ts": numbered({ 2: "U2", 10: "U10" }),
  "clean.test.ts": numbered({ 10: "U10" }),
  "gen.txt": "a\nX\nc\n",
  "hand.txt": "a\nX\nc\n",
  "bin.dat": "a\0upstream\n",
  "latin.txt": "a\nX\nc\n",
  // With a BOM, CRLF and no final newline.
  "dropped.txt": "\xef\xbb\xbfx\r\ny",
  "endings.txt": "a\nb",
  "binary.test.ts": "a\0upstream\n",
  "large.test.ts": large("upstream"),
};

const KINDS: Record<string, Partial<Item>> = {
  "place.txt": { kind: "needs-place" },
  "gone.txt": { kind: "upstream-deleted" },
  "conflict.test.ts": { kind: "fork-test" },
  "clean.test.ts": { kind: "fork-test" },
  "binary.test.ts": { kind: "fork-test" },
  "large.test.ts": { kind: "fork-test" },
  "gen.txt": { kind: "generated", canRebuild: true },
  "hand.txt": { kind: "generated" },
};

const commit = (branch: string, files: Files, parent?: string) =>
  Buffer.concat([
    Buffer.from(
      `commit refs/heads/${branch}\n${COMMITTER}\ndata ${branch.length}\n${branch}\n` +
        (parent === undefined ? "" : `from refs/heads/${parent}\n`),
    ),
    ...Object.entries(files).flatMap(([path, content]) => {
      if (content === null) return [Buffer.from(`D ${path}\n`)];
      const bytes = Buffer.from(content, "latin1");
      return [
        Buffer.from(`M 100644 inline ${path}\ndata ${bytes.length}\n`),
        bytes,
        Buffer.from("\n"),
      ];
    }),
  ]);

const git = Effect.fn("decisionsTest.git")(function* (cwd: string, args: ReadonlyArray<string>) {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const result = yield* driver.execute({ operation: "decisionsTest.git", cwd, args });
  return result.stdout.trim();
});

const makeRun = Effect.fn("decisionsTest.makeRun")(function* (paths: ReadonlyArray<string>) {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const store = yield* RunStore;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-merge-decisions-" });
  const fork = path.join(root, "fork");
  yield* fs.makeDirectory(fork);
  yield* git(fork, ["init", "-q", "-b", "main", "--template="]);
  yield* driver.execute({
    operation: "decisionsTest.import",
    cwd: fork,
    args: ["fast-import", "--quiet"],
    stdin: Buffer.concat([
      commit("main", BASE),
      commit("fork", FORK, "main"),
      commit("upstream", UPSTREAM, "main"),
    ]),
  });
  const shas = yield* git(fork, ["rev-parse", "main", "fork", "upstream"]);
  const [mergeBaseSha = "", baseSha = "", upstreamSha = ""] = shas.split(/\r?\n/);
  const id = path.basename(root);
  const run: Run = {
    version: 2,
    revision: 0,
    runId: id,
    projectId: ProjectId.make(id),
    tag: "v1.2.3",
    forkCheckoutPath: fork,
    worktreePath: path.join(root, "merge"),
    branch: "sync/upstream-v1.2.3",
    pins: { mergeBaseSha, baseSha, upstreamSha },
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
    ...KINDS[file],
  }));
  return yield* store.create({ ...run, items });
});

const itemOf = (run: Run, path: string) => run.items.find((item) => item.path === path)!;

const latest = Effect.fn("decisionsTest.latest")(function* (run: Run) {
  const store = yield* RunStore;
  return yield* store.get(run.runId);
});

const send = Effect.fn("decisionsTest.send")(function* (
  run: Run,
  path: string,
  decision: DecideInput["decision"],
) {
  const decisions = yield* DecisionsModule;
  const current = yield* latest(run);
  const { revision } = itemOf(current, path);
  return yield* decisions.decide(current, { runId: run.runId, path, revision, decision });
});

const decide = (run: Run, path: string, decision: DecideInput["decision"]) =>
  send(run, path, decision).pipe(Effect.map((after) => itemOf(after, path)));

const refusal = (run: Run, path: string, decision: DecideInput["decision"]) =>
  send(run, path, decision).pipe(
    Effect.flip,
    Effect.map((error) => error.code),
  );

const blob = Effect.fn("decisionsTest.blob")(function* (run: Run, sha: string | null | undefined) {
  if (sha === null || sha === undefined) return null;
  const store = yield* RunStore;
  return Buffer.from(yield* store.getBlob(run.runId, sha)).toString("latin1");
});

const resultOf = (run: Run, item: Item) => blob(run, item.decision?.result);

const idsOf = Effect.fn("decisionsTest.idsOf")(function* (run: Run, path: string) {
  const decisions = yield* DecisionsModule;
  const content = yield* decisions.content(run, path);
  return content.changes.map((change) => change.id);
});

const edit = Effect.fn("decisionsTest.edit")(function* (
  run: Run,
  path: string,
  update: (item: Item) => Item,
) {
  const store = yield* RunStore;
  return yield* store.change(run.runId, {}, (current) => ({
    ...current,
    items: current.items.map((item) => (item.path === path ? update(item) : item)),
  }));
});

const seed = (run: Run, path: string, patch: Partial<Item>) =>
  edit(run, path, (item) => ({ ...item, ...patch }));

/** As the rules left it, without any choice. */
const reset = (run: Run, path: string) =>
  edit(run, path, ({ decision: _d, draft: _t, picks: _p, assigned: _a, locked: _l, ...item }) => ({
    ...item,
    changes: [],
  }));

/** Saved choices as `lock all` leaves them on an item that is still undecided. */
const seedPicks = Effect.fn("decisionsTest.seedPicks")(function* (
  run: Run,
  path: string,
  changes: ReadonlyArray<ChangeDecision & { readonly locked?: true }>,
) {
  const picks = yield* savePicks(
    run.runId,
    new Map(changes.map(({ locked: _locked, ...pick }) => [pick.id, pick])),
  );
  return yield* seed(run, path, {
    ...(picks === undefined ? {} : { picks }),
    changes: changes.map(({ id, choice, locked }) => ({
      id,
      label: id,
      line: 1,
      choice,
      ...(locked ? { locked } : {}),
    })),
  });
});

const choicesOf = (item: Item) =>
  item.changes.flatMap(({ id, choice }) => (choice === undefined ? [] : [{ id, choice }]));

// The data of `TAKE_BACK_CASES` in the web resolver's fixtures.
const TAKE_BACK_CASES: ReadonlyArray<{
  readonly name: string;
  readonly before: NonNullable<Item["decision"]> & {
    readonly changes: ReadonlyArray<{ id: string; choice?: ChangeDecision["choice"] }>;
  };
  readonly sent: DecideInput["decision"];
  readonly expected: {
    readonly decided: boolean;
    readonly draft: string | null;
    readonly changes: ReadonlyArray<{ id: string; choice?: ChangeDecision["choice"] }>;
  };
}> = [
  {
    name: "edit completed whole-file text",
    before: { by: "you", choice: "custom", result: "sha-file-before", at: AT, changes: [] },
    sent: { text: "export const merged = 'draft';", complete: false },
    expected: { decided: false, draft: "export const merged = 'draft';", changes: [] },
  },
  {
    name: "empty a decided change",
    before: {
      by: "you",
      choice: "ours",
      result: "sha-change-before",
      at: AT,
      changes: [{ id: "change-1", choice: "ours" }],
    },
    sent: { changes: [{ id: "change-1", choice: "custom" }] },
    expected: { decided: false, draft: null, changes: [{ id: "change-1" }] },
  },
  {
    name: "empty one of two decided changes",
    before: {
      by: "you",
      choice: "custom",
      result: "sha-two-before",
      at: AT,
      changes: [
        { id: "change-1", choice: "ours" },
        { id: "change-2", choice: "upstream" },
      ],
    },
    sent: { changes: [{ id: "change-1", choice: "custom" }] },
    expected: {
      decided: false,
      draft: null,
      changes: [{ id: "change-1" }, { id: "change-2", choice: "upstream" }],
    },
  },
  {
    name: "confirm empty text after emptying a change",
    before: {
      by: "you",
      choice: "ours",
      result: "sha-change-before",
      at: AT,
      changes: [{ id: "change-1", choice: "ours" }],
    },
    sent: { changes: [{ id: "change-1", choice: "custom", text: "" }] },
    expected: { decided: true, draft: null, changes: [{ id: "change-1", choice: "custom" }] },
  },
  {
    name: "complete whole-file text again",
    before: { by: "you", choice: "custom", result: "sha-file-before", at: AT, changes: [] },
    sent: { text: "export const merged = 'complete';", complete: true },
    expected: { decided: true, draft: null, changes: [] },
  },
];

const everyChange = (choice: "upstream" | "ours" | "both") => {
  const changes = [
    { id: "change-1", choice },
    { id: "change-2", choice },
  ];
  return {
    name: `every change sent as ${choice}`,
    before: { assigned: null, changes: [{ id: "change-1" }, { id: "change-2" }] },
    sent: { changes },
    expected: { choice, assigned: null, changes },
  };
};

// The data of `DECISION_CASES` in the web resolver's fixtures.
const DECISION_CASES: ReadonlyArray<{
  readonly name: string;
  readonly before: {
    readonly assigned: "ai" | null;
    readonly changes: ReadonlyArray<{ id: string }>;
  };
  readonly sent: DecideInput["decision"];
  readonly expected: {
    readonly choice: NonNullable<Item["decision"]>["choice"];
    readonly assigned: "ai" | null;
    readonly changes: ReadonlyArray<{ id: string; choice: ChangeDecision["choice"] }>;
  };
}> = [
  everyChange("ours"),
  everyChange("upstream"),
  everyChange("both"),
  {
    name: "mixed choices are custom",
    before: { assigned: null, changes: [{ id: "change-1" }, { id: "change-2" }] },
    sent: {
      changes: [
        { id: "change-1", choice: "ours" },
        { id: "change-2", choice: "upstream" },
      ],
    },
    expected: {
      choice: "custom",
      assigned: null,
      changes: [
        { id: "change-1", choice: "ours" },
        { id: "change-2", choice: "upstream" },
      ],
    },
  },
  {
    name: "a decision removes the mark for AI",
    before: { assigned: "ai", changes: [{ id: "change-1" }, { id: "change-2" }] },
    sent: {
      changes: [
        { id: "change-1", choice: "ours" },
        { id: "change-2", choice: "ours" },
      ],
    },
    expected: {
      choice: "ours",
      assigned: null,
      changes: [
        { id: "change-1", choice: "ours" },
        { id: "change-2", choice: "ours" },
      ],
    },
  },
];

/** The cases name changes `change-1` and `change-2`; a file's real ids stand in for them. */
const withRealIds = <A>(value: A, ids: ReadonlyArray<string>): A =>
  JSON.parse(
    ids.reduce(
      (text, id, index) => text.replaceAll(`change-${index + 1}`, id),
      JSON.stringify(value),
    ),
  ) as A;

it.layer(layerTest, { excludeTestServices: true })("decisions", (it) => {
  it.effect("builds the results of the table", () =>
    Effect.gen(function* () {
      const run = yield* makeRun(["two.txt", "crlf.txt", "nonl.txt"]);
      const [id = ""] = yield* idsOf(run, "two.txt");
      const table: ReadonlyArray<[string, DecideInput["decision"], string | null]> = [
        ["two.txt", { choice: "upstream" }, "a\nX\nc\n"],
        ["two.txt", { choice: "ours" }, "a\nY\nc\n"],
        ["two.txt", { choice: "both" }, "a\nX\nY\nc\n"],
        [
          "two.txt",
          { changes: [{ id, choice: "custom", upstreamLines: [1], oursLines: [] }] },
          "a\nX\nc\n",
        ],
        [
          "two.txt",
          { changes: [{ id, choice: "custom", upstreamLines: [], oursLines: [] }] },
          null,
        ],
        ["crlf.txt", { choice: "upstream" }, "a\r\nX\r\nc\r\n"],
        ["nonl.txt", { choice: "ours" }, "a\nY\nc"],
      ];
      for (const [path, decision, expected] of table) {
        const item = yield* decide(run, path, decision);
        expect([path, decision, yield* resultOf(run, item)]).toEqual([path, decision, expected]);
      }
      expect(itemOf(yield* latest(run), "two.txt").revision).toBe(5);
    }),
  );

  it.effect("takes choices back as the shared cases say", () =>
    Effect.gen(function* () {
      const run = yield* makeRun(["two.txt", "pair.txt"]);
      for (const shared of TAKE_BACK_CASES) {
        const path = shared.before.changes.length === 2 ? "pair.txt" : "two.txt";
        const { before, sent, expected } = withRealIds(shared, yield* idsOf(run, path));
        const { changes, ...decision } = before;
        const picks = changes.flatMap(({ id, choice }) =>
          choice === undefined ? [] : [{ id, choice }],
        );
        yield* reset(run, path);
        yield* seedPicks(run, path, picks);
        yield* seed(run, path, { decision });
        const item = yield* decide(run, path, sent);
        expect({
          name: shared.name,
          decided: item.decision !== undefined,
          draft: yield* blob(run, item.draft),
          changes: choicesOf(item),
        }).toEqual({
          name: shared.name,
          ...expected,
          changes: expected.changes.filter((change) => change.choice !== undefined),
        });
      }
    }),
  );

  it.effect("names the choice as the shared cases say", () =>
    Effect.gen(function* () {
      const run = yield* makeRun(["pair.txt"]);
      const ids = yield* idsOf(run, "pair.txt");
      for (const shared of DECISION_CASES) {
        const { before, sent, expected } = withRealIds(shared, ids);
        yield* reset(run, "pair.txt");
        if (before.assigned !== null) {
          yield* seed(run, "pair.txt", { assigned: before.assigned });
        }
        const item = yield* decide(run, "pair.txt", sent);
        expect({
          name: shared.name,
          choice: item.decision?.choice,
          assigned: item.assigned ?? null,
          changes: choicesOf(item),
        }).toEqual({ name: shared.name, ...expected });
      }
    }),
  );

  it.effect("offers each kind its own whole choices and lists what they skip", () =>
    Effect.gen(function* () {
      const run = yield* makeRun([
        "gone.txt",
        "conflict.test.ts",
        "clean.test.ts",
        "place.txt",
        "gen.txt",
        "hand.txt",
        "bin.dat",
      ]);
      const chosen = Effect.fnUntraced(function* (path: string, choice: "ours" | "upstream") {
        const item = yield* decide(run, path, { choice });
        return [yield* resultOf(run, item), item.decision?.skipped];
      });

      expect(yield* chosen("gone.txt", "ours")).toEqual([
        "a\nmine\n",
        { whole: true, labels: ["Upstream removed this file"] },
      ]);
      expect(yield* chosen("gone.txt", "upstream")).toEqual([null, undefined]);
      expect(yield* chosen("place.txt", "upstream")).toEqual(["a\nX\nc\n", undefined]);
      expect(yield* chosen("bin.dat", "ours")).toEqual(["a\0fork\n", { whole: true, labels: [] }]);
      expect(yield* chosen("bin.dat", "upstream")).toEqual(["a\0upstream\n", undefined]);

      const reapplied = yield* decide(run, "conflict.test.ts", { choice: "reapply" });
      expect(yield* resultOf(run, reapplied)).toBe(numbered({ 2: "F2", 10: "U10" }));
      expect(reapplied.decision?.skipped).toEqual({ whole: false, labels: ["U2"] });
      const merged = yield* decide(run, "clean.test.ts", { choice: "reapply" });
      expect(yield* resultOf(run, merged)).toBe(numbered({ 2: "F2", 10: "U10" }));
      expect(merged.decision?.skipped).toBeUndefined();

      expect(yield* chosen("gen.txt", "ours")).toEqual([
        "a\nY\nc\n",
        { whole: true, labels: ["X"] },
      ]);
      const rebuild = yield* decide(run, "gen.txt", { choice: "rebuild" });
      expect(rebuild.decision).toMatchObject({ by: "you", choice: "rebuild", result: null });

      const refused: ReadonlyArray<[string, DecideInput["decision"]]> = [
        ["gone.txt", { choice: "both" }],
        ["place.txt", { choice: "ours" }],
        ["conflict.test.ts", { choice: "ours" }],
        ["gen.txt", { choice: "upstream" }],
        ["hand.txt", { choice: "ours" }],
        ["hand.txt", { choice: "rebuild" }],
        ["bin.dat", { choice: "both" }],
        ["bin.dat", { text: "a", complete: true }],
        ["bin.dat", { changes: [] }],
        ["gone.txt", { changes: [] }],
        ["gen.txt", { changes: [] }],
        ["gone.txt", { text: "a", complete: true }],
        ["gen.txt", { text: "a", complete: false }],
      ];
      for (const [path, decision] of refused) {
        expect([path, decision, yield* refusal(run, path, decision)]).toEqual([
          path,
          decision,
          "invalid_state",
        ]);
      }
    }),
  );

  it.effect("patches single changes and keeps the others", () =>
    Effect.gen(function* () {
      const run = yield* makeRun(["pair.txt", "place.txt", "latin.txt"]);
      const [first = "", second = ""] = yield* idsOf(run, "pair.txt");

      const half = yield* decide(run, "pair.txt", {
        changes: [{ id: first, choice: "upstream" }],
      });
      expect(half.decision).toBeUndefined();
      expect(choicesOf(half)).toEqual([{ id: first, choice: "upstream" }]);

      yield* decide(run, "pair.txt", { choice: "both" });
      const patched = yield* decide(run, "pair.txt", {
        changes: [{ id: second, choice: "custom", text: "typed" }],
      });
      expect(choicesOf(patched)).toEqual([
        { id: first, choice: "both" },
        { id: second, choice: "custom" },
      ]);
      expect(patched.decision).toMatchObject({ by: "you", choice: "custom" });
      expect(yield* resultOf(run, patched)).toBe(numbered({ 2: "U2\nF2", 6: "typed", 10: "U10" }));
      expect(patched.decision?.skipped).toEqual({ whole: false, labels: ["U6"] });

      const [place = ""] = yield* idsOf(run, "place.txt");
      const blank = yield* decide(run, "place.txt", {
        changes: [{ id: place, choice: "custom", text: " \n" }],
      });
      expect([blank.decision, choicesOf(blank)]).toEqual([undefined, []]);

      const [latin = ""] = yield* idsOf(run, "latin.txt");
      const typed = { changes: [{ id: latin, choice: "custom", text: "x" }] } as const;
      expect(yield* refusal(run, "latin.txt", typed)).toBe("invalid_state");
      expect(yield* refusal(run, "latin.txt", { text: "x", complete: false })).toBe(
        "invalid_state",
      );
      const kept = yield* decide(run, "latin.txt", { choice: "ours" });
      expect(yield* resultOf(run, kept)).toBe(FORK["latin.txt"]);
      expect(
        yield* refusal(run, "pair.txt", { changes: [{ id: "unknown", choice: "ours" }] }),
      ).toBe("stale");
    }),
  );

  it.effect("names a file's choice after its changes and counts each save once", () =>
    Effect.gen(function* () {
      const run = yield* makeRun(["pair.txt", "two.txt", "crlf.txt"]);
      const decisions = yield* DecisionsModule;
      const [first = "", second = ""] = yield* idsOf(run, "pair.txt");
      const choose = (id: string, choice: "ours" | "upstream") =>
        decide(run, "pair.txt", { changes: [{ id, choice }] });

      const one = yield* choose(first, "ours");
      expect([one.revision, one.changes.length, one.decision]).toEqual([1, 2, undefined]);
      const ours = yield* choose(second, "ours");
      expect(ours.decision).toMatchObject({
        choice: "ours",
        skipped: { whole: true, labels: ["U2", "U6"] },
      });
      expect([ours.revision, ours.picks === undefined, choicesOf(ours).length]).toEqual([
        2,
        false,
        2,
      ]);

      const mixed = yield* choose(second, "upstream");
      expect(mixed.revision).toBe(3);
      expect(mixed.decision).toMatchObject({
        choice: "custom",
        skipped: { whole: false, labels: ["U2"] },
      });
      const upstream = yield* choose(first, "upstream");
      expect([upstream.decision?.choice, upstream.decision?.skipped]).toEqual([
        "upstream",
        undefined,
      ]);

      // Neither file has its changes filled yet.
      expect((yield* decide(run, "two.txt", { clear: true })).revision).toBe(1);
      const before = yield* latest(run);
      const after = yield* decisions.decideMany(before, {
        runId: run.runId,
        paths: ["crlf.txt"],
        choice: "ours",
      });
      const { revision, changes } = itemOf(after, "crlf.txt");
      expect([revision, changes.length]).toEqual([1, 1]);
      expect(itemOf(after, "pair.txt")).toEqual(itemOf(before, "pair.txt"));
    }),
  );

  it.effect("lists only what upstream changed as skipped by ours", () =>
    Effect.gen(function* () {
      const run = yield* makeRun(["apart.txt"]);
      const [first = "", second = ""] = yield* idsOf(run, "apart.txt");
      const skipped = { whole: true, labels: ["E"] };

      const whole = yield* decide(run, "apart.txt", { choice: "ours" });
      expect(whole.decision?.skipped).toEqual(skipped);
      yield* reset(run, "apart.txt");
      const byChange = yield* decide(run, "apart.txt", {
        changes: [
          { id: first, choice: "ours" },
          { id: second, choice: "ours" },
        ],
      });
      expect(byChange.decision?.skipped).toEqual(skipped);
    }),
  );

  it.effect("never changes what is locked", () =>
    Effect.gen(function* () {
      const run = yield* makeRun(["pair.txt", "place.txt"]);
      const [first = "", second = ""] = yield* idsOf(run, "pair.txt");
      yield* seedPicks(run, "pair.txt", [{ id: first, choice: "ours", locked: true }]);

      expect(
        yield* refusal(run, "pair.txt", { changes: [{ id: first, choice: "upstream" }] }),
      ).toBe("locked");
      expect(yield* refusal(run, "pair.txt", { text: "x", complete: false })).toBe("locked");
      expect(yield* refusal(run, "pair.txt", { text: "x", complete: true })).toBe("locked");

      const whole = yield* decide(run, "pair.txt", { choice: "upstream" });
      expect(yield* resultOf(run, whole)).toBe(numbered({ 2: "F2", 6: "U6", 10: "U10" }));
      expect(whole.decision).toMatchObject({
        choice: "custom",
        skipped: { whole: false, labels: ["U2"] },
      });
      expect(choicesOf(whole)).toEqual([{ id: first, choice: "ours" }]);

      const patched = yield* decide(run, "pair.txt", {
        changes: [{ id: second, choice: "ours" }],
      });
      expect(yield* resultOf(run, patched)).toBe(numbered({ 2: "F2", 6: "F6", 10: "U10" }));
      for (const decision of [{ clear: true }, { leaveForAi: true }] as const) {
        const item = yield* decide(run, "pair.txt", decision);
        expect(item.changes[0]).toMatchObject({ id: first, choice: "ours", locked: true });
        expect(choicesOf(item)).toEqual([{ id: first, choice: "ours" }]);
        expect([item.decision, item.picks === undefined]).toEqual([undefined, false]);
      }

      const [place = ""] = yield* idsOf(run, "place.txt");
      yield* seedPicks(run, "place.txt", [{ id: place, choice: "ours", locked: true }]);
      expect(yield* refusal(run, "place.txt", { choice: "upstream" })).toBe("locked");

      yield* seed(run, "place.txt", { changes: [], locked: true });
      expect(yield* refusal(run, "place.txt", { clear: true })).toBe("locked");
      yield* reset(run, "place.txt");
      yield* seed(run, "place.txt", {
        decision: { by: "ai", choice: "custom", result: null, at: AT },
      });
      expect(yield* refusal(run, "place.txt", { clear: true })).toBe("locked");
    }),
  );

  it.effect("saves a draft until the text is complete", () =>
    Effect.gen(function* () {
      const run = yield* makeRun(["crlf.txt"]);
      const [id = ""] = yield* idsOf(run, "crlf.txt");
      yield* decide(run, "crlf.txt", { changes: [{ id, choice: "ours" }] });

      const draft = yield* decide(run, "crlf.txt", { text: "a\né\n", complete: false });
      expect([draft.decision, draft.picks, choicesOf(draft)]).toEqual([undefined, undefined, []]);
      expect(yield* blob(run, draft.draft)).toBe(Buffer.from("a\né\n").toString("latin1"));

      const marked = { text: "<<<<<<< fork\na\n", complete: true } as const;
      expect(yield* refusal(run, "crlf.txt", marked)).toBe("invalid_state");
      for (const end of ["\n", "\r"]) {
        const text = ["<<<<<<< fork", "Y", "=======", "X", ">>>>>>> up"].join(end);
        const typed = { changes: [{ id, choice: "custom", text }] } as const;
        expect(yield* refusal(run, "crlf.txt", typed)).toBe("invalid_state");
      }
      for (const decision of [{ clear: true }, { leaveForAi: true }] as const) {
        yield* decide(run, "crlf.txt", { text: "x", complete: false });
        expect((yield* decide(run, "crlf.txt", decision)).draft).toBeUndefined();
      }

      const complete = yield* decide(run, "crlf.txt", { text: "a\nc\n", complete: true });
      expect(complete.draft).toBeUndefined();
      expect(yield* resultOf(run, complete)).toBe("a\r\nc\r\n");
      expect(complete.decision?.skipped).toEqual({ whole: false, labels: ["X"] });

      const blank = yield* decide(run, "crlf.txt", { text: "  \n", complete: true });
      expect(yield* resultOf(run, blank)).toBe("");
    }),
  );

  it.effect("keeps a file for the one who has it", () =>
    Effect.gen(function* () {
      const run = yield* makeRun(["two.txt"]);
      const left = yield* decide(run, "two.txt", { leaveForAi: true });
      expect(left.assigned).toBe("ai");
      expect((yield* decide(run, "two.txt", { choice: "ours" })).assigned).toBeUndefined();
      yield* decide(run, "two.txt", { leaveForAi: true });
      expect((yield* decide(run, "two.txt", { clear: true })).assigned).toBeUndefined();

      yield* seed(run, "two.txt", { assigned: "you" });
      const all: ReadonlyArray<DecideInput["decision"]> = [
        { choice: "ours" },
        { text: "x", complete: false },
        { clear: true },
      ];
      for (const decision of all) {
        expect((yield* decide(run, "two.txt", decision)).assigned).toBe("you");
      }
      // Handing it back is the one way out of `you`.
      expect((yield* decide(run, "two.txt", { leaveForAi: true })).assigned).toBe("ai");
      yield* seed(run, "two.txt", { assigned: "you" });

      const store = yield* RunStore;
      yield* store.change(run.runId, {}, (current) => ({ ...current, step: "ai" }));
      expect(yield* refusal(run, "two.txt", { leaveForAi: true })).toBe("invalid_state");
      expect((yield* decide(run, "two.txt", { choice: "ours" })).decision?.by).toBe("you");
    }),
  );

  it.effect("checks the latest run again while it saves", () =>
    Effect.gen(function* () {
      const run = yield* makeRun(["two.txt"]);
      const decisions = yield* DecisionsModule;
      const input = { runId: run.runId, path: "two.txt", revision: 0 };
      yield* decisions.decide(run, { ...input, decision: { choice: "ours" } });
      const saved = yield* latest(run);

      // `run` is what a second client still holds.
      const late = yield* Effect.flip(
        decisions.decide(run, { ...input, decision: { choice: "upstream" } }),
      );
      expect(late.code).toBe("stale");
      expect(yield* latest(run)).toEqual(saved);
      const unknown = yield* Effect.flip(
        decisions.decide(saved, { ...input, path: "nope.txt", decision: { clear: true } }),
      );
      expect(unknown.code).toBe("invalid_state");
    }),
  );

  it.effect("chooses many files without touching what was begun", () =>
    Effect.gen(function* () {
      const paths = [
        "two.txt",
        "crlf.txt",
        "nonl.txt",
        "pair.txt",
        "place.txt",
        "gone.txt",
        "bin.dat",
        "latin.txt",
      ];
      const run = yield* makeRun(paths);
      const decisions = yield* DecisionsModule;
      const many = Effect.fnUntraced(function* (choice: "ai" | "both" | "ours") {
        const before = yield* latest(run);
        const after = yield* decisions.decideMany(before, { runId: run.runId, paths, choice });
        expect(after.revision).toBe(before.revision + 1);
        return after.items.filter((item) => item.revision > itemOf(before, item.path).revision);
      });

      yield* decide(run, "crlf.txt", { choice: "upstream" });
      yield* decide(run, "nonl.txt", { text: "x", complete: false });
      yield* seed(run, "latin.txt", { assigned: "you" });
      const [first = ""] = yield* idsOf(run, "pair.txt");
      yield* decide(run, "pair.txt", { changes: [{ id: first, choice: "ours" }] });

      const both = yield* many("both");
      expect(both.map((item) => item.path)).toEqual(["two.txt"]);
      expect(yield* resultOf(run, both[0]!)).toBe("a\nX\nY\nc\n");

      yield* reset(run, "two.txt");
      const ours = yield* many("ours");
      expect(ours.map((item) => item.path)).toEqual(["two.txt", "bin.dat"]);

      const ai = yield* many("ai");
      expect(ai.map((item) => [item.path, item.assigned])).toEqual([
        ["place.txt", "ai"],
        ["gone.txt", "ai"],
      ]);
      const unknown = yield* Effect.flip(
        decisions.decideMany(yield* latest(run), {
          runId: run.runId,
          paths: ["nope.txt"],
          choice: "ai",
        }),
      );
      expect(unknown.code).toBe("invalid_state");

      const store = yield* RunStore;
      yield* store.change(run.runId, {}, (current) => ({ ...current, step: "ai" }));
      const late = yield* Effect.flip(
        decisions.decideMany(yield* latest(run), { runId: run.runId, paths, choice: "ai" }),
      );
      expect(late.code).toBe("invalid_state");
    }),
  );

  it.effect("keeps a fork test it cannot show, but cannot reapply it", () =>
    Effect.gen(function* () {
      const paths = ["binary.test.ts", "large.test.ts"];
      const run = yield* makeRun(paths);
      for (const path of paths) {
        expect(yield* refusal(run, path, { choice: "reapply" })).toBe("invalid_state");
        const item = yield* decide(run, path, { choice: "ours" });
        expect(yield* resultOf(run, item)).toBe(FORK[path]);
        expect(item.decision?.skipped).toEqual({ whole: true, labels: [] });
      }
    }),
  );

  it.effect("takes upstream's file as it is where the fork has none", () =>
    Effect.gen(function* () {
      const run = yield* makeRun(["dropped.txt"]);
      const [id = ""] = yield* idsOf(run, "dropped.txt");
      const table: ReadonlyArray<DecideInput["decision"]> = [
        { choice: "upstream" },
        { choice: "both" },
        { changes: [{ id, choice: "upstream" }] },
        { changes: [{ id, choice: "both" }] },
      ];
      for (const decision of table) {
        const item = yield* decide(run, "dropped.txt", decision);
        expect([decision, yield* resultOf(run, item)]).toEqual([decision, UPSTREAM["dropped.txt"]]);
      }
    }),
  );

  it.effect("takes a side's own file where there is nothing to show", () =>
    Effect.gen(function* () {
      const run = yield* makeRun(["endings.txt"]);
      expect(yield* idsOf(run, "endings.txt")).toEqual([]);
      const upstream = yield* decide(run, "endings.txt", { choice: "upstream" });
      expect(yield* resultOf(run, upstream)).toBe(UPSTREAM["endings.txt"]);
      const ours = yield* decide(run, "endings.txt", { choice: "ours" });
      expect(yield* resultOf(run, ours)).toBe(FORK["endings.txt"]);
    }),
  );
});
