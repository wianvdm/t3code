import {
  type Activity,
  type Item,
  MergeFailure,
  type Run,
  type Sha,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import { activityText } from "@t3tools/plusplus/upstreamMergeActivity";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Struct from "effect/Struct";

import { INDEX_ABSENT } from "../../../../../scripts/upstreamSync/core.ts";
import { GitVcsDriver } from "../facade.server.ts";
import {
  applyResults,
  blobSha,
  describeEdit,
  dropRebuild,
  editLines,
  type FolderResult,
  folderResult,
  type FolderState,
  isManifest,
  isRebuildDue,
  keepLockfileEdit,
  lockItems,
  readFolder,
  rebuildLockfile,
  refreshLockfile,
  restoreLeftovers,
  restorePrepared,
  stagePaths,
  withDueLockfile,
  withoutRebuild,
  writeBackSaved,
  trimActivity,
  undoDecision,
} from "./applyDecisions.ts";
import {
  type LoadedItem,
  loadItem,
  loadItems,
  readInputs,
  readPicks,
  savePicks,
  skippedIn,
  withChanges,
} from "./itemContent.ts";
import {
  buildResult,
  changeLines,
  changesOf,
  type MergeChange,
  parseFile,
  upstreamLabels,
} from "./mergeResult.ts";
import { readUserCommit } from "./commit.ts";
import { nameFiles } from "./keptWork.ts";
import { RunStore } from "./modules.ts";

type Decision = NonNullable<Item["decision"]>;

/** Which line of the policy table an item is. */
export type Row = "locked" | "locked-changes" | "decided" | "yours" | "open" | "draft" | "lockfile";

/** Which column: edited while AI resolves, edited while a fix is wanted, or left behind the run. */
export type Column = "ai-items" | "fix" | "cut-off";

type Verdict =
  | "leave"
  | "put-back"
  | "write-saved"
  | "lock"
  | "record"
  | "record-keeping-locks"
  | "keep-fix"
  | "rebuild";

const VERDICTS: Readonly<Record<Row, Readonly<Record<Column, Verdict>>>> = {
  locked: { "ai-items": "put-back", fix: "keep-fix", "cut-off": "write-saved" },
  "locked-changes": {
    "ai-items": "record-keeping-locks",
    fix: "record",
    "cut-off": "write-saved",
  },
  decided: { "ai-items": "put-back", fix: "put-back", "cut-off": "lock" },
  yours: { "ai-items": "put-back", fix: "put-back", "cut-off": "write-saved" },
  open: { "ai-items": "record", fix: "record", "cut-off": "write-saved" },
  draft: { "ai-items": "leave", fix: "leave", "cut-off": "leave" },
  lockfile: { "ai-items": "rebuild", fix: "keep-fix", "cut-off": "rebuild" },
};

/** Who may change a file of the merge folder. */
const verdictOf = (row: Row, column: Column): Verdict => VERDICTS[row][column];

/** What settling one item leaves to save, and to write into the folder after the save. */
interface Outcome {
  readonly update?: Item;
  readonly note?: Activity;
  readonly folder?: FolderResult;
  /** AI's decision that this one turned into the fork's side. */
  readonly back?: Replaced;
  /** The user's decision whose result a check fix changed. */
  readonly overruled?: Replaced;
  /** The file and the command that shows the edit this outcome wrote over. */
  readonly replacedEdit?: string;
}

/** A file and the result it had before. */
interface Replaced {
  readonly path: string;
  readonly earlier: Sha | null;
}

/** The activity of the settle so far, kept for a settle that fails halfway. */
interface Entries {
  readonly notes: Ref.Ref<ReadonlyArray<Activity>>;
  readonly replacedEdits: Ref.Ref<ReadonlyArray<string>>;
}

interface Reading {
  readonly item: Item;
  readonly state: FolderState;
  readonly contentChanged: boolean;
}

/** `follow`: the folder holds what the run says, but the app's journal does not know it yet. */
interface PlannedReading extends Reading {
  readonly row: Row;
  readonly action: Verdict | "follow";
}

/** What the whole run says about every reading. */
interface Turn {
  readonly aiFixes: boolean;
  readonly fixWanted: boolean;
  readonly manifestEdited: boolean;
}

const invalidState = (message: string) => new MergeFailure({ code: "invalid_state", message });
const operationFailed = (message: string) =>
  new MergeFailure({ code: "operation_failed", message });

const note = (at: string, by: Activity["by"], text: string): Activity => ({ at, by, text });

const timestamp = DateTime.now.pipe(Effect.map(DateTime.formatIso));

const equalBytes = (left: Uint8Array | null, right: Uint8Array | null) => {
  if (left === null || right === null) return left === right;
  if (left.byteLength !== right.byteLength) return false;
  return left.every((byte, index) => byte === right[index]);
};

const sameInputs = (left: Item["inputs"], right: Item["inputs"]) =>
  left.base === right.base && left.ours === right.ours && left.theirs === right.theirs;

const sameChange = (left: Item["changes"][number], right: Item["changes"][number] | undefined) =>
  right !== undefined &&
  left.id === right.id &&
  left.label === right.label &&
  left.line === right.line &&
  left.choice === right.choice &&
  left.locked === right.locked;

const sameChanges = (left: Item["changes"], right: Item["changes"]) =>
  left.length === right.length && left.every((change, index) => sameChange(change, right[index]));

const isSettled = (item: Item) =>
  item.decision !== undefined && (item.decision.by === "ai" || item.locked === true);

const lockfileRevision = (run: Run) =>
  run.items.find((item) => item.canRebuild === true && item.decision?.choice === "rebuild")
    ?.revision;

const manifestsSettled = (items: ReadonlyArray<Item>) =>
  items.every((item) => !isManifest(item.path) || isSettled(item));

const withResult = (item: Item, decision: Decision, result: Sha | null): Item => ({
  ...item,
  decision: { ...decision, result },
  revision: item.revision + 1,
});

const withoutAiAssignment = (item: Item): Item =>
  item.assigned === "ai" ? Struct.omit(item, ["assigned"]) : item;

const clearChoice = (change: Item["changes"][number]) => Struct.omit(change, ["choice", "locked"]);

const clearDecision = (item: Item) => {
  const cleared = Struct.omit(item, ["decision", "locked", "picks", "draft"]);
  return {
    ...cleared,
    changes: item.changes.map(clearChoice),
  };
};

interface Changes {
  readonly updates: ReadonlyMap<string, Item>;
  readonly activity: ReadonlyArray<Activity>;
  /** Applied to all items after the updates. */
  readonly finish?: (items: ReadonlyArray<Item>) => Array<Item>;
}

/** Saves what was planned on `run`; an item another save changed since then stays as it is. */
const saveRun = Effect.fn("SettleFolder.saveRun")(function* (run: Run, changes: Changes) {
  const store = yield* RunStore;
  const planned = new Map(run.items.map((item) => [item.path, item.revision]));
  const moved = new Set<string>();
  const apply = (item: Item) => {
    if (item.revision === planned.get(item.path)) return changes.updates.get(item.path) ?? item;
    moved.add(item.path);
    return item;
  };
  const finish = changes.finish ?? ((items: ReadonlyArray<Item>) => [...items]);
  const saved = yield* store.change(run.runId, {}, (current) => ({
    ...current,
    items: finish(current.items.map(apply)),
    activity: trimActivity([...current.activity, ...changes.activity]),
  }));
  return { run: saved, moved };
});

const saveNote = Effect.fn("SettleFolder.saveNote")(function* (run: Run, entry: Activity) {
  return (yield* saveRun(run, { updates: new Map(), activity: [entry] })).run;
});

const putResult = Effect.fn("SettleFolder.putResult")(function* (
  run: Run,
  bytes: Uint8Array | null,
) {
  if (bytes === null) return null;
  const store = yield* RunStore;
  return yield* store.putBlob(run.runId, bytes);
});

/** applyResults takes only known index states, so AI's unstaged edit is staged first. */
const stageEdit = (run: Run, state: FolderState) =>
  state.worktreeChanged ? stagePaths(run, [state.path]) : Effect.void;

const readResults = Effect.fn("SettleFolder.readResults")(function* (
  run: Run,
  items: ReadonlyArray<Item>,
) {
  const store = yield* RunStore;
  type Entry = readonly [string, Uint8Array | null | undefined];
  const entries = yield* Effect.forEach(items, (item): Effect.Effect<Entry, MergeFailure> => {
    const result = item.decision?.result;
    if (result === undefined) return Effect.succeed([item.path, undefined]);
    if (result === null) return Effect.succeed([item.path, null]);
    return store.getBlob(run.runId, result).pipe(Effect.map((bytes): Entry => [item.path, bytes]));
  });
  return new Map(entries);
});

const failedCheckLabels = (run: Run, path: string) => {
  const checks = run.ai?.purpose === "ci" ? (run.ship?.requiredChecks ?? []) : run.checks.results;
  const labels = checks
    .filter((check) => check.state === "failed")
    .filter((check) => check.findings.some((finding) => finding.path === path))
    .map((check) => check.label);
  return labels.length === 0 ? ["a check"] : labels;
};

const idsOf = (changes: Item["changes"]) => new Set(changes.map((change) => change.id));

const lockedIds = (item: Item) => idsOf(item.changes.filter((change) => change.locked));

/** Saves the picks of these changes alone. */
const keepPicks = Effect.fn("SettleFolder.keepPicks")(function* (
  runId: Run["runId"],
  item: Item,
  ids: ReadonlySet<string>,
) {
  if (ids.size === 0) return undefined;
  const picks = yield* readPicks(runId, item);
  return yield* savePicks(runId, new Map([...picks].filter(([id]) => ids.has(id))));
});

const countRuns = (lines: ReadonlyArray<string>, run: ReadonlyArray<string>) =>
  lines.filter((_, start) => run.every((line, offset) => lines[start + offset] === line)).length;

interface PickCheck {
  readonly change: MergeChange;
  readonly wanted: ReadonlyArray<string>;
  /** What may hold the same lines: stretches without a change, and both sides of every other change. */
  readonly elsewhere: ReadonlyArray<ReadonlyArray<string>>;
}

/** The pick stands in the result, and no side of its change stands there more often than it may. */
const keepsPick = (lines: ReadonlyArray<string>, { change, wanted, elsewhere }: PickCheck) => {
  if (wanted.length > 0 && countRuns(lines, wanted) === 0) return false;
  return [change.upstream, change.ours].every((side) => {
    if (side.length === 0) return true;
    const allowed = [...elsewhere, wanted].reduce((sum, part) => sum + countRuns(part, side), 0);
    return countRuns(lines, side) <= allowed;
  });
};

export const dropsLockedPick = Effect.fn("SettleFolder.dropsLockedPick")(function* (
  runId: Run["runId"],
  entry: LoadedItem,
  bytes: Uint8Array | null,
) {
  const locked = lockedIds(entry.item);
  if (entry.kind !== "text" || locked.size === 0) return false;
  const picks = yield* readPicks(runId, entry.item);
  const lines = parseFile(bytes ?? new Uint8Array()).lines;
  const untouched = entry.segments.flatMap((segment) =>
    "lines" in segment ? [segment.lines.map((line) => line.text)] : [],
  );
  const changes = changesOf(entry.segments);
  return changes.some((change) => {
    const pick = locked.has(change.id) ? picks.get(change.id) : undefined;
    const wanted = pick === undefined ? null : changeLines(change, pick);
    if (wanted === null) return false;
    const otherSides = changes.flatMap((other) =>
      other.id === change.id ? [] : [other.upstream, other.ours],
    );
    return !keepsPick(lines, { change, wanted, elsewhere: [...untouched, ...otherSides] });
  });
});

const aiDecision = Effect.fn("SettleFolder.aiDecision")(function* (
  runId: Run["runId"],
  item: Item,
  decision: Omit<Decision, "by">,
) {
  // Picks of locked changes outlive AI's result; all others go with their choices.
  const picks = yield* keepPicks(runId, item, lockedIds(item));
  return {
    ...withoutAiAssignment(Struct.omit(item, ["picks", "draft", "locked"])),
    ...(picks === undefined ? {} : { picks }),
    changes: item.changes.map((change) =>
      change.locked ? change : Struct.omit(change, ["choice"]),
    ),
    decision: { ...decision, by: "ai" as const },
    revision: item.revision + 1,
  } satisfies Item;
});

/**
 * For an outcome that writes over the file, whose text `readFolder` stored in git to read it. Nothing
 * tells whose edit it was, but in its own turn AI's installs rewrite the lockfile.
 */
const replacing = (run: Run, { item, state, contentChanged }: Reading) => {
  const isEdit = item.decision === undefined || contentChanged;
  const isInstall = run.ai?.state === "working" && item.canRebuild === true;
  if (isInstall || !isEdit) return {};
  const sha = state.bytes === null ? INDEX_ABSENT : blobSha(state.bytes);
  return { replacedEdit: describeEdit(item.path, sha) };
};

/** Puts back what the run says the file holds: its decision, or the state before AI. */
const restoreDecision = Effect.fn("SettleFolder.restoreDecision")(function* (run: Run, item: Item) {
  yield* restorePrepared(run, [item.path]);
  // A due lockfile has no result yet, which would read as "the file is gone".
  if (item.decision === undefined || isRebuildDue(item)) return;
  yield* applyResults(run, [folderResult(item)]);
});

type RebuildAttempt =
  | { readonly result: Sha; readonly failure: null }
  | { readonly result: null; readonly failure: MergeFailure };

const tryRebuild = Effect.fn("SettleFolder.tryRebuild")(function* (run: Run) {
  yield* keepLockfileEdit(run);
  return yield* rebuildLockfile(run).pipe(
    Effect.map((result): RebuildAttempt => ({ result, failure: null })),
    Effect.catchTags({
      MergeFailure: (failure) => Effect.succeed<RebuildAttempt>({ result: null, failure }),
    }),
  );
});

const latestAfterFailure = Effect.fn("SettleFolder.latestAfterFailure")(function* (
  run: Run,
  failure: MergeFailure,
) {
  const store = yield* RunStore;
  return { run: yield* store.get(run.runId), failure };
});

const alreadyNoted = (run: Run, failure: MergeFailure) => {
  const last = run.activity.at(-1);
  // The page shows the line only during the step that wrote it.
  if (last === undefined || last.at < run.stepStartedAt) return false;
  return last.text.endsWith(failure.message);
};

const lockUserDecisions = Effect.fn("SettleFolder.lockUserDecisions")(function* (
  run: Run,
  at: string,
) {
  const locked = yield* lockItems(run, "all").pipe(
    Effect.map((current) => ({ run: current, failure: null })),
    Effect.catchTags({
      MergeFailure: (failure) => latestAfterFailure(run, failure),
    }),
  );
  // The user's choice is tried again every turn; the same failure says nothing new.
  if (locked.failure === null || alreadyNoted(locked.run, locked.failure)) {
    return { run: locked.run, activity: [] };
  }
  const text = activityText.notLocked(locked.failure.message);
  return { run: locked.run, activity: [note(at, "app", text)] };
});

const isRebuilt = (item: Item) =>
  item.canRebuild === true && (item.decision === undefined || item.decision.choice === "rebuild");

const rowOf = (item: Item): Row => {
  if (item.decision === undefined && item.assigned === "you") return "yours";
  if (item.draft !== undefined && item.assigned !== "you") return "draft";
  if (item.decision?.by === "you" && item.locked !== true) return "decided";
  if (isRebuilt(item)) return "lockfile";
  if (item.decision !== undefined && item.locked === true) return "locked";
  return item.changes.some((change) => change.locked === true) ? "locked-changes" : "open";
};

/** The folder holds what the run says, so there is nothing to decide. */
const matchesRun = ({ item, state, contentChanged }: Reading) => {
  if (item.decision === undefined) return state.index === "prepared" && !state.worktreeChanged;
  return state.index === "result" && !state.worktreeChanged && !contentChanged;
};

/** Cut-off saves are undone before this: what differs from the state after the rules was edited. */
const isEdited = ({ state }: Reading) => state.index !== "prepared" || state.worktreeChanged;

const takesFix = ({ item }: Reading, row: Row, turn: Turn) => {
  // Locked text changes only when AI itself was asked to fix a check; the user's own fix is saved.
  if (row === "locked" || row === "locked-changes") return turn.aiFixes;
  if (row !== "lockfile") return turn.fixWanted;
  // A lockfile whose manifests changed, or that has no result yet, is made again.
  return turn.fixWanted && !turn.manifestEdited && (item.decision?.result ?? null) !== null;
};

const columnOf = (reading: Reading, row: Row, turn: Turn): Column => {
  if (!isEdited(reading)) return "cut-off";
  return takesFix(reading, row, turn) ? "fix" : "ai-items";
};

/** A settled manifest whose index entry a fix wrote past the app. */
const isReplacedManifest = ({ item, state }: Reading) =>
  state.replaced && isManifest(item.path) && isSettled(item);

const planReading = (reading: Reading, turn: Turn): PlannedReading => {
  const row = rowOf(reading.item);
  if (!matchesRun(reading)) {
    return { ...reading, row, action: verdictOf(row, columnOf(reading, row, turn)) };
  }
  return { ...reading, row, action: isReplacedManifest(reading) ? "follow" : "leave" };
};

const editsManifest = (reading: Reading) =>
  isManifest(reading.item.path) &&
  (reading.contentChanged || (reading.item.decision === undefined && !matchesRun(reading)));

const turnOf = (run: Run, readings: ReadonlyArray<Reading>): Turn => {
  const aiFixes = run.ai?.purpose === "checks" || run.ai?.purpose === "ci";
  // The rules' own workflow entry never ends, so an end means the checks ran after the AI step.
  const checked =
    run.step !== "ai" && run.checks.results.some((check) => check.endedAt !== undefined);
  return { aiFixes, fixWanted: aiFixes || checked, manifestEdited: readings.some(editsManifest) };
};

const planItems = Effect.fn("SettleFolder.planItems")(function* (run: Run) {
  const states = yield* readFolder(run, run.items);
  const results = yield* readResults(run, run.items);
  const readings = yield* Effect.forEach(
    run.items,
    (item): Effect.Effect<Reading, MergeFailure> => {
      const state = states.get(item.path);
      if (state === undefined) {
        return Effect.fail(operationFailed(`The file ${item.path} could not be settled.`));
      }
      const previous = results.get(item.path);
      const contentChanged = previous !== undefined && !equalBytes(previous, state.bytes);
      return Effect.succeed({ item, state, contentChanged });
    },
  );
  const turn = turnOf(run, readings);
  return readings.map((reading) => planReading(reading, turn));
});

/** The user's choice wins over AI for a decision that is not locked yet. */
const restoreUserDrift = Effect.fn("SettleFolder.restoreUserDrift")(function* (
  run: Run,
  at: string,
) {
  const planned = yield* planItems(run);
  const drifted = planned.filter(({ row, action }) => row === "decided" && action === "put-back");
  const restored = yield* restorePrepared(
    run,
    drifted.map(({ item }) => item.path),
  );
  return drifted
    .filter(({ item }) => restored.has(item.path))
    .map((reading): Outcome => {
      const text = `Restored your decision for ${reading.item.path} after AI changed its staged result.`;
      return { note: note(at, "app", text), ...replacing(run, reading) };
    });
});

const restoreLocked = Effect.fn("SettleFolder.restoreLocked")(function* (
  run: Run,
  { item }: Reading,
  at: string,
) {
  yield* restoreDecision(run, item);
  return { note: note(at, "app", `Restored the locked decision for ${item.path}.`) };
});

const restoreMarked = Effect.fn("SettleFolder.restoreMarked")(function* (
  run: Run,
  reading: Reading,
  at: string,
) {
  const { item } = reading;
  yield* restoreDecision(run, item);
  const entry = note(at, "app", `Restored ${item.path}; AI left conflict markers.`);
  return { note: entry, ...replacing(run, reading) };
});

/** A fix keeps the author and the choice; what it leaves out of upstream is read from its text. */
const withFix = Effect.fn("SettleFolder.withFix")(function* (
  run: Run,
  item: Item & { readonly decision: Decision },
  { bytes, result }: { readonly bytes: Uint8Array | null; readonly result: Sha | null },
) {
  const decision = Struct.omit(item.decision, ["skipped"]);
  // A rebuilt lockfile is not a text anyone took lines from.
  if (decision.choice === "rebuild") return withResult(item, decision, result);
  const loaded = yield* loadItem(run, item);
  // Nothing can be read from a file that is not text, so the list stands.
  if (loaded.kind !== "text") return withResult(item, item.decision, result);
  const skipped = skippedIn(loaded, bytes);
  return withResult(item, { ...decision, ...(skipped === undefined ? {} : { skipped }) }, result);
});

const acceptFix = Effect.fn("SettleFolder.acceptFix")(function* (
  run: Run,
  { item, state }: Reading,
  at: string,
) {
  yield* stageEdit(run, state);
  const result = yield* putResult(run, state.bytes);
  const labels = failedCheckLabels(run, item.path).join(", ");
  const entry = note(at, "ai", `AI updated ${item.path} for ${labels}.`);
  // Written after the save: cut off before it, the old decision must not be written over the fix.
  const folder = folderResult(item, result);
  const { decision } = item;
  if (decision === undefined || decision.result === result) return { note: entry, folder };
  const update = yield* withFix(run, { ...item, decision }, { bytes: state.bytes, result });
  const replaced = { path: item.path, earlier: decision.result };
  const overruled = decision.by === "you" ? { overruled: replaced } : {};
  return { update, note: entry, folder, ...overruled };
});

const restoreAssigned = Effect.fn("SettleFolder.restoreAssigned")(function* (
  run: Run,
  { item }: Reading,
  at: string,
) {
  const restored = yield* restorePrepared(run, [item.path]);
  if (!restored.has(item.path)) return {};
  return { note: note(at, "app", `Restored ${item.path}; it is assigned to you.`) };
});

const putBack = Effect.fn("SettleFolder.putBack")(function* (
  run: Run,
  planned: PlannedReading,
  at: string,
) {
  const outcome: Outcome = yield* planned.row === "yours"
    ? restoreAssigned(run, planned, at)
    : restoreLocked(run, planned, at);
  if (outcome.note === undefined) return outcome;
  const replaced: Outcome = replacing(run, planned);
  // The line that names the edit says all of it for a file without a decision.
  const isSaid = planned.row === "yours" && replaced.replacedEdit !== undefined;
  return isSaid ? replaced : { ...outcome, ...replaced };
});

const writeSaved = (run: Run, { item }: Reading) => restoreDecision(run, item).pipe(Effect.as({}));

/** A lockfile AI settles itself; the user's locked one and a due one are handled elsewhere. */
const isAiRebuild = ({ item }: Reading) =>
  item.decision === undefined || (item.decision.by === "ai" && !isRebuildDue(item));

const settleLockfile = (run: Run, planned: PlannedReading, at: string) => {
  if (isAiRebuild(planned) || isRebuildDue(planned.item)) return Effect.succeed({});
  if (isEdited(planned)) return restoreLocked(run, planned, at);
  return writeSaved(run, planned);
};

/** The actions that settle one item on its own; recording AI's results comes later. */
const settleInPlace = (run: Run, planned: PlannedReading, at: string) => {
  switch (planned.action) {
    case "put-back":
      return putBack(run, planned, at);
    case "write-saved":
      return writeSaved(run, planned);
    case "keep-fix":
      return planned.state.hasMarkers ? putBack(run, planned, at) : acceptFix(run, planned, at);
    case "rebuild":
      return settleLockfile(run, planned, at);
    case "follow":
      return Effect.succeed({ folder: folderResult(planned.item) });
    default:
      return Effect.succeed({});
  }
};

const collect = (outcomes: ReadonlyArray<Outcome>) => ({
  updates: new Map(
    outcomes.flatMap(({ update }) => (update === undefined ? [] : [[update.path, update]])),
  ),
  activity: outcomes.flatMap((outcome) => (outcome.note === undefined ? [] : [outcome.note])),
});

const choiceOf = (
  bytes: Uint8Array | null,
  sides: LoadedItem["sides"],
): "upstream" | "ours" | "custom" => {
  if (equalBytes(bytes, sides.upstream)) return "upstream";
  if (equalBytes(bytes, sides.ours)) return "ours";
  return "custom";
};

const skippedBy = (entry: LoadedItem, bytes: Uint8Array | null, choice: Decision["choice"]) => {
  if (choice === "upstream") return undefined;
  if (choice !== "ours") return skippedIn(entry, bytes);
  const labels = entry.kind === "text" ? upstreamLabels(entry.segments) : [];
  return { whole: true, labels };
};

type ResultReading = PlannedReading & { readonly entry: LoadedItem };

const settleResult = Effect.fn("SettleFolder.settleResult")(function* (
  run: Run,
  reading: ResultReading,
  at: string,
) {
  const { item, state, entry, action, contentChanged } = reading;
  // With markers an open item stays open, and a settled one is put back.
  if (state.hasMarkers) {
    return item.decision === undefined ? {} : yield* restoreMarked(run, reading, at);
  }
  // Only the index or the file moved: the decision already says what both should hold.
  if (item.decision !== undefined && !contentChanged) return yield* writeSaved(run, reading);
  const lost =
    action === "record-keeping-locks" && (yield* dropsLockedPick(run.runId, entry, state.bytes));
  if (lost) {
    yield* restoreDecision(run, item);
    const text = `Put ${item.path} back; AI's result lost a locked change.`;
    return { note: note(at, "app", text), ...replacing(run, reading) };
  }
  const result = yield* putResult(run, state.bytes);
  const choice = choiceOf(state.bytes, entry.sides);
  const skipped = skippedBy(entry, state.bytes, choice);
  yield* stageEdit(run, state);
  const decision = { choice, result, at, ...(skipped === undefined ? {} : { skipped }) };
  const update = yield* aiDecision(run.runId, item, decision);
  const before = item.decision;
  const isBack = before?.by === "ai" && before.choice !== "ours" && choice === "ours";
  const back = isBack ? { back: { path: item.path, earlier: before.result } } : {};
  return { update, folder: folderResult(update), ...back };
});

/** A command that shows the earlier text, which git holds since the app staged it. */
const describeEarlier = Effect.fn("SettleFolder.describeEarlier")(function* (
  run: Run,
  { path, earlier }: Replaced,
) {
  if (earlier === null) return `${path} (there was no file before)`;
  const store = yield* RunStore;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const id = blobSha(yield* store.getBlob(run.runId, earlier));
  const lookup = yield* driver
    .execute({
      operation: "SettleFolder.describeEarlier",
      cwd: run.forkCheckoutPath,
      args: ["cat-file", "-e", id],
      allowNonZeroExit: true,
    })
    .pipe(Effect.option);
  const isThere = Option.isSome(lookup) && lookup.value.exitCode === 0;
  return `${path} (${isThere ? `git show ${id.slice(0, 12)}` : "git cannot show the text from before"})`;
});

const isAiTurn = ({ ai }: Run) => ai?.state === "working" || ai?.state === "waiting";

const noteOverruled = Effect.fn("SettleFolder.noteOverruled")(function* (
  run: Run,
  outcomes: ReadonlyArray<Outcome>,
  at: string,
) {
  const overruled = outcomes.flatMap((outcome) => outcome.overruled ?? []);
  if (overruled.length === 0) return [];
  const files = yield* Effect.forEach(overruled, (each) => describeEarlier(run, each));
  const text = activityText.decidedChanged(nameFiles(files), {
    checkout: run.forkCheckoutPath,
    inAiTurn: run.ai?.state === "working",
  });
  return [note(at, "app", text)];
});

/** Nothing tells who put a file back, but outside a turn of AI it was hardly AI's change of mind. */
const noteBack = Effect.fn("SettleFolder.noteBack")(function* (
  run: Run,
  outcomes: ReadonlyArray<Outcome>,
  at: string,
) {
  const back = outcomes.flatMap((outcome) => outcome.back ?? []);
  if (back.length === 0) return [];
  if (isAiTurn(run)) {
    return [note(at, "app", activityText.nowOurs(nameFiles(back.map(({ path }) => path))))];
  }
  const files = yield* Effect.forEach(back, (each) => describeEarlier(run, each));
  return [note(at, "app", activityText.backAtOurs(nameFiles(files), run.forkCheckoutPath))];
});

const record = Effect.fn("SettleFolder.record")(function* (
  entries: Entries,
  { note: entry, replacedEdit }: Outcome,
) {
  if (entry !== undefined) yield* Ref.update(entries.notes, (all) => [...all, entry]);
  if (replacedEdit === undefined) return;
  yield* Ref.update(entries.replacedEdits, (all) => [...all, replacedEdit]);
});

const settleResults = Effect.fn("SettleFolder.settleResults")(function* (
  run: Run,
  readings: ReadonlyArray<PlannedReading>,
  entries: Entries,
) {
  const at = yield* timestamp;
  const loaded = yield* loadItems(
    run,
    readings.map(({ item }) => item),
  );
  const byPath = new Map(loaded.map((entry) => [entry.item.path, entry]));
  return yield* Effect.forEach(readings, (reading) => {
    const entry = byPath.get(reading.item.path);
    if (entry === undefined) {
      return Effect.fail(operationFailed(`The file ${reading.item.path} could not be read.`));
    }
    return Effect.tap(settleResult(run, { ...reading, entry }, at), (outcome) =>
      record(entries, outcome),
    );
  });
});

/** AI's lockfile text is never taken: the lockfile is regenerated, or left unresolved. */
const settleRebuild = Effect.fn("SettleFolder.settleRebuild")(function* (
  run: Run,
  item: Item,
  at: string,
) {
  const rebuilt = yield* tryRebuild(run);
  if (rebuilt.failure !== null) {
    yield* restorePrepared(run, [item.path]);
    const text = activityText.notRebuilt(item.path, rebuilt.failure.message);
    const entry = note(at, "app", text);
    if (item.decision === undefined) return { note: entry };
    return { update: withoutRebuild(item), note: entry };
  }
  const decision = { choice: "rebuild" as const, result: rebuilt.result, at };
  const update = yield* aiDecision(run.runId, item, decision);
  return { update, folder: folderResult(update) };
});

/** Waits until AI's manifests are settled: the lockfile is made from them. */
const rebuildPlanned = Effect.fn("SettleFolder.rebuildPlanned")(function* (
  run: Run,
  planned: ReadonlyArray<PlannedReading>,
  settled: ReadonlyArray<Outcome>,
) {
  const lockfile = planned.find(
    (reading) => reading.action === "rebuild" && isAiRebuild(reading),
  )?.item;
  const { updates } = collect(settled);
  const items = run.items.map((item) => updates.get(item.path) ?? item);
  if (lockfile === undefined || !manifestsSettled(items)) return [];
  return [yield* settleRebuild(run, lockfile, yield* timestamp)];
});

const refreshAfterSettle = Effect.fn("SettleFolder.refreshAfterSettle")(function* (
  run: Run,
  at: string,
) {
  const refreshed = yield* refreshLockfile(run).pipe(
    Effect.map((next) => ({ run: next, failure: null })),
    Effect.catchTags({
      MergeFailure: (failure) => latestAfterFailure(run, failure),
    }),
  );
  if (refreshed.failure === null) return refreshed.run;
  const text = activityText.lockfileNotRefreshed(refreshed.failure.message);
  return yield* saveNote(refreshed.run, note(at, "app", text));
});

const addEntries = (entries: Entries, added: ReadonlyArray<Activity>) =>
  Ref.update(entries.notes, (all) => [...all, ...added]);

interface PutBack {
  readonly paths: ReadonlySet<string>;
  readonly describe: (path: string) => string;
}

const noteEach = (entries: Entries, at: string, { paths, describe }: PutBack) =>
  addEntries(
    entries,
    [...paths].map((path) => note(at, "app", describe(path))),
  );

/** Finishes what an earlier save or lock left undone, before anything is read as an edit. */
const finishCutOff = Effect.fn("SettleFolder.finishCutOff")(function* (
  run: Run,
  entries: Entries,
  at: string,
) {
  const written = yield* writeBackSaved(run);
  yield* noteEach(entries, at, {
    paths: written,
    describe: (path) => `Wrote the saved result of ${path}; an earlier save was cut off.`,
  });
  // Writing a manifest back also saves that its lockfile is due.
  const store = yield* RunStore;
  const current = [...written].some(isManifest) ? yield* store.get(run.runId) : run;
  yield* noteEach(entries, at, {
    paths: yield* restoreLeftovers(current),
    describe: (path) => `Put ${path} back; an earlier lock was cut off.`,
  });
  return current;
});

const settleItems = Effect.fn("SettleFolder.settleItems")(function* (run: Run, entries: Entries) {
  const at = yield* timestamp;
  const finished = yield* finishCutOff(run, entries, at);
  const undrifted = yield* restoreUserDrift(finished, at);
  yield* Effect.forEach(undrifted, (outcome) => record(entries, outcome));
  const locked = yield* lockUserDecisions(finished, at);
  yield* addEntries(entries, locked.activity);
  const current = locked.run;
  const planned = yield* planItems(current);

  // A generator, so that the requirements of all actions add up.
  const inPlace = yield* Effect.forEach(planned, (reading) =>
    Effect.gen(function* () {
      const outcome: Outcome = yield* settleInPlace(current, reading, at);
      yield* record(entries, outcome);
      return outcome;
    }),
  );
  const resolved = yield* settleResults(
    current,
    planned.filter(({ action }) => action === "record" || action === "record-keeping-locks"),
    entries,
  );
  yield* addEntries(entries, yield* noteOverruled(current, inPlace, at));
  yield* addEntries(entries, yield* noteBack(current, resolved, at));
  const settled = [...inPlace, ...resolved];
  const rebuilt = yield* rebuildPlanned(current, planned, settled);
  yield* Effect.forEach(rebuilt, (outcome) => record(entries, outcome));
  const outcomes: ReadonlyArray<Outcome> = [...settled, ...rebuilt];
  // A lock that rebuilt it in this settle already read the manifest a fix wrote.
  const rebuiltByLock =
    lockfileRevision(run) !== lockfileRevision(current) && !current.items.some(isRebuildDue);
  const followed = rebuiltByLock ? [] : planned.filter(({ action }) => action === "follow");
  const changed = [...collect(settled).updates.keys(), ...followed.map(({ item }) => item.path)];
  // A lockfile rebuilt in this settle was made from these manifests.
  const manifestChanged = rebuilt.length === 0 && changed.some(isManifest);
  return { current, outcomes, manifestChanged };
});

const readEntries = Effect.fn("SettleFolder.readEntries")(function* (run: Run, entries: Entries) {
  const notes = yield* Ref.get(entries.notes);
  const edits = yield* Ref.get(entries.replacedEdits);
  const at = yield* timestamp;
  return [...editLines(run, edits).map((text) => note(at, "app", text)), ...notes];
});

const saveEntries = Effect.fn("SettleFolder.saveEntries")(function* (run: Run, entries: Entries) {
  const activity = yield* readEntries(run, entries);
  if (activity.length > 0) yield* saveRun(run, { updates: new Map(), activity });
});

/** A due lockfile to regenerate now; the user's older one was just tried by the lock. */
const isNewlyDue = (before: Run, item: Item) =>
  isRebuildDue(item) &&
  (item.decision?.by === "ai" ||
    !before.items.some((earlier) => earlier.path === item.path && isRebuildDue(earlier)));

export const settleFromFolder = Effect.fn("SettleFolder.settleFromFolder")(function* (run: Run) {
  const userCommit = yield* readUserCommit(run);
  if (userCommit !== null) {
    return yield* new MergeFailure({
      code: "invalid_state",
      message: userCommit.stopped.lines[0] ?? "The merge folder has a user's commit.",
    });
  }
  const entries: Entries = {
    notes: yield* Ref.make<ReadonlyArray<Activity>>([]),
    replacedEdits: yield* Ref.make<ReadonlyArray<string>>([]),
  };
  // What was restored stays restored, so the run says so even when a later step fails.
  const { current, outcomes, manifestChanged } = yield* settleItems(run, entries).pipe(
    Effect.tapError(() => saveEntries(run, entries)),
  );
  const { updates } = collect(outcomes);
  const activity = yield* readEntries(run, entries);
  const unchanged = updates.size === 0 && activity.length === 0 && !manifestChanged;
  const finish = manifestChanged ? { finish: withDueLockfile } : {};
  const { run: saved, moved } = unchanged
    ? { run: current, moved: new Set<string>() }
    : yield* saveRun(current, { updates, activity, ...finish });
  // After the save: cut off before it, the folder must not look like a lock of the user's.
  yield* applyResults(
    saved,
    outcomes.flatMap(({ folder }) =>
      folder === undefined || moved.has(folder.path) ? [] : [folder],
    ),
  );

  const due = saved.items.some((item) => isNewlyDue(current, item));
  if (!due || !manifestsSettled(saved.items)) return saved;
  return yield* refreshAfterSettle(saved, yield* timestamp);
});

const applyRebuild = Effect.fn("SettleFolder.applyRebuild")(function* (run: Run, item: Item) {
  const at = yield* timestamp;
  if (!manifestsSettled(run.items)) {
    const text = `${item.path} is rebuilt only after every manifest is decided.`;
    return yield* dropRebuild(run, item.path, [note(at, "app", text)]);
  }
  const rebuilt = yield* tryRebuild(run);
  if (rebuilt.failure !== null) {
    const text = activityText.notRebuilt(item.path, rebuilt.failure.message);
    return yield* dropRebuild(run, item.path, [note(at, "app", text)]);
  }
  yield* applyResults(run, [{ path: item.path, result: rebuilt.result }]);
  if (item.decision === undefined || item.decision.result === rebuilt.result) return run;
  const updated = withResult(item, item.decision, rebuilt.result);
  const updates = new Map([[item.path, updated]]);
  return (yield* saveRun(run, { updates, activity: [] })).run;
});

const chosenChanges = (item: Item) => item.changes.filter((change) => change.choice !== undefined);

/** The file the picks describe on the inputs they were made on; a change still open reads as the fork had it. */
const textOfPicks = Effect.fn("SettleFolder.textOfPicks")(function* (run: Run, item: Item) {
  const entry = yield* loadItem(run, item);
  if (entry.kind !== "text") return undefined;
  const picks = yield* readPicks(run.runId, item);
  const decisionOf = (change: MergeChange) => {
    const pick = picks.get(change.id);
    const decided = pick !== undefined && changeLines(change, pick) !== null;
    return decided ? pick : { id: change.id, choice: "ours" as const };
  };
  const bytes = buildResult({
    fork: entry.fork ?? parseFile(new Uint8Array()),
    segments: entry.segments,
    decisions: new Map(changesOf(entry.segments).map((change) => [change.id, decisionOf(change)])),
  });
  if (bytes === null) return undefined;
  const store = yield* RunStore;
  return yield* store.putBlob(run.runId, bytes);
});

/** What the user or AI saved, as one text. */
const savedText = (run: Run, item: Item) => {
  if (item.draft !== undefined) return Effect.succeed(item.draft);
  if (item.decision !== undefined) return Effect.succeed(item.decision.result ?? undefined);
  if (chosenChanges(item).length === 0) return Effect.undefined;
  return textOfPicks(run, item);
};

/**
 * An item whose inputs moved is undecided again. Picks alone stay while their changes all exist and one
 * is still open, or the page would count the item as decided. Anything else saved becomes the draft, so
 * that no pick outlives a text that holds more than it does.
 */
const reopenMoved = Effect.fn("SettleFolder.reopenMoved")(function* (
  run: Run,
  { previous, item }: { readonly previous: Item; readonly item: Item },
) {
  const reopened = {
    ...withoutAiAssignment(clearDecision(item)),
    revision: previous.revision + 1,
  } satisfies Item;
  const chosen = chosenChanges(item);
  const picksStay =
    previous.decision === undefined &&
    previous.draft === undefined &&
    chosen.length === chosenChanges(previous).length &&
    chosen.length < item.changes.length;
  if (picksStay) {
    const picks = yield* keepPicks(run.runId, item, idsOf(chosen));
    return picks === undefined ? reopened : { ...reopened, changes: item.changes, picks };
  }
  const draft = yield* savedText(run, previous);
  return draft === undefined ? reopened : { ...reopened, draft };
});

const hasWork = (item: Item) =>
  item.decision !== undefined ||
  item.draft !== undefined ||
  item.changes.some((change) => change.choice !== undefined);

const reapplyItem = Effect.fn("SettleFolder.reapplyItem")(function* (
  run: Run,
  { previous, entry }: { readonly previous: Item; readonly entry: LoadedItem },
  at: string,
) {
  const item = withChanges(entry);
  if (sameInputs(previous.inputs, item.inputs)) {
    if (sameChanges(previous.changes, item.changes)) return {};
    return { update: { ...item, revision: previous.revision + 1 } };
  }
  const update = yield* reopenMoved(run, { previous, item });
  if (!hasWork(previous)) return { update };
  const text = `Reopened ${item.path} because its inputs changed after the rebuild.`;
  return { update, note: note(at, "app", text) };
});

const applySettled = Effect.fn("SettleFolder.applySettled")(function* (run: Run) {
  const targets = run.items.filter(isSettled);
  const ordinary = targets
    .filter((item) => item.decision?.choice !== "rebuild")
    .sort((left, right) => Number(isManifest(right.path)) - Number(isManifest(left.path)));
  yield* applyResults(
    run,
    ordinary.map((item) => folderResult(item)),
  );
  const lockfile = targets.find((item) => item.decision?.choice === "rebuild");
  return lockfile === undefined ? run : yield* applyRebuild(run, lockfile);
});

export const reapply = Effect.fn("SettleFolder.reapply")(function* (run: Run) {
  const at = yield* timestamp;
  const inputs = yield* readInputs(
    run,
    run.items.map((item) => item.path),
  );
  const loaded = yield* loadItems(
    run,
    run.items.map((item) => ({ ...item, inputs: inputs.get(item.path) ?? item.inputs })),
  );
  const previous = new Map(run.items.map((item) => [item.path, item]));
  const outcomes = yield* Effect.forEach(loaded, (entry) => {
    const before = previous.get(entry.item.path) ?? entry.item;
    return reapplyItem(run, { previous: before, entry }, at);
  });
  const saved = yield* saveRun(run, collect(outcomes));
  return yield* applySettled(saved.run);
});

const reopen = Effect.fn("SettleFolder.reopen")(function* (
  run: Run,
  path: string,
  assigned: "ai" | "you",
) {
  const item = run.items.find((candidate) => candidate.path === path);
  if (item?.decision === undefined) {
    return yield* invalidState(`${path} has no decision to reopen.`);
  }
  yield* undoDecision(run, item);
  const cleared = Struct.omit(clearDecision(item), ["assigned"]);
  const draft = assigned === "you" ? (item.decision.result ?? undefined) : undefined;
  const updated = {
    ...cleared,
    assigned,
    ...(draft === undefined ? {} : { draft }),
    revision: item.revision + 1,
  } satisfies Item;
  const updates = new Map([[path, updated]]);
  return (yield* saveRun(run, { updates, activity: [] })).run;
});

export const reopenForAi = Effect.fn("SettleFolder.reopenForAi")(function* (
  run: Run,
  path: string,
) {
  return yield* reopen(run, path, "ai");
});

export const reopenForUser = Effect.fn("SettleFolder.reopenForUser")(function* (
  run: Run,
  path: string,
) {
  return yield* reopen(run, path, "you");
});
