// oxlint-disable effecttsgo/node-builtin-import -- runs the replay against temp git repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  findForkParent,
  hunksIdentical,
  intersects,
  lineRungs,
  measureBaseline,
  compareSeamedUnit,
  measureSync,
  parseHunks,
  parseNameStatus,
  renderResolverReplay,
  resolverReplayPassed,
  selectUnits,
  statusVerdict,
  summarizeSync,
  tokenize,
  touchesOrOverlaps,
  type Hunk,
  type UnitComparison,
  type UnitOutcome,
} from "./upstream-replay.ts";
import type { Seam } from "./seamRegistry.ts";
import type { ReplayResult, SeamResult } from "./seamReplay.ts";
import type { PathDecision } from "./upstreamResolver.ts";

const hunk = (start: number, end: number, added: Array<string> = []): Hunk => ({
  start,
  end,
  added,
  removed: [],
});

describe("parseHunks", () => {
  it("reads base ranges, insertions and per-path blocks", () => {
    const diff = [
      "diff --git a/a.ts b/a.ts",
      "index 111..222 100644",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -3 +3 @@",
      "-old",
      "+new",
      "@@ -7,0 +8,2 @@",
      "+x",
      "+y",
      "@@ -10,2 +11,0 @@",
      "--- looks like a header",
      "-gone",
      "diff --git a/dir/b.ts b/dir/b.ts",
      "--- a/dir/b.ts",
      "+++ b/dir/b.ts",
      "@@ -1 +1 @@",
      "-b",
      "+c",
    ].join("\n");
    const parsed = parseHunks(diff);
    assert.deepStrictEqual(parsed.get("a.ts"), [
      { start: 2, end: 3, added: ["new"], removed: ["old"] },
      { start: 7, end: 7, added: ["x", "y"], removed: [] },
      { start: 9, end: 11, added: [], removed: ["-- looks like a header", "gone"] },
    ]);
    assert.deepStrictEqual(parsed.get("dir/b.ts"), [
      { start: 0, end: 1, added: ["c"], removed: ["b"] },
    ]);
  });

  it("gives a binary change no hunks", () => {
    const diff =
      "diff --git a/x.bin b/x.bin\nindex 1..2 100644\nBinary files a/x.bin and b/x.bin differ\n";
    assert.deepStrictEqual(parseHunks(diff).get("x.bin"), []);
  });
});

describe("selection and rungs", () => {
  it("parses name-status pairs", () => {
    const statuses = parseNameStatus("M\0a.ts\0D\0dir/b.ts\0");
    assert.deepStrictEqual(
      [...statuses],
      [
        ["a.ts", "M"],
        ["dir/b.ts", "D"],
      ],
    );
  });

  it("selects only paths changed on both sides", () => {
    const upstream = new Map([
      ["both.ts", "M"],
      ["upstream-only.ts", "M"],
    ]);
    const fork = new Map([
      ["both.ts", "D"],
      ["fork-only.ts", "M"],
    ]);
    assert.deepStrictEqual(selectUnits(upstream, fork), [
      { path: "both.ts", upstreamStatus: "M", forkStatus: "D" },
    ]);
  });

  it("separates adjacent from overlapping ranges", () => {
    assert.isTrue(touchesOrOverlaps(hunk(2, 4), hunk(4, 6)));
    assert.isFalse(intersects(hunk(2, 4), hunk(4, 6)));
    assert.isTrue(intersects(hunk(2, 5), hunk(4, 6)));
  });

  it("conflicts insertions only at the same point", () => {
    assert.isTrue(intersects(hunk(3, 3, ["a"]), hunk(3, 3, ["b"])));
    assert.isFalse(intersects(hunk(3, 3, ["a"]), hunk(4, 4, ["b"])));
    assert.isTrue(intersects(hunk(3, 3), hunk(2, 5)));
    assert.isFalse(intersects(hunk(3, 3), hunk(3, 5)));
  });

  it("never conflicts identical hunks", () => {
    assert.isTrue(hunksIdentical(hunk(2, 3, ["x"]), hunk(2, 3, ["x"])));
    const rungs = lineRungs(
      { path: "a.ts", upstreamStatus: "M", forkStatus: "M" },
      { upstream: [hunk(2, 3, ["x"])], fork: [hunk(2, 3, ["x"])] },
    );
    assert.deepStrictEqual(rungs, { gitLike: false, zeroFuzz: false });
  });

  it("treats add and delete as conflicts unless both deleted", () => {
    assert.strictEqual(statusVerdict("A", "A"), "conflict");
    assert.strictEqual(statusVerdict("D", "M"), "conflict");
    assert.strictEqual(statusVerdict("M", "D"), "conflict");
    assert.strictEqual(statusVerdict("D", "D"), "none");
    assert.strictEqual(statusVerdict("M", "M"), "content");
    assert.deepStrictEqual(
      lineRungs({ path: "a", upstreamStatus: "D", forkStatus: "D" }, { upstream: [], fork: [] }),
      { gitLike: false, zeroFuzz: false },
    );
  });

  it("keeps a unit with an unreadable side conflicting", () => {
    assert.deepStrictEqual(
      lineRungs(
        { path: "a", upstreamStatus: "M", forkStatus: "M" },
        { upstream: [], fork: [hunk(1, 2)] },
      ),
      { gitLike: true, zeroFuzz: true },
    );
  });
});

describe("tokenize", () => {
  it("emits one token per line without whitespace", () => {
    assert.strictEqual(
      tokenize("const a = foo('x y', 12);\n"),
      ["const", "a", "=", "foo", "(", "'x y'", ",", "12", ")", ";"].join("\n") + "\n",
    );
  });
});

const GIT_ENV = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  LC_ALL: "C",
};

const lines = (...rows: Array<string>) => `${rows.join("\n")}\n`;
const BASE_TEXT = lines("l0", "l1", "l2", "l3", "l4", "l5", "l6", "l7", "l8", "l9");
const replaceLine = (text: string, index: number, value: string) =>
  text
    .split("\n")
    .map((row, rowIndex) => (rowIndex === index ? value : row))
    .join("\n");
const insertAfter = (text: string, index: number, value: string) =>
  text
    .split("\n")
    .flatMap((row, rowIndex) => (rowIndex === index ? [row, value] : [row]))
    .join("\n");

function createSyncFixture() {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-replay-")),
  );
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd: root, encoding: "utf8", env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
  const write = (file: string, content: string) => {
    const target = NodePath.join(root, file);
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.writeFileSync(target, content);
  };
  const commitAll = (message: string) => {
    git("add", "-A");
    git("commit", "-m", message);
    return git("rev-parse", "HEAD");
  };
  return {
    root,
    git,
    write,
    commitAll,
    [Symbol.dispose]() {
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
  };
}

// An old registry shape: no version, deltas or fingerprints, which today's parser rejects.
const SEAMS_AT_FORK = JSON.stringify({
  files: {
    "generated.ts": { seams: [{ mechanism: "generated" }] },
    "legacy.ts": { legacy: true },
    "seamed-resolved.ts": { seams: [{ mechanism: "mount", retired: true }] },
    "seamed-token.ts": { seams: [{ mechanism: "hook" }] },
  },
});

const TOKEN_BASE = lines("keep", "const value = alpha + beta;", "keep");
const tokenLine = (expression: string) => lines("keep", `const value = ${expression};`, "keep");

// Base O, upstream branch to N, fork branch to F, then merge M (parents F, N).
function buildSync(fixture: ReturnType<typeof createSyncFixture>) {
  const { git, write, commitAll } = fixture;
  git("init", "--initial-branch=main");
  const textFiles = [
    "upstream-only.ts",
    "fork-only.ts",
    "adjacent.ts",
    "overlap.ts",
    "identical.ts",
    "same-point.ts",
    "other-point.ts",
    "both-deleted.ts",
    "delete-modify.ts",
    "generated.ts",
    "legacy.ts",
    "split-hunks.ts",
  ];
  const tokenFiles = ["token-split.ts", "token-same.ts", "seamed-token.ts", "seamed-resolved.ts"];
  for (const file of textFiles) write(file, BASE_TEXT);
  for (const file of tokenFiles) write(file, TOKEN_BASE);
  const base = commitAll("base");

  git("checkout", "-b", "upstream");
  write("upstream-only.ts", replaceLine(BASE_TEXT, 2, "up"));
  write("adjacent.ts", replaceLine(BASE_TEXT, 2, "up"));
  write("overlap.ts", replaceLine(BASE_TEXT, 4, "up"));
  write("identical.ts", replaceLine(BASE_TEXT, 4, "same"));
  write("same-point.ts", insertAfter(BASE_TEXT, 3, "up-line"));
  write("other-point.ts", insertAfter(BASE_TEXT, 3, "up-line"));
  write("both-added.ts", lines("upstream"));
  git("rm", "-q", "both-deleted.ts");
  git("rm", "-q", "delete-modify.ts");
  write("generated.ts", replaceLine(BASE_TEXT, 1, "up"));
  write("legacy.ts", replaceLine(BASE_TEXT, 1, "up"));
  // Two hunks two lines apart: diff.interHunkContext=3 would fuse them.
  write("split-hunks.ts", replaceLine(replaceLine(BASE_TEXT, 1, "up"), 4, "up"));
  for (const file of tokenFiles) write(file, tokenLine("gamma + beta"));
  const theirs = commitAll("upstream");

  git("checkout", "-b", "fork", base);
  write("fork-only.ts", replaceLine(BASE_TEXT, 2, "fork"));
  write("adjacent.ts", replaceLine(BASE_TEXT, 3, "fork"));
  write("overlap.ts", replaceLine(BASE_TEXT, 4, "fork"));
  write("identical.ts", replaceLine(BASE_TEXT, 4, "same"));
  write("same-point.ts", insertAfter(BASE_TEXT, 3, "fork-line"));
  write("other-point.ts", insertAfter(BASE_TEXT, 7, "fork-line"));
  write("both-added.ts", lines("fork"));
  git("rm", "-q", "both-deleted.ts");
  write("delete-modify.ts", replaceLine(BASE_TEXT, 1, "fork"));
  write("generated.ts", replaceLine(BASE_TEXT, 1, "fork"));
  write("legacy.ts", replaceLine(BASE_TEXT, 1, "fork"));
  write("split-hunks.ts", replaceLine(BASE_TEXT, 2, "fork"));
  // Same line on both sides: the same token (alpha) clashes, a different token (beta) does not.
  write("token-same.ts", tokenLine("delta + beta"));
  write("seamed-token.ts", tokenLine("delta + beta"));
  write("token-split.ts", tokenLine("alpha + delta"));
  write("seamed-resolved.ts", tokenLine("alpha + delta"));
  write("plusplus/seams.json", SEAMS_AT_FORK);
  const ours = commitAll("fork");

  git("merge", "-s", "ours", "--no-ff", "-m", "sync", "upstream");
  return { base, theirs, ours };
}

function setProcessEnv(entries: Record<string, string>): () => void {
  const previous = Object.keys(entries).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, entries);
  return () => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}

const withGitConfig = (entries: Record<string, string>) =>
  Effect.acquireRelease(
    Effect.sync(() => setProcessEnv(entries)),
    (restore) => Effect.sync(restore),
  );

const INTER_HUNK_CONTEXT_CONFIG = {
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "diff.interHunkContext",
  GIT_CONFIG_VALUE_0: "3",
};

const verdictOf = (outcome: UnitOutcome) => [outcome.gitLike, outcome.zeroFuzz, outcome.token];

describe("measureSync on a fixture repository", () => {
  const measure = (recordedPaths: Array<string>, gitConfig: Record<string, string> = {}) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* Effect.acquireDisposable(Effect.sync(createSyncFixture));
        const refs = buildSync(fixture);
        assert.strictEqual(yield* findForkParent(fixture.root, refs.theirs), refs.ours);
        yield* withGitConfig(gitConfig);
        return yield* measureSync({ cwd: fixture.root, tag: "fixture", refs, recordedPaths });
      }),
    ).pipe(Effect.provide(NodeServices.layer));

  it.live("classifies every unit kind through the rungs", () =>
    Effect.gen(function* () {
      const measurement = yield* measure([
        "overlap.ts",
        "delete-modify.ts",
        "both-added.ts",
        "not-a-unit.ts",
      ]);
      // 16 upstream paths; 15 are units. The upstream-only, fork-only and seams.json paths are not.
      assert.strictEqual(measurement.upstreamTouched, 16);
      assert.strictEqual(measurement.all.units, 15);
      assert.strictEqual(measurement.recordedTotal, 4);
      assert.deepStrictEqual(measurement.recordedOutsideUnits, ["not-a-unit.ts"]);
      assert.strictEqual(measurement.all.recorded, 3);
      assert.strictEqual(measurement.all.clean, 12);
      // Not git-like: identical, both-deleted, other-point.
      assert.strictEqual(measurement.all.gitLike, 12);
      assert.strictEqual(measurement.all.gitLikeMissesRecorded, 0);
      // Zero-fuzz drops adjacent and split-hunks.
      assert.strictEqual(measurement.all.zeroFuzz, 10);
      // Token drops token-split and seamed-resolved: distinct tokens on one line.
      assert.strictEqual(measurement.all.token, 8);
    }),
  );

  it.live("reports each unit's rungs by path", () =>
    Effect.gen(function* () {
      const { outcomes } = yield* measure(["overlap.ts"]);
      const expected: Array<[string, Array<boolean>]> = [
        ["adjacent.ts", [true, false, false]],
        ["both-added.ts", [true, true, true]],
        ["both-deleted.ts", [false, false, false]],
        ["delete-modify.ts", [true, true, true]],
        ["generated.ts", [true, true, true]],
        ["identical.ts", [false, false, false]],
        ["legacy.ts", [true, true, true]],
        ["other-point.ts", [false, false, false]],
        ["overlap.ts", [true, true, true]],
        ["same-point.ts", [true, true, true]],
        ["seamed-resolved.ts", [true, true, false]],
        ["seamed-token.ts", [true, true, true]],
        ["split-hunks.ts", [true, false, false]],
        ["token-same.ts", [true, true, true]],
        ["token-split.ts", [true, true, false]],
      ];
      assert.deepStrictEqual(
        outcomes.map((outcome) => [outcome.path, verdictOf(outcome)]).sort(),
        expected,
      );
      assert.deepStrictEqual(
        outcomes.filter((outcome) => outcome.recorded).map((outcome) => outcome.path),
        ["overlap.ts"],
      );
      assert.deepStrictEqual(
        outcomes
          .filter((outcome) => outcome.seamed)
          .map((outcome) => outcome.path)
          .sort(),
        ["seamed-resolved.ts", "seamed-token.ts"],
      );
      const deleteModify = outcomes.find((outcome) => outcome.path === "delete-modify.ts");
      assert.deepStrictEqual([deleteModify?.upstreamStatus, deleteModify?.forkStatus], ["D", "M"]);
    }),
  );

  it.live("ignores a user's diff.interHunkContext", () =>
    Effect.gen(function* () {
      const plain = yield* measure([]);
      const configured = yield* measure([], INTER_HUNK_CONTEXT_CONFIG);
      assert.deepStrictEqual(configured.outcomes, plain.outcomes);
      assert.deepStrictEqual(configured.all, plain.all);
    }),
  );

  it.live("counts seamed units apart and keeps their token conflicts with hunks", () =>
    Effect.gen(function* () {
      const measurement = yield* measure([]);
      // generated and legacy rows are not seamed.
      assert.strictEqual(measurement.seamed.units, 2);
      assert.strictEqual(measurement.seamed.zeroFuzz, 2);
      assert.strictEqual(measurement.seamed.token, 1);
      assert.deepStrictEqual(
        measurement.seamedTokenConflicts.map((unit) => unit.path),
        ["seamed-token.ts"],
      );
      const [conflict] = measurement.seamedTokenConflicts[0]!.conflicts;
      assert.strictEqual(conflict?.upstream, "alpha => gamma");
      assert.strictEqual(conflict?.fork, "alpha => delta");
    }),
  );
});

describe("findForkParent", () => {
  const inFixture = <A, E, R>(
    run: (
      fixture: ReturnType<typeof createSyncFixture>,
      refs: ReturnType<typeof buildSync>,
    ) => Effect.Effect<A, E, R>,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* Effect.acquireDisposable(Effect.sync(createSyncFixture));
        return yield* run(fixture, buildSync(fixture));
      }),
    );

  it.live("fails when no merge has the ref as second parent", () =>
    inFixture((fixture) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(findForkParent(fixture.root, "0".repeat(40)));
        assert.include(error.message, "No merge reachable from HEAD");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("fails when merges of the ref disagree on the fork parent", () =>
    inFixture((fixture, refs) =>
      Effect.gen(function* () {
        const { git, write, commitAll } = fixture;
        git("checkout", "-b", "fork-again", refs.base);
        write("another.ts", lines("another"));
        const secondFork = commitAll("another fork");
        git("merge", "-s", "ours", "--no-ff", "-m", "sync again", "upstream");
        git("merge", "-s", "ours", "--no-ff", "-m", "join", "fork");
        const error = yield* Effect.flip(findForkParent(fixture.root, refs.theirs));
        assert.include(error.message, "disagree on the fork parent");
        assert.include(error.message, secondFork);
        assert.include(error.message, refs.ours);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("measureBaseline", () => {
  const historyEntry = (tag: string, refs: Record<string, string>) => ({
    tag,
    ...refs,
    conflicts: [{ path: "overlap.ts", features: [] }],
    dropped: [],
  });

  it.live("replays only syncs that record both refs", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* Effect.acquireDisposable(Effect.sync(createSyncFixture));
        const { base, theirs } = buildSync(fixture);
        fixture.write(
          "plusplus/sync-history.json",
          JSON.stringify({
            version: 1,
            syncs: [
              historyEntry("v1", { upstreamRef: theirs, previousUpstreamRef: base }),
              historyEntry("v0-no-refs", {}),
              historyEntry("v0-one-ref", { upstreamRef: theirs }),
            ],
          }),
        );
        fixture.commitAll("history");
        const report = yield* measureBaseline(fixture.root);
        assert.deepStrictEqual(
          report.syncs.map((sync) => sync.tag),
          ["v1"],
        );
        assert.strictEqual(report.total.all.units, 15);
        assert.strictEqual(report.total.all.recorded, 1);
        assert.strictEqual(report.total.recordedTotal, 1);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("compareSeamedUnit", () => {
  const seams = [{ id: "a" }, { id: "b" }] as unknown as ReadonlyArray<Seam>;
  const seamResult = (
    seamId: string,
    outcome: SeamResult["outcome"],
    reason = "r",
  ): SeamResult => ({
    seamId,
    outcome,
    ...(outcome === "halted" ? { stop: 1 as const } : {}),
    reason,
  });
  const decisionOf = (
    seamResults: ReadonlyArray<SeamResult>,
    stops: PathDecision["stops"],
  ): PathDecision => ({
    path: "f.ts",
    class: "seamed",
    rule: "rule",
    action: { _tag: "Stop" },
    seamResults,
    stops,
    flags: [],
  });
  const compare = (decision: PathDecision, expected: ReplayResult | undefined) =>
    compareSeamedUnit({ path: "f.ts", seams, decision, expected, mergedClean: true });

  it("passes when the resolver's stops equal the replay's", () => {
    const results = [seamResult("a", "applied"), seamResult("b", "halted", "moved")];
    const stops = [{ stop: 1 as const, path: "f.ts", reason: "b: moved" }];
    const comparison = compare(decisionOf(results, stops), { text: undefined, results });
    assert.isFalse(comparison.missingOutcomes);
    assert.deepStrictEqual(comparison.mismatches, []);
  });

  it("fails a seamed unit without a seam outcome per seam", () => {
    const results = [seamResult("a", "applied"), seamResult("b", "applied")];
    const comparison = compare(decisionOf([seamResult("a", "applied")], []), {
      text: "",
      results,
    });
    assert.isTrue(comparison.missingOutcomes);
  });

  it("fails a stop the replay does not yield and one it does", () => {
    const results = [seamResult("a", "halted", "moved"), seamResult("b", "applied")];
    const stops = [{ stop: 2 as const, path: "f.ts", reason: "b: other" }];
    const comparison = compare(decisionOf(results, stops), { text: undefined, results });
    assert.deepStrictEqual(comparison.mismatches, [
      "missing stop 1: a: moved",
      "unexpected stop 2: b: other",
    ]);
  });

  it("requires a halt when there is nothing to replay", () => {
    assert.lengthOf(compare(decisionOf([], []), undefined).mismatches, 1);
    const stops = [{ stop: 1 as const, path: "f.ts", reason: "deleted" }];
    assert.lengthOf(compare(decisionOf([], stops), undefined).mismatches, 0);
  });
});

describe("summarizeSync", () => {
  const unit = (path: string, fields: Partial<UnitComparison>): UnitComparison => ({
    path,
    mergedClean: false,
    missingOutcomes: false,
    mismatches: [],
    ...fields,
  });

  it("passes a sync with no seamed units", () => {
    const report = summarizeSync("v0", []);
    assert.isTrue(resolverReplayPassed([report]));
    assert.include(renderResolverReplay([report]), "no seamed units, pass: v0");
  });

  it("counts clean-merged units that lack outcomes and fails the run", () => {
    const report = summarizeSync("v1", [
      unit("ok.ts", {}),
      unit("a.ts", { missingOutcomes: true, mergedClean: true }),
      unit("b.ts", { mismatches: ["unexpected stop 1: x"] }),
    ]);
    assert.strictEqual(report.matches, 1);
    assert.strictEqual(report.missingOutcomes, 1);
    assert.strictEqual(report.cleanMergedMissing, 1);
    assert.isFalse(resolverReplayPassed([report]));
    assert.include(renderResolverReplay([report]), "resolver replay: FAIL");
  });
});
