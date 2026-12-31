// oxlint-disable effecttsgo/node-builtin-import -- Git object ids are SHA-1 over the exact bytes.
import * as NodeCrypto from "node:crypto";

import {
  ACTIVITY_LIMIT,
  type Activity,
  type FixedFile,
  type Item,
  MergeFailure,
  type Run,
  type Sha,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import { activityText, isImportantActivity } from "@t3tools/plusplus/upstreamMergeActivity";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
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

// Lowest first; `null` is history. A `step` line may be of an earlier step: the run is not at hand.
const DROP_ORDER = [null, "step", "always"] as const;
const INDEX_UNMERGED = "unmerged";
// Journal value of a path whose written state no longer counts.
const JOURNAL_DROPPED = "";
const NULL_SHA = "0".repeat(40);
const DEFAULT_MODE = "100644";
const GIT_OUTPUT_LIMIT = 64 * 1024 * 1024;
const GIT_BUSY_MESSAGE = "Git is busy in the merge folder. Try again in a moment.";
const NAMED_EDITS_PER_LINE = 10;
const ResolverRecordJson = Schema.fromJsonString(ResolverRecord);
const AppliedJournalJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const decodeResolverRecord = Schema.decodeEffect(ResolverRecordJson);
const decodeAppliedJournal = Schema.decodeEffect(AppliedJournalJson);
const encodeAppliedJournal = Schema.encodeEffect(AppliedJournalJson);

const failure = (code: MergeFailure["code"], message: string) =>
  new MergeFailure({ code, message });
const operationFailed = (message: string) => failure("operation_failed", message);
const gitFailed = (reason: string) =>
  operationFailed(`Git could not read or update the merge folder. ${reason}`.trim());

const errorLine = (stderr: string) =>
  stderr.split(/\r?\n/u).find((line) => /^(?:error|fatal):/u.test(line)) ?? stderr.trim();

/** Cuts the activity to its limit: the least important lines first, and of those the oldest. */
export const trimActivity = (entries: ReadonlyArray<Activity>): ReadonlyArray<Activity> => {
  const surplus = entries.length - ACTIVITY_LIMIT;
  if (surplus <= 0) return entries;
  const ranked = DROP_ORDER.flatMap((scope) =>
    entries.filter(({ text }) => isImportantActivity(text) === scope),
  );
  const dropped = new Set(ranked.slice(0, surplus));
  return entries.filter((entry) => !dropped.has(entry));
};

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

type Index = ReadonlyMap<string, ReadonlyArray<IndexEntry>>;

/** The merge folder's index next to what this app knows about it. */
interface FolderView {
  readonly index: Index;
  readonly prepared: PreparedState;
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
    .pipe(Effect.mapError(({ detail }) => gitFailed(detail)));
});

const git = Effect.fn("ApplyDecisions.gitText")(
  function* (cwd: string, args: ReadonlyArray<string>, stdin?: string | Uint8Array) {
    const result = yield* gitResult(cwd, args, stdin === undefined ? {} : { stdin });
    if (result.exitCode === 0) return result.stdout;
    if (result.stderr.includes("index.lock")) return yield* operationFailed(GIT_BUSY_MESSAGE);
    return yield* gitFailed(errorLine(result.stderr));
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

// Journal keys besides the path itself. A git path never starts with a slash.
const baselineKey = (path: string) => `/${path}`;
const previousKey = (path: string) => `//${path}`;

/** The index states this app wrote: the last one, and the one before while that write is unfinished. */
const writtenStates = (prepared: PreparedState, path: string) =>
  [prepared.applied[path], prepared.applied[previousKey(path)]].flatMap((state) =>
    state === undefined || state === JOURNAL_DROPPED ? [] : [state],
  );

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

const isPrepared = (path: string, view: FolderView, item: Item | undefined) => {
  const entries = view.index.get(path);
  if (indexState(entries) === INDEX_UNMERGED) return stagesMatchInputs(entries, item);
  return indexState(entries) === view.prepared.paths[path]?.index;
};

export const blobSha = (bytes: Uint8Array): Sha =>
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

/** The results whose index entry is neither this app's writing nor the prepared state. */
const foreignResults = (run: Run, results: ReadonlyArray<LoadedResult>, view: FolderView) => {
  const items = new Map(run.items.map((item) => [item.path, item]));
  return results.filter((result) => {
    const entries = view.index.get(result.path);
    if (isResult(entries, result.gitSha)) return false;
    if (writtenStates(view.prepared, result.path).includes(indexState(entries))) return false;
    return !isPrepared(result.path, view, items.get(result.path));
  });
};

const recordedMode = (state: string | undefined) => {
  if (state === undefined || state === INDEX_UNMERGED || state === INDEX_ABSENT) return undefined;
  return state.split(" ", 1)[0];
};

interface InputModes {
  readonly oldNames: ReadonlyMap<string, string>;
  readonly modes: ReadonlyMap<string, string>;
}

const sideMode = (result: LoadedResult, inputs: InputModes) => {
  if (result.side === "upstream") return inputs.modes.get(`3:${result.path}`);
  return inputs.modes.get(`2:${inputs.oldNames.get(result.path) ?? result.path}`);
};

const resultMode = (result: LoadedResult, view: FolderView, inputs: InputModes) => {
  if (result.gitSha === null) return DEFAULT_MODE;
  const entries = view.index.get(result.path);
  const stagedMode = (stage: number) => entries?.find((entry) => entry.stage === stage)?.mode;
  return (
    stagedMode(result.side === "upstream" ? 3 : 2) ??
    (result.side === undefined ? stagedMode(3) : sideMode(result, inputs)) ??
    recordedMode(view.prepared.paths[result.path]?.index) ??
    stagedMode(0) ??
    DEFAULT_MODE
  );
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

/**
 * The state each file stands for before this write. An unfinished write keeps the older one while the
 * file still holds it. An unmerged entry is accepted by its inputs, never because the journal names it.
 */
const previousStates = Effect.fn("ApplyDecisions.previousStates")(function* (
  run: Run,
  paths: ReadonlyArray<string>,
  view: FolderView,
) {
  const unfinished = paths.filter((path) => view.prepared.applied[previousKey(path)]);
  const hashes = yield* hashFiles(run, unfinished);
  return new Map(
    paths.map((path) => {
      const older = view.prepared.applied[previousKey(path)];
      if (older && holdsState(hashes, path, older)) return [path, older];
      const state = indexState(view.index.get(path));
      return [path, state === INDEX_UNMERGED ? JOURNAL_DROPPED : state];
    }),
  );
});

const updateIndex = Effect.fn("ApplyDecisions.updateIndex")(function* (
  run: Run,
  results: ReadonlyArray<LoadedResult>,
  view: FolderView,
) {
  const oldNames = yield* readOldNames(run);
  const items = results.flatMap((result) => {
    const item = run.items.find((candidate) => candidate.path === result.path);
    return item === undefined ? [] : [item];
  });
  const inputs = { oldNames, modes: yield* inputModes(run, items, oldNames) };
  const plans = results.map((result) => {
    const state =
      result.gitSha === null
        ? INDEX_ABSENT
        : `${resultMode(result, view, inputs)} ${result.gitSha}`;
    const line =
      result.gitSha === null ? `0 ${NULL_SHA}\t${result.path}\0` : `${state}\t${result.path}\0`;
    return { path: result.path, state, line };
  });
  const previous = yield* previousStates(
    run,
    plans.map((plan) => plan.path),
    view,
  );
  const written = plans.map((plan) => [plan.path, plan.state] as const);
  // Until the file holds the new state too, the one before it still counts as this app's.
  const unfinished = plans.map(
    (plan) => [previousKey(plan.path), previous.get(plan.path) ?? JOURNAL_DROPPED] as const,
  );
  const finished = plans.map((plan) => [previousKey(plan.path), JOURNAL_DROPPED] as const);
  yield* writeApplied(run, view.prepared, Object.fromEntries([...written, ...unfinished]));
  yield* git(
    run.worktreePath,
    ["update-index", "-z", "--index-info"],
    new TextEncoder().encode(plans.map((plan) => plan.line).join("")),
  );
  return Object.fromEntries([...written, ...finished]);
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

const readView = Effect.fn("ApplyDecisions.readView")(function* (run: Run) {
  const prepared = yield* readPrepared(run);
  return { prepared, index: yield* readIndex(run) } satisfies FolderView;
});

/** A file and the command that shows its text, which git holds. */
const describeEdit = (path: string, sha: string) =>
  sha === INDEX_ABSENT ? `${path} (there was no file)` : `${path} (git show ${sha.slice(0, 12)})`;

/** Lines that name every edit: past a "10 more" nobody finds the command of the eleventh. */
const editLines = (run: Run, edits: ReadonlyArray<string>) =>
  Arr.chunksOf(edits, NAMED_EDITS_PER_LINE).map((chunk) =>
    activityText.editReplaced(chunk.join(", "), run.forkCheckoutPath),
  );

/** What is about to be written over, and the texts that may stand there without being an edit. */
interface Overwritten {
  readonly path: string;
  /** `null` for no file. */
  readonly own: ReadonlyArray<Sha | null | undefined>;
}

/** The states of a file that the rules or this app left. */
const ownStates = ({ prepared }: FolderView, path: string) =>
  [
    ...writtenStates(prepared, path),
    prepared.paths[path]?.index,
    prepared.paths[path]?.worktree,
    preparedFile(prepared, path),
  ].filter((state) => state !== undefined);

/** The texts of a file that neither the rules nor this app left: on disk, and staged before it. */
const editsOf = (view: FolderView, hashes: FileHashes, { path, own }: Overwritten) => {
  const given = own.flatMap((sha) => (sha === undefined ? [] : [sha ?? INDEX_ABSENT]));
  const known = [...ownStates(view, path), ...given];
  const isOnDisk = (state: string) => holdsState(hashes, path, state);
  const onDisk = known.some(isOnDisk) ? [] : [hashes.raw.get(path) ?? INDEX_ABSENT];
  const staged = indexState(view.index.get(path));
  const stagedSha = staged.split(" ")[1];
  // A staged text can be older than the file, and is then lost with the index entry.
  const isOwn =
    stagedSha === undefined || known.some((state) => state.split(" ").at(-1) === stagedSha);
  return isOwn || isOnDisk(staged) ? onDisk : [...onDisk, stagedSha];
};

/**
 * Names the edits that the caller is about to write over. `hashFiles` puts each text into git, and
 * a failure here stops the caller before the first write. Returns what the files held.
 */
const keepEdits = Effect.fn("ApplyDecisions.keepEdits")(function* (
  run: Run,
  view: FolderView,
  files: ReadonlyArray<Overwritten>,
) {
  const hashes = yield* hashFiles(
    run,
    files.map(({ path }) => path),
  );
  // In its own turn AI's installs rewrite the lockfile, which is no edit to name.
  const isInstall = (path: string) => path === LOCKFILE_PATH && run.ai?.state === "working";
  const edits = files.flatMap((file) =>
    isInstall(file.path)
      ? []
      : editsOf(view, hashes, file).map((sha) => describeEdit(file.path, sha)),
  );
  if (edits.length === 0) return hashes;
  const at = DateTime.formatIso(yield* DateTime.now);
  const store = yield* RunStore;
  yield* store.change(run.runId, {}, (current) => {
    // A write that was cut off is tried again over the same text.
    const known = new Set(current.activity.map(({ text }) => text));
    const added = editLines(run, edits)
      .filter((text) => !known.has(text))
      .map((text): Activity => ({ at, by: "app", text }));
    return { ...current, activity: trimActivity([...current.activity, ...added]) };
  });
  return hashes;
});

export const applyResults = Effect.fn("ApplyDecisions.applyResults")(function* (
  run: Run,
  results: ReadonlyArray<FolderResult>,
) {
  if (results.length === 0) return;
  const loaded = yield* Effect.forEach(results, (entry) => loadResult(run, entry));
  const view = yield* readView(run);
  const drifted = foreignResults(run, loaded, view)[0];
  if (drifted !== undefined) {
    return yield* operationFailed(
      `${drifted.path} was changed in the merge folder by something else. Wait until AI is finished, then decide it again.`,
    );
  }
  yield* keepEdits(
    run,
    view,
    loaded.map(({ path, gitSha }) => ({ path, own: [gitSha] })),
  );
  yield* writeBlobs(run, view.prepared.gitDir, loaded);
  const states = yield* updateIndex(run, loaded, view);
  yield* updateWorktree(run, loaded);
  yield* writeApplied(run, view.prepared, states);
});

const inputStage = (
  item: Item,
  stage: number,
  inputs: { readonly oldName: string; readonly modes: ReadonlyMap<string, string> },
) => {
  const sha = [item.inputs.base, item.inputs.ours, item.inputs.theirs][stage - 1];
  if (sha === null || sha === undefined) return [];
  const source = stage === 3 ? item.path : inputs.oldName;
  const mode = inputs.modes.get(`${stage}:${source}`);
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

/** An item's own texts: its result, and the release's lockfile, which a cut-off rebuild leaves. */
const withOwnTexts = Effect.fn("ApplyDecisions.withOwnTexts")(function* (run: Run, item: Item) {
  const [path, result] = yield* resultSha(run, item);
  const release = path === LOCKFILE_PATH ? item.inputs.theirs : undefined;
  return { path, own: [result, release] } satisfies Overwritten;
});

/** What the files held, by `hashWorktree`, next to the index of that moment. */
interface Before {
  readonly view: FolderView;
  readonly files: ReadonlyMap<string, string>;
}

/** Writes over the files, so the caller has kept the edits in them. */
const writePrepared = Effect.fn("ApplyDecisions.writePrepared")(function* (
  run: Run,
  items: ReadonlyArray<Item>,
  { view, files }: Before,
) {
  const paths = items.map((item) => item.path);
  const oldNames = yield* readOldNames(run);
  const modes = yield* inputModes(run, items, oldNames);
  const lines = items.flatMap((item) => {
    const oldName = oldNames.get(item.path) ?? item.path;
    return [
      `0 ${NULL_SHA}\t${item.path}\0`,
      ...[1, 2, 3].flatMap((stage) => inputStage(item, stage, { oldName, modes })),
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
    [previousKey(path), JOURNAL_DROPPED] as const,
    [baselineKey(path), afterWorktree.get(path) ?? INDEX_ABSENT] as const,
  ]);
  yield* writeApplied(run, view.prepared, Object.fromEntries(journal));
  const changed = paths.filter(
    (path) =>
      indexSignature(view.index.get(path)) !== indexSignature(afterIndex.get(path)) ||
      files.get(path) !== afterWorktree.get(path),
  );
  return new Set(changed);
});

/** Puts the files back as the rules left them, and names every edit first. */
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
  const view = yield* readView(run);
  const own = yield* Effect.forEach(items, (item) => withOwnTexts(run, item));
  const { filtered } = yield* keepEdits(run, view, own);
  return yield* writePrepared(run, items, { view, files: filtered });
});

/** After a failed rebuild: `keepLockfileEdit` ran before it, and what it left is no edit. */
export const restoreLockfile = Effect.fn("ApplyDecisions.restoreLockfile")(function* (run: Run) {
  const items = run.items.filter((item) => item.path === LOCKFILE_PATH);
  if (items.length === 0) return;
  const files = yield* hashWorktree(run, [LOCKFILE_PATH]);
  yield* writePrepared(run, items, { view: yield* readView(run), files });
});

const hashFiles = Effect.fn("ApplyDecisions.hashFiles")(function* (
  run: Run,
  paths: ReadonlyArray<string>,
) {
  const filtered = yield* hashWorktree(run, paths);
  return { filtered, raw: yield* hashWorktree(run, paths, ["--no-filters"]) };
});

type FileHashes = Effect.Success<ReturnType<typeof hashFiles>>;

const holdsState = (hashes: FileHashes, path: string, state: string) => {
  const sha = state.split(" ").at(-1);
  return hashes.filtered.get(path) === sha || hashes.raw.get(path) === sha;
};

/** A lock that was cut off after the index update leaves the choice the user may take back. */
export const restoreLeftovers = Effect.fn("ApplyDecisions.restoreLeftovers")(function* (run: Run) {
  const view = yield* readView(run);
  // A draft keeps its file as it is, unless the item is assigned to the user.
  const written = run.items.filter(
    (item) =>
      item.decision === undefined &&
      (item.draft === undefined || item.assigned === "you") &&
      writtenStates(view.prepared, item.path).length > 0,
  );
  const hashes = yield* hashFiles(
    run,
    written.map((item) => item.path),
  );
  // A file that holds anything else was worked on: it stays, with its index entry.
  const leftovers = written.filter((item) => {
    const states = writtenStates(view.prepared, item.path);
    const holdsWritten = states.some((state) => holdsState(hashes, item.path, state));
    // A lock cut off before its checkout left the file as it was.
    if (states.includes(indexState(view.index.get(item.path)))) {
      return (
        holdsWritten || hashes.filtered.get(item.path) === preparedFile(view.prepared, item.path)
      );
    }
    // A restore cut off before its checkout left the written file.
    return holdsWritten && isPrepared(item.path, view, item);
  });
  return yield* restorePrepared(
    run,
    leftovers.map((item) => item.path),
  );
});

export interface FolderState {
  readonly path: string;
  readonly index: "prepared" | "result" | "other";
  readonly worktreeChanged: boolean;
  readonly bytes: Uint8Array | null;
  readonly hasMarkers: boolean;
  /** The index holds the item's result, but it is not what this app wrote. */
  readonly replaced: boolean;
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

/** Before a fix from the page is saved, which was typed over the run's result and not the file. */
export const keepEditsUnderFix = Effect.fn("ApplyDecisions.keepEditsUnderFix")(function* (
  run: Run,
  fixes: ReadonlyArray<FixedFile>,
) {
  const files = yield* Effect.forEach(
    fixes,
    Effect.fnUntraced(function* ({ path, text }) {
      const fixed = blobSha(new TextEncoder().encode(text));
      const item = run.items.find((candidate) => candidate.path === path);
      const [, given] = item === undefined ? [path, null] : yield* resultSha(run, item);
      return { path, own: [fixed, given] };
    }),
  );
  yield* keepEdits(run, yield* readView(run), files);
});

/** Before the app writes over files that are not on the list and that the rules leave as in HEAD. */
export const keepUnlistedEdits = Effect.fn("ApplyDecisions.keepUnlistedEdits")(function* (
  run: Run,
  paths: ReadonlyArray<string>,
) {
  if (paths.length === 0) return;
  const listing = yield* git(run.worktreePath, ["ls-tree", "-z", "HEAD", "--", ...paths]);
  const committed = new Map(
    listing.split("\0").map((record) => {
      const [entry = "", path = ""] = record.split("\t");
      return [path, entry.split(" ")[2]];
    }),
  );
  const files = paths.map((path) => ({ path, own: [committed.get(path)] }));
  yield* keepEdits(run, yield* readView(run), files);
});

/** Journals what the app wrote into such files, so that writing over it later names no edit. */
export const recordUnlisted = Effect.fn("ApplyDecisions.recordUnlisted")(function* (
  run: Run,
  paths: ReadonlyArray<string>,
) {
  if (paths.length === 0) return;
  const written = yield* hashWorktree(run, paths);
  yield* writeApplied(run, yield* readPrepared(run), Object.fromEntries(written));
});

const indexKind = (
  item: Item,
  view: FolderView,
  expected: Sha | null | undefined,
): FolderState["index"] => {
  if (expected !== undefined && isResult(view.index.get(item.path), expected)) return "result";
  return isPrepared(item.path, view, item) ? "prepared" : "other";
};

const isWorktreeChanged = (file: {
  readonly kind: FolderState["index"];
  readonly expected: Sha | null | undefined;
  readonly baseline: string | undefined;
  readonly onDisk: string;
  readonly differsFromIndex: boolean;
}) => {
  if (file.kind === "prepared" && file.baseline !== undefined) return file.onDisk !== file.baseline;
  if (file.kind === "result" && file.expected === null) return file.onDisk !== INDEX_ABSENT;
  return file.differsFromIndex;
};

export const readFolder = Effect.fn("ApplyDecisions.readFolder")(function* (
  run: Run,
  items: ReadonlyArray<Item>,
) {
  const view = yield* readView(run);
  const { index, prepared } = view;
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
    const expected = expectedResults.get(item.path);
    const kind = indexKind(item, view, expected);
    const worktreeChanged = isWorktreeChanged({
      kind,
      expected,
      baseline: preparedFile(prepared, item.path),
      onDisk: worktree.get(item.path) ?? INDEX_ABSENT,
      differsFromIndex: changed.has(item.path),
    });
    const bytes = blobs.get(contentSha(item.path)) ?? null;
    const written = writtenStates(prepared, item.path);
    states.set(item.path, {
      path: item.path,
      index: kind,
      replaced:
        kind === "result" &&
        written.length > 0 &&
        !written.includes(indexState(index.get(item.path))),
      worktreeChanged,
      bytes,
      hasMarkers: bytes !== null && hasConflictMarkers(bytes),
    });
  }
  return states;
});

/** Apart from the rebuild, so that a failure to keep the edit restores nothing over it. */
export const keepLockfileEdit = Effect.fn("ApplyDecisions.keepLockfileEdit")(function* (
  run: Run,
  lockfile: Item,
) {
  yield* keepEdits(run, yield* readView(run), [yield* withOwnTexts(run, lockfile)]);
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

const isStandingRebuild = (item: Item) =>
  item.path === LOCKFILE_PATH &&
  item.decision?.choice === "rebuild" &&
  (item.locked === true || item.decision.by === "ai");

/** A rebuilt lockfile is due while its choice has no result. */
export const isRebuildDue = (item: Item): boolean =>
  item.path === LOCKFILE_PATH &&
  item.decision?.choice === "rebuild" &&
  item.decision.result === null;

const asDue = (item: Item): Item => {
  if (item.decision === undefined) return item;
  if (item.locked !== true && item.decision.result === null) return item;
  return {
    ...Struct.omit(item, ["locked"]),
    decision: { ...item.decision, result: null },
    revision: item.revision + 1,
  };
};

/** For the save that changes a manifest: a kill before the rebuild must not leave the old lockfile settled. */
export const withDueLockfile = (items: ReadonlyArray<Item>): Array<Item> =>
  items.map((item) => (isStandingRebuild(item) ? asDue(item) : item));

const lockableChange = (item: Item) =>
  item.decision === undefined &&
  item.changes.some((change) => change.choice !== undefined && !change.locked);

const saveLocks = Effect.fn("ApplyDecisions.saveLocks")(function* (
  run: Run,
  input: {
    readonly targets: ReadonlySet<string>;
    readonly changeTargets: ReadonlySet<string>;
    readonly regenerated?: { readonly path: string; readonly result: Sha };
  },
) {
  const store = yield* RunStore;
  const lock = (item: Item): Item => {
    const lockItem = input.targets.has(item.path) && !item.locked;
    const lockChanges = input.changeTargets.has(item.path) && lockableChange(item);
    const regenerated = input.regenerated?.path === item.path ? input.regenerated : undefined;
    if (!lockItem && !lockChanges && regenerated === undefined) return item;
    return {
      ...item,
      ...(regenerated !== undefined && item.decision !== undefined
        ? { decision: { ...item.decision, result: regenerated.result } }
        : {}),
      ...(lockItem ? { locked: true as const } : {}),
      changes: lockChanges
        ? item.changes.map((change) =>
            change.choice !== undefined ? { ...change, locked: true as const } : change,
          )
        : item.changes,
      revision: item.revision + 1,
    };
  };
  const locksManifest = [...input.targets].some(isManifest);
  return yield* store.change(run.runId, {}, (current) => {
    const items = current.items.map(lock);
    return { ...current, items: locksManifest ? withDueLockfile(items) : items };
  });
});

const applyBatch = Effect.fn("ApplyDecisions.applyBatch")(function* (
  run: Run,
  batch: { readonly items: ReadonlyArray<Item>; readonly changeTargets: ReadonlySet<string> },
) {
  const locksChanges = run.items.some(
    (item) => batch.changeTargets.has(item.path) && lockableChange(item),
  );
  if (batch.items.length === 0 && !locksChanges) return run;
  yield* applyResults(
    run,
    batch.items.map((item) => folderResult(item)),
  );
  return yield* saveLocks(run, {
    targets: new Set(batch.items.map((item) => item.path)),
    changeTargets: batch.changeTargets,
  });
});

const waitsForManifest = (run: Run) =>
  run.items.some(
    (item) =>
      isManifest(item.path) &&
      (item.decision === undefined || (item.decision.by === "you" && item.locked !== true)),
  );

// A lockfile that is not regenerated keeps the user's choice unlocked, and loses AI's decision.
export const withoutRebuild = (item: Item): Item => {
  if (item.decision?.by !== "ai") return asDue(item);
  const revision = item.revision + 1;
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
  yield* restoreLockfile(run);
  const store = yield* RunStore;
  const saved = yield* store.get(run.runId);
  const unchanged = saved.items.every(
    (item) => item.path !== path || withoutRebuild(item) === item,
  );
  if (activity.length === 0 && unchanged) return saved;
  return yield* store.change(run.runId, {}, (current) => ({
    ...current,
    items: current.items.map((item) => (item.path === path ? withoutRebuild(item) : item)),
    activity: trimActivity([...current.activity, ...activity]),
  }));
});

/** Regenerates a lockfile that is due, or that was made before the caller changed a manifest. */
export const refreshLockfile = Effect.fn("ApplyDecisions.refreshLockfile")(function* (run: Run) {
  const lockfile = run.items.find(
    (item) => item.path === LOCKFILE_PATH && item.decision?.choice === "rebuild",
  );
  if (lockfile === undefined || waitsForManifest(run)) return run;
  yield* keepLockfileEdit(run, lockfile);
  const result = yield* Effect.gen(function* () {
    const rebuilt = yield* rebuildLockfile(run);
    yield* applyResults(run, [{ path: lockfile.path, result: rebuilt }]);
    return rebuilt;
  }).pipe(Effect.tapError(() => dropRebuild(run, lockfile.path, [])));
  return yield* saveLocks(run, {
    targets: new Set(lockfile.decision?.by === "you" ? [lockfile.path] : []),
    changeTargets: new Set(),
    regenerated: { path: lockfile.path, result },
  });
});

// Locked or AI's, the run holds its result: nothing but a later save may stand in the folder.
const isHeldByRun = (item: Item) =>
  item.decision !== undefined && (item.locked === true || item.decision.by === "ai");

/** Saved results whose write was cut off: the folder still holds what this app wrote before. */
const cutOffSaves = Effect.fn("ApplyDecisions.cutOffSaves")(function* (run: Run) {
  const held = run.items.filter((item) => isHeldByRun(item) && !isRebuildDue(item));
  const results = yield* Effect.forEach(held, (item) => loadResult(run, folderResult(item)));
  const view = yield* readView(run);
  const known = results.filter((result) =>
    writtenStates(view.prepared, result.path).includes(indexState(view.index.get(result.path))),
  );
  const hashes = yield* hashFiles(
    run,
    known.map((result) => result.path),
  );
  // Behind: not the result yet, but still what the app or prepare left. Anything else is an edit.
  return known.filter((result) => {
    if (holdsState(hashes, result.path, result.gitSha ?? INDEX_ABSENT)) return false;
    if (hashes.filtered.get(result.path) === preparedFile(view.prepared, result.path)) return true;
    return writtenStates(view.prepared, result.path).some((state) =>
      holdsState(hashes, result.path, state),
    );
  });
});

/** Saved before the manifest is written, so a kill cannot leave the old lockfile settled. */
const saveDueLockfile = Effect.fn("ApplyDecisions.saveDueLockfile")(function* (run: Run) {
  const due = withDueLockfile(run.items);
  if (due.every((item, index) => item === run.items[index])) return;
  const store = yield* RunStore;
  yield* store.change(run.runId, {}, (current) => ({
    ...current,
    items: withDueLockfile(current.items),
  }));
});

export const writeBackSaved = Effect.fn("ApplyDecisions.writeBackSaved")(function* (run: Run) {
  const results = yield* cutOffSaves(run);
  const paths = results.map((result) => result.path);
  if (paths.some(isManifest)) yield* saveDueLockfile(run);
  yield* applyResults(run, results);
  return new Set(paths);
});

const selectDecisions = (run: Run, paths: ReadonlyArray<string> | "all") =>
  run.items.filter((item) => {
    if (item.locked || item.decision?.by !== "you") return false;
    return paths === "all" || paths.includes(item.path);
  });

const invalidSelection = (run: Run, paths: ReadonlyArray<string> | "all") => {
  const named = paths === "all" ? [] : paths;
  for (const path of named) {
    const item = run.items.find((candidate) => candidate.path === path);
    if (!item?.locked && item?.decision?.by !== "you") {
      return failure("invalid_state", `${path} has no user decision to lock.`);
    }
  }
  const misplaced = selectDecisions(run, paths).some(
    (item) => item.decision?.choice === "rebuild" && item.path !== LOCKFILE_PATH,
  );
  return misplaced ? failure("invalid_state", "Only the lockfile can be rebuilt.") : null;
};

/** Every command locks before anything settles, so lock cannot wait for settle to do this. */
const putBackForeign = Effect.fn("ApplyDecisions.putBackForeign")(function* (
  run: Run,
  items: ReadonlyArray<Item>,
) {
  if (run.ai?.state === "working" || items.length === 0) return;
  const loaded = yield* Effect.forEach(items, (item) => loadResult(run, folderResult(item)));
  const foreign = foreignResults(run, loaded, yield* readView(run)).map((result) => result.path);
  if (foreign.length === 0) return;
  yield* restorePrepared(run, foreign);
  const at = DateTime.formatIso(yield* DateTime.now);
  const notes: ReadonlyArray<Activity> = foreign.map((path) => ({
    at,
    by: "app",
    text: `Put ${path} back before locking your decision; something else had changed it in the merge folder.`,
  }));
  const store = yield* RunStore;
  yield* store.change(run.runId, {}, (current) => ({
    ...current,
    activity: trimActivity([...current.activity, ...notes]),
  }));
});

/** The cut-off column of the rules. Returns the run as it is saved afterwards. */
const finishCutOffWrites = Effect.fn("ApplyDecisions.finishCutOffWrites")(function* (run: Run) {
  yield* restoreLeftovers(run);
  const written = yield* writeBackSaved(run);
  // Only a written manifest saves the run: its lockfile is due.
  if (![...written].some(isManifest)) return run;
  const store = yield* RunStore;
  return yield* store.get(run.runId);
});

const lockSelected = Effect.fn("ApplyDecisions.lockSelected")(function* (
  run: Run,
  paths: ReadonlyArray<string> | "all",
) {
  const selected = selectDecisions(run, paths);
  const ordinary = selected.filter((item) => item.decision?.choice !== "rebuild");
  yield* putBackForeign(run, ordinary);
  const first = ordinary.filter((item) => item.kind !== "generated" || isManifest(item.path));
  const generated = ordinary.filter((item) => item.kind === "generated" && !isManifest(item.path));
  const changeTargets = new Set(
    paths === "all" ? run.items.filter(lockableChange).map((item) => item.path) : [],
  );
  const afterFirst = yield* applyBatch(run, { items: first, changeTargets });
  const current = yield* applyBatch(afterFirst, { items: generated, changeTargets });
  const madeDue =
    run.items.some(isStandingRebuild) && ordinary.some((item) => isManifest(item.path));
  const regeneratesDue = (paths === "all" || madeDue) && current.items.some(isRebuildDue);
  const rebuildSelected = selected.some((item) => item.decision?.choice === "rebuild");
  if (!rebuildSelected && !regeneratesDue) return current;
  return yield* refreshLockfile(current);
});

/** Whether HEAD left where this merge put it: what the folder holds then is the user's. */
const hasUserCommit = Effect.fn("ApplyDecisions.hasUserCommit")(function* (run: Run) {
  const head = yield* git(run.worktreePath, ["rev-parse", "--verify", "HEAD"]);
  return head.trim() !== (run.commit?.sha ?? run.pins.baseSha);
});

export const lockItems = Effect.fn("ApplyDecisions.lockItems")(function* (
  run: Run,
  paths: ReadonlyArray<string> | "all",
) {
  const invalid = invalidSelection(run, paths);
  if (invalid !== null) return yield* invalid;
  // Every write of a lock is below. The checks that follow say what to do with the commit.
  if (yield* hasUserCommit(run)) return run;
  const current = paths === "all" ? yield* finishCutOffWrites(run) : run;
  return yield* lockSelected(current, paths);
});
