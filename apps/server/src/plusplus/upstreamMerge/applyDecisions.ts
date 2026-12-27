// oxlint-disable effecttsgo/node-builtin-import -- Git object ids are SHA-1 over the exact bytes.
import * as NodeCrypto from "node:crypto";

import {
  ACTIVITY_LIMIT,
  type Activity,
  type Item,
  MergeFailure,
  type Run,
  type Sha,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Struct from "effect/Struct";

import { INDEX_ABSENT, LOCKFILE_PATH } from "../../../../../scripts/upstreamSync/core.ts";
import { ResolverRecord } from "../../../../../scripts/upstreamSync/records.ts";
import { GitVcsDriver } from "../facade.server.ts";
import { readBlobs, readOldNames } from "./itemContent.ts";
import { hasConflictMarkers } from "./mergeResult.ts";
import { RunStore, runTrackedScript, ScriptFailed } from "./modules.ts";

const INDEX_UNMERGED = "unmerged";
// Journal value of a path whose written state no longer counts.
const JOURNAL_DROPPED = "";
const NULL_SHA = "0".repeat(40);
const DEFAULT_MODE = "100644";
const GIT_OUTPUT_LIMIT = 64 * 1024 * 1024;
const GIT_BUSY_MESSAGE = "Git is busy in the merge folder. Try again in a moment.";
const ResolverRecordJson = Schema.fromJsonString(ResolverRecord);
const AppliedJournalJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const decodeResolverRecord = Schema.decodeEffect(ResolverRecordJson);
const decodeAppliedJournal = Schema.decodeEffect(AppliedJournalJson);
const encodeAppliedJournal = Schema.encodeEffect(AppliedJournalJson);

const failure = (code: MergeFailure["code"], message: string) =>
  new MergeFailure({ code, message });
const operationFailed = (message: string) => failure("operation_failed", message);

export interface FolderResult {
  readonly path: string;
  readonly result: Sha | null;
  readonly side?: "ours" | "upstream";
}

interface IndexEntry {
  readonly path: string;
  readonly mode: string;
  readonly sha: string;
  readonly stage: number;
}

interface PreparedState {
  readonly gitDir: string;
  readonly paths: ResolverRecord["paths"];
  readonly applied: Readonly<Record<string, string>>;
}

const gitResult = Effect.fn("ApplyDecisions.git")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
  options: { readonly stdin?: string | Uint8Array } = {},
) {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  return yield* driver
    .execute({
      operation: "ApplyDecisions.git",
      cwd,
      args,
      ...options,
      // The caller reads the exit code: a driver failure would hide a held index.lock.
      allowNonZeroExit: true,
      maxOutputBytes: GIT_OUTPUT_LIMIT,
    })
    .pipe(Effect.mapError(() => operationFailed("Git could not read or update the merge folder.")));
});

const git = Effect.fn("ApplyDecisions.gitText")(
  function* (cwd: string, args: ReadonlyArray<string>, stdin?: string | Uint8Array) {
    const result = yield* gitResult(cwd, args, stdin === undefined ? {} : { stdin });
    if (result.exitCode === 0) return result.stdout;
    const busy = result.stderr.includes("index.lock");
    return yield* operationFailed(
      busy ? GIT_BUSY_MESSAGE : "Git could not read or update the merge folder.",
    );
  },
  Effect.retry({
    times: 7,
    schedule: Schedule.spaced("250 millis"),
    while: (error) => error.message === GIT_BUSY_MESSAGE,
  }),
);

const sideOf = (item: Item) => {
  if (item.decision?.choice === "ours") return "ours";
  if (item.decision?.choice === "upstream") return "upstream";
  return undefined;
};

/** What the folder has to hold for an item: its decided result, or the one given. */
export const folderResult = (item: Item, result?: Sha | null): FolderResult => {
  const side = sideOf(item);
  return {
    path: item.path,
    result: result === undefined ? (item.decision?.result ?? null) : result,
    ...(side === undefined ? {} : { side }),
  };
};

export const stagePaths = Effect.fn("ApplyDecisions.stagePaths")(function* (
  run: Run,
  paths: ReadonlyArray<string>,
) {
  // `git add -A` without a path would stage the whole folder.
  if (paths.length === 0) return;
  yield* git(run.worktreePath, ["--literal-pathspecs", "add", "-A", "--", ...paths]);
});

// Journal key of a restored file's hash. A git path never starts with a slash.
const baselineKey = (path: string) => `/${path}`;

/** The hash of a file as prepare, or the last restore, left it. */
const preparedFile = (prepared: PreparedState, path: string) =>
  prepared.applied[baselineKey(path)] ?? prepared.paths[path]?.worktree;

const readPrepared = Effect.fn("ApplyDecisions.readPrepared")(function* (run: Run) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const gitDir = (yield* git(run.worktreePath, ["rev-parse", "--absolute-git-dir"])).trim();
  const recordPath = path.join(gitDir, "upstream-sync.resolver.json");
  const text = yield* fs
    .readFileString(recordPath)
    .pipe(
      Effect.catch((cause) =>
        cause.reason._tag === "NotFound"
          ? Effect.succeed(null)
          : Effect.fail(operationFailed("The saved merge state could not be read.")),
      ),
    );
  const journalText = yield* fs
    .readFileString(path.join(gitDir, "upstream-merge-applied.json"))
    .pipe(
      Effect.catch((cause) =>
        cause.reason._tag === "NotFound"
          ? Effect.succeed(null)
          : Effect.fail(operationFailed("The saved merge state could not be read.")),
      ),
    );
  const applied =
    journalText === null
      ? {}
      : yield* decodeAppliedJournal(journalText).pipe(
          Effect.mapError(() => operationFailed("The saved merge state is invalid.")),
        );
  if (text === null) return { gitDir, paths: {}, applied } satisfies PreparedState;
  const record = yield* decodeResolverRecord(text).pipe(
    Effect.mapError(() => operationFailed("The saved merge state is invalid.")),
  );
  return { gitDir, paths: record.paths, applied } satisfies PreparedState;
});

const parseIndex = (output: string): ReadonlyMap<string, ReadonlyArray<IndexEntry>> => {
  const entries = new Map<string, IndexEntry[]>();
  for (const record of output.split("\0")) {
    if (record === "") continue;
    const tab = record.indexOf("\t");
    const [mode, sha, stage] = record.slice(0, tab).split(" ");
    if (mode === undefined || sha === undefined || stage === undefined || tab < 0) continue;
    const path = record.slice(tab + 1);
    const list = entries.get(path) ?? [];
    list.push({ path, mode, sha, stage: Number(stage) });
    entries.set(path, list);
  }
  return entries;
};

const readIndex = Effect.fn("ApplyDecisions.readIndex")(function* (run: Run) {
  return parseIndex(yield* git(run.worktreePath, ["ls-files", "-s", "-z"]));
});

const indexState = (entries: ReadonlyArray<IndexEntry> | undefined): string => {
  if (entries === undefined || entries.length === 0) return INDEX_ABSENT;
  if (entries.some((entry) => entry.stage !== 0)) return INDEX_UNMERGED;
  return `${entries[0]!.mode} ${entries[0]!.sha}`;
};

const stagesMatchInputs = (
  entries: ReadonlyArray<IndexEntry> | undefined,
  item: Item | undefined,
) => {
  if (item === undefined || entries === undefined || entries.length === 0) return false;
  const expected = [item.inputs.base, item.inputs.ours, item.inputs.theirs];
  return entries.every(
    (entry) => entry.stage >= 1 && entry.stage <= 3 && entry.sha === expected[entry.stage - 1],
  );
};

const isPrepared = (
  path: string,
  entries: ReadonlyArray<IndexEntry> | undefined,
  item: Item | undefined,
  prepared: PreparedState,
) => {
  const expected = prepared.paths[path]?.index;
  if (indexState(entries) === INDEX_UNMERGED) return stagesMatchInputs(entries, item);
  return expected !== undefined && expected !== INDEX_UNMERGED && indexState(entries) === expected;
};

const blobSha = (bytes: Uint8Array): Sha =>
  NodeCrypto.createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");

const isResult = (entries: ReadonlyArray<IndexEntry> | undefined, result: Sha | null) =>
  result === null
    ? indexState(entries) === INDEX_ABSENT
    : entries?.length === 1 && entries[0]!.stage === 0 && entries[0]!.sha === result;

const loadResult = Effect.fn("ApplyDecisions.loadResult")(function* (
  run: Run,
  entry: FolderResult,
) {
  if (entry.result === null) return { ...entry, bytes: null, gitSha: null };
  const store = yield* RunStore;
  const bytes = yield* store.getBlob(run.runId, entry.result);
  return { ...entry, bytes, gitSha: blobSha(bytes) };
});

type LoadedResult = Effect.Success<ReturnType<typeof loadResult>>;

const checkIndex = (
  run: Run,
  results: ReadonlyArray<LoadedResult>,
  index: ReadonlyMap<string, ReadonlyArray<IndexEntry>>,
  prepared: PreparedState,
) => {
  const items = new Map(run.items.map((item) => [item.path, item]));
  for (const result of results) {
    const entries = index.get(result.path);
    if (isResult(entries, result.gitSha)) continue;
    if (indexState(entries) === prepared.applied[result.path]) continue;
    if (isPrepared(result.path, entries, items.get(result.path), prepared)) continue;
    return operationFailed(
      `${result.path} was changed in the merge folder by something else. Wait until AI is finished, then decide it again.`,
    );
  }
  return null;
};

const recordedMode = (result: LoadedResult, prepared: PreparedState) => {
  const state = prepared.paths[result.path]?.index;
  if (state === undefined || state === INDEX_UNMERGED || state === INDEX_ABSENT) return undefined;
  return state.split(" ", 1)[0];
};

const resultMode = (
  result: LoadedResult,
  entries: ReadonlyArray<IndexEntry> | undefined,
  prepared: PreparedState,
  oldNames: ReadonlyMap<string, string>,
  modes: ReadonlyMap<string, string>,
) => {
  if (result.gitSha === null) return DEFAULT_MODE;
  const stage = result.side === "upstream" ? 3 : 2;
  const staged = entries?.find((entry) => entry.stage === stage)?.mode;
  if (staged !== undefined) return staged;
  if (result.side === undefined) {
    const otherSide = entries?.find((entry) => entry.stage === 3)?.mode;
    if (otherSide !== undefined) return otherSide;
  }
  if (result.side !== undefined) {
    const source =
      result.side === "ours" ? (oldNames.get(result.path) ?? result.path) : result.path;
    const mode = modes.get(`${stage}:${source}`);
    if (mode !== undefined) return mode;
  }
  const current = entries?.find((entry) => entry.stage === 0)?.mode;
  return recordedMode(result, prepared) ?? current ?? DEFAULT_MODE;
};

const encodeNullSeparated = (values: ReadonlyArray<string>) =>
  new TextEncoder().encode(values.map((value) => `${value}\0`).join(""));

const removeTempFiles = Effect.fn("ApplyDecisions.removeTempFiles")(
  function* (files: ReadonlyArray<string>) {
    const fs = yield* FileSystem.FileSystem;
    yield* Effect.forEach(files, (file) => fs.remove(file, { force: true }), { discard: true });
  },
  (effect) => Effect.ignore(effect),
);

const writeBlobs = Effect.fn("ApplyDecisions.writeBlobs")(function* (
  run: Run,
  gitDir: string,
  results: ReadonlyArray<LoadedResult>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const present = results.filter(
    (result): result is LoadedResult & { readonly bytes: Uint8Array; readonly gitSha: Sha } =>
      result.bytes !== null && result.gitSha !== null,
  );
  const files = present.map((result) => ({
    result,
    file: path.join(gitDir, `upstream-merge-${run.runId}-${result.gitSha}.tmp`),
  }));
  const work = Effect.gen(function* () {
    yield* Effect.forEach(
      files,
      ({ file, result }) =>
        fs
          .writeFile(file, result.bytes)
          .pipe(
            Effect.mapError(() =>
              operationFailed(`The result for ${result.path} could not be written.`),
            ),
          ),
      { discard: true },
    );
    if (files.length === 0) return;
    const input = files.map(({ file }) => file).join("\n") + "\n";
    const output = yield* git(
      run.worktreePath,
      ["hash-object", "-w", "--no-filters", "--stdin-paths"],
      input,
    );
    const written = output.trim().split(/\r?\n/);
    if (written.every((sha, index) => sha === files[index]!.result.gitSha)) return;
    return yield* operationFailed("Git wrote a different result blob than expected.");
  });
  return yield* work.pipe(Effect.ensuring(removeTempFiles(files.map(({ file }) => file))));
});

const writeApplied = Effect.fn("ApplyDecisions.writeApplied")(function* (
  run: Run,
  prepared: PreparedState,
  states: Readonly<Record<string, string>>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const target = path.join(prepared.gitDir, "upstream-merge-applied.json");
  const temporary = `${target}.${run.runId}.tmp`;
  const work = Effect.gen(function* () {
    const journal = yield* encodeAppliedJournal({ ...prepared.applied, ...states });
    yield* fs.writeFileString(temporary, journal);
    yield* fs.rename(temporary, target);
  }).pipe(Effect.mapError(() => operationFailed("The applied merge state could not be saved.")));
  yield* work.pipe(Effect.ensuring(removeTempFiles([temporary])));
});

const updateIndex = Effect.fn("ApplyDecisions.updateIndex")(function* (
  run: Run,
  results: ReadonlyArray<LoadedResult>,
  index: ReadonlyMap<string, ReadonlyArray<IndexEntry>>,
  prepared: PreparedState,
) {
  if (results.length === 0) return;
  const oldNames = yield* readOldNames(run);
  const items = results.flatMap((result) => {
    const item = run.items.find((candidate) => candidate.path === result.path);
    return item === undefined ? [] : [item];
  });
  const modes = yield* inputModes(run, items, oldNames);
  const plans = results.map((result) => {
    const state =
      result.gitSha === null
        ? INDEX_ABSENT
        : `${resultMode(result, index.get(result.path), prepared, oldNames, modes)} ${result.gitSha}`;
    const line =
      result.gitSha === null ? `0 ${NULL_SHA}\t${result.path}\0` : `${state}\t${result.path}\0`;
    return { path: result.path, state, line };
  });
  yield* writeApplied(
    run,
    prepared,
    Object.fromEntries(plans.map((plan) => [plan.path, plan.state])),
  );
  yield* git(
    run.worktreePath,
    ["update-index", "-z", "--index-info"],
    new TextEncoder().encode(plans.map((plan) => plan.line).join("")),
  );
});

const updateWorktree = Effect.fn("ApplyDecisions.updateWorktree")(function* (
  run: Run,
  results: ReadonlyArray<LoadedResult>,
) {
  const present = results.filter((result) => result.gitSha !== null).map((result) => result.path);
  if (present.length > 0) {
    yield* git(
      run.worktreePath,
      ["checkout-index", "-f", "-z", "--stdin"],
      encodeNullSeparated(present),
    );
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const gone = results.filter((result) => result.gitSha === null);
  yield* Effect.forEach(gone, (result) =>
    fs.remove(path.join(run.worktreePath, result.path), { force: true }),
  ).pipe(
    Effect.mapError(() => operationFailed("A removed result could not be deleted.")),
    Effect.asVoid,
  );
});

export const applyResults = Effect.fn("ApplyDecisions.applyResults")(function* (
  run: Run,
  results: ReadonlyArray<FolderResult>,
) {
  if (results.length === 0) return;
  const loaded = yield* Effect.forEach(results, (entry) => loadResult(run, entry));
  const prepared = yield* readPrepared(run);
  const index = yield* readIndex(run);
  const drift = checkIndex(run, loaded, index, prepared);
  if (drift !== null) return yield* drift;
  yield* writeBlobs(run, prepared.gitDir, loaded);
  yield* updateIndex(run, loaded, index, prepared);
  yield* updateWorktree(run, loaded);
});

const inputStage = (
  item: Item,
  stage: number,
  modes: ReadonlyMap<string, string>,
  oldName: string,
) => {
  const sha = [item.inputs.base, item.inputs.ours, item.inputs.theirs][stage - 1];
  if (sha === null || sha === undefined) return [];
  const source = stage === 3 ? item.path : oldName;
  const mode = modes.get(`${stage}:${source}`);
  if (mode === undefined) return [];
  return [`${mode} ${sha} ${stage}\t${item.path}\0`];
};

const modesAt = Effect.fn("ApplyDecisions.modesAt")(function* (
  run: Run,
  ref: string,
  paths: ReadonlyArray<string>,
) {
  if (paths.length === 0) return new Map<string, string>();
  const listing = yield* git(run.worktreePath, ["ls-tree", "-z", ref, "--", ...new Set(paths)]);
  const modes = new Map<string, string>();
  for (const record of listing.split("\0")) {
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    modes.set(record.slice(tab + 1), record.slice(0, record.indexOf(" ")));
  }
  return modes;
});

const inputModes = Effect.fn("ApplyDecisions.inputModes")(function* (
  run: Run,
  items: ReadonlyArray<Item>,
  oldNames: ReadonlyMap<string, string>,
) {
  const sources = items.map((item) => ({
    item,
    oldName: oldNames.get(item.path) ?? item.path,
  }));
  const refs = [run.pins.mergeBaseSha, run.pins.baseSha, run.pins.upstreamSha];
  const byRef = yield* Effect.forEach(refs, (ref, index) =>
    modesAt(
      run,
      ref,
      sources.map(({ item, oldName }) => (index === 2 ? item.path : oldName)),
    ),
  );
  const modes = new Map<string, string>();
  for (const { item, oldName } of sources) {
    for (const index of [0, 1, 2]) {
      const source = index === 2 ? item.path : oldName;
      const mode = byRef[index]!.get(source);
      const expected = [item.inputs.base, item.inputs.ours, item.inputs.theirs][index];
      if (expected !== null && expected !== undefined && mode === undefined) {
        return yield* operationFailed(`The saved inputs for ${item.path} are no longer available.`);
      }
      if (mode !== undefined) modes.set(`${index + 1}:${source}`, mode);
    }
  }
  return modes;
});

const hashWorktree = Effect.fn("ApplyDecisions.hashWorktree")(function* (
  run: Run,
  paths: ReadonlyArray<string>,
  filters: ReadonlyArray<string> = [],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const present = yield* Effect.forEach(paths, (name) =>
    fs.exists(path.join(run.worktreePath, name)).pipe(
      Effect.map((exists) => (exists ? name : null)),
      Effect.mapError(() => operationFailed(`The file ${name} could not be inspected.`)),
    ),
  );
  const names = present.filter((name) => name !== null);
  const hashes = new Map(paths.map((name) => [name, INDEX_ABSENT]));
  if (names.length === 0) return hashes;
  const output = yield* git(
    run.worktreePath,
    ["hash-object", "-w", ...filters, "--stdin-paths"],
    `${names.join("\n")}\n`,
  );
  const shas = output.trim().split(/\r?\n/);
  if (shas.length !== names.length) {
    return yield* operationFailed("Git could not read every merge file.");
  }
  for (const [index, name] of names.entries()) hashes.set(name, shas[index]!);
  return hashes;
});

const indexSignature = (entries: ReadonlyArray<IndexEntry> | undefined) =>
  (entries ?? []).map((entry) => `${entry.mode} ${entry.sha} ${entry.stage}`).join("\0");

const bySides = (items: ReadonlyArray<Item>) => ({
  both: items.filter((item) => item.inputs.ours !== null && item.inputs.theirs !== null),
  ours: items.filter((item) => item.inputs.ours !== null && item.inputs.theirs === null),
  theirs: items.filter((item) => item.inputs.ours === null && item.inputs.theirs !== null),
});

const checkoutSide = Effect.fn("ApplyDecisions.checkoutSide")(function* (
  run: Run,
  side: "-m" | "--ours" | "--theirs",
  items: ReadonlyArray<Item>,
) {
  if (items.length === 0) return;
  const paths = items.map((item) => item.path);
  yield* git(run.worktreePath, ["--literal-pathspecs", "checkout", side, "--", ...paths]);
});

export const restorePrepared = Effect.fn("ApplyDecisions.restorePrepared")(function* (
  run: Run,
  paths: ReadonlyArray<string>,
) {
  if (paths.length === 0) return new Set<string>();
  const byPath = new Map(run.items.map((item) => [item.path, item]));
  const items = paths.flatMap((path) => {
    const item = byPath.get(path);
    return item === undefined ? [] : [item];
  });
  if (items.length !== paths.length) {
    return yield* failure("invalid_state", "This merge has no such item.");
  }
  const prepared = yield* readPrepared(run);
  const beforeIndex = yield* readIndex(run);
  const beforeWorktree = yield* hashWorktree(run, paths);
  const oldNames = yield* readOldNames(run);
  const modes = yield* inputModes(run, items, oldNames);
  const lines = items.flatMap((item) => {
    const oldName = oldNames.get(item.path) ?? item.path;
    return [
      `0 ${NULL_SHA}\t${item.path}\0`,
      ...[1, 2, 3].flatMap((stage) => inputStage(item, stage, modes, oldName)),
    ];
  });
  yield* git(
    run.worktreePath,
    ["update-index", "-z", "--index-info"],
    new TextEncoder().encode(lines.join("")),
  );
  const { both, ours, theirs } = bySides(items);
  yield* checkoutSide(run, "-m", both);
  yield* checkoutSide(run, "--ours", ours);
  yield* checkoutSide(run, "--theirs", theirs);
  const afterIndex = yield* readIndex(run);
  const afterWorktree = yield* hashWorktree(run, paths);
  const journal = paths.flatMap((path) => [
    [path, JOURNAL_DROPPED] as const,
    [baselineKey(path), afterWorktree.get(path) ?? INDEX_ABSENT] as const,
  ]);
  yield* writeApplied(run, prepared, Object.fromEntries(journal));
  const changed = paths.filter(
    (path) =>
      indexSignature(beforeIndex.get(path)) !== indexSignature(afterIndex.get(path)) ||
      beforeWorktree.get(path) !== afterWorktree.get(path),
  );
  return new Set(changed);
});

/** A lock that was cut off after the index update leaves the choice the user may take back. */
export const restoreLeftovers = Effect.fn("ApplyDecisions.restoreLeftovers")(function* (run: Run) {
  const prepared = yield* readPrepared(run);
  const index = yield* readIndex(run);
  const written = run.items.flatMap((item) => {
    const journal = prepared.applied[item.path];
    return item.decision === undefined && journal ? [{ item, journal }] : [];
  });
  const paths = written.map(({ item }) => item.path);
  const filtered = yield* hashWorktree(run, paths);
  const raw = yield* hashWorktree(run, paths, ["--no-filters"]);
  // A file that holds anything else was worked on: it stays, with its index entry.
  const leftovers = written.filter(({ item, journal }) => {
    const entries = index.get(item.path);
    const sha = journal.split(" ").at(-1);
    const holdsWritten = filtered.get(item.path) === sha || raw.get(item.path) === sha;
    // A lock cut off before its checkout left the file as it was.
    if (indexState(entries) === journal) {
      return holdsWritten || filtered.get(item.path) === preparedFile(prepared, item.path);
    }
    // A restore cut off before its checkout left the written file.
    return holdsWritten && isPrepared(item.path, entries, item, prepared);
  });
  return yield* restorePrepared(
    run,
    leftovers.map(({ item }) => item.path),
  );
});

export interface FolderState {
  readonly path: string;
  readonly index: "prepared" | "result" | "other";
  readonly worktreeChanged: boolean;
  readonly bytes: Uint8Array | null;
  readonly hasMarkers: boolean;
}

const resultSha = Effect.fn("ApplyDecisions.resultSha")(function* (
  run: Run,
  item: Item,
): Effect.fn.Return<readonly [string, Sha | null | undefined], never, RunStore> {
  const result = item.decision?.result;
  if (result === undefined || result === null) return [item.path, result];
  const store = yield* RunStore;
  return [item.path, blobSha(yield* store.getBlob(run.runId, result))];
});

export const readFolder = Effect.fn("ApplyDecisions.readFolder")(function* (
  run: Run,
  items: ReadonlyArray<Item>,
) {
  const prepared = yield* readPrepared(run);
  const index = yield* readIndex(run);
  const expectedResults = new Map(yield* Effect.forEach(items, (item) => resultSha(run, item)));
  const worktree = yield* hashWorktree(
    run,
    items.map((item) => item.path),
  );
  const changedOutput = yield* git(run.worktreePath, ["diff", "--name-only", "-z", "--"]);
  const changed = new Set(changedOutput.split("\0").filter((path) => path !== ""));
  // Under `text=auto` hash-object converts CRLF that git add keeps: an unchanged file is its index blob.
  const contentSha = (path: string) => {
    const onDisk = worktree.get(path) ?? INDEX_ABSENT;
    const entry = index.get(path)?.[0];
    if (onDisk === INDEX_ABSENT || entry?.stage !== 0 || changed.has(path)) return onDisk;
    return entry.sha;
  };
  const shas = new Set(items.map((item) => contentSha(item.path)));
  shas.delete(INDEX_ABSENT);
  const blobs = yield* readBlobs(run, [...shas]);
  const states = new Map<string, FolderState>();
  for (const item of items) {
    const entries = index.get(item.path);
    const expected = expectedResults.get(item.path);
    const indexKind =
      expected !== undefined && isResult(entries, expected)
        ? "result"
        : isPrepared(item.path, entries, item, prepared)
          ? "prepared"
          : "other";
    const baseline = preparedFile(prepared, item.path);
    const onDisk = worktree.get(item.path) ?? INDEX_ABSENT;
    const worktreeChanged =
      indexKind === "prepared" && baseline !== undefined
        ? onDisk !== baseline
        : indexKind === "result" && expected === null
          ? onDisk !== INDEX_ABSENT
          : changed.has(item.path);
    const bytes = blobs.get(contentSha(item.path)) ?? null;
    states.set(item.path, {
      path: item.path,
      index: indexKind,
      worktreeChanged,
      bytes,
      hasMarkers: bytes !== null && hasConflictMarkers(bytes),
    });
  }
  return states;
});

export const rebuildLockfile = Effect.fn("ApplyDecisions.rebuildLockfile")(function* (run: Run) {
  const store = yield* RunStore;
  yield* runTrackedScript<never, never>({
    runId: run.runId,
    label: "rebuild",
    command: "rebuild",
    args: ["--cwd", run.worktreePath, "--target-ref", run.pins.upstreamSha],
    onEvent: () => Effect.void,
  }).pipe(
    Effect.mapError((error: ScriptFailed) =>
      operationFailed(error.lines.join("\n") || "The lockfile could not be rebuilt."),
    ),
  );
  const entries = (yield* readIndex(run)).get(LOCKFILE_PATH);
  const sha = entries?.length === 1 && entries[0]!.stage === 0 ? entries[0]!.sha : null;
  if (sha === null) {
    return yield* operationFailed("The rebuild did not stage exactly one lockfile.");
  }
  const bytes = (yield* readBlobs(run, [sha])).get(sha);
  if (bytes === undefined) {
    return yield* operationFailed("The rebuilt lockfile could not be read.");
  }
  return yield* store.putBlob(run.runId, bytes);
});

export const isManifest = (path: string): boolean =>
  path === "package.json" ||
  path.endsWith("/package.json") ||
  path === "pnpm-workspace.yaml" ||
  path === ".npmrc" ||
  path === ".pnpmfile.cjs" ||
  path.startsWith("patches/");

const lockableChange = (item: Item) =>
  item.decision === undefined &&
  item.changes.some((change) => change.choice !== undefined && !change.locked);

const saveLocks = Effect.fn("ApplyDecisions.saveLocks")(function* (
  run: Run,
  input: {
    readonly targets: ReadonlySet<string>;
    readonly lockChanges: boolean;
    readonly regenerated?: { readonly path: string; readonly result: Sha };
  },
) {
  const store = yield* RunStore;
  return yield* store.change(run.runId, {}, (current) => ({
    ...current,
    items: current.items.map((item) => {
      const lockItem = input.targets.has(item.path) && !item.locked;
      const lockChangesHere = input.lockChanges && lockableChange(item);
      const regenerated = input.regenerated?.path === item.path ? input.regenerated : undefined;
      if (!lockItem && !lockChangesHere && regenerated === undefined) return item;
      return {
        ...item,
        ...(regenerated !== undefined && item.decision !== undefined
          ? { decision: { ...item.decision, result: regenerated.result } }
          : {}),
        ...(lockItem ? { locked: true as const } : {}),
        changes: lockChangesHere
          ? item.changes.map((change) =>
              change.choice !== undefined ? { ...change, locked: true as const } : change,
            )
          : item.changes,
        revision: item.revision + 1,
      };
    }),
  }));
});

const applyBatch = Effect.fn("ApplyDecisions.applyBatch")(function* (
  run: Run,
  batch: ReadonlyArray<Item>,
  lockChanges: boolean,
) {
  const shouldSaveChanges = lockChanges && run.items.some(lockableChange);
  if (batch.length === 0 && !shouldSaveChanges) return run;
  yield* applyResults(
    run,
    batch.map((item) => folderResult(item)),
  );
  return yield* saveLocks(run, {
    targets: new Set(batch.map((item) => item.path)),
    lockChanges,
  });
});

const lockRebuilt = Effect.fn("ApplyDecisions.lockRebuilt")(function* (
  run: Run,
  item: Item,
  lockChanges: boolean,
) {
  const result = yield* rebuildLockfile(run);
  yield* applyResults(run, [{ path: item.path, result }]);
  return yield* saveLocks(run, {
    targets: new Set([item.path]),
    lockChanges,
    regenerated: { path: item.path, result },
  });
});

const refreshableLockfile = (run: Run) =>
  run.items.find(
    (item) =>
      item.path === LOCKFILE_PATH &&
      item.decision?.choice === "rebuild" &&
      (item.locked === true || item.decision.by === "ai"),
  );

const waitsForManifest = (run: Run) =>
  run.items.some(
    (item) =>
      isManifest(item.path) &&
      (item.decision === undefined || (item.decision.by === "you" && item.locked !== true)),
  );

// A lockfile that is not regenerated keeps the user's choice unlocked, and loses AI's decision.
export const withoutRebuild = (item: Item): Item => {
  const revision = item.revision + 1;
  if (item.decision?.by !== "ai") return { ...Struct.omit(item, ["locked"]), revision };
  const undecided = Struct.omit(item, ["decision", "locked"]);
  if (undecided.assigned !== "ai") return { ...undecided, revision };
  return { ...Struct.omit(undecided, ["assigned"]), revision };
};

/** A failed regeneration must not leave the lockfile resolved, in the run or in the index. */
export const dropRebuild = Effect.fn("ApplyDecisions.dropRebuild")(function* (
  run: Run,
  path: string,
  activity: ReadonlyArray<Activity>,
) {
  yield* restorePrepared(run, [path]);
  const store = yield* RunStore;
  return yield* store.change(run.runId, {}, (current) => ({
    ...current,
    items: current.items.map((item) => (item.path === path ? withoutRebuild(item) : item)),
    activity: [...current.activity, ...activity].slice(-ACTIVITY_LIMIT),
  }));
});

/** The caller knows that a manifest changed since the lockfile was made. */
export const refreshLockfile = Effect.fn("ApplyDecisions.refreshLockfile")(function* (run: Run) {
  const lockfile = refreshableLockfile(run);
  if (lockfile === undefined || waitsForManifest(run)) return run;
  const rebuilt = yield* Effect.gen(function* () {
    const result = yield* rebuildLockfile(run);
    yield* applyResults(run, [{ path: lockfile.path, result }]);
    return result;
  }).pipe(
    Effect.map((result) => ({ result, failure: null })),
    Effect.catchTags({
      MergeFailure: (failure) => Effect.succeed({ result: null, failure }),
    }),
  );
  if (rebuilt.failure === null && rebuilt.result !== null) {
    return yield* saveLocks(run, {
      targets: new Set(),
      lockChanges: false,
      regenerated: { path: lockfile.path, result: rebuilt.result },
    });
  }
  yield* dropRebuild(run, lockfile.path, []);
  return yield* rebuilt.failure ?? operationFailed("The lockfile could not be rebuilt.");
});

export const lockItems = Effect.fn("ApplyDecisions.lockItems")(function* (
  run: Run,
  paths: ReadonlyArray<string> | "all",
) {
  if (paths !== "all") {
    for (const path of paths) {
      const item = run.items.find((candidate) => candidate.path === path);
      if (item?.locked) continue;
      if (item?.decision?.by !== "you") {
        return yield* failure("invalid_state", `${path} has no user decision to lock.`);
      }
    }
  }
  const selected = run.items.filter((item) => {
    if (item.locked || item.decision?.by !== "you") return false;
    return paths === "all" || paths.includes(item.path);
  });
  if (selected.some((item) => item.decision?.choice === "rebuild" && item.path !== LOCKFILE_PATH)) {
    return yield* failure("invalid_state", "Only the lockfile can be rebuilt.");
  }
  if (paths === "all") yield* restoreLeftovers(run);
  const ordinary = selected.filter((item) => item.decision?.choice !== "rebuild");
  const first = ordinary.filter((item) => item.kind !== "generated" || isManifest(item.path));
  const generated = ordinary.filter((item) => item.kind === "generated" && !isManifest(item.path));
  let current = yield* applyBatch(run, first, paths === "all");
  current = yield* applyBatch(current, generated, paths === "all");
  const rebuild = selected.find((item) => item.decision?.choice === "rebuild");
  const heldManifest = [...first, ...generated].some((item) => isManifest(item.path));
  if (rebuild === undefined || rebuild.locked) {
    return heldManifest ? yield* refreshLockfile(current) : current;
  }
  if (waitsForManifest(current)) return current;
  return yield* lockRebuilt(current, rebuild, paths === "all");
});
