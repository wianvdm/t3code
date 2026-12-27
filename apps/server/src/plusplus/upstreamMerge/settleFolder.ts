import {
  ACTIVITY_LIMIT,
  type Activity,
  type Item,
  MergeFailure,
  type Run,
  type Sha,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Struct from "effect/Struct";

import { LOCKFILE_PATH } from "../../../../../scripts/upstreamSync/core.ts";
import {
  applyResults,
  dropRebuild,
  type FolderResult,
  folderResult,
  type FolderState,
  isManifest,
  lockItems,
  readFolder,
  rebuildLockfile,
  refreshLockfile,
  restoreLeftovers,
  restorePrepared,
  stagePaths,
  withoutRebuild,
} from "./applyDecisions.ts";
import {
  type LoadedItem,
  loadItems,
  readInputs,
  readPicks,
  savePicks,
  withChanges,
} from "./itemContent.ts";
import { changeLines, changesOf, parseFile, skippedLabels } from "./mergeResult.ts";
import { RunStore } from "./modules.ts";

type Decision = NonNullable<Item["decision"]>;
type Purpose = NonNullable<Run["ai"]>["purpose"];

/** What settling one item leaves to save, and to write into the folder after the save. */
interface Outcome {
  readonly update?: Item;
  readonly note?: Activity;
  readonly folder?: FolderResult;
}

/** The activity of the settle so far, kept for a settle that fails halfway. */
type Entries = Ref.Ref<ReadonlyArray<Activity>>;

interface Reading {
  readonly item: Item;
  readonly state: FolderState;
  readonly contentChanged: boolean;
}

type Action =
  | "keep"
  | "restoreLocked"
  | "acceptFix"
  | "restoreAssigned"
  | "restoreMarked"
  | "rebuild"
  | "resolve";

interface PlannedReading extends Reading {
  readonly action: Action;
}

/** What the whole AI turn says about one reading. */
interface Turn {
  readonly purpose: Purpose;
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

const manifestsSettled = (items: ReadonlyArray<Item>) =>
  items.every((item) => !isManifest(item.path) || isSettled(item));

const lockfileRevision = (run: Run) =>
  run.items.find((item) => item.path === LOCKFILE_PATH && item.decision?.choice === "rebuild")
    ?.revision;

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

const saveRun = Effect.fn("SettleFolder.saveRun")(function* (
  run: Run,
  updates: ReadonlyMap<string, Item>,
  activity: ReadonlyArray<Activity>,
) {
  const store = yield* RunStore;
  return yield* store.change(run.runId, {}, (current) => ({
    ...current,
    items: current.items.map((item) => updates.get(item.path) ?? item),
    activity: [...current.activity, ...activity].slice(-ACTIVITY_LIMIT),
  }));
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

const changedOnDisk = (state: FolderState) => state.index === "other" || state.worktreeChanged;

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

const holdsRun = (lines: ReadonlyArray<string>, wanted: ReadonlyArray<string>) =>
  wanted.length === 0 ||
  lines.some((_, start) => wanted.every((line, offset) => lines[start + offset] === line));

const dropsLockedPick = Effect.fn("SettleFolder.dropsLockedPick")(function* (
  runId: Run["runId"],
  entry: LoadedItem,
  bytes: Uint8Array | null,
) {
  const locked = lockedIds(entry.item);
  if (entry.kind !== "text" || locked.size === 0) return false;
  const picks = yield* readPicks(runId, entry.item);
  const lines = parseFile(bytes ?? new Uint8Array()).lines;
  return changesOf(entry.segments).some((change) => {
    const pick = locked.has(change.id) ? picks.get(change.id) : undefined;
    const wanted = pick === undefined ? null : changeLines(change, pick);
    return wanted !== null && !holdsRun(lines, wanted);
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

/** Puts back what the run says the file holds: its decision, or the state before AI. */
const restoreDecision = Effect.fn("SettleFolder.restoreDecision")(function* (run: Run, item: Item) {
  yield* restorePrepared(run, [item.path]);
  if (item.decision !== undefined) yield* applyResults(run, [folderResult(item)]);
});

type RebuildAttempt =
  | { readonly result: Sha; readonly failure: null }
  | { readonly result: null; readonly failure: MergeFailure };

const tryRebuild = Effect.fn("SettleFolder.tryRebuild")(function* (run: Run) {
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

const restoreUserDrift = Effect.fn("SettleFolder.restoreUserDrift")(function* (
  run: Run,
  at: string,
) {
  const states = yield* readFolder(run, run.items);
  const drifted = run.items
    .filter(
      (item) =>
        !item.locked && item.decision?.by === "you" && states.get(item.path)?.index === "other",
    )
    .map((item) => item.path);
  const restored = yield* restorePrepared(run, drifted);
  return drifted
    .filter((path) => restored.has(path))
    .map((path) =>
      note(at, "app", `Restored your decision for ${path} after AI changed its staged result.`),
    );
});

const alreadyNoted = (run: Run, failure: MergeFailure) =>
  run.activity.at(-1)?.text.endsWith(failure.message) === true;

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
  const text = `Some decisions could not be locked: ${locked.failure.message}`;
  return { run: locked.run, activity: [note(at, "app", text)] };
});

/** A regenerated lockfile whose manifests AI edited is made again, never taken from AI. */
const isOutdatedRebuild = (item: Item, turn: Turn) =>
  item.canRebuild === true && item.decision?.choice === "rebuild" && turn.manifestEdited;

const lockedAction = ({ item, state, contentChanged }: Reading, turn: Turn): Action => {
  if (state.index === "result" && !state.worktreeChanged && !contentChanged) return "keep";
  if (turn.purpose === "items" || state.hasMarkers) return "restoreLocked";
  return isOutdatedRebuild(item, turn) ? "restoreLocked" : "acceptFix";
};

// A conflicted file as the rules or a restore left it is no edit of AI's.
const needsRebuild = ({ item, state }: Reading, turn: Turn) => {
  if (item.canRebuild !== true || !changedOnDisk(state)) return false;
  if (state.index === "prepared" && state.hasMarkers) return false;
  return item.decision === undefined || turn.purpose === "items" || isOutdatedRebuild(item, turn);
};

const openAction = (reading: Reading, turn: Turn): Action => {
  const { item, state, contentChanged } = reading;
  if (item.assigned === "you" && item.decision === undefined) {
    return changedOnDisk(state) ? "restoreAssigned" : "keep";
  }
  if (item.decision?.by === "you") return "keep";
  if (item.decision !== undefined && !contentChanged) return "keep";
  if (needsRebuild(reading, turn)) return "rebuild";
  if (state.hasMarkers) return item.decision === undefined ? "keep" : "restoreMarked";
  return changedOnDisk(state) ? "resolve" : "keep";
};

const editsManifest = ({ item, state, contentChanged }: Reading) =>
  isManifest(item.path) &&
  (contentChanged || (item.decision === undefined && changedOnDisk(state)));

const plan = (reading: Reading, turn: Turn): PlannedReading => {
  const locked = reading.item.locked === true && reading.item.decision !== undefined;
  const action = locked ? lockedAction(reading, turn) : openAction(reading, turn);
  return { ...reading, action };
};

const planItems = Effect.fn("SettleFolder.planItems")(function* (run: Run) {
  const states = yield* readFolder(run, run.items);
  const results = yield* readResults(run, run.items);
  const purpose = run.ai?.purpose ?? "items";
  // A draft keeps an item open, but the folder of the user's item is put back all the same.
  const open = run.items.filter((item) => item.draft === undefined || item.assigned === "you");
  const readings = yield* Effect.forEach(open, (item): Effect.Effect<Reading, MergeFailure> => {
    const state = states.get(item.path);
    if (state === undefined) {
      return Effect.fail(operationFailed(`The file ${item.path} could not be settled.`));
    }
    const previous = results.get(item.path);
    const contentChanged = previous !== undefined && !equalBytes(previous, state.bytes);
    return Effect.succeed({ item, state, contentChanged });
  });
  const turn = { purpose, manifestEdited: readings.some(editsManifest) };
  return readings.map((reading) => plan(reading, turn));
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
  { item }: Reading,
  at: string,
) {
  yield* restoreDecision(run, item);
  return { note: note(at, "app", `Restored ${item.path}; AI left conflict markers.`) };
});

const acceptFix = Effect.fn("SettleFolder.acceptFix")(function* (
  run: Run,
  { item, state }: Reading,
  at: string,
) {
  yield* stageEdit(run, state);
  const result = yield* putResult(run, state.bytes);
  yield* applyResults(run, [folderResult(item, result)]);
  const labels = failedCheckLabels(run, item.path).join(", ");
  const entry = note(at, "ai", `AI updated ${item.path} for ${labels}.`);
  if (item.decision === undefined || item.decision.result === result) return { note: entry };
  return { update: withResult(item, item.decision, result), note: entry };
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

/** The actions that settle one item on its own; `rebuild` and `resolve` come later. */
const settleInPlace = (run: Run, planned: PlannedReading, at: string) => {
  switch (planned.action) {
    case "restoreLocked":
      return restoreLocked(run, planned, at);
    case "restoreMarked":
      return restoreMarked(run, planned, at);
    case "acceptFix":
      return acceptFix(run, planned, at);
    case "restoreAssigned":
      return restoreAssigned(run, planned, at);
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

const leftOutLabels = (entry: LoadedItem, bytes: Uint8Array | null, choice: Decision["choice"]) => {
  if (entry.kind !== "text") return entry.item.changes.map((change) => change.label);
  if (choice !== "ours") return skippedLabels(entry.segments, bytes ?? new Uint8Array());
  return entry.segments.flatMap((segment) => ("change" in segment ? [segment.change.label] : []));
};

const skippedBy = (entry: LoadedItem, bytes: Uint8Array | null, choice: Decision["choice"]) => {
  if (choice === "upstream") return undefined;
  const labels = leftOutLabels(entry, bytes, choice);
  if (choice === "ours") return { whole: true, labels };
  return labels.length === 0 ? undefined : { whole: false, labels };
};

const settleResult = Effect.fn("SettleFolder.settleResult")(function* (
  run: Run,
  { item, state, entry }: Reading & { readonly entry: LoadedItem },
  at: string,
) {
  if (yield* dropsLockedPick(run.runId, entry, state.bytes)) {
    yield* restoreDecision(run, item);
    const text = `Put ${item.path} back; AI's result lost a locked change.`;
    return { note: note(at, "app", text) };
  }
  const result = yield* putResult(run, state.bytes);
  const choice = choiceOf(state.bytes, entry.sides);
  const skipped = skippedBy(entry, state.bytes, choice);
  yield* stageEdit(run, state);
  const decision = { choice, result, at, ...(skipped === undefined ? {} : { skipped }) };
  const update = yield* aiDecision(run.runId, item, decision);
  return { update, folder: folderResult(update) };
});

const record = (entries: Entries, { note: entry }: Outcome) =>
  entry === undefined ? Effect.void : Ref.update(entries, (all) => [...all, entry]);

const settleResults = Effect.fn("SettleFolder.settleResults")(function* (
  run: Run,
  readings: ReadonlyArray<Reading>,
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
    const text = `Could not rebuild ${item.path}: ${rebuilt.failure.message}`;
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
  const lockfile = planned.find(({ action }) => action === "rebuild")?.item;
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
  const text = `Could not refresh the lockfile: ${refreshed.failure.message}`;
  return yield* saveRun(refreshed.run, new Map(), [note(at, "app", text)]);
});

const settleItems = Effect.fn("SettleFolder.settleItems")(function* (run: Run, entries: Entries) {
  const at = yield* timestamp;
  yield* restoreLeftovers(run);
  yield* Ref.set(entries, yield* restoreUserDrift(run, at));
  const locked = yield* lockUserDecisions(run, at);
  yield* Ref.update(entries, (all) => [...all, ...locked.activity]);
  const current = locked.run;
  const planned = yield* planItems(current);

  const inPlace = yield* Effect.forEach(planned, (reading) =>
    Effect.tap(settleInPlace(current, reading, at), (outcome: Outcome) => record(entries, outcome)),
  );
  const resolved = yield* settleResults(
    current,
    planned.filter(({ action }) => action === "resolve"),
    entries,
  );
  const settled = [...inPlace, ...resolved];
  const rebuilt = yield* rebuildPlanned(current, planned, settled);
  yield* Effect.forEach(rebuilt, (outcome) => record(entries, outcome));
  const outcomes: ReadonlyArray<Outcome> = [...settled, ...rebuilt];
  return { current, outcomes, rebuilt: rebuilt.length > 0 };
});

const saveEntries = Effect.fn("SettleFolder.saveEntries")(function* (run: Run, entries: Entries) {
  const activity = yield* Ref.get(entries);
  if (activity.length > 0) yield* saveRun(run, new Map(), activity);
});

export const settleFromFolder = Effect.fn("SettleFolder.settleFromFolder")(function* (run: Run) {
  const entries = yield* Ref.make<ReadonlyArray<Activity>>([]);
  // What was restored stays restored, so the run says so even when a later step fails.
  const { current, outcomes, rebuilt } = yield* settleItems(run, entries).pipe(
    Effect.tapError(() => saveEntries(run, entries)),
  );
  const { updates } = collect(outcomes);
  const activity = yield* Ref.get(entries);
  const saved =
    updates.size > 0 || activity.length > 0 ? yield* saveRun(current, updates, activity) : current;
  // After the save: cut off before it, the folder must not look like a lock of the user's.
  yield* applyResults(
    saved,
    outcomes.flatMap(({ folder }) => (folder === undefined ? [] : [folder])),
  );

  // At most one regeneration per settle: locking may already have run it.
  const regenerated = rebuilt || lockfileRevision(run) !== lockfileRevision(current);
  const manifestSettledNow = [...updates.keys()].some(isManifest);
  if (regenerated || !manifestSettledNow || !manifestsSettled(saved.items)) return saved;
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
    const text = `Could not rebuild ${item.path}: ${rebuilt.failure.message}`;
    return yield* dropRebuild(run, item.path, [note(at, "app", text)]);
  }
  yield* applyResults(run, [{ path: item.path, result: rebuilt.result }]);
  if (item.decision === undefined || item.decision.result === rebuilt.result) return run;
  const updated = withResult(item, item.decision, rebuilt.result);
  return yield* saveRun(run, new Map([[item.path, updated]]), []);
});

/** Choices of changes that still exist stay only while the item has one left to decide. */
const undecideMoved = Effect.fn("SettleFolder.undecideMoved")(function* (
  runId: Run["runId"],
  item: Item,
) {
  const cleared = clearDecision(item);
  const chosen = item.changes.filter((change) => change.choice !== undefined);
  if (chosen.length === item.changes.length) return cleared;
  const picks = yield* keepPicks(runId, item, idsOf(chosen));
  return picks === undefined ? cleared : { ...cleared, changes: item.changes, picks };
});

/** An item whose inputs moved is undecided again; what the user had stays as a draft. */
const reopenMoved = Effect.fn("SettleFolder.reopenMoved")(function* (
  runId: Run["runId"],
  item: Item,
) {
  const draft = item.draft ?? item.decision?.result ?? undefined;
  return {
    ...withoutAiAssignment(yield* undecideMoved(runId, item)),
    ...(draft === undefined ? {} : { draft }),
    revision: item.revision + 1,
  } satisfies Item;
});

const hasWork = (item: Item) =>
  item.decision !== undefined ||
  item.draft !== undefined ||
  item.changes.some((change) => change.choice !== undefined);

const reapplyItem = Effect.fn("SettleFolder.reapplyItem")(function* (
  runId: Run["runId"],
  { previous, item }: { readonly previous: Item; readonly item: Item },
  at: string,
) {
  if (sameInputs(previous.inputs, item.inputs)) {
    if (sameChanges(previous.changes, item.changes)) return {};
    return { update: { ...item, revision: previous.revision + 1 } };
  }
  const update = yield* reopenMoved(runId, item);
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
    const item = withChanges(entry);
    return reapplyItem(run.runId, { previous: previous.get(item.path) ?? entry.item, item }, at);
  });
  const { updates, activity } = collect(outcomes);
  return yield* applySettled(yield* saveRun(run, updates, activity));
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
  yield* restorePrepared(run, [path]);
  const cleared = Struct.omit(clearDecision(item), ["assigned"]);
  const draft = assigned === "you" ? (item.decision.result ?? undefined) : undefined;
  const updated = {
    ...cleared,
    assigned,
    ...(draft === undefined ? {} : { draft }),
    revision: item.revision + 1,
  } satisfies Item;
  return yield* saveRun(run, new Map([[path, updated]]), []);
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
