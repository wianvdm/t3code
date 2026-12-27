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
import * as Struct from "effect/Struct";

import { LOCKFILE_PATH } from "../../../../../scripts/upstreamSync/core.ts";
import {
  applyResults,
  type FolderResult,
  type FolderState,
  isManifest,
  lockItems,
  readFolder,
  rebuildLockfile,
  refreshLockfile,
  restorePrepared,
} from "./applyDecisions.ts";
import { GitVcsDriver } from "../facade.server.ts";
import {
  type LoadedItem,
  loadItems,
  readInputs,
  readPicks,
  savePicks,
  withChanges,
} from "./itemContent.ts";
import { skippedLabels } from "./mergeResult.ts";
import { RunStore } from "./modules.ts";

type Decision = NonNullable<Item["decision"]>;
type Purpose = NonNullable<Run["ai"]>["purpose"];

/** What settling one item leaves to save. */
interface Outcome {
  readonly update?: Item;
  readonly note?: Activity;
}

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

const sideOf = (item: Item): FolderResult["side"] => {
  if (item.decision?.choice === "ours") return "ours";
  if (item.decision?.choice === "upstream") return "upstream";
  return undefined;
};

const folderResult = (item: Item): FolderResult => {
  const side = sideOf(item);
  const result = item.decision?.result ?? null;
  return { path: item.path, result, ...(side === undefined ? {} : { side }) };
};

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

/** A lockfile that is not regenerated keeps the user's choice unlocked, and loses AI's decision. */
const withoutRebuild = (item: Item): Item => {
  const open =
    item.decision?.by === "ai"
      ? withoutAiAssignment(Struct.omit(item, ["decision", "locked"]))
      : Struct.omit(item, ["locked"]);
  return { ...open, revision: item.revision + 1 };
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

const stage = Effect.fn("SettleFolder.stage")(function* (run: Run, path: string) {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const result = yield* driver
    .execute({
      operation: "SettleFolder.stage",
      cwd: run.worktreePath,
      args: ["add", "-A", "--", path],
    })
    .pipe(Effect.mapError(() => operationFailed(`The AI result for ${path} could not be staged.`)));
  if (result.exitCode !== 0) {
    return yield* operationFailed(`The AI result for ${path} could not be staged.`);
  }
});

/** applyResults takes only known index states, so AI's unstaged edit is staged first. */
const stageUnstaged = (run: Run, state: FolderState) =>
  state.index !== "prepared" && state.worktreeChanged ? stage(run, state.path) : Effect.void;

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

/** Picks of locked changes outlive AI's result; all others go with their choices. */
const lockedPicks = Effect.fn("SettleFolder.lockedPicks")(function* (
  runId: Run["runId"],
  item: Item,
) {
  const locked = new Set(item.changes.filter((change) => change.locked).map((change) => change.id));
  if (locked.size === 0) return undefined;
  const picks = yield* readPicks(runId, item);
  return yield* savePicks(runId, new Map([...picks].filter(([id]) => locked.has(id))));
});

const aiDecision = Effect.fn("SettleFolder.aiDecision")(function* (
  runId: Run["runId"],
  item: Item,
  decision: Omit<Decision, "by">,
) {
  const picks = yield* lockedPicks(runId, item);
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

const restoreDecision = Effect.fn("SettleFolder.restoreDecision")(function* (run: Run, item: Item) {
  yield* restorePrepared(run, [item.path]);
  yield* applyResults(run, [folderResult(item)]);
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
  if (locked.failure === null) return { run: locked.run, activity: [] };
  const text = `Some decisions could not be locked: ${locked.failure.message}`;
  return { run: locked.run, activity: [note(at, "app", text)] };
});

const lockedAction = ({ state, contentChanged }: Reading, purpose: Purpose): Action => {
  if (state.index === "result" && !state.worktreeChanged && !contentChanged) return "keep";
  return purpose === "items" || state.hasMarkers ? "restoreLocked" : "acceptFix";
};

const openAction = ({ item, state, contentChanged }: Reading): Action => {
  if (item.assigned === "you" && item.decision === undefined) {
    return changedOnDisk(state) ? "restoreAssigned" : "keep";
  }
  if (item.decision?.by === "you") return "keep";
  if (item.decision !== undefined && !contentChanged) return "keep";
  if (item.canRebuild === true && item.decision === undefined && changedOnDisk(state)) {
    return "rebuild";
  }
  if (state.hasMarkers) return item.decision === undefined ? "keep" : "restoreMarked";
  return changedOnDisk(state) ? "resolve" : "keep";
};

const planItems = Effect.fn("SettleFolder.planItems")(function* (run: Run) {
  const states = yield* readFolder(run, run.items);
  const results = yield* readResults(run, run.items);
  const purpose = run.ai?.purpose ?? "items";
  const open = run.items.filter((item) => item.draft === undefined);
  return yield* Effect.forEach(open, (item): Effect.Effect<PlannedReading, MergeFailure> => {
    const state = states.get(item.path);
    if (state === undefined) {
      return Effect.fail(operationFailed(`The file ${item.path} could not be settled.`));
    }
    const previous = results.get(item.path);
    const contentChanged = previous !== undefined && !equalBytes(previous, state.bytes);
    const reading = { item, state, contentChanged };
    const locked = item.locked === true && item.decision !== undefined;
    const action = locked ? lockedAction(reading, purpose) : openAction(reading);
    return Effect.succeed({ ...reading, action });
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
  yield* stageUnstaged(run, state);
  const result = yield* putResult(run, state.bytes);
  yield* applyResults(run, [{ ...folderResult(item), result }]);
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
  const result = yield* putResult(run, state.bytes);
  const choice = choiceOf(state.bytes, entry.sides);
  const skipped = skippedBy(entry, state.bytes, choice);
  yield* stageUnstaged(run, state);
  const side = choice === "custom" ? {} : { side: choice };
  yield* applyResults(run, [{ path: item.path, result, ...side }]);
  const decision = { choice, result, at, ...(skipped === undefined ? {} : { skipped }) };
  return { update: yield* aiDecision(run.runId, item, decision) };
});

const settleResults = Effect.fn("SettleFolder.settleResults")(function* (
  run: Run,
  readings: ReadonlyArray<Reading>,
  at: string,
) {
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
    return settleResult(run, { ...reading, entry }, at);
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
    return { note: note(at, "app", text) };
  }
  yield* applyResults(run, [{ path: item.path, result: rebuilt.result }]);
  const decision = { choice: "rebuild" as const, result: rebuilt.result, at };
  return { update: yield* aiDecision(run.runId, item, decision) };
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

export const settleFromFolder = Effect.fn("SettleFolder.settleFromFolder")(function* (run: Run) {
  const at = yield* timestamp;
  const drift = yield* restoreUserDrift(run, at);
  const locked = yield* lockUserDecisions(run, at);
  const current = locked.run;
  const planned = yield* planItems(current);

  const inPlace = yield* Effect.forEach(planned, (reading) => settleInPlace(current, reading, at));
  const resolved = yield* settleResults(
    current,
    planned.filter(({ action }) => action === "resolve"),
    at,
  );
  const settled = [...inPlace, ...resolved];
  const rebuilt = yield* rebuildPlanned(current, planned, settled);
  const all = collect([...settled, ...rebuilt]);
  const activity = [...drift, ...locked.activity, ...all.activity];
  const saved =
    all.updates.size > 0 || activity.length > 0
      ? yield* saveRun(current, all.updates, activity)
      : current;

  // At most one regeneration per settle: locking may already have run it.
  const regenerated = rebuilt.length > 0 || lockfileRevision(run) !== lockfileRevision(current);
  const manifestSettledNow = [...all.updates.keys()].some(isManifest);
  if (regenerated || !manifestSettledNow || !manifestsSettled(saved.items)) return saved;
  return yield* refreshAfterSettle(saved, at);
});

const dropRebuild = Effect.fn("SettleFolder.dropRebuild")(function* (
  run: Run,
  item: Item,
  activity: Activity,
) {
  yield* restorePrepared(run, [item.path]);
  return yield* saveRun(run, new Map([[item.path, withoutRebuild(item)]]), [activity]);
});

const applyRebuild = Effect.fn("SettleFolder.applyRebuild")(function* (run: Run, item: Item) {
  const at = yield* timestamp;
  if (!manifestsSettled(run.items)) {
    const text = `${item.path} is rebuilt only after every manifest is decided.`;
    return yield* dropRebuild(run, item, note(at, "app", text));
  }
  const rebuilt = yield* tryRebuild(run);
  if (rebuilt.failure !== null) {
    const text = `Could not rebuild ${item.path}: ${rebuilt.failure.message}`;
    return yield* dropRebuild(run, item, note(at, "app", text));
  }
  yield* applyResults(run, [{ path: item.path, result: rebuilt.result }]);
  if (item.decision === undefined || item.decision.result === rebuilt.result) return run;
  const updated = withResult(item, item.decision, rebuilt.result);
  return yield* saveRun(run, new Map([[item.path, updated]]), []);
});

/** An item whose inputs moved is undecided again; what the user had stays as a draft. */
const reopenMoved = (item: Item): Item => {
  const draft = item.draft ?? item.decision?.result ?? undefined;
  return {
    ...withoutAiAssignment(clearDecision(item)),
    ...(draft === undefined ? {} : { draft }),
    revision: item.revision + 1,
  };
};

const hasWork = (item: Item) =>
  item.decision !== undefined ||
  item.draft !== undefined ||
  item.changes.some((change) => change.choice !== undefined);

const reapplyItem = (previous: Item, item: Item, at: string): Outcome => {
  if (sameInputs(previous.inputs, item.inputs)) {
    if (sameChanges(previous.changes, item.changes)) return {};
    return { update: { ...item, revision: previous.revision + 1 } };
  }
  const update = reopenMoved(item);
  if (!hasWork(previous)) return { update };
  const text = `Reopened ${item.path} because its inputs changed after the rebuild.`;
  return { update, note: note(at, "app", text) };
};

const applySettled = Effect.fn("SettleFolder.applySettled")(function* (run: Run) {
  const targets = run.items.filter(isSettled);
  const ordinary = targets
    .filter((item) => item.decision?.choice !== "rebuild")
    .sort((left, right) => Number(isManifest(right.path)) - Number(isManifest(left.path)));
  yield* applyResults(run, ordinary.map(folderResult));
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
  const { updates, activity } = collect(
    loaded.map((entry) => {
      const item = withChanges(entry);
      return reapplyItem(previous.get(item.path) ?? entry.item, item, at);
    }),
  );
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
