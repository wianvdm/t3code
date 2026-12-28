// oxlint-disable effecttsgo/node-builtin-import -- The hunks come from a real synchronous `git diff` over two temp files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, describe, expect, it } from "@effect/vitest";
import type { ChangeDecision } from "@t3tools/contracts/plusplus/upstreamMerge";

import {
  buildResult,
  buildSegments,
  changeLines,
  changesOf,
  hasConflictMarkers,
  isBinary,
  parseFile,
  parseHunks,
  resultFromText,
  skippedLabels,
  wholeFileChange,
  type Segment,
} from "./mergeResult.ts";

const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-merge-result-test-"));
afterAll(() => NodeFS.rmSync(scratch, { recursive: true, force: true }));

const bytes = (latin1: string) => Buffer.from(latin1, "latin1");
const latin1 = (result: Uint8Array | null) =>
  result === null ? null : Buffer.from(result).toString("latin1");
const numbered = (count: number, line: (index: number) => string) =>
  Array.from({ length: count }, (_, index) => `${line(index)}\n`).join("");

/** The hunks git itself reports, with the flags the server uses. */
function hunks(before: string, after: string) {
  NodeFS.writeFileSync(NodePath.join(scratch, "before"), bytes(before));
  NodeFS.writeFileSync(NodePath.join(scratch, "after"), bytes(after));
  const diff = NodeChildProcess.spawnSync(
    "git",
    ["diff", "--no-index", "-U0", "--no-color", "--no-ext-diff", "--no-textconv"].concat([
      "--text",
      "--ignore-cr-at-eol",
      "before",
      "after",
    ]),
    { cwd: scratch, encoding: "latin1" },
  );
  return parseHunks(diff.stdout);
}

function merge(sides: { base: string; ours: string; upstream: string }) {
  const fork = parseFile(bytes(sides.ours));
  const segments = buildSegments({
    base: parseFile(bytes(sides.base)),
    ours: fork,
    upstream: parseFile(bytes(sides.upstream)),
    oursHunks: hunks(sides.base, sides.ours),
    upstreamHunks: hunks(sides.base, sides.upstream),
  });
  return { fork, segments, changes: changesOf(segments) };
}

type Merged = Pick<ReturnType<typeof merge>, "fork" | "segments" | "changes">;

function decideAll(merged: Merged, decision: Omit<ChangeDecision, "id">) {
  const decisions = new Map(
    merged.changes.map((change) => [change.id, { id: change.id, ...decision }]),
  );
  return latin1(buildResult({ fork: merged.fork, segments: merged.segments, decisions }));
}

describe("skippedLabels", () => {
  it("labels a custom result that omits one upstream line", () => {
    const merged = merge({
      base: "a\nb\nc\n",
      ours: "a\nfork\nc\n",
      upstream: "a\nfirst\nsecond\nc\n",
    });
    const result = bytes("a\nfirst\nfork\nc\n");

    expect(skippedLabels(merged.segments, result)).toEqual(["first"]);
    expect(skippedLabels(merged.segments, bytes("a\nfirst\nsecond\nc\n"))).toEqual([]);
  });

  it("does not count a change only the fork made", () => {
    const merged = merge({
      base: "a\nb\nc\nd\ne\n",
      ours: "A\nb\nc\nd\ne\n",
      upstream: "a\nb\nc\nd\nE\n",
    });

    expect(merged.changes).toHaveLength(2);
    expect(skippedLabels(merged.segments, bytes("A\nb\nc\nd\nE\n"))).toEqual([]);
    expect(skippedLabels(merged.segments, bytes("A\nb\nc\nd\ne\n"))).toEqual(["E"]);
  });
});

interface ResultSides {
  readonly base: ReadonlyArray<string>;
  readonly upstream: ReadonlyArray<string>;
  readonly ours: ReadonlyArray<string>;
}

type CaseSegment =
  | { readonly lines: ReadonlyArray<string> }
  | { readonly change: ResultSides; readonly decision: ChangeDecision | null };

const exampleChange = { base: ["b"], upstream: ["X"], ours: ["Y"] };

const example = (decision: ChangeDecision, fork = "a\nY\nc\n") => ({
  fork,
  segments: [{ lines: ["a"] }, { change: exampleChange, decision }, { lines: ["c"] }],
});

// The same data as the web resolver's preview, so both sides build the same result.
const RESULT_CASES: ReadonlyArray<{
  readonly name: string;
  readonly fork: string;
  readonly segments: ReadonlyArray<CaseSegment>;
  readonly expected: string | null;
}> = [
  { name: "upstream", ...example({ id: "change", choice: "upstream" }), expected: "a\nX\nc\n" },
  { name: "ours", ...example({ id: "change", choice: "ours" }), expected: "a\nY\nc\n" },
  { name: "both", ...example({ id: "change", choice: "both" }), expected: "a\nX\nY\nc\n" },
  {
    name: "only the upstream line ticked",
    ...example({ id: "change", choice: "custom", upstreamLines: [1], oursLines: [] }),
    expected: "a\nX\nc\n",
  },
  {
    name: "nothing ticked",
    ...example({ id: "change", choice: "custom", upstreamLines: [], oursLines: [] }),
    expected: null,
  },
  {
    name: "CRLF fork file and LF upstream line",
    ...example({ id: "change", choice: "upstream" }, "a\r\nY\r\nc\r\n"),
    expected: "a\r\nX\r\nc\r\n",
  },
  {
    name: "fork file without final newline",
    ...example({ id: "change", choice: "ours" }, "a\nY\nc"),
    expected: "a\nY\nc",
  },
  {
    name: "empty custom text is decided and empty",
    ...example({ id: "change", choice: "custom", text: "" }),
    expected: "a\nc\n",
  },
  {
    name: "custom without text or ticked lines is undecided",
    ...example({ id: "change", choice: "custom" }),
    expected: null,
  },
  // One trailing newline of typed text is not a line of its own.
  {
    name: "typed text on an LF fork file",
    ...example({ id: "change", choice: "custom", text: "P\nQ\n" }),
    expected: "a\nP\nQ\nc\n",
  },
  {
    name: "typed text on a CRLF fork file",
    ...example({ id: "change", choice: "custom", text: "P\nQ\n" }, "a\r\nY\r\nc\r\n"),
    expected: "a\r\nP\r\nQ\r\nc\r\n",
  },
  {
    name: "ticks on both sides, upstream's lines first",
    fork: "a\nY1\nY2\nc\n",
    segments: [
      { lines: ["a"] },
      {
        change: { base: ["b"], upstream: ["X1", "X2"], ours: ["Y1", "Y2"] },
        decision: { id: "change", choice: "custom", upstreamLines: [2], oursLines: [1] },
      },
      { lines: ["c"] },
    ],
    expected: "a\nX2\nY1\nc\n",
  },
  {
    name: "two changes with an empty side",
    fork: "fork-start\nmiddle\n",
    segments: [
      {
        change: { base: ["start"], upstream: [], ours: ["fork-start"] },
        decision: { id: "first", choice: "both" },
      },
      { lines: ["middle"] },
      {
        change: { base: ["end"], upstream: ["upstream-end"], ours: [] },
        decision: { id: "second", choice: "both" },
      },
    ],
    expected: "fork-start\nmiddle\nupstream-end\n",
  },
  {
    name: "whole-file custom empty text",
    fork: "a\nY\nc\n",
    segments: [
      {
        change: { base: ["a", "b", "c"], upstream: ["a", "X", "c"], ours: ["a", "Y", "c"] },
        decision: { id: "whole", choice: "custom", text: "" },
      },
    ],
    expected: "",
  },
];

/** Places a case's segments in its fork file, as `buildSegments` would. */
function placedSegments(forkText: string, cases: ReadonlyArray<CaseSegment>) {
  const fork = parseFile(bytes(forkText));
  const decisions = new Map<string, ChangeDecision>();
  let at = 0;
  const segments = cases.map((segment): Segment => {
    if ("lines" in segment) {
      const lines = segment.lines.map((text, index) => ({
        text,
        ending: fork.endings[at + index]!,
      }));
      at += segment.lines.length;
      return { lines };
    }
    const id = segment.decision?.id ?? "undecided";
    if (segment.decision !== null) decisions.set(id, segment.decision);
    const line = at + 1;
    at += segment.change.ours.length;
    return { change: { ...segment.change, id, label: id, line, before: [], after: [] } };
  });
  return { fork, segments, decisions };
}

describe("buildResult", () => {
  it.each(RESULT_CASES)("$name", ({ fork, segments, expected }) => {
    expect(latin1(buildResult(placedSegments(fork, segments)))).toBe(expected);
  });

  it("takes a CRLF fork against an LF upstream without a conflict", () => {
    const merged = merge({
      base: "a\nb\nc\nd\ne\n",
      ours: "a\r\nB\r\nc\r\nd\r\ne\r\n",
      upstream: "a\nb\nc\nd\nE\n",
    });

    expect(merged.changes.map((change) => change.line)).toEqual([2, 5]);
    expect(decideAll(merged, { choice: "upstream" })).toBe("a\r\nb\r\nc\r\nd\r\nE\r\n");
    expect(decideAll(merged, { choice: "ours" })).toBe("a\r\nB\r\nc\r\nd\r\ne\r\n");
  });

  it("merges a change only one side made around a conflict", () => {
    const merged = merge({
      base: "a\nb\nc\nd\ne\n",
      ours: "a\nfork\nc\nd\ne\n",
      upstream: "a\nnew\nc\nd\nE\n",
    });

    expect(merged.changes).toMatchObject([
      { line: 2, before: ["a"], upstream: ["new"], ours: ["fork"], after: ["c", "d", "e"] },
    ]);
    expect(decideAll(merged, { choice: "ours" })).toBe("a\nfork\nc\nd\nE\n");
  });

  it("ends without a newline when the fork does", () => {
    const merged = merge({ base: "a\nb", ours: "a\nfork", upstream: "a\nnew\nmore\n" });

    expect(decideAll(merged, { choice: "upstream" })).toBe("a\nnew\nmore");
    expect(decideAll(merged, { choice: "both" })).toBe("a\nnew\nmore\nfork");
  });

  it("keeps the fork's BOM and no other", () => {
    const merged = merge({ base: "a\nb\n", ours: "\xef\xbb\xbfa\nfork\n", upstream: "a\nnew\n" });

    expect(merged.changes).toHaveLength(1);
    expect(decideAll(merged, { choice: "upstream" })).toBe("\xef\xbb\xbfa\nnew\n");
    expect(latin1(resultFromText(merged.fork, "\uFEFFtyped\n"))).toBe("\xef\xbb\xbftyped\n");
  });

  it.each([
    [{ choice: "upstream" }, "\xfe\n"],
    [{ choice: "ours" }, "\xfd\n"],
    [{ choice: "both" }, "\xfe\n\xfd\n"],
    [{ choice: "custom", upstreamLines: [1], oursLines: [1] }, "\xfe\n\xfd\n"],
    [{ choice: "custom", text: "é" }, "\xc3\xa9\n"],
  ] as const)("keeps invalid UTF-8 bytes unchanged with %o", (decision, middle) => {
    const merged = merge({
      base: "\xff\nb\n\xfc\n",
      ours: "\xff\n\xfd\n\xfc\n",
      upstream: "\xff\n\xfe\n\xfc\n",
    });

    expect(merged.fork.isUtf8).toBe(false);
    expect(decideAll(merged, decision)).toBe(`\xff\n${middle}\xfc\n`);
  });

  it("keeps mixed endings on the lines it does not touch", () => {
    const merged = merge({
      base: "a\r\nb\nc\nd\r\n",
      ours: "a\r\nfork\nc\nd\r\n",
      upstream: "a\r\nnew\nc\nd\r\n",
    });

    expect(decideAll(merged, { choice: "ours" })).toBe("a\r\nfork\nc\nd\r\n");
    expect(decideAll(merged, { choice: "upstream" })).toBe("a\r\nnew\r\nc\nd\r\n");
  });

  it("joins touching hunks into one change", () => {
    const merged = merge({
      base: "a\nb\nc\nd\n",
      ours: "a\nfork\nc\nd\n",
      upstream: "a\nb\nnew\nd\n",
    });

    expect(merged.changes).toMatchObject([
      { base: ["b", "c"], ours: ["fork", "c"], upstream: ["b", "new"] },
    ]);
  });

  it("is undecided while one change is", () => {
    const merged = merge({ base: "a\nb\nc\n", ours: "A\nb\nc\n", upstream: "a\nb\nC\n" });
    const [first] = merged.changes;
    const decisions = new Map([[first!.id, { id: first!.id, choice: "ours" as const }]]);

    expect(buildResult({ fork: merged.fork, segments: merged.segments, decisions })).toBeNull();
  });
});

const linesOf = (file: ReturnType<typeof parseFile>) =>
  file.lines.map((line) => `${line}\n`).join("");

/** Files with `count` separate conflicts. */
const conflicts = (count: number, forkLine: (index: number) => string) => {
  const file = (middle: (index: number) => string) =>
    numbered(count, (index) => `${middle(index)}\nkeep ${index}\nkeep`);
  return merge({
    base: file(() => "old"),
    ours: file(forkLine),
    upstream: file((index) => `${forkLine(index)} upstream`),
  });
};

describe("changes", () => {
  it("lists 20 changes, each decided on its own", () => {
    const merged = conflicts(20, (index) => `fork ${index}`);

    expect(merged.changes).toHaveLength(20);
    expect(new Set(merged.changes.map((change) => change.id)).size).toBe(20);
    expect(decideAll(merged, { choice: "ours" })).toBe(linesOf(merged.fork));
  });

  it("numbers repeated equal changes and keeps ids stable", () => {
    const ids = conflicts(3, () => "fork").changes.map((change) => change.id);

    expect(ids[0]).toMatch(/^[0-9a-f]{16}$/);
    expect(ids.slice(1)).toEqual([`${ids[0]}-2`, `${ids[0]}-3`]);
    expect(conflicts(3, () => "fork").changes.map((change) => change.id)).toEqual(ids);
  });

  it("joins more than 100 changes into one", () => {
    const merged = conflicts(101, (index) => `fork ${index}`);

    expect(merged.changes).toHaveLength(1);
    expect(decideAll(merged, { choice: "ours" })).toBe(linesOf(merged.fork));
  });

  it("labels a change with the first new line, cut to whole characters", () => {
    const long = Buffer.from(`  ${"x".repeat(119)}🙂`, "utf8").toString("latin1");
    const merged = merge({ base: "a\n", ours: "b\n", upstream: `\n${long}\n` });

    expect(merged.changes[0]!.label).toBe("x".repeat(119));
  });

  it("shows one change for a file a side does not have", () => {
    const base = parseFile(bytes("a\n"));
    const ours = parseFile(bytes("a\nfork\n"));
    const segment = wholeFileChange({ base, ours, upstream: null, label: "Upstream removed this" });
    const [change] = changesOf([segment]);

    expect(change).toMatchObject({ line: 1, upstream: [], ours: ["a", "fork"] });
    expect(changeLines(change!, { id: change!.id, choice: "upstream" })).toEqual([]);
    expect(changeLines(change!, { id: change!.id, choice: "ours" })).toEqual(["a", "fork"]);
  });

  it("decides an upstream side that only deletes", () => {
    const merged = merge({ base: "a\nb\nc\n", ours: "a\nfork\nc\n", upstream: "a\nc\n" });

    expect(merged.changes).toMatchObject([{ upstream: [], label: "fork" }]);
    expect(decideAll(merged, { choice: "upstream" })).toBe("a\nc\n");
  });

  it("lists a refused deletion, not a taken one", () => {
    const merged = merge({ base: "a\nb\nc\n", ours: "a\nfork\nc\n", upstream: "a\nc\n" });
    const skipped = (result: string) => skippedLabels(merged.segments, bytes(result));

    expect(skipped("a\nfork\nc\n")).toEqual(["fork"]);
    expect(skipped("a\nb\nc\n")).toEqual(["fork"]);
    expect(skipped("a\nc\n")).toEqual([]);
  });

  it("lists a refused deletion beside a change taken from upstream", () => {
    const merged = merge({
      base: "a\nb\nc\nd\ne\n",
      ours: "a\nfork\n}\nc\nd\nmine\n",
      upstream: "a\nc\nd\nnew\n}\n",
    });
    const [deletion, edit] = merged.changes;
    const skipped = (first: "upstream" | "ours") => {
      const decisions = new Map([
        [deletion!.id, { id: deletion!.id, choice: first }],
        [edit!.id, { id: edit!.id, choice: "upstream" as const }],
      ]);
      const result = buildResult({ fork: merged.fork, segments: merged.segments, decisions });
      return skippedLabels(merged.segments, result!);
    };

    expect(skipped("ours")).toEqual(["fork"]);
    // The "}" upstream added is not the deleted one still standing.
    expect(skipped("upstream")).toEqual([]);
  });
});

describe("typed files", () => {
  it.each(["P\nQ\n", "P\r\nQ", "P\rQ\r"])("reads %j as two lines", (text) => {
    expect(latin1(resultFromText(parseFile(bytes("a\n")), text))).toBe("P\nQ\n");
    expect(latin1(resultFromText(parseFile(bytes("a\r\n")), text))).toBe("P\r\nQ\r\n");
  });

  it("finds conflict markers but not a lone separator", () => {
    expect(hasConflictMarkers(bytes("a\r\n<<<<<<< HEAD\r\n"))).toBe(true);
    expect(hasConflictMarkers(bytes("||||||| base\n"))).toBe(true);
    expect(hasConflictMarkers(bytes(">>>>>>> upstream\n"))).toBe(true);
    expect(hasConflictMarkers(bytes("title\n=======\n<<<<<<<<\n"))).toBe(false);
  });

  it("calls a file with a NUL byte binary", () => {
    expect(isBinary(bytes("a\0b"))).toBe(true);
    expect(isBinary(bytes("\xff\xfe"))).toBe(false);
  });
});
