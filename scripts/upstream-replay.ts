#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  SEAM_REGISTRY_PATH,
  SYNC_HISTORY_PATH,
  SeamRegistry,
  collectStreamAsString,
  parseSyncHistory,
  readFileAt,
  type Seam,
  type SyncHistoryEntry,
} from "./seamRegistry.ts";
import { replaySeams, type ReplayResult } from "./seamReplay.ts";
import { resolvePath, type PathDecision, type PathFacts } from "./upstreamResolver.ts";

const MERGE_CONFLICT_EXIT_CODE = 1;
const GIT_CONCURRENCY = 8;
const PREVIEW_LENGTH = 90;
const NO_INDEX_DIFFERS_EXIT_CODE = 1;
const MODIFIED = "M";
const DELETED = "D";
const BASE_FILE = "base";
const THEIRS_FILE = "theirs";
const OURS_FILE = "ours";
// Fixed so a user's diff or pager config cannot change which hunks a replay sees.
const GIT_CONFIG_ARGS = [
  "-c",
  "core.quotePath=false",
  "-c",
  "core.autocrlf=false",
  "-c",
  "diff.noprefix=false",
  "-c",
  "diff.mnemonicPrefix=false",
  "-c",
  "diff.algorithm=myers",
];
// Flags beat config: diff.interHunkContext, diff.indentHeuristic, textconv and prefix settings
// each change the hunks or the headers parseHunks reads.
const DIFF_ARGS = [
  "diff",
  "-U0",
  "--no-renames",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--inter-hunk-context=0",
  "--indent-heuristic",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];
const TOKEN_PATTERN = /[A-Za-z_$][\w$]*|\d[\w.]*|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\s+|./g;
const HUNK_HEADER_PATTERN = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/;
const DIFF_HEADER_PREFIX = "diff --git ";

export class UpstreamReplayError extends Schema.TaggedError<UpstreamReplayError>()(
  "UpstreamReplayError",
  { message: Schema.String },
) {}

// Base range [start, end) in 0-based lines; an insertion has start === end.
export interface Hunk {
  readonly start: number;
  readonly end: number;
  readonly added: ReadonlyArray<string>;
  readonly removed: ReadonlyArray<string>;
}

type MutableHunk = { start: number; end: number; added: Array<string>; removed: Array<string> };

export const splitLines = (text: string): Array<string> => text.split(/\r?\n/);

// Hunks per path from `git diff -U0`. Content lines only count after the first
// `@@` of a file block, so a removed line starting with `-- ` is never a header.
export function parseHunks(diff: string): Map<string, Array<Hunk>> {
  const byPath = new Map<string, Array<Hunk>>();
  let hunks: Array<Hunk> | undefined;
  let current: MutableHunk | undefined;
  for (const line of splitLines(diff)) {
    if (line.startsWith(DIFF_HEADER_PREFIX)) {
      // With --no-renames both sides name the same path: `a/<path> b/<path>`.
      const names = line.slice(DIFF_HEADER_PREFIX.length);
      const path = names.slice(2, (names.length - 5) / 2 + 2);
      hunks = [];
      current = undefined;
      byPath.set(path, hunks);
      continue;
    }
    const header = HUNK_HEADER_PATTERN.exec(line);
    if (header !== null && hunks !== undefined) {
      const baseStart = Number(header[1]);
      const baseCount = header[2] === undefined ? 1 : Number(header[2]);
      const start = baseCount === 0 ? baseStart : baseStart - 1;
      current = { start, end: start + baseCount, added: [], removed: [] };
      hunks.push(current);
      continue;
    }
    if (line.startsWith("+")) current?.added.push(line.slice(1));
    if (line.startsWith("-")) current?.removed.push(line.slice(1));
  }
  return byPath;
}

// `git diff --name-status -z` pairs: status, then path.
export function parseNameStatus(output: string): Map<string, string> {
  const fields = output.split("\0").filter((field) => field.length > 0);
  const statuses = new Map<string, string>();
  for (let index = 0; index + 1 < fields.length; index += 2) {
    statuses.set(fields[index + 1]!, fields[index]!);
  }
  return statuses;
}

export interface UnitSelection {
  readonly path: string;
  readonly upstreamStatus: string;
  readonly forkStatus: string;
}

// A unit is a path both sides changed relative to the base.
export function selectUnits(
  upstream: ReadonlyMap<string, string>,
  fork: ReadonlyMap<string, string>,
): Array<UnitSelection> {
  const units: Array<UnitSelection> = [];
  for (const [path, upstreamStatus] of upstream) {
    const forkStatus = fork.get(path);
    if (forkStatus !== undefined) units.push({ path, upstreamStatus, forkStatus });
  }
  return units;
}

export const hunksIdentical = (upstream: Hunk, fork: Hunk): boolean =>
  upstream.start === fork.start &&
  upstream.end === fork.end &&
  upstream.added.join("\n") === fork.added.join("\n");

// Git-like: hunks that touch or overlap conflict.
export const touchesOrOverlaps = (upstream: Hunk, fork: Hunk): boolean =>
  upstream.start <= fork.end && fork.start <= upstream.end;

// diff3 with zero fuzz: only strictly intersecting ranges conflict, so adjacent
// ranges merge, and two insertions conflict only at the same point.
export function intersects(upstream: Hunk, fork: Hunk): boolean {
  const upstreamInserts = upstream.start === upstream.end;
  const forkInserts = fork.start === fork.end;
  if (upstreamInserts && forkInserts) return upstream.start === fork.start;
  if (upstreamInserts) return fork.start < upstream.start && upstream.start < fork.end;
  if (forkInserts) return upstream.start < fork.start && fork.start < upstream.end;
  return upstream.start < fork.end && fork.start < upstream.end;
}

export type HunkPair = readonly [upstream: Hunk, fork: Hunk];

export function conflictingPairs(
  upstream: ReadonlyArray<Hunk>,
  fork: ReadonlyArray<Hunk>,
  overlaps: (upstream: Hunk, fork: Hunk) => boolean,
): Array<HunkPair> {
  return upstream.flatMap((upstreamHunk) =>
    fork
      .filter(
        (forkHunk) => !hunksIdentical(upstreamHunk, forkHunk) && overlaps(upstreamHunk, forkHunk),
      )
      .map((forkHunk): HunkPair => [upstreamHunk, forkHunk]),
  );
}

export type StatusVerdict = "conflict" | "none" | "content";

// Any add, delete or type change on one side conflicts, unless both deleted.
export function statusVerdict(upstreamStatus: string, forkStatus: string): StatusVerdict {
  if (upstreamStatus === DELETED && forkStatus === DELETED) return "none";
  if (upstreamStatus !== MODIFIED || forkStatus !== MODIFIED) return "conflict";
  return "content";
}

// One token per line, whitespace dropped, so a line diff of the result is a token diff.
export const tokenize = (source: string): string =>
  `${(source.match(TOKEN_PATTERN) ?? []).filter((token) => !/^\s+$/.test(token)).join("\n")}\n`;

export interface UnitHunks {
  readonly upstream: ReadonlyArray<Hunk>;
  readonly fork: ReadonlyArray<Hunk>;
}

// Binary and mode-only changes carry no hunks; two such changes cannot be merged by position.
const hasUnreadableSide = (hunks: UnitHunks): boolean =>
  hunks.upstream.length === 0 || hunks.fork.length === 0;

export function lineRungs(
  selection: UnitSelection,
  hunks: UnitHunks,
): { readonly gitLike: boolean; readonly zeroFuzz: boolean } {
  const verdict = statusVerdict(selection.upstreamStatus, selection.forkStatus);
  if (verdict !== "content") {
    const conflicts = verdict === "conflict";
    return { gitLike: conflicts, zeroFuzz: conflicts };
  }
  if (hasUnreadableSide(hunks)) return { gitLike: true, zeroFuzz: true };
  return {
    gitLike: conflictingPairs(hunks.upstream, hunks.fork, touchesOrOverlaps).length > 0,
    zeroFuzz: conflictingPairs(hunks.upstream, hunks.fork, intersects).length > 0,
  };
}

export interface ConflictPreview {
  readonly upstream: string;
  readonly fork: string;
  readonly upstreamRange: readonly [number, number];
  readonly forkRange: readonly [number, number];
}

const truncate = (text: string): string =>
  text.length > PREVIEW_LENGTH ? `${text.slice(0, PREVIEW_LENGTH)}...` : text;

const describeHunk = (hunk: Hunk): string =>
  `${truncate(hunk.removed.join(" "))} => ${truncate(hunk.added.join(" "))}`;

export const previewPair = ([upstream, fork]: HunkPair): ConflictPreview => ({
  upstream: describeHunk(upstream),
  fork: describeHunk(fork),
  upstreamRange: [upstream.start, upstream.end],
  forkRange: [fork.start, fork.end],
});

export interface UnitOutcome {
  readonly path: string;
  readonly upstreamStatus: string;
  readonly forkStatus: string;
  readonly recorded: boolean;
  readonly seamed: boolean;
  readonly gitLike: boolean;
  readonly zeroFuzz: boolean;
  readonly token: boolean;
  readonly tokenConflicts: ReadonlyArray<ConflictPreview>;
}

export interface Tally {
  readonly units: number;
  readonly recorded: number;
  readonly clean: number;
  readonly gitLike: number;
  readonly gitLikeMissesRecorded: number;
  readonly zeroFuzz: number;
  readonly token: number;
}

const EMPTY_TALLY: Tally = {
  units: 0,
  recorded: 0,
  clean: 0,
  gitLike: 0,
  gitLikeMissesRecorded: 0,
  zeroFuzz: 0,
  token: 0,
};

export function tally(outcomes: ReadonlyArray<UnitOutcome>): Tally {
  const count = (predicate: (outcome: UnitOutcome) => boolean) => outcomes.filter(predicate).length;
  const recorded = count((outcome) => outcome.recorded);
  return {
    units: outcomes.length,
    recorded,
    clean: outcomes.length - recorded,
    gitLike: count((outcome) => outcome.gitLike),
    gitLikeMissesRecorded: count((outcome) => outcome.recorded && !outcome.gitLike),
    zeroFuzz: count((outcome) => outcome.zeroFuzz),
    token: count((outcome) => outcome.token),
  };
}

export const addTallies = (left: Tally, right: Tally): Tally => ({
  units: left.units + right.units,
  recorded: left.recorded + right.recorded,
  clean: left.clean + right.clean,
  gitLike: left.gitLike + right.gitLike,
  gitLikeMissesRecorded: left.gitLikeMissesRecorded + right.gitLikeMissesRecorded,
  zeroFuzz: left.zeroFuzz + right.zeroFuzz,
  token: left.token + right.token,
});

// Historical registries predate today's schema, so only the two fields the replay reads are decoded.
const HistoricalRegistry = Schema.Struct({
  files: Schema.Record(
    Schema.String,
    Schema.Struct({
      legacy: Schema.optionalKey(Schema.Boolean),
      seams: Schema.optionalKey(Schema.Array(Schema.Struct({ mechanism: Schema.String }))),
    }),
  ),
});
type HistoricalRegistry = typeof HistoricalRegistry.Type;
const decodeHistoricalRegistry = Schema.decodeUnknownEffect(
  Schema.fromJsonString(HistoricalRegistry),
);

// A seamed unit has a registry row with at least one seam that is not generated.
export function isSeamedRow(registry: HistoricalRegistry | undefined, path: string): boolean {
  const row = registry?.files[path];
  if (row === undefined || row.legacy === true || row.seams === undefined) return false;
  return !row.seams.every((seam) => seam.mechanism === "generated");
}

const runGit = Effect.fn("upstream-replay.runGit")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner
    .spawn(
      ChildProcess.make("git", [...GIT_CONFIG_ARGS, ...args], {
        cwd,
        stdin: "ignore",
        env: { GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
        extendEnv: true,
      }),
    )
    .pipe(
      Effect.mapError(
        (cause) =>
          new UpstreamReplayError({
            message: `Failed to start git ${args.join(" ")}: ${String(cause)}`,
          }),
      ),
    );
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      collectStreamAsString(child.stdout),
      collectStreamAsString(child.stderr),
      child.exitCode.pipe(Effect.map(Number)),
    ],
    { concurrency: "unbounded" },
  ).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamReplayError({
          message: `Failed while reading git ${args.join(" ")}: ${String(cause)}`,
        }),
    ),
  );
  return { stdout, stderr, exitCode };
}, Effect.scoped);

const git = Effect.fn("upstream-replay.git")(function* (cwd: string, args: ReadonlyArray<string>) {
  const result = yield* runGit(cwd, args);
  if (result.exitCode === 0) return result.stdout;
  return yield* new UpstreamReplayError({
    message: `git ${args.join(" ")} exited with code ${result.exitCode}: ${result.stderr.trim()}`,
  });
});

const showAt = Effect.fn("upstream-replay.showAt")(function* (
  cwd: string,
  ref: string,
  path: string,
) {
  const content = yield* readFileAt(cwd, ref, path).pipe(
    Effect.mapError((cause) => new UpstreamReplayError({ message: cause.message })),
  );
  return Option.map(content, (text) => text.replaceAll("\r", ""));
});

const readStatuses = Effect.fn("upstream-replay.readStatuses")(function* (
  cwd: string,
  base: string,
  target: string,
) {
  const output = yield* git(cwd, ["diff", "--name-status", "--no-renames", "-z", base, target]);
  return parseNameStatus(output);
});

const readHunks = Effect.fn("upstream-replay.readHunks")(function* (
  cwd: string,
  base: string,
  target: string,
) {
  return parseHunks(yield* git(cwd, [...DIFF_ARGS, base, target]));
});

// The fork parent of the merge whose second parent is the upstream ref. Only merges
// reachable from HEAD count, and every such merge must agree on the fork parent.
export const findForkParent = Effect.fn("upstream-replay.findForkParent")(function* (
  cwd: string,
  upstreamRef: string,
) {
  const output = yield* git(cwd, ["log", "HEAD", "--merges", "--format=%H %P"]);
  const forkParents = new Set<string>();
  for (const line of output.split("\n")) {
    const [, firstParent, secondParent] = line.trim().split(" ");
    if (secondParent === upstreamRef && firstParent !== undefined) forkParents.add(firstParent);
  }
  if (forkParents.size === 0) {
    return yield* new UpstreamReplayError({
      message: `No merge reachable from HEAD has ${upstreamRef} as its second parent. Fetch the full history.`,
    });
  }
  if (forkParents.size > 1) {
    return yield* new UpstreamReplayError({
      message: `Merges of ${upstreamRef} disagree on the fork parent: ${[...forkParents].join(", ")}.`,
    });
  }
  return [...forkParents][0]!;
});

const tokenHunks = Effect.fn("upstream-replay.tokenHunks")(function* (
  directory: string,
  otherFile: string,
) {
  const result = yield* runGit(directory, [...DIFF_ARGS, "--no-index", "--", BASE_FILE, otherFile]);
  if (result.exitCode > NO_INDEX_DIFFERS_EXIT_CODE) {
    return yield* new UpstreamReplayError({ message: `git diff --no-index: ${result.stderr}` });
  }
  return [...parseHunks(result.stdout).values()].flat();
});

const tokenConflicts = Effect.fn("upstream-replay.tokenConflicts")(function* (
  cwd: string,
  sync: SyncRefs,
  path: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const [base, theirs, ours] = yield* Effect.all([
    showAt(cwd, sync.base, path),
    showAt(cwd, sync.theirs, path),
    showAt(cwd, sync.ours, path),
  ]);
  if (Option.isNone(base) || Option.isNone(theirs) || Option.isNone(ours)) return undefined;
  const directory = yield* fs
    .makeTempDirectoryScoped({ prefix: "upstream-replay-" })
    .pipe(Effect.mapError((cause) => new UpstreamReplayError({ message: cause.message })));
  const write = (name: string, text: string) =>
    fs
      .writeFileString(pathService.join(directory, name), tokenize(text))
      .pipe(Effect.mapError((cause) => new UpstreamReplayError({ message: cause.message })));
  yield* write(BASE_FILE, base.value);
  yield* write(THEIRS_FILE, theirs.value);
  yield* write(OURS_FILE, ours.value);
  const upstreamHunks = yield* tokenHunks(directory, THEIRS_FILE);
  const forkHunks = yield* tokenHunks(directory, OURS_FILE);
  return conflictingPairs(upstreamHunks, forkHunks, intersects);
}, Effect.scoped);

export interface SyncRefs {
  readonly base: string;
  readonly theirs: string;
  readonly ours: string;
}

const classifyUnit = Effect.fn("upstream-replay.classifyUnit")(function* (input: {
  readonly cwd: string;
  readonly sync: SyncRefs;
  readonly selection: UnitSelection;
  readonly hunks: UnitHunks;
  readonly recorded: boolean;
  readonly seamed: boolean;
}) {
  const { selection, hunks } = input;
  const rungs = lineRungs(selection, hunks);
  const base = {
    path: selection.path,
    upstreamStatus: selection.upstreamStatus,
    forkStatus: selection.forkStatus,
    recorded: input.recorded,
    seamed: input.seamed,
    ...rungs,
  };
  if (!rungs.zeroFuzz) return { ...base, token: false, tokenConflicts: [] } satisfies UnitOutcome;
  const structural =
    statusVerdict(selection.upstreamStatus, selection.forkStatus) !== "content" ||
    hasUnreadableSide(hunks);
  const pairs = structural
    ? undefined
    : yield* tokenConflicts(input.cwd, input.sync, selection.path);
  // Structural conflicts and unreadable contents cannot merge by position, so they stay.
  if (pairs === undefined)
    return { ...base, token: true, tokenConflicts: [] } satisfies UnitOutcome;
  return {
    ...base,
    token: pairs.length > 0,
    tokenConflicts: pairs.map(previewPair),
  } satisfies UnitOutcome;
});

export interface SyncMeasurement {
  readonly tag: string;
  readonly refs: SyncRefs;
  readonly upstreamTouched: number;
  readonly recordedTotal: number;
  readonly recordedOutsideUnits: ReadonlyArray<string>;
  readonly outcomes: ReadonlyArray<UnitOutcome>;
  readonly all: Tally;
  readonly seamed: Tally;
  readonly seamedTokenConflicts: ReadonlyArray<{
    readonly path: string;
    readonly conflicts: ReadonlyArray<ConflictPreview>;
  }>;
}

const readRegistryAt = Effect.fn("upstream-replay.readRegistryAt")(function* (
  cwd: string,
  ref: string,
) {
  const text = yield* showAt(cwd, ref, SEAM_REGISTRY_PATH);
  if (Option.isNone(text)) return undefined;
  return yield* decodeHistoricalRegistry(text.value).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamReplayError({ message: `${SEAM_REGISTRY_PATH} at ${ref}: ${cause.message}` }),
    ),
  );
});

export const measureSync = Effect.fn("upstream-replay.measureSync")(function* (input: {
  readonly cwd: string;
  readonly tag: string;
  readonly refs: SyncRefs;
  readonly recordedPaths: ReadonlyArray<string>;
}) {
  const { cwd, refs } = input;
  const [upstreamStatuses, forkStatuses, upstreamHunks, forkHunks, registry] = yield* Effect.all([
    readStatuses(cwd, refs.base, refs.theirs),
    readStatuses(cwd, refs.base, refs.ours),
    readHunks(cwd, refs.base, refs.theirs),
    readHunks(cwd, refs.base, refs.ours),
    readRegistryAt(cwd, refs.ours),
  ]);
  const recordedSet = new Set(input.recordedPaths);
  const outcomes = yield* Effect.forEach(
    selectUnits(upstreamStatuses, forkStatuses),
    (selection) =>
      classifyUnit({
        cwd,
        sync: refs,
        selection,
        hunks: {
          upstream: upstreamHunks.get(selection.path) ?? [],
          fork: forkHunks.get(selection.path) ?? [],
        },
        recorded: recordedSet.has(selection.path),
        seamed: isSeamedRow(registry, selection.path),
      }),
    { concurrency: GIT_CONCURRENCY },
  );
  const unitPaths = new Set(outcomes.map((outcome) => outcome.path));
  const seamedOutcomes = outcomes.filter((outcome) => outcome.seamed);
  return {
    tag: input.tag,
    refs,
    upstreamTouched: upstreamStatuses.size,
    recordedTotal: recordedSet.size,
    recordedOutsideUnits: [...recordedSet].filter((path) => !unitPaths.has(path)),
    outcomes,
    all: tally(outcomes),
    seamed: tally(seamedOutcomes),
    seamedTokenConflicts: seamedOutcomes
      .filter((outcome) => outcome.token)
      .map((outcome) => ({ path: outcome.path, conflicts: outcome.tokenConflicts })),
  } satisfies SyncMeasurement;
});

export interface BaselineReport {
  readonly syncs: ReadonlyArray<SyncMeasurement>;
  readonly total: {
    readonly upstreamTouched: number;
    readonly recordedTotal: number;
    readonly all: Tally;
    readonly seamed: Tally;
  };
}

export function totalOf(syncs: ReadonlyArray<SyncMeasurement>): BaselineReport["total"] {
  return {
    upstreamTouched: syncs.reduce((sum, sync) => sum + sync.upstreamTouched, 0),
    recordedTotal: syncs.reduce((sum, sync) => sum + sync.recordedTotal, 0),
    all: syncs.reduce((sum, sync) => addTallies(sum, sync.all), EMPTY_TALLY),
    seamed: syncs.reduce((sum, sync) => addTallies(sum, sync.seamed), EMPTY_TALLY),
  };
}

const replayableSyncs = (syncs: ReadonlyArray<SyncHistoryEntry>) =>
  syncs.flatMap((entry) =>
    entry.upstreamRef === undefined || entry.previousUpstreamRef === undefined
      ? []
      : [{ entry, base: entry.previousUpstreamRef, theirs: entry.upstreamRef }],
  );

export const measureBaseline = Effect.fn("upstream-replay.measureBaseline")(function* (
  cwd: string,
) {
  const historyText = yield* readFileAt(cwd, "HEAD", SYNC_HISTORY_PATH).pipe(
    Effect.mapError((cause) => new UpstreamReplayError({ message: cause.message })),
  );
  if (Option.isNone(historyText)) {
    return yield* new UpstreamReplayError({ message: `${SYNC_HISTORY_PATH} is missing at HEAD.` });
  }
  const history = yield* parseSyncHistory(historyText.value).pipe(
    Effect.mapError((cause) => new UpstreamReplayError({ message: cause.message })),
  );
  const syncs = yield* Effect.forEach(replayableSyncs(history.syncs), (sync) =>
    Effect.gen(function* () {
      const ours = yield* findForkParent(cwd, sync.theirs);
      return yield* measureSync({
        cwd,
        tag: sync.entry.tag,
        refs: { base: sync.base, theirs: sync.theirs, ours },
        recordedPaths: sync.entry.conflicts.map((conflict) => conflict.path),
      });
    }),
  );
  return { syncs, total: totalOf(syncs) } satisfies BaselineReport;
});

const COLUMNS = [
  ["touched", (row: Row) => row.upstreamTouched],
  ["units", (row: Row) => row.all.units],
  ["recorded", (row: Row) => row.all.recorded],
  ["clean", (row: Row) => row.all.clean],
  ["git-like", (row: Row) => row.all.gitLike],
  ["misses", (row: Row) => row.all.gitLikeMissesRecorded],
  ["zero-fuzz", (row: Row) => row.all.zeroFuzz],
  ["token", (row: Row) => row.all.token],
] as const;

type Row = { readonly upstreamTouched: number; readonly all: Tally };

const SEAMED_COLUMNS = [
  ["units", (tallies: Tally) => tallies.units],
  ["recorded", (tallies: Tally) => tallies.recorded],
  ["git-like", (tallies: Tally) => tallies.gitLike],
  ["zero-fuzz", (tallies: Tally) => tallies.zeroFuzz],
  ["token", (tallies: Tally) => tallies.token],
] as const;

function renderTable(
  headers: ReadonlyArray<string>,
  rows: ReadonlyArray<ReadonlyArray<string | number>>,
): Array<string> {
  const cells = [headers, ...rows].map((row) => row.map(String));
  const widths = headers.map((_, column) => Math.max(...cells.map((row) => row[column]!.length)));
  return cells.map((row) => row.map((cell, column) => cell.padStart(widths[column]!)).join("  "));
}

const renderConflict = (conflict: ConflictPreview): Array<string> => [
  `    upstream [${conflict.upstreamRange.join(",")}) ${conflict.upstream}`,
  `    fork     [${conflict.forkRange.join(",")}) ${conflict.fork}`,
];

const renderSeamedConflicts = (syncs: ReadonlyArray<SyncMeasurement>): Array<string> =>
  syncs.flatMap((sync) =>
    sync.seamedTokenConflicts.flatMap((unit) => [
      `${sync.tag}  ${unit.path}`,
      ...unit.conflicts.flatMap(renderConflict),
    ]),
  );

const renderRecordedOutsideUnits = (syncs: ReadonlyArray<SyncMeasurement>): Array<string> =>
  syncs.flatMap((sync) =>
    sync.recordedOutsideUnits.map((path) => `not a unit: ${sync.tag}  ${path}`),
  );

export function renderBaseline(report: BaselineReport): string {
  const rows = [
    ...report.syncs.map((sync) => ({ label: sync.tag, ...sync })),
    { label: "total", ...report.total },
  ];
  const seamedRows = [
    ...report.syncs.map((sync) => ({ label: sync.tag, tallies: sync.seamed })),
    { label: "total", tallies: report.total.seamed },
  ];
  return [
    "All units",
    ...renderTable(
      ["sync", ...COLUMNS.map(([name]) => name)],
      rows.map((row) => [row.label, ...COLUMNS.map(([, read]) => read(row))]),
    ),
    `recorded on units ${report.total.all.recorded} of ${report.total.recordedTotal} recorded in history`,
    ...renderRecordedOutsideUnits(report.syncs),
    "",
    "Seamed units",
    ...renderTable(
      ["sync", ...SEAMED_COLUMNS.map(([name]) => name)],
      seamedRows.map((row) => [row.label, ...SEAMED_COLUMNS.map(([, read]) => read(row.tallies))]),
    ),
    "",
    "Seamed units still conflicting at the token rung",
    ...renderSeamedConflicts(report.syncs),
  ].join("\n");
}

// Per-unit outcomes are for tests; the CLI figures stay the per-sync tallies.
const renderBaselineJson = (report: BaselineReport): string =>
  JSON.stringify(report, (key, value) => (key === "outcomes" ? undefined : value), 2);

const baselineCommand = Command.make("baseline", {
  cwd: Flag.String("cwd").pipe(
    Flag.withDescription("Repository directory with full history."),
    Flag.withDefault("."),
  ),
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Print the figures as JSON."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Measure each historical upstream sync: units, rung conflicts and seamed units.",
  ),
  Command.withHandler((config) =>
    Effect.gen(function* () {
      const report = yield* measureBaseline(config.cwd);
      yield* Console.log(config.json ? renderBaselineJson(report) : renderBaseline(report));
    }),
  ),
);

const decodeRegistry = Schema.decodeUnknownEffect(Schema.fromJsonString(SeamRegistry));

const readFullRegistryAt = Effect.fn("upstream-replay.readFullRegistryAt")(function* (
  cwd: string,
  ref: string,
) {
  const text = yield* showAt(cwd, ref, SEAM_REGISTRY_PATH);
  if (Option.isNone(text)) return undefined;
  return yield* decodeRegistry(text.value).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamReplayError({ message: `${SEAM_REGISTRY_PATH} at ${ref}: ${cause.message}` }),
    ),
  );
});

// Paths git cannot merge by itself; every other upstream-touched path merged clean.
const readConflictedPaths = Effect.fn("upstream-replay.readConflictedPaths")(function* (
  cwd: string,
  sync: SyncRefs,
) {
  const result = yield* runGit(cwd, [
    "merge-tree",
    "--write-tree",
    "--name-only",
    "--no-messages",
    `--merge-base=${sync.base}`,
    sync.ours,
    sync.theirs,
  ]);
  if (result.exitCode > MERGE_CONFLICT_EXIT_CODE) {
    return yield* new UpstreamReplayError({ message: `git merge-tree: ${result.stderr.trim()}` });
  }
  const [, ...conflicted] = result.stdout.split("\n").filter((line) => line !== "");
  return new Set(conflicted);
});

const stopKey = (stop: number, reason: string): string => `${stop}: ${reason}`;

export interface UnitComparison {
  readonly path: string;
  readonly mergedClean: boolean;
  readonly missingOutcomes: boolean;
  readonly mismatches: ReadonlyArray<string>;
}

// `expected` is what the seam replay yields on upstream's text; undefined when the unit has no
// text to replay (deleted upstream, absent at the base), which the resolver must halt.
export function compareSeamedUnit(input: {
  readonly path: string;
  readonly seams: ReadonlyArray<Seam>;
  readonly decision: PathDecision;
  readonly expected: ReplayResult | undefined;
  readonly mergedClean: boolean;
}): UnitComparison {
  const { decision, expected } = input;
  const unit = { path: input.path, mergedClean: input.mergedClean };
  if (expected === undefined) {
    return {
      ...unit,
      missingOutcomes: false,
      mismatches:
        decision.stops.length > 0 ? [] : ["nothing to replay, but the resolver did not halt"],
    };
  }
  const expectedStops = expected.results.flatMap((result) =>
    result.outcome === "halted"
      ? [stopKey(result.stop ?? 1, `${result.seamId}: ${result.reason}`)]
      : [],
  );
  const actualStops = decision.stops.map((entry) => stopKey(entry.stop, entry.reason));
  return {
    ...unit,
    missingOutcomes: decision.seamResults.length !== input.seams.length,
    mismatches: [
      ...expectedStops
        .filter((key) => !actualStops.includes(key))
        .map((key) => `missing stop ${key}`),
      ...actualStops
        .filter((key) => !expectedStops.includes(key))
        .map((key) => `unexpected stop ${key}`),
    ],
  };
}

export interface ResolverSyncReport {
  readonly tag: string;
  readonly seamedUnits: number;
  readonly matches: number;
  readonly missingOutcomes: number;
  readonly cleanMergedMissing: number;
  readonly failures: ReadonlyArray<UnitComparison>;
}

const isFailure = (unit: UnitComparison): boolean =>
  unit.missingOutcomes || unit.mismatches.length > 0;

export function summarizeSync(
  tag: string,
  units: ReadonlyArray<UnitComparison>,
): ResolverSyncReport {
  const failures = units.filter(isFailure);
  return {
    tag,
    seamedUnits: units.length,
    matches: units.length - failures.length,
    missingOutcomes: units.filter((unit) => unit.missingOutcomes).length,
    cleanMergedMissing: units.filter((unit) => unit.missingOutcomes && unit.mergedClean).length,
    failures,
  };
}

export const resolverReplayPassed = (reports: ReadonlyArray<ResolverSyncReport>): boolean =>
  reports.every((report) => report.failures.length === 0);

const readFacts = Effect.fn("upstream-replay.readFacts")(function* (
  cwd: string,
  sync: SyncRefs,
  path: string,
) {
  const [base, theirs, fork] = yield* Effect.all([
    showAt(cwd, sync.base, path),
    showAt(cwd, sync.theirs, path),
    showAt(cwd, sync.ours, path),
  ]);
  return {
    path,
    base: Option.getOrUndefined(base),
    theirs: Option.getOrUndefined(theirs),
    fork: Option.getOrUndefined(fork),
  } satisfies PathFacts;
});

const seamsOf = (registry: SeamRegistry, path: string): ReadonlyArray<Seam> => {
  const row = registry.files[path];
  return row !== undefined && "seams" in row ? row.seams : [];
};

const compareUnit = Effect.fn("upstream-replay.compareUnit")(function* (input: {
  readonly cwd: string;
  readonly refs: SyncRefs;
  readonly registry: SeamRegistry;
  readonly path: string;
  readonly conflicted: ReadonlySet<string>;
}) {
  const { path, registry } = input;
  const facts = yield* readFacts(input.cwd, input.refs, path);
  const seams = seamsOf(registry, path);
  return compareSeamedUnit({
    path,
    seams,
    decision: resolvePath({ registry, facts }),
    expected:
      facts.base === undefined || facts.theirs === undefined
        ? undefined
        : replaySeams({ path, base: facts.base, theirs: facts.theirs, seams }),
    mergedClean: !input.conflicted.has(path),
  });
});

export const replayResolver = Effect.fn("upstream-replay.replayResolver")(function* (input: {
  readonly cwd: string;
  readonly tag: string;
  readonly refs: SyncRefs;
}) {
  const { cwd, refs } = input;
  const [registry, upstreamStatuses, conflicted] = yield* Effect.all([
    readFullRegistryAt(cwd, refs.ours),
    readStatuses(cwd, refs.base, refs.theirs),
    readConflictedPaths(cwd, refs),
  ]);
  if (registry === undefined) return summarizeSync(input.tag, []);
  const seamedPaths = [...upstreamStatuses.keys()].filter((path) => isSeamedRow(registry, path));
  const units = yield* Effect.forEach(
    seamedPaths,
    (path) => compareUnit({ cwd, refs, registry, path, conflicted }),
    { concurrency: GIT_CONCURRENCY },
  );
  return summarizeSync(input.tag, units);
});

export const replayResolverHistory = Effect.fn("upstream-replay.replayResolverHistory")(function* (
  cwd: string,
) {
  const historyText = yield* readFileAt(cwd, "HEAD", SYNC_HISTORY_PATH).pipe(
    Effect.mapError((cause) => new UpstreamReplayError({ message: cause.message })),
  );
  if (Option.isNone(historyText)) {
    return yield* new UpstreamReplayError({
      message: `${SYNC_HISTORY_PATH} is missing at HEAD.`,
    });
  }
  const history = yield* parseSyncHistory(historyText.value).pipe(
    Effect.mapError((cause) => new UpstreamReplayError({ message: cause.message })),
  );
  return yield* Effect.forEach(replayableSyncs(history.syncs), (sync) =>
    Effect.gen(function* () {
      const ours = yield* findForkParent(cwd, sync.theirs);
      return yield* replayResolver({
        cwd,
        tag: sync.entry.tag,
        refs: { base: sync.base, theirs: sync.theirs, ours },
      });
    }),
  );
});

const RESOLVER_COLUMNS = [
  ["seamed", (report: ResolverSyncReport) => report.seamedUnits],
  ["match", (report: ResolverSyncReport) => report.matches],
  ["no-outcome", (report: ResolverSyncReport) => report.missingOutcomes],
  ["clean-no-outcome", (report: ResolverSyncReport) => report.cleanMergedMissing],
] as const;

const renderFailure = (tag: string, unit: UnitComparison): Array<string> => [
  `${tag}  ${unit.path}${unit.missingOutcomes ? "  (missing seam outcomes)" : ""}`,
  ...unit.mismatches.map((mismatch) => `    ${mismatch}`),
];

export function renderResolverReplay(reports: ReadonlyArray<ResolverSyncReport>): string {
  const unseamed = reports.filter((report) => report.seamedUnits === 0).map((report) => report.tag);
  return [
    ...renderTable(
      ["sync", ...RESOLVER_COLUMNS.map(([name]) => name)],
      reports.map((report) => [report.tag, ...RESOLVER_COLUMNS.map(([, read]) => read(report))]),
    ),
    ...(unseamed.length === 0 ? [] : [`no seamed units, pass: ${unseamed.join(", ")}`]),
    ...reports.flatMap((report) =>
      report.failures.flatMap((unit) => renderFailure(report.tag, unit)),
    ),
    resolverReplayPassed(reports) ? "resolver replay: pass" : "resolver replay: FAIL",
  ].join("\n");
}

const resolverCommand = Command.make("resolver", {
  cwd: Flag.String("cwd").pipe(
    Flag.withDescription("Repository directory with full history."),
    Flag.withDefault("."),
  ),
}).pipe(
  Command.withDescription(
    "Replay the resolver over each historical sync and compare its stops with the seam replay.",
  ),
  Command.withHandler((config) =>
    Effect.gen(function* () {
      const reports = yield* replayResolverHistory(config.cwd);
      yield* Console.log(renderResolverReplay(reports));
      if (resolverReplayPassed(reports)) return;
      return yield* new UpstreamReplayError({
        message: "The resolver's stops differ from the seam replay on at least one sync.",
      });
    }),
  ),
);

export const upstreamReplayCommand = Command.make("upstream-replay").pipe(
  Command.withDescription("Measure how upstream syncs would resolve against the recorded history."),
  Command.withSubcommands([baselineCommand, resolverCommand]),
);

if (import.meta.main) {
  Command.run(upstreamReplayCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
