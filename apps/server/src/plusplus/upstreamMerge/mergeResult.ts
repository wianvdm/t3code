// oxlint-disable effecttsgo/node-builtin-import -- Pure byte functions: hashing and UTF-8 checks need no service.
import * as NodeBuffer from "node:buffer";
import * as NodeCrypto from "node:crypto";

import {
  CONTEXT_LINES_LIMIT,
  type ChangeDecision,
} from "@t3tools/contracts/plusplus/upstreamMerge";

type Ending = "\n" | "\r\n" | "";

/** Lines are latin1 strings, one char per byte, with the BOM stripped. */
export interface SourceFile {
  readonly lines: ReadonlyArray<string>;
  readonly endings: ReadonlyArray<Ending>;
  readonly bom: boolean;
  readonly isUtf8: boolean;
}

/** 0-based line ranges, end exclusive. */
export interface Hunk {
  readonly oldStart: number;
  readonly oldEnd: number;
  readonly newStart: number;
  readonly newEnd: number;
}

export interface MergeChange {
  readonly id: string;
  readonly label: string;
  /** 1-based, in the fork's file. */
  readonly line: number;
  readonly before: ReadonlyArray<string>;
  readonly base: ReadonlyArray<string>;
  readonly upstream: ReadonlyArray<string>;
  readonly ours: ReadonlyArray<string>;
  readonly after: ReadonlyArray<string>;
}

export type Segment =
  | { readonly lines: ReadonlyArray<{ readonly text: string; readonly ending: Ending }> }
  | { readonly change: MergeChange };

type Line = { readonly text: string; readonly ending: Ending };
type Sides = Pick<MergeChange, "base" | "upstream" | "ours">;

/** A base range that at least one side changed. */
interface Range {
  readonly start: number;
  readonly end: number;
}

/** The same region in all three files. */
interface Region {
  readonly base: Range;
  readonly ours: Range;
  readonly upstream: Range;
}

const BOM = [0xef, 0xbb, 0xbf];
const BOM_CHARACTER = "\uFEFF";
const CHANGE_LIMIT = 100;
const LABEL_LIMIT = 120;
const ID_LENGTH = 16;
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm;
const CONFLICT_MARKER = /^(?:<{7}|\|{7}|>{7}) /;

const toLatin1 = (bytes: Uint8Array) => Buffer.from(bytes).toString("latin1");
const encodeTyped = (text: string) => Buffer.from(text, "utf8").toString("latin1");

export const parseFile = (bytes: Uint8Array): SourceFile => {
  const bom = BOM.every((byte, index) => bytes[index] === byte);
  const content = bom ? bytes.subarray(BOM.length) : bytes;
  const parts = toLatin1(content).split("\n");
  const last = parts.pop() ?? "";
  const lines = parts.map((part) => (part.endsWith("\r") ? part.slice(0, -1) : part));
  const endings: Ending[] = parts.map((part) => (part.endsWith("\r") ? "\r\n" : "\n"));
  if (last !== "") {
    lines.push(last);
    endings.push("");
  }
  return { lines, endings, bom, isUtf8: NodeBuffer.isUtf8(content) };
};

export const isBinary = (bytes: Uint8Array): boolean => bytes.includes(0);

// An empty range names the line before it, so it starts one line later than a filled one.
const rangeOf = (line: string, count: string | undefined) => {
  const length = count === undefined ? 1 : Number(count);
  const start = length === 0 ? Number(line) : Number(line) - 1;
  return { start, end: start + length };
};

export const parseHunks = (diffU0Output: string): ReadonlyArray<Hunk> =>
  Array.from(diffU0Output.matchAll(HUNK_HEADER), (match) => {
    const before = rangeOf(match[1]!, match[2]);
    const after = rangeOf(match[3]!, match[4]);
    return { oldStart: before.start, oldEnd: before.end, newStart: after.start, newEnd: after.end };
  });

/** Base ranges of both sides, joined where they overlap or touch, as git does. */
const unionRanges = (hunks: ReadonlyArray<Hunk>): ReadonlyArray<Range> => {
  const ranges: Array<{ start: number; end: number }> = [];
  for (const hunk of [...hunks].sort((a, b) => a.oldStart - b.oldStart || a.oldEnd - b.oldEnd)) {
    const last = ranges.at(-1);
    if (last !== undefined && hunk.oldStart <= last.end) {
      last.end = Math.max(last.end, hunk.oldEnd);
      continue;
    }
    ranges.push({ start: hunk.oldStart, end: hunk.oldEnd });
  }
  return ranges;
};

const growth = (hunks: ReadonlyArray<Hunk>) =>
  hunks.reduce(
    (sum, hunk) => sum + (hunk.newEnd - hunk.newStart) - (hunk.oldEnd - hunk.oldStart),
    0,
  );

const sideRange = (range: Range, hunks: ReadonlyArray<Hunk>): Range => {
  const before = growth(hunks.filter((hunk) => hunk.oldEnd < range.start));
  const through = growth(hunks.filter((hunk) => hunk.oldEnd <= range.end));
  return { start: range.start + before, end: range.end + through };
};

const slice = (file: SourceFile, range: Range) => file.lines.slice(range.start, range.end);

export const sameLines = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.length === b.length && a.every((line, index) => line === b[index]);

const forkEnding = (fork: SourceFile): Ending => (fork.endings.includes("\r\n") ? "\r\n" : "\n");

const keptLines = (file: SourceFile, range: Range): Line[] =>
  slice(file, range).map((text, index) => ({
    text,
    ending: file.endings[range.start + index]!,
  }));

interface Sources {
  readonly base: SourceFile;
  readonly ours: SourceFile;
  readonly upstream: SourceFile;
}

const sidesOf = (sources: Sources, region: Region): Sides => ({
  base: slice(sources.base, region.base),
  upstream: slice(sources.upstream, region.upstream),
  ours: slice(sources.ours, region.ours),
});

const isConflict = ({ base, upstream, ours }: Sides) =>
  !sameLines(ours, base) && !sameLines(upstream, base) && !sameLines(ours, upstream);

const differs = ({ upstream, ours }: Sides) => !sameLines(ours, upstream);

const joinRegions = (first: Region, last: Region): Region => ({
  base: { start: first.base.start, end: last.base.end },
  ours: { start: first.ours.start, end: last.ours.end },
  upstream: { start: first.upstream.start, end: last.upstream.end },
});

/** The regions the user decides on. */
const changedRegions = (sources: Sources, regions: ReadonlyArray<Region>) => {
  const conflicts = regions.filter((region) => isConflict(sidesOf(sources, region)));
  const changed =
    conflicts.length > 0
      ? conflicts
      : regions.filter((region) => differs(sidesOf(sources, region)));
  if (changed.length <= CHANGE_LIMIT) return changed;
  return [joinRegions(changed[0]!, changed.at(-1)!)];
};

const changeId = ({ base, upstream, ours }: Sides, taken: Map<string, number>) => {
  const hash = NodeCrypto.createHash("sha256")
    .update(JSON.stringify([base, upstream, ours]))
    .digest("hex")
    .slice(0, ID_LENGTH);
  const count = (taken.get(hash) ?? 0) + 1;
  taken.set(hash, count);
  return count === 1 ? hash : `${hash}-${count}`;
};

const firstAdded = (lines: ReadonlyArray<string>, base: ReadonlySet<string>) =>
  lines.find((line) => line.trim() !== "" && !base.has(line));

const truncate = (text: string) => {
  let result = "";
  for (const character of text) {
    if (result.length + character.length > LABEL_LIMIT) break;
    result += character;
  }
  return result;
};

const changeLabel = ({ base, upstream, ours }: Sides) => {
  const known = new Set(base);
  const added = firstAdded(upstream, known) ?? firstAdded(ours, known);
  if (added !== undefined) return truncate(Buffer.from(added, "latin1").toString("utf8").trim());
  const removed = Math.max(base.length - upstream.length, base.length - ours.length, 1);
  return removed === 1 ? "Remove 1 line" : `Remove ${removed} lines`;
};

/** Lines of a region that is not up for a decision. */
const mergedLines = (sources: Sources, region: Region): Line[] => {
  const { base, upstream, ours } = sidesOf(sources, region);
  // The fork's own lines win unless upstream alone changed them, so they keep their endings.
  if (!sameLines(ours, base) || sameLines(upstream, base)) {
    return keptLines(sources.ours, region.ours);
  }
  const ending = forkEnding(sources.ours);
  return upstream.map((text) => ({ text, ending }));
};

/** The merged lines of a stretch of the fork's file that holds no change. */
const linesBetween = (sources: Sources, regions: ReadonlyArray<Region>, stretch: Range) => {
  const parts: Line[][] = [];
  let copied = stretch.start;
  for (const region of regions) {
    const kept = keptLines(sources.ours, { start: copied, end: region.ours.start });
    parts.push(kept, mergedLines(sources, region));
    copied = region.ours.end;
  }
  parts.push(keptLines(sources.ours, { start: copied, end: stretch.end }));
  return parts.flat();
};

/** `neighbours` is the stretch of unchanged fork lines the context may come from. */
const changeOf = (sources: Sources, region: Region, neighbours: Range) => {
  const beforeStart = Math.max(neighbours.start, region.ours.start - CONTEXT_LINES_LIMIT);
  const afterEnd = Math.min(neighbours.end, region.ours.end + CONTEXT_LINES_LIMIT);
  return {
    ...sidesOf(sources, region),
    line: region.ours.start + 1,
    before: slice(sources.ours, { start: beforeStart, end: region.ours.start }),
    after: slice(sources.ours, { start: region.ours.end, end: afterEnd }),
  };
};

export const buildSegments = (input: {
  readonly base: SourceFile;
  readonly ours: SourceFile;
  readonly upstream: SourceFile;
  readonly oursHunks: ReadonlyArray<Hunk>;
  readonly upstreamHunks: ReadonlyArray<Hunk>;
}): ReadonlyArray<Segment> => {
  const regions = unionRanges([...input.oursHunks, ...input.upstreamHunks]).map((range) => ({
    base: range,
    ours: sideRange(range, input.oursHunks),
    upstream: sideRange(range, input.upstreamHunks),
  }));
  const changed = changedRegions(input, regions);
  const segments: Segment[] = [];
  const taken = new Map<string, number>();
  let previous = { base: -1, ours: 0 };
  for (const [index, region] of [...changed, undefined].entries()) {
    const between = regions.filter(
      (entry) =>
        entry.base.start > previous.base &&
        entry.base.start < (region?.base.start ?? Number.POSITIVE_INFINITY),
    );
    const end = region?.ours.start ?? input.ours.lines.length;
    const lines = linesBetween(input, between, { start: previous.ours, end });
    if (lines.length > 0) segments.push({ lines });
    if (region === undefined) break;
    const nextStart = changed[index + 1]?.ours.start ?? input.ours.lines.length;
    const change = changeOf(input, region, { start: previous.ours, end: nextStart });
    segments.push({
      change: { ...change, id: changeId(change, taken), label: changeLabel(change) },
    });
    previous = { base: region.base.end, ours: region.ours.end };
  }
  return segments;
};

export const changesOf = (segments: ReadonlyArray<Segment>): ReadonlyArray<MergeChange> =>
  segments.flatMap((segment) => ("change" in segment ? [segment.change] : []));

const typedLines = (text: string): string[] => {
  if (text === "") return [];
  const lines = encodeTyped(text).split(/\r\n|\r|\n/);
  if (/[\r\n]$/.test(text)) lines.pop();
  return lines;
};

/** A chosen line: `forkIndex` is its place in the change's `ours`, absent for other lines. */
type ChosenLine = { readonly text: string; readonly forkIndex?: number };

const upstreamPicks = (lines: ReadonlyArray<string>): ChosenLine[] =>
  lines.map((text) => ({ text }));
const oursPicks = (lines: ReadonlyArray<string>): ChosenLine[] =>
  lines.map((text, forkIndex) => ({ text, forkIndex }));

const tickedPicks = (picks: ReadonlyArray<ChosenLine>, ticked: ReadonlyArray<number> = []) => {
  const wanted = new Set(ticked);
  return picks.filter((_, index) => wanted.has(index + 1));
};

const picksOf = (change: Sides, decision: ChangeDecision): ChosenLine[] | null => {
  const upstream = upstreamPicks(change.upstream);
  const ours = oursPicks(change.ours);
  if (decision.choice === "upstream") return upstream;
  if (decision.choice === "ours") return ours;
  if (decision.choice === "both") return [...upstream, ...ours];
  if (decision.text !== undefined) return upstreamPicks(typedLines(decision.text));
  const ticked = [
    ...tickedPicks(upstream, decision.upstreamLines),
    ...tickedPicks(ours, decision.oursLines),
  ];
  return ticked.length === 0 ? null : ticked;
};

export const changeLines = (
  change: Pick<MergeChange, "base" | "upstream" | "ours">,
  decision: ChangeDecision,
): ReadonlyArray<string> | null => picksOf(change, decision)?.map((pick) => pick.text) ?? null;

/** Joins lines into file bytes, with the fork's BOM and way of ending. */
const writeFile = (fork: SourceFile | null, lines: ReadonlyArray<Line>): Uint8Array => {
  if (lines.length === 0) return new Uint8Array();
  const ending = fork === null ? "\n" : forkEnding(fork);
  const finalEnding = fork?.endings.at(-1) ?? ending;
  const content = lines
    .map((line, index) =>
      index === lines.length - 1 ? line.text + finalEnding : line.text + (line.ending || ending),
    )
    .join("");
  const bom = fork?.bom === true ? Buffer.from(BOM) : Buffer.alloc(0);
  return Buffer.concat([bom, Buffer.from(content, "latin1")]);
};

export const buildResult = (input: {
  readonly fork: SourceFile;
  readonly segments: ReadonlyArray<Segment>;
  readonly decisions: ReadonlyMap<string, ChangeDecision>;
}): Uint8Array | null => {
  const ending = forkEnding(input.fork);
  const lines: Line[] = [];
  for (const segment of input.segments) {
    if ("lines" in segment) {
      for (const line of segment.lines) lines.push(line);
      continue;
    }
    const { change } = segment;
    const decision = input.decisions.get(change.id);
    const picks = decision === undefined ? null : picksOf(change, decision);
    if (picks === null) return null;
    for (const { text, forkIndex } of picks) {
      const kept =
        forkIndex === undefined ? undefined : input.fork.endings[change.line - 1 + forkIndex];
      lines.push({ text, ending: kept ?? ending });
    }
  }
  return writeFile(input.fork, lines);
};

export const resultFromText = (fork: SourceFile | null, text: string): Uint8Array => {
  // The fork's BOM is added back, so a pasted one would double it.
  const typed = fork?.bom === true && text.startsWith(BOM_CHARACTER) ? text.slice(1) : text;
  const ending = fork === null ? "\n" : forkEnding(fork);
  return writeFile(
    fork,
    typedLines(typed).map((line) => ({ text: line, ending })),
  );
};

export const hasConflictMarkers = (bytes: Uint8Array): boolean =>
  parseFile(bytes).lines.some((line) => CONFLICT_MARKER.test(line));

const countLines = (lines: Iterable<string>) => {
  const counts = new Map<string, number>();
  for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1);
  return counts;
};

const upstreamChanges = (segments: ReadonlyArray<Segment>) =>
  changesOf(segments).filter((change) => !sameLines(change.upstream, change.base));

/** Labels of the changes upstream made. */
export const upstreamLabels = (segments: ReadonlyArray<Segment>): ReadonlyArray<string> =>
  upstreamChanges(segments).map((change) => change.label);

export const skippedLabels = (
  segments: ReadonlyArray<Segment>,
  result: Uint8Array,
): ReadonlyArray<string> => {
  const available = countLines(parseFile(result).lines);
  const use = (line: string) => {
    const count = available.get(line) ?? 0;
    available.set(line, count - 1);
    return count > 0;
  };
  for (const segment of segments) {
    if ("lines" in segment) segment.lines.forEach((line) => use(line.text));
  }
  // `filter`, not `some`: every line is used up, also after the first that answers.
  const changes = upstreamChanges(segments);
  const lacking = changes.filter(
    (change) => change.upstream.filter((line) => !use(line)).length > 0,
  );
  // Refused deletions come last, so they cannot take a line upstream added for one that stayed.
  const refused = changes.filter(
    (change) =>
      change.upstream.length === 0 &&
      (change.ours.filter(use).length > 0 || change.base.filter(use).length > 0),
  );
  return changes
    .filter((change) => lacking.includes(change) || refused.includes(change))
    .map((change) => change.label);
};

export const wholeFileChange = (input: {
  readonly base: SourceFile | null;
  readonly ours: SourceFile | null;
  readonly upstream: SourceFile | null;
  readonly label: string;
}): Segment => {
  const sides = {
    base: input.base?.lines ?? [],
    upstream: input.upstream?.lines ?? [],
    ours: input.ours?.lines ?? [],
  };
  return {
    change: {
      ...sides,
      id: changeId(sides, new Map()),
      label: input.label,
      line: 1,
      before: [],
      after: [],
    },
  };
};
