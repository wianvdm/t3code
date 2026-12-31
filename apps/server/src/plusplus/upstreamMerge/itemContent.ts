import {
  ChangeDecision,
  type Item,
  type ItemContent,
  MergeFailure,
  type Run,
  type RunId,
  type Sha,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { parseNameStatus, parseTreeBlobs } from "../../../../../scripts/upstreamSync/parsers.ts";
import { GitVcsDriver, ProcessRunner } from "../facade.server.ts";
import {
  buildSegments,
  changesOf,
  type Hunk,
  isBinary,
  parseFile,
  parseHunks,
  type Segment,
  skippedLabels,
  type SourceFile,
  upstreamLabels,
  wholeFileChange,
} from "./mergeResult.ts";
import { RunStore } from "./modules.ts";

export type Sides = {
  readonly base: Uint8Array | null;
  readonly ours: Uint8Array | null;
  readonly upstream: Uint8Array | null;
};

export type LoadedItem =
  | {
      readonly item: Item;
      readonly sides: Sides;
      readonly kind: "text";
      readonly fork: SourceFile | null;
      readonly segments: ReadonlyArray<Segment>;
      readonly isUtf8: boolean;
    }
  | { readonly item: Item; readonly sides: Sides; readonly kind: "binary" | "tooLarge" };

export const CONTENT_LIMIT_BYTES = 512 * 1024;

const DEFAULT_RENAME_SIMILARITY = 50;
const TREE_LIMIT_BYTES = 64 * 1024 * 1024;
/** Zero context lines, so two files at the content limit stay far below this. */
const DIFF_LIMIT_BYTES = 8 * 1024 * 1024;
/** Items read at the same time; each runs two diffs, which makes four git processes. */
const ITEM_CONCURRENCY = 2;
const NEWLINE = 0x0a;

const RegistryJson = Schema.fromJsonString(
  Schema.Struct({ renameSimilarity: Schema.optionalKey(Schema.Number) }),
);
const PicksJson = Schema.fromJsonString(Schema.Record(Schema.String, ChangeDecision));

const decodeRegistry = Schema.decodeEffect(RegistryJson);
const decodePicks = Schema.decodeEffect(PicksJson);
const encodePicks = Schema.encodeEffect(PicksJson);

const failure = (message: string) => new MergeFailure({ code: "operation_failed", message });
const unreadable = () => failure("Git could not read the files of this merge.");

const git = Effect.fn("UpstreamMergeContent.git")(function* (
  run: Run,
  args: ReadonlyArray<string>,
  options?: Pick<GitVcsDriver.ExecuteGitInput, "allowNonZeroExit" | "maxOutputBytes">,
) {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  return yield* driver
    .execute({
      operation: "UpstreamMergeContent.git",
      cwd: run.forkCheckoutPath,
      args,
      ...options,
    })
    .pipe(Effect.mapError(unreadable));
});

const readRenameSimilarity = Effect.fn("UpstreamMergeContent.readRenameSimilarity")(function* (
  run: Run,
) {
  const shown = yield* git(run, ["cat-file", "-p", `${run.pins.baseSha}:plusplus/seams.json`], {
    allowNonZeroExit: true,
  });
  if (shown.exitCode !== 0) return DEFAULT_RENAME_SIMILARITY;
  const registry = yield* decodeRegistry(shown.stdout).pipe(
    Effect.mapError(() => failure("plusplus/seams.json of this merge cannot be read.")),
  );
  return registry.renameSimilarity ?? DEFAULT_RENAME_SIMILARITY;
});

const readTree = Effect.fn("UpstreamMergeContent.readTree")(function* (run: Run, commit: Sha) {
  const listed = yield* git(run, ["ls-tree", "-r", "-z", commit], {
    maxOutputBytes: TREE_LIMIT_BYTES,
  });
  return parseTreeBlobs(listed.stdout);
});

/** New path to old path of what upstream renamed, renames only. */
export const readOldNames = Effect.fn("UpstreamMergeContent.readOldNames")(function* (run: Run) {
  const { upstreamSha, mergeBaseSha } = run.pins;
  const similarity = `-M${yield* readRenameSimilarity(run)}%`;
  const diff = yield* git(
    run,
    ["diff", "--name-status", similarity, "-z", mergeBaseSha, upstreamSha, "--"],
    { maxOutputBytes: TREE_LIMIT_BYTES },
  );
  return new Map(
    parseNameStatus(diff.stdout).flatMap(({ path, renamedFrom }) =>
      renamedFrom === undefined ? [] : [[path, renamedFrom] as const],
    ),
  );
});

/** The blob ids at the pins, found as `readPathInputs` of the sync script finds them. */
export const readInputs = Effect.fn("UpstreamMergeContent.readInputs")(function* (
  run: Run,
  paths: ReadonlyArray<string>,
) {
  const { baseSha, upstreamSha, mergeBaseSha } = run.pins;
  const [base, ours, theirs, oldNames] = yield* Effect.all(
    [
      readTree(run, mergeBaseSha),
      readTree(run, baseSha),
      readTree(run, upstreamSha),
      readOldNames(run),
    ],
    { concurrency: 4 },
  );
  const inputsOf = (path: string): Item["inputs"] => {
    const oldName = oldNames.get(path) ?? path;
    return {
      base: base.get(oldName) ?? null,
      ours: ours.get(oldName) ?? null,
      theirs: theirs.get(path) ?? null,
    };
  };
  return new Map(paths.map((path) => [path, inputsOf(path)]));
});

const shasOf = (items: ReadonlyArray<Item>) => [
  ...new Set(
    items.flatMap(({ inputs }) =>
      [inputs.base, inputs.ours, inputs.theirs].filter((sha) => sha !== null),
    ),
  ),
];

const shaLines = (shas: ReadonlyArray<Sha>) => shas.map((sha) => `${sha}\n`).join("");

/** `cat-file --batch` answers `<sha> <type> <size>\n<bytes>\n` for each id, in order. */
const parseBatch = (output: Buffer, shas: ReadonlyArray<Sha>) => {
  const blobs = new Map<Sha, Uint8Array>();
  let start = 0;
  for (const sha of shas) {
    const headerEnd = output.indexOf(NEWLINE, start);
    if (headerEnd < 0) return null;
    const [, type, size] = output.toString("latin1", start, headerEnd).split(" ");
    const end = headerEnd + 1 + Number(size);
    if (type !== "blob" || !(end < output.length)) return null;
    blobs.set(sha, output.subarray(headerEnd + 1, end));
    start = end + 1;
  }
  return blobs;
};

/** `GitVcsDriver` decodes what git prints, so the bytes come from the process itself. */
export const readBlobs = Effect.fn("UpstreamMergeContent.readBlobs")(function* (
  run: Run,
  shas: ReadonlyArray<Sha>,
) {
  if (shas.length === 0) return new Map<Sha, Uint8Array>();
  const runner = yield* ProcessRunner.ProcessRunner;
  const chunks: Array<Uint8Array> = [];
  const done = yield* runner
    .run({
      command: "git",
      args: ["cat-file", "--batch"],
      cwd: run.forkCheckoutPath,
      stdin: shaLines(shas),
      onStdoutChunk: (chunk) => chunks.push(chunk),
      maxOutputBytes: 1,
      outputMode: "truncate",
    })
    .pipe(Effect.mapError(unreadable));
  const blobs = done.code === 0 ? parseBatch(Buffer.concat(chunks), shas) : null;
  if (blobs === null) return yield* unreadable();
  return blobs;
});

const readHunks = Effect.fn("UpstreamMergeContent.readHunks")(function* (
  run: Run,
  from: Sha,
  to: Sha,
) {
  if (from === to) return [];
  const diff = yield* git(
    run,
    [
      "diff",
      "-U0",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--text",
      "--ignore-cr-at-eol",
      from,
      to,
    ],
    { maxOutputBytes: DIFF_LIMIT_BYTES },
  );
  return parseHunks(diff.stdout);
});

/**
 * Git compares a BOM as part of line 1, so a BOM on one side reads as a change of that line, although
 * the lines of a `SourceFile` carry none.
 */
const skipBomLine = (
  hunks: ReadonlyArray<Hunk>,
  { from, to }: { readonly from: SourceFile; readonly to: SourceFile },
) => {
  const [first, ...rest] = hunks;
  if (from.bom === to.bom || first === undefined) return hunks;
  const startsBoth = first.oldStart === 0 && first.newStart === 0;
  if (!startsBoth || first.oldEnd === 0 || first.newEnd === 0) return hunks;
  if (from.lines[0] !== to.lines[0]) return hunks;
  if (first.oldEnd === 1 && first.newEnd === 1) return rest;
  return [{ ...first, oldStart: 1, newStart: 1 }, ...rest];
};

/** Both diffs of an item. One with a missing side shows the whole file and needs neither. */
const readItemHunks = Effect.fn("UpstreamMergeContent.readItemHunks")(function* (
  run: Run,
  { base, ours, theirs }: Item["inputs"],
) {
  if (base === null || ours === null || theirs === null) return null;
  return yield* Effect.all([readHunks(run, base, ours), readHunks(run, base, theirs)], {
    concurrency: 2,
  });
});

const missingLabel = ({ base, ours, theirs }: Item["inputs"]) => {
  if (theirs === null) return "Upstream removed this file";
  if (ours === null)
    return base === null ? "Upstream added this file" : "Your fork removed this file";
  return "Both sides added this file";
};

const parseSide = (bytes: Uint8Array | null) => (bytes === null ? null : parseFile(bytes));

/** `hunks` is only run for text, so a diff that fails cannot fail a binary or too large item. */
const loadFrom = Effect.fnUntraced(function* <E, R>(
  item: Item,
  blobs: ReadonlyMap<Sha, Uint8Array>,
  hunks: Effect.Effect<Effect.Success<ReturnType<typeof readItemHunks>>, E, R>,
) {
  const bytesOf = (sha: Sha | null) => (sha === null ? null : (blobs.get(sha) ?? null));
  const sides: Sides = {
    base: bytesOf(item.inputs.base),
    ours: bytesOf(item.inputs.ours),
    upstream: bytesOf(item.inputs.theirs),
  };
  const present = Object.values(sides).filter((bytes) => bytes !== null);
  if (present.some((bytes) => bytes.length > CONTENT_LIMIT_BYTES)) {
    return { item, sides, kind: "tooLarge" } satisfies LoadedItem;
  }
  if (present.some(isBinary)) return { item, sides, kind: "binary" } satisfies LoadedItem;

  const base = parseSide(sides.base);
  const fork = parseSide(sides.ours);
  const upstream = parseSide(sides.upstream);
  const isUtf8 = [base, fork, upstream].every((file) => file === null || file.isUtf8);
  const text = { item, sides, kind: "text", fork, isUtf8 } as const;
  const found = yield* hunks;
  if (found === null || base === null || fork === null || upstream === null) {
    const label = missingLabel(item.inputs);
    const whole = wholeFileChange({ base, ours: fork, upstream, label });
    return { ...text, segments: [whole] } satisfies LoadedItem;
  }
  const [oursHunks, upstreamHunks] = found;
  const segments = buildSegments({
    base,
    ours: fork,
    upstream,
    oursHunks: skipBomLine(oursHunks, { from: base, to: fork }),
    upstreamHunks: skipBomLine(upstreamHunks, { from: base, to: upstream }),
  });
  return { ...text, segments } satisfies LoadedItem;
});

export const loadItems = Effect.fn("UpstreamMergeContent.loadItems")(function* (
  run: Run,
  items: ReadonlyArray<Item>,
) {
  const blobs = yield* readBlobs(run, shasOf(items));
  return yield* Effect.forEach(
    items,
    (item) => loadFrom(item, blobs, readItemHunks(run, item.inputs)),
    { concurrency: ITEM_CONCURRENCY },
  );
});

/** The diffs run beside the read of the bytes, because a client waits for this. */
export const loadItem = Effect.fn("UpstreamMergeContent.loadItem")(function* (
  run: Run,
  item: Item,
) {
  const [blobs, hunks] = yield* Effect.all(
    [readBlobs(run, shasOf([item])), Effect.result(readItemHunks(run, item.inputs))],
    { concurrency: 2 },
  );
  return yield* loadFrom(item, blobs, Effect.fromResult(hunks));
});

export const withChanges = (loaded: LoadedItem): Item => {
  const { item } = loaded;
  if (loaded.kind !== "text") return { ...item, changes: [] };
  const known = new Map(item.changes.map((change) => [change.id, change]));
  return {
    ...item,
    changes: changesOf(loaded.segments).map(({ id, label, line }) => ({
      ...known.get(id),
      id,
      label,
      line,
    })),
  };
};

/** What a custom result leaves out of upstream; a file kept although upstream removed it is all of it. */
export const skippedIn = (
  loaded: LoadedItem,
  result: Uint8Array | null,
): NonNullable<Item["decision"]>["skipped"] => {
  if (loaded.kind !== "text") return undefined;
  if (loaded.sides.upstream === null && result !== null) {
    return { whole: true, labels: upstreamLabels(loaded.segments) };
  }
  const labels = skippedLabels(loaded.segments, result ?? new Uint8Array());
  return labels.length === 0 ? undefined : { whole: false, labels };
};

export const readPicks = Effect.fn("UpstreamMergeContent.readPicks")(function* (
  runId: RunId,
  item: Item,
) {
  if (item.picks === undefined) return new Map<string, ChangeDecision>();
  const store = yield* RunStore;
  const bytes = yield* store.getBlob(runId, item.picks);
  const picks = yield* decodePicks(new TextDecoder().decode(bytes)).pipe(
    Effect.mapError(() => failure(`The saved choices of ${item.path} cannot be read.`)),
  );
  return new Map(Object.entries(picks));
});

export const savePicks = Effect.fn("UpstreamMergeContent.savePicks")(function* (
  runId: RunId,
  picks: ReadonlyMap<string, ChangeDecision>,
) {
  if (picks.size === 0) return undefined;
  const store = yield* RunStore;
  const json = yield* encodePicks(Object.fromEntries(picks)).pipe(Effect.orDie);
  return yield* store.putBlob(runId, new TextEncoder().encode(json));
});

const decodeLines = (lines: ReadonlyArray<string>) =>
  lines.map((line) => Buffer.from(line, "latin1").toString("utf8"));

const describeChanges = (
  segments: ReadonlyArray<Segment>,
  picks: ReadonlyMap<string, ChangeDecision>,
): ItemContent["changes"] =>
  changesOf(segments).map((change) => {
    const pick = picks.get(change.id);
    return {
      id: change.id,
      label: change.label,
      line: change.line,
      before: decodeLines(change.before),
      base: decodeLines(change.base),
      upstream: decodeLines(change.upstream),
      ours: decodeLines(change.ours),
      after: decodeLines(change.after),
      ...(pick?.choice !== "custom"
        ? {}
        : {
            ...(pick.text === undefined ? {} : { text: pick.text }),
            ...(pick.upstreamLines === undefined ? {} : { upstreamLines: pick.upstreamLines }),
            ...(pick.oursLines === undefined ? {} : { oursLines: pick.oursLines }),
          }),
    };
  });

const readResult = Effect.fn("UpstreamMergeContent.readResult")(function* (
  runId: RunId,
  item: Item,
) {
  const sha = item.draft ?? item.decision?.result;
  if (sha === undefined || sha === null) return null;
  const store = yield* RunStore;
  return new TextDecoder().decode(yield* store.getBlob(runId, sha));
});

/** Answers from the pins, so it needs neither the merge folder nor saved changes. */
export const contentOf = Effect.fn("UpstreamMergeContent.contentOf")(function* (
  run: Run,
  path: string,
) {
  const item = run.items.find((candidate) => candidate.path === path);
  if (item === undefined) {
    return yield* new MergeFailure({
      code: "invalid_state",
      message: `${path} is not a file of this merge.`,
    });
  }
  const hidden = { path, changes: [], result: null, binary: false, tooLarge: false };
  const loaded = yield* loadItem(run, item);
  if (loaded.kind === "tooLarge") return { ...hidden, tooLarge: true } satisfies ItemContent;
  if (loaded.kind === "binary") return { ...hidden, binary: true } satisfies ItemContent;
  const picks = yield* readPicks(run.runId, item);
  return {
    ...hidden,
    changes: describeChanges(loaded.segments, picks),
    result: yield* readResult(run.runId, item),
  } satisfies ItemContent;
});
