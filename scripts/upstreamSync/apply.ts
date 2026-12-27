// oxlint-disable effecttsgo/node-builtin-import -- names blobs with node:crypto, as git would.
import * as NodeCrypto from "node:crypto";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type { UpstreamSyncStop, UpstreamSyncEvent } from "@t3tools/contracts/plusplus/upstreamSync";

import type { SeamRegistry } from "../seamRegistry.ts";
import {
  type PathFacts,
  resolveUpstreamPaths,
  type PathDecision,
  rewriteImporterSpecifiers,
  type ResolverStop,
  pathEvents,
  haltOrReadyEvent,
} from "../upstreamResolver.ts";
import {
  gitBytes,
  UpstreamSyncError,
  git,
  asSyncError,
  runGit,
  gitPaths,
  LOCKFILE_PATH,
  INDEX_ABSENT,
} from "./core.ts";
import { parseConflictStages, parseNameStatus, parseNullSeparated } from "./parsers.ts";
import { renderStops } from "./events.ts";
import {
  readResolverRecordIfPresent,
  type ResolverRecord,
  writeResolverRecord,
} from "./records.ts";
import { treeBlobs, regenerateLockfile, type RoutedStop, mergeRoutedStops } from "./lockfile.ts";
import type { ResolverReport } from "./render.ts";

// Merge resolver integration: classify every upstream-touched path, apply its class's rule to the
// pending merge and record what is left to a person. The rules live in upstreamResolver.ts.

const DEFAULT_RENAME_SIMILARITY = 50;
const INDEX_UNMERGED = "unmerged";
const BINARY_BLOB_MARKER = "\0binary:";
const NEWLINE_BYTE = 0x0a;
const UNREGISTERED_FORK_DELTA_STOP = 3 as const;
const STRAY_CONFLICT_REASON = "git left a conflict the resolver has no rule for";
const NULL_SHA = "0".repeat(40);
const TAG_PLACEHOLDER = "<tag>";

// A blob with a NUL byte is binary: its text is a marker keyed by sha, so equal blobs compare equal
// and nothing lossy ever reaches a replay.
export const readBlobTexts = Effect.fn("upstream-sync.readBlobTexts")(function* (
  cwd: string,
  shas: ReadonlyArray<string>,
) {
  const texts = new Map<string, string>();
  if (shas.length === 0) return texts;
  const output = yield* gitBytes(cwd, ["cat-file", "--batch"], `${shas.join("\n")}\n`);
  let offset = 0;
  for (const sha of shas) {
    const headerEnd = output.indexOf(NEWLINE_BYTE, offset);
    const [, type, size] = output.toString("utf8", offset, headerEnd).split(" ");
    if (type !== "blob" || size === undefined) {
      return yield* new UpstreamSyncError({ message: `git cat-file could not read blob ${sha}.` });
    }
    const bodyStart = headerEnd + 1;
    const body = output.subarray(bodyStart, bodyStart + Number(size));
    texts.set(sha, body.includes(0) ? `${BINARY_BLOB_MARKER}${sha}` : body.toString("utf8"));
    offset = bodyStart + body.length + 1;
  }
  return texts;
});

export const renameSimilarityOf = (registry: SeamRegistry): number =>
  registry.renameSimilarity ?? DEFAULT_RENAME_SIMILARITY;

interface ClassifyInput {
  readonly registry: SeamRegistry;
  readonly targetRef: string;
  readonly forkRef?: string;
}

// Facts for every path upstream touched between the registry's upstreamRef and the target. A
// renamed path is read at its old name at the base and on the fork.
/** What upstream changed in a range, a rename as one path: the list classification checks. */
export const upstreamChangesOf = Effect.fn("upstream-sync.upstreamChangesOf")(function* (
  cwd: string,
  range: { readonly from: string; readonly to: string; readonly renameSimilarity?: number },
) {
  const similarity = `-M${range.renameSimilarity ?? DEFAULT_RENAME_SIMILARITY}%`;
  const args = ["diff", "--name-status", similarity, "-z", range.from, range.to, "--"];
  return parseNameStatus(yield* git(cwd, args));
});

const gatherPathFacts = Effect.fn("upstream-sync.gatherPathFacts")(function* (
  cwd: string,
  input: ClassifyInput,
) {
  const { registry, targetRef, forkRef = "HEAD" } = input;
  const changes = yield* upstreamChangesOf(cwd, {
    from: registry.upstreamRef,
    to: targetRef,
    renameSimilarity: renameSimilarityOf(registry),
  });
  const baseTree = yield* treeBlobs(cwd, registry.upstreamRef);
  const theirTree = yield* treeBlobs(cwd, targetRef);
  const forkTree = yield* treeBlobs(cwd, forkRef);
  const shaFacts = changes.map((change) => {
    const baseKey = change.renamedFrom ?? change.path;
    return {
      change,
      base: baseTree.get(baseKey),
      theirs: theirTree.get(change.path),
      fork: forkTree.get(baseKey),
    };
  });
  const texts = yield* readBlobTexts(cwd, [
    ...new Set(
      shaFacts
        .flatMap(({ base, theirs, fork }) => [base, theirs, fork])
        .filter((sha) => sha !== undefined),
    ),
  ]);
  const textOf = (sha: string | undefined) => (sha === undefined ? undefined : texts.get(sha));
  return shaFacts.map(({ change, base, theirs, fork }): PathFacts => ({
    path: change.path,
    ...(change.renamedFrom === undefined ? {} : { renamedFrom: change.renamedFrom }),
    base: textOf(base),
    theirs: textOf(theirs),
    fork: textOf(fork),
  }));
});

export const classifyUpstreamPaths = Effect.fn("upstream-sync.classifyUpstreamPaths")(function* (
  cwd: string,
  input: ClassifyInput,
) {
  const paths = yield* gatherPathFacts(cwd, input);
  return resolveUpstreamPaths({ registry: input.registry, paths });
});

interface PathInputs {
  readonly base: string | null;
  readonly ours: string | null;
  readonly theirs: string | null;
}

// The blobs each path is decided from. A path upstream renamed is read at its old name at the
// merge base and on the fork.
export const readPathInputs = Effect.fn("upstream-sync.readPathInputs")(function* (
  cwd: string,
  input: {
    readonly paths: ReadonlyArray<string>;
    readonly pins: {
      readonly baseSha: string;
      readonly upstreamSha: string;
      readonly mergeBaseSha: string;
    };
    /** The registry's, so a rename is found here when classification finds it. */
    readonly renameSimilarity?: number;
  },
) {
  const { baseSha, upstreamSha, mergeBaseSha } = input.pins;
  const similarity = `-M${input.renameSimilarity ?? DEFAULT_RENAME_SIMILARITY}%`;
  const diffArgs = ["diff", "--name-status", similarity, "-z", mergeBaseSha, upstreamSha, "--"];
  const [base, ours, theirs, diff] = yield* Effect.all(
    [
      treeBlobs(cwd, mergeBaseSha),
      treeBlobs(cwd, baseSha),
      treeBlobs(cwd, upstreamSha),
      git(cwd, diffArgs),
    ],
    { concurrency: "unbounded" },
  );
  const oldNames = new Map(
    parseNameStatus(diff).map((change) => [change.path, change.renamedFrom ?? change.path]),
  );
  const inputsOf = (path: string): PathInputs => {
    const oldName = oldNames.get(path) ?? path;
    return {
      base: base.get(oldName) ?? null,
      ours: ours.get(oldName) ?? null,
      theirs: theirs.get(path) ?? null,
    };
  };
  const inputs: ReadonlyMap<string, PathInputs> = new Map(
    input.paths.map((path) => [path, inputsOf(path)]),
  );
  return inputs;
});

const pathsOfAction = (
  decisions: ReadonlyArray<PathDecision>,
  matches: (action: PathDecision["action"]) => boolean,
): Array<string> => decisions.filter((entry) => matches(entry.action)).map((entry) => entry.path);

const writeWorkingFile = Effect.fn("upstream-sync.writeWorkingFile")(function* (
  cwd: string,
  path: string,
  text: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const nodePath = yield* Path.Path;
  const target = nodePath.join(cwd, path);
  yield* fs
    .makeDirectory(nodePath.dirname(target), { recursive: true })
    .pipe(Effect.mapError(asSyncError));
  yield* fs.writeFileString(target, text).pipe(Effect.mapError(asSyncError));
});

// Tracked files the fork owns (absent at the target) that name the renamed module. Upstream's own
// importers keep importing upstream's file.
const rewriteImporters = Effect.fn("upstream-sync.rewriteImporters")(function* (
  cwd: string,
  input: { readonly path: string; readonly targetBlobs: ReadonlyMap<string, string> },
) {
  const fs = yield* FileSystem.FileSystem;
  const nodePath = yield* Path.Path;
  const needle = nodePath.basename(input.path).split(".")[0] ?? input.path;
  const search = yield* runGit(cwd, ["grep", "--cached", "-l", "-z", "-F", "-e", needle, "--"]);
  const importers = parseNullSeparated(search.stdout).filter(
    (candidate) => candidate !== input.path && !input.targetBlobs.has(candidate),
  );
  for (const importerPath of importers) {
    const importerText = yield* fs
      .readFileString(nodePath.join(cwd, importerPath))
      .pipe(Effect.mapError(asSyncError));
    const rewritten = rewriteImporterSpecifiers({
      renamedPath: input.path,
      importerPath,
      importerText,
    });
    if (rewritten === importerText) continue;
    yield* writeWorkingFile(cwd, importerPath, rewritten);
    yield* gitPaths(cwd, ["add"], [importerPath]);
  }
});

// Moves the fork's file aside at `renamedPath` and takes upstream's at the original path.
const renameForkFile = Effect.fn("upstream-sync.renameForkFile")(function* (
  cwd: string,
  input: {
    readonly path: string;
    readonly renamedPath: string;
    readonly targetRef: string;
    readonly targetBlobs: ReadonlyMap<string, string>;
  },
) {
  const listing =
    (yield* git(cwd, ["ls-tree", "-z", "HEAD", "--", input.path])).split("\0")[0] ?? "";
  const [mode, , sha] = listing.slice(0, listing.indexOf("\t")).split(" ");
  yield* git(cwd, ["update-index", "--add", "--cacheinfo", `${mode},${sha},${input.renamedPath}`]);
  yield* gitPaths(cwd, ["checkout", input.targetRef], [input.path]);
  yield* git(cwd, ["checkout-index", "-f", "--", input.renamedPath]);
  yield* rewriteImporters(cwd, { path: input.path, targetBlobs: input.targetBlobs });
});

// `<mode> <sha>` of every path at a ref, the form `stagedStates` gives index entries.
const treeEntries = Effect.fn("upstream-sync.treeEntries")(function* (cwd: string, ref: string) {
  const entries = new Map<string, string>();
  for (const record of parseNullSeparated(yield* git(cwd, ["ls-tree", "-r", "-z", ref]))) {
    const tab = record.indexOf("\t");
    const [mode, , sha] = record.slice(0, tab).split(" ");
    entries.set(record.slice(tab + 1), `${mode} ${sha}`);
  }
  return entries;
});

const mergeBaseOf = Effect.fn("upstream-sync.mergeBaseOf")(function* (
  cwd: string,
  targetRef: string,
) {
  const result = yield* runGit(cwd, ["merge-base", "HEAD", targetRef]);
  return result.exitCode === 0 ? result.stdout.trim() : undefined;
});

interface MergeSides {
  readonly base: ReadonlyMap<string, string>;
  readonly ours: ReadonlyMap<string, string>;
  readonly theirs: ReadonlyMap<string, string>;
}

const mergeSidesOf = Effect.fn("upstream-sync.mergeSidesOf")(function* (
  cwd: string,
  targetRef: string,
) {
  const baseRef = yield* mergeBaseOf(cwd, targetRef);
  const sides: MergeSides = yield* Effect.all(
    {
      base:
        baseRef === undefined
          ? Effect.succeed(new Map<string, string>())
          : treeEntries(cwd, baseRef),
      ours: treeEntries(cwd, "HEAD"),
      theirs: treeEntries(cwd, targetRef),
    },
    { concurrency: "unbounded" },
  );
  return sides;
});

// A stop leaves the path unmerged so the sync service lists it as a conflict and `resolve` reads a
// staged entry as a person's work. A conflict git left stays as it is. A path git merged clean gets
// the base, fork and upstream blobs as stages 1, 2 and 3. Its working tree keeps git's merged text, which
// has no markers, so a person reviews it against upstream's diff before staging.
const leaveStopsUnmerged = Effect.fn("upstream-sync.leaveStopsUnmerged")(function* (
  cwd: string,
  input: { readonly paths: ReadonlyArray<string>; readonly targetRef: string },
) {
  const unmerged = new Set(yield* unmergedPathsOf(cwd));
  const mergedPaths = input.paths.filter((path) => !unmerged.has(path));
  if (mergedPaths.length === 0) return;
  const { base, ours, theirs } = yield* mergeSidesOf(cwd, input.targetRef);
  const indexInfo = mergedPaths.flatMap((path) => [
    `0 ${NULL_SHA}\t${path}\0`,
    ...[base, ours, theirs].flatMap((side, position) => {
      const entry = side.get(path);
      return entry === undefined ? [] : [`${entry} ${position + 1}\t${path}\0`];
    }),
  ]);
  yield* gitBytes(cwd, ["update-index", "-z", "--index-info"], indexInfo.join(""));
});

// Paths git's own merge already left as upstream has them, in the index and the working tree.
const pathsAlreadyUpstream = Effect.fn("upstream-sync.pathsAlreadyUpstream")(function* (
  cwd: string,
  input: { readonly paths: ReadonlyArray<string>; readonly targetRef: string },
) {
  if (input.paths.length === 0) return new Set<string>();
  const [staged, upstream, unstagedChanges] = yield* Effect.all(
    [
      stagedStates(cwd),
      treeEntries(cwd, input.targetRef),
      git(cwd, ["diff", "--name-only", "-z", "--"]),
    ],
    { concurrency: "unbounded" },
  );
  const changed = new Set(parseNullSeparated(unstagedChanges));
  return new Set(
    input.paths.filter((path) => {
      const entry = upstream.get(path);
      return entry !== undefined && staged.get(path) === entry && !changed.has(path);
    }),
  );
});

// Applies each decision to the pending merge.
export const applyResolution = Effect.fn("upstream-sync.applyResolution")(function* (
  cwd: string,
  input: { readonly decisions: ReadonlyArray<PathDecision>; readonly targetRef: string },
) {
  const { decisions, targetRef } = input;
  yield* gitPaths(
    cwd,
    ["checkout", "HEAD"],
    pathsOfAction(decisions, (action) => action._tag === "KeepOurs"),
  );
  const upstreamPaths = pathsOfAction(
    decisions,
    (action) => action._tag === "TakeUpstream" && action.text !== undefined,
  );
  const alreadyUpstream = yield* pathsAlreadyUpstream(cwd, { paths: upstreamPaths, targetRef });
  yield* gitPaths(
    cwd,
    ["checkout", targetRef],
    upstreamPaths.filter((path) => !alreadyUpstream.has(path)),
  );
  const rekeyedPaths = decisions.flatMap((entry) =>
    entry.action._tag === "Replay" && entry.action.rekeyedFrom !== undefined
      ? [entry.action.rekeyedFrom]
      : [],
  );
  yield* gitPaths(
    cwd,
    ["rm", "-f", "-q", "--ignore-unmatch"],
    [
      ...pathsOfAction(
        decisions,
        (action) => action._tag === "TakeUpstream" && action.text === undefined,
      ),
      ...rekeyedPaths,
    ],
  );
  const replays = decisions.flatMap((entry) =>
    entry.action._tag === "Replay" ? [{ path: entry.path, text: entry.action.text }] : [],
  );
  for (const replay of replays) yield* writeWorkingFile(cwd, replay.path, replay.text);
  yield* gitPaths(
    cwd,
    ["add"],
    replays.map((replay) => replay.path),
  );

  const renames = decisions.flatMap((entry) =>
    entry.action._tag === "RenameForkFile"
      ? [{ path: entry.path, renamedPath: entry.action.renamedPath }]
      : [],
  );
  const targetBlobs =
    renames.length === 0 ? new Map<string, string>() : yield* treeBlobs(cwd, targetRef);
  for (const rename of renames) yield* renameForkFile(cwd, { ...rename, targetRef, targetBlobs });
  yield* leaveStopsUnmerged(cwd, {
    paths: pathsOfAction(decisions, (action) => action._tag === "Stop"),
    targetRef,
  });
  const regeneratesLockfile = decisions.some(
    (entry) => entry.class === "generated" && entry.path === LOCKFILE_PATH,
  );
  return regeneratesLockfile ? yield* regenerateLockfile(cwd, { targetRef }) : [];
});

// Conflicts git left on paths no decision accounts for: no rule covers them, so a person must.
export const strayConflictStops = Effect.fn("upstream-sync.strayConflictStops")(function* (
  cwd: string,
  accounted: ReadonlySet<string>,
) {
  return (yield* unmergedPathsOf(cwd))
    .filter((path) => !accounted.has(path))
    .map((path): ResolverStop => ({
      stop: UNREGISTERED_FORK_DELTA_STOP,
      path,
      reason: STRAY_CONFLICT_REASON,
    }));
});

export const lowestStopOf = (entry: PathDecision): number =>
  entry.stops.length === 0
    ? UNREGISTERED_FORK_DELTA_STOP
    : Math.min(...entry.stops.map((stop) => stop.stop));

export const haltedPathsOf = (decisions: ReadonlyArray<PathDecision>): Set<string> =>
  new Set(decisions.filter((entry) => entry.stops.length > 0).map((entry) => entry.path));

export const resolutionStops = Effect.fn("upstream-sync.resolutionStops")(function* (
  cwd: string,
  input: {
    readonly decisions: ReadonlyArray<PathDecision>;
    readonly regenerationStops: ReadonlyArray<RoutedStop>;
  },
) {
  const strays = yield* strayConflictStops(cwd, haltedPathsOf(input.decisions));
  return mergeRoutedStops([
    ...input.decisions.flatMap((entry) => entry.stops),
    ...input.regenerationStops,
    ...strays,
  ]);
});

const stagedStates = Effect.fn("upstream-sync.stagedStates")(function* (cwd: string) {
  const states = new Map<string, string>();
  for (const entry of parseNullSeparated(yield* git(cwd, ["ls-files", "-s", "-z"]))) {
    const tab = entry.indexOf("\t");
    const [mode, sha, stage] = entry.slice(0, tab).split(" ");
    states.set(entry.slice(tab + 1), stage === "0" ? `${mode} ${sha}` : INDEX_UNMERGED);
  }
  return states;
});

// `recordResolution` always records the stops with the conflicts, so conflicts without stops mean
// the run was killed while it changed the index.
const isUnfinished = (facts: Omit<ResolverRecord, "paths">): boolean =>
  facts.conflicts !== undefined && facts.stops === undefined;

// Index states as `resolve` compares them with the record. A stop git merged clean is recorded as
// unmerged before the resolver unmerges it. In a run killed in between, the entry still holds
// git's merged text, which is nobody's edit, so it counts as unmerged too.
export const indexStates = Effect.fn("upstream-sync.indexStates")(function* (cwd: string) {
  const states = yield* stagedStates(cwd);
  const record = yield* readResolverRecordIfPresent(cwd, TAG_PLACEHOLDER);
  if (record === undefined || !isUnfinished(record)) return states;
  for (const [path, recorded] of Object.entries(record.paths)) {
    if (!recorded.halted || recorded.index !== INDEX_UNMERGED) continue;
    const entry = states.get(path);
    const stagedSha = entry === undefined ? INDEX_ABSENT : entry.split(" ")[1];
    if (stagedSha === recorded.worktree) states.set(path, INDEX_UNMERGED);
  }
  return states;
});

export const worktreeHash = Effect.fn("upstream-sync.worktreeHash")(function* (
  cwd: string,
  path: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const nodePath = yield* Path.Path;
  const exists = yield* fs.exists(nodePath.join(cwd, path)).pipe(Effect.mapError(asSyncError));
  if (!exists) return INDEX_ABSENT;
  return (yield* git(cwd, ["hash-object", "--", path])).trim();
});

export const prepareFactsOf = ({ paths: _paths, ...facts }: ResolverRecord) => facts;

// Records the index and working tree of each decided path; `kept` carries over earlier entries.
export const recordResolution = Effect.fn("upstream-sync.recordResolution")(function* (
  cwd: string,
  input: {
    readonly entries: ReadonlyArray<{ readonly path: string; readonly halted: boolean }>;
    readonly kept: ResolverRecord["paths"];
    readonly carried?: Omit<ResolverRecord, "paths">;
  },
) {
  const states = yield* stagedStates(cwd);
  const paths: Record<string, ResolverRecord["paths"][string]> = { ...input.kept };
  for (const { path, halted } of input.entries) {
    const index = states.get(path) ?? INDEX_ABSENT;
    paths[path] = halted
      ? { index, halted, worktree: yield* worktreeHash(cwd, path) }
      : { index, halted };
  }
  const { conflicts, ...carried } = input.carried ?? {};
  const isCompletePair = conflicts !== undefined && carried.stops !== undefined;
  yield* writeResolverRecord(cwd, {
    paths,
    ...carried,
    ...(isCompletePair ? { conflicts } : {}),
  });
});

const blobSha = (text: string): string => {
  const bytes = Buffer.from(text, "utf8");
  return NodeCrypto.createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
};

// The index state `applyResolution` gives a decision's path.
function intendedState(
  entry: PathDecision,
  before: { readonly staged: ReadonlyMap<string, string>; readonly sides: MergeSides },
): string {
  const { path, action } = entry;
  const { base, ours, theirs } = before.sides;
  switch (action._tag) {
    case "KeepOurs":
      return ours.get(path) ?? INDEX_ABSENT;
    case "TakeUpstream":
    case "RenameForkFile":
      return theirs.get(path) ?? INDEX_ABSENT;
    case "Stop":
      return [base, ours, theirs].some((side) => side.has(path)) ? INDEX_UNMERGED : INDEX_ABSENT;
    case "Replay": {
      const merged = before.staged.get(path);
      const current = merged === INDEX_UNMERGED ? ours.get(path) : merged;
      const [mode] = (current ?? theirs.get(path) ?? "").split(" ");
      return `${mode} ${blobSha(action.text)}`;
    }
  }
}

// Written before `applyResolution` changes the index, so the staging of a run killed before
// `recordResolution` never looks like a person's.
export const recordIntendedResolution = Effect.fn("upstream-sync.recordIntendedResolution")(
  function* (
    cwd: string,
    input: {
      readonly decisions: ReadonlyArray<PathDecision>;
      readonly targetRef: string;
      readonly kept: ResolverRecord["paths"];
    },
  ) {
    const before = {
      staged: yield* stagedStates(cwd),
      sides: yield* mergeSidesOf(cwd, input.targetRef),
    };
    const conflicts = parseConflictStages(
      yield* unmergedPathsOf(cwd),
      yield* git(cwd, ["ls-files", "-u", "-s", "-z", "--"]),
    );
    const paths: Record<string, ResolverRecord["paths"][string]> = { ...input.kept };
    for (const entry of input.decisions) {
      const index = intendedState(entry, before);
      paths[entry.path] =
        entry.action._tag === "Stop"
          ? { index, halted: true, worktree: yield* worktreeHash(cwd, entry.path) }
          : { index, halted: false };
    }
    yield* writeResolverRecord(cwd, { paths, conflicts });
  },
);

export const recordedEntries = (decisions: ReadonlyArray<PathDecision>) =>
  decisions.map((entry) => ({ path: entry.path, halted: entry.action._tag === "Stop" }));

export const haltedError = (stops: ReadonlyArray<UpstreamSyncStop>, extra: ReadonlyArray<string>) =>
  new UpstreamSyncError({
    message: [
      `The resolver halted with ${stops.length} stop(s):`,
      renderStops(stops),
      ...extra,
    ].join("\n"),
    stops: [...stops],
  });

export const resolutionEvents = (
  decisions: ReadonlyArray<PathDecision>,
  stops: ReadonlyArray<UpstreamSyncStop>,
): Array<UpstreamSyncEvent> => [...decisions.flatMap(pathEvents), haltOrReadyEvent(stops)];

export function resolverReportOf(
  decisions: ReadonlyArray<PathDecision>,
  stops: ReadonlyArray<UpstreamSyncStop>,
): ResolverReport {
  return {
    paths: decisions.map((entry) => ({
      path: entry.path,
      class: entry.class,
      rule: entry.rule,
      ...(entry.flags.length === 0 ? {} : { flags: entry.flags.map((flag) => flag.flag) }),
    })),
    stops: stops.map((entry) => ({ ...entry })),
  };
}

export const unmergedPathsOf = Effect.fn("upstream-sync.unmergedPathsOf")(function* (cwd: string) {
  return parseNullSeparated(
    yield* git(cwd, ["diff", "--name-only", "--diff-filter=U", "-z", "--"]),
  );
});
