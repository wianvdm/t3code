import {
  type ChangeChoice,
  type ChangeDecision,
  type Choice,
  type DecideInput,
  type DecideManyInput,
  type Item,
  type ItemDecision,
  type ItemKind,
  MergeFailure,
  type Run,
  type RunId,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type { GitVcsDriver, ProcessRunner } from "../facade.server.ts";
import { lockItems } from "./applyDecisions.ts";
import {
  contentOf,
  loadItem,
  loadItems,
  type LoadedItem,
  readPicks,
  savePicks,
  withChanges,
} from "./itemContent.ts";
import {
  buildResult,
  changeLines,
  changesOf,
  hasConflictMarkers,
  type MergeChange,
  parseFile,
  resultFromText,
  sameLines,
  type Segment,
  skippedLabels,
  upstreamLabels,
} from "./mergeResult.ts";
import { DecisionsModule, RunStore, type Script } from "./modules.ts";
import { reapply, reopenForAi, reopenForUser, settleFromFolder } from "./settleFolder.ts";

type DecisionsServices =
  | RunStore
  | Script
  | GitVcsDriver.GitVcsDriver
  | ProcessRunner.ProcessRunner
  | FileSystem.FileSystem
  | Path.Path;

type TextItem = Extract<LoadedItem, { kind: "text" }>;
type Picks = ReadonlyMap<string, ChangeDecision>;
type Skipped = ItemDecision["skipped"];

/** What an accepted choice leaves on the item. */
interface Saved {
  readonly picks: Picks;
  readonly decision?: ItemDecision;
  readonly draft?: string;
  readonly assigned?: "ai";
}

const CHOICES_BY_KIND: Record<ItemKind, ReadonlyArray<Choice>> = {
  "both-changed": ["upstream", "ours", "both"],
  "needs-place": ["upstream"],
  "upstream-deleted": ["ours", "upstream"],
  "fork-test": ["reapply", "upstream"],
  generated: [],
};

const NO_PICKS: Picks = new Map();
const isMergeFailure = Schema.is(MergeFailure);

const invalidState = (message: string) => new MergeFailure({ code: "invalid_state", message });
const locked = () =>
  new MergeFailure({ code: "locked", message: "This choice can no longer change." });
const stale = () =>
  new MergeFailure({ code: "stale", message: "This item changed. Look at it again." });

const isRemoved = (item: Item) => item.kind === "upstream-deleted" || item.upstreamDeleted === true;

const changesIn = (loaded: LoadedItem): ReadonlyArray<MergeChange> =>
  loaded.kind === "text" ? changesOf(loaded.segments) : [];

const lockedPicks = (item: Item, picks: Picks): Picks =>
  new Map(
    item.changes.flatMap((change) => {
      const pick = change.locked ? picks.get(change.id) : undefined;
      return pick === undefined ? [] : [[change.id, pick] as const];
    }),
  );

const allowedChoices = (loaded: LoadedItem): ReadonlyArray<Choice> => {
  const { item } = loaded;
  const rebuild: ReadonlyArray<Choice> = item.canRebuild ? ["rebuild"] : [];
  if (loaded.kind !== "text") return ["upstream", "ours", ...rebuild];
  if (isRemoved(item)) return ["ours", "upstream"];
  if (item.kind === "generated" && item.canRebuild) return ["rebuild", "ours"];
  return CHOICES_BY_KIND[item.kind];
};

/** Only here does a whole choice apply change by change; elsewhere it takes one side's file. */
const isPerChange = (item: Item) => item.kind === "both-changed" && !isRemoved(item);

/** The three-way merge, where the fork wins wherever both sides changed. */
const reapplyChoice = ({ ours, base }: MergeChange) =>
  sameLines(ours, base) ? "upstream" : "ours";

const picksForWhole = (
  loaded: TextItem,
  choice: Exclude<Choice, "custom" | "rebuild">,
  kept: Picks,
): Picks =>
  new Map([
    ...changesIn(loaded).map((change) => {
      const applied = choice === "reapply" ? reapplyChoice(change) : choice;
      return [change.id, { id: change.id, choice: applied }] as const;
    }),
    ...kept,
  ]);

const buildFrom = (loaded: TextItem, picks: Picks) =>
  buildResult({
    fork: loaded.fork ?? parseFile(new Uint8Array()),
    segments: loaded.segments,
    decisions: picks,
  });

const takesMissingSide = ({ sides }: TextItem, { choice }: ChangeDecision) =>
  (choice === "ours" && sides.ours === null) || (choice === "upstream" && sides.upstream === null);

/** Without a fork file there is nothing to merge into, so upstream's bytes stay as they are. */
const takesUpstreamFile = ({ sides }: TextItem, picks: Picks) =>
  sides.ours === null &&
  [...picks.values()].every(({ choice }) => choice === "upstream" || choice === "both");

/** A missing side is the file's only change, so taking it removes the file. */
const buildFromPicks = (loaded: TextItem, picks: Picks) => {
  if ([...picks.values()].some((pick) => takesMissingSide(loaded, pick))) return null;
  if (takesUpstreamFile(loaded, picks)) return loaded.sides.upstream;
  return buildFrom(loaded, picks);
};

/** With nothing to choose between, a side is its own file, byte for byte. */
const takesSideFile = (loaded: TextItem, choice: Choice) => {
  if (choice === "reapply") return false;
  if (!isPerChange(loaded.item)) return true;
  return choice !== "both" && changesIn(loaded).length === 0;
};

/** Null when the file is gone, or for `rebuild` not built yet. */
const wholeResult = (loaded: LoadedItem, choice: Choice, kept: Picks): Uint8Array | null => {
  if (choice === "rebuild" || choice === "custom") return null;
  const side = choice === "upstream" ? loaded.sides.upstream : loaded.sides.ours;
  if (loaded.kind !== "text") return side;
  if (takesSideFile(loaded, choice)) return side;
  if (side === null && choice !== "both") return null;
  return buildFromPicks(loaded, picksForWhole(loaded, choice, kept));
};

const leftOut = (segments: ReadonlyArray<Segment>, result: Uint8Array | null): Skipped => {
  const labels = skippedLabels(segments, result ?? new Uint8Array());
  return labels.length === 0 ? undefined : { whole: false, labels };
};

const skippedBy = (loaded: LoadedItem, choice: Choice, result: Uint8Array | null): Skipped => {
  if (choice === "ours") {
    return { whole: true, labels: loaded.kind === "text" ? upstreamLabels(loaded.segments) : [] };
  }
  if (loaded.kind !== "text") return undefined;
  if (choice === "custom" || choice === "reapply") return leftOut(loaded.segments, result);
  return undefined;
};

/** The whole choice that every change has, else `custom`. */
const commonChoice = (loaded: TextItem, picks: Picks): ChangeChoice => {
  const [first, ...others] = new Set(
    changesIn(loaded).map((change) => picks.get(change.id)?.choice),
  );
  return first === undefined || others.length > 0 ? "custom" : first;
};

/** Locked changes keep their side, so a whole choice over them may end as more than one. */
const choiceOverLocked = (loaded: LoadedItem, choice: Choice, kept: Picks): Choice => {
  if (kept.size === 0 || loaded.kind !== "text") return choice;
  if (choice === "rebuild" || choice === "custom") return choice;
  return commonChoice(loaded, picksForWhole(loaded, choice, kept));
};

const decisionOf = Effect.fn("UpstreamMergeDecisions.decisionOf")(function* (
  runId: RunId,
  input: {
    readonly choice: Choice;
    readonly result: Uint8Array | null;
    readonly skipped: Skipped;
  },
) {
  const store = yield* RunStore;
  const result = input.result === null ? null : yield* store.putBlob(runId, input.result);
  return {
    by: "you",
    choice: input.choice,
    result,
    at: DateTime.formatIso(yield* DateTime.now),
    ...(input.skipped === undefined ? {} : { skipped: input.skipped }),
  } satisfies ItemDecision;
});

const decideWhole = Effect.fn("UpstreamMergeDecisions.decideWhole")(function* (
  runId: RunId,
  loaded: LoadedItem,
  choice: Choice,
) {
  const { item } = loaded;
  if (!allowedChoices(loaded).includes(choice)) {
    return yield* invalidState(`That choice is not possible for ${item.path}.`);
  }
  const kept = lockedPicks(item, yield* readPicks(runId, item));
  // A whole file of one side would overwrite what is locked.
  if (kept.size > 0 && !isPerChange(item)) return yield* locked();
  const result = wholeResult(loaded, choice, kept);
  const made = choiceOverLocked(loaded, choice, kept);
  const skipped = skippedBy(loaded, made, result);
  const decision = yield* decisionOf(runId, { choice: made, result, skipped });
  return { picks: kept, decision } satisfies Saved;
});

/** The pick to save, or null when the change is undecided with it. */
const pickOf = (item: Item, change: MergeChange, patch: ChangeDecision): ChangeDecision | null => {
  const blank = patch.choice === "custom" && patch.text?.trim() === "";
  if (blank) return item.kind === "needs-place" ? null : { ...patch, text: "" };
  return changeLines(change, patch) === null ? null : patch;
};

const patchPicks = Effect.fnUntraced(function* (
  loaded: TextItem,
  saved: Picks,
  patches: ReadonlyArray<ChangeDecision>,
) {
  const picks = new Map(saved);
  const changes = new Map(changesIn(loaded).map((change) => [change.id, change]));
  const lockedIds = new Set(
    loaded.item.changes.filter((change) => change.locked).map((change) => change.id),
  );
  for (const patch of patches) {
    const change = changes.get(patch.id);
    if (change === undefined) return yield* stale();
    if (lockedIds.has(patch.id)) return yield* locked();
    const pick = pickOf(loaded.item, change, patch);
    if (pick === null) picks.delete(patch.id);
    else picks.set(patch.id, pick);
  }
  return picks;
});

/** The saved picks, after a whole choice was spread over the changes so that a patch keeps it. */
const startingPicks = Effect.fn("UpstreamMergeDecisions.startingPicks")(function* (
  runId: RunId,
  loaded: TextItem,
) {
  const saved = yield* readPicks(runId, loaded.item);
  const choice = loaded.item.decision?.choice;
  if (choice === undefined || choice === "custom" || choice === "rebuild") return saved;
  return picksForWhole(loaded, choice, saved);
});

const isWholeFileOnly = (item: Item) => isRemoved(item) || item.canRebuild === true;

const wholeFileOnly = (item: Item) => invalidState(`${item.path} is decided as a whole file.`);

const markersLeft = () => invalidState("The text still holds conflict markers.");

const typedMarkers = ({ text }: ChangeDecision) =>
  text !== undefined && hasConflictMarkers(resultFromText(null, text));

const decideChanges = Effect.fn("UpstreamMergeDecisions.decideChanges")(function* (
  runId: RunId,
  loaded: LoadedItem,
  patches: ReadonlyArray<ChangeDecision>,
) {
  const { item } = loaded;
  if (loaded.kind !== "text" || isWholeFileOnly(item)) return yield* wholeFileOnly(item);
  if (!loaded.isUtf8 && patches.some((patch) => patch.text !== undefined)) {
    return yield* invalidState(`${item.path} is not UTF-8 text, so it cannot be typed into.`);
  }
  if (patches.some(typedMarkers)) return yield* markersLeft();
  const picks = yield* patchPicks(loaded, yield* startingPicks(runId, loaded), patches);
  if (!changesIn(loaded).every((change) => picks.has(change.id))) return { picks } satisfies Saved;
  const choice = commonChoice(loaded, picks);
  const result = buildFromPicks(loaded, picks);
  const skipped = skippedBy(loaded, choice, result);
  const decision = yield* decisionOf(runId, { choice, result, skipped });
  return { picks, decision } satisfies Saved;
});

const decideText = Effect.fn("UpstreamMergeDecisions.decideText")(function* (
  runId: RunId,
  loaded: LoadedItem,
  { text, complete }: { readonly text: string; readonly complete: boolean },
) {
  const { item } = loaded;
  if (item.changes.some((change) => change.locked)) return yield* locked();
  if (loaded.kind !== "text" || !loaded.isUtf8) {
    return yield* invalidState(`${item.path} cannot be edited as text.`);
  }
  if (isWholeFileOnly(item)) return yield* wholeFileOnly(item);
  if (!complete) {
    const store = yield* RunStore;
    const draft = yield* store.putBlob(runId, new TextEncoder().encode(text));
    return { picks: NO_PICKS, draft } satisfies Saved;
  }
  const result = text.trim() === "" ? new Uint8Array() : resultFromText(loaded.fork, text);
  if (hasConflictMarkers(result)) return yield* markersLeft();
  const skipped = leftOut(loaded.segments, result);
  const decision = yield* decisionOf(runId, { choice: "custom", result, skipped });
  return { picks: NO_PICKS, decision } satisfies Saved;
});

const takeBack = Effect.fn("UpstreamMergeDecisions.takeBack")(function* (runId: RunId, item: Item) {
  return { picks: lockedPicks(item, yield* readPicks(runId, item)) } satisfies Saved;
});

const decideOn = Effect.fn("UpstreamMergeDecisions.decideOn")(function* (
  runId: RunId,
  loaded: LoadedItem,
  decision: DecideInput["decision"],
) {
  if ("choice" in decision) return yield* decideWhole(runId, loaded, decision.choice);
  if ("changes" in decision) return yield* decideChanges(runId, loaded, decision.changes);
  if ("text" in decision) return yield* decideText(runId, loaded, decision);
  const cleared = yield* takeBack(runId, loaded.item);
  if ("clear" in decision) return cleared;
  return { ...cleared, assigned: "ai" } satisfies Saved;
});

const nextItem = Effect.fn("UpstreamMergeDecisions.nextItem")(function* (
  runId: RunId,
  loaded: LoadedItem,
  saved: Saved,
) {
  const {
    decision: _decision,
    draft: _draft,
    picks: _picks,
    assigned,
    ...item
  } = withChanges(loaded);
  const picks = yield* savePicks(runId, saved.picks);
  // `saved.assigned` is only ever "ai": handing a file back is the one way out of "you".
  const owner = saved.assigned ?? (assigned === "you" ? assigned : undefined);
  return {
    ...item,
    changes: item.changes.map(({ choice: _choice, ...change }) => {
      const pick = saved.picks.get(change.id);
      return pick === undefined ? change : { ...change, choice: pick.choice };
    }),
    ...(picks === undefined ? {} : { picks }),
    ...(saved.decision === undefined ? {} : { decision: saved.decision }),
    ...(saved.draft === undefined ? {} : { draft: saved.draft }),
    ...(owner === undefined ? {} : { assigned: owner }),
    revision: item.revision + 1,
  } satisfies Item;
});

/** `update` runs on the latest run and may throw a `MergeFailure`, which saves nothing. */
const changeRun = Effect.fn("UpstreamMergeDecisions.changeRun")(function* (
  runId: RunId,
  update: (current: Run) => Run,
) {
  const store = yield* RunStore;
  return yield* store
    .change(runId, {}, update)
    .pipe(
      Effect.catchDefect((defect) =>
        isMergeFailure(defect) ? Effect.fail(defect) : Effect.die(defect),
      ),
    );
});

const replaceItems = (run: Run, items: ReadonlyArray<Item>): Run => {
  const byPath = new Map(items.map((item) => [item.path, item]));
  return { ...run, items: run.items.map((item) => byPath.get(item.path) ?? item) };
};

type Checked = { readonly item: Item } | { readonly refusal: MergeFailure };

const checkDecide = (run: Run, { path, revision, decision }: DecideInput): Checked => {
  const inStep = run.step === "decide" || (run.step === "ai" && !("leaveForAi" in decision));
  if (!inStep) {
    return { refusal: invalidState("That cannot be chosen at this step of the merge.") };
  }
  const item = run.items.find((candidate) => candidate.path === path);
  if (item === undefined) return { refusal: invalidState(`${path} is not a file of this merge.`) };
  if (item.locked || item.decision?.by === "ai") return { refusal: locked() };
  return item.revision === revision ? { item } : { refusal: stale() };
};

const decide = Effect.fn("UpstreamMergeDecisions.decide")(function* (run: Run, input: DecideInput) {
  const checked = checkDecide(run, input);
  if ("refusal" in checked) return yield* checked.refusal;
  const loaded = yield* loadItem(run, checked.item);
  const saved = yield* decideOn(run.runId, loaded, input.decision);
  const next = yield* nextItem(run.runId, loaded, saved);
  return yield* changeRun(run.runId, (current) => {
    const latest = checkDecide(current, input);
    if ("refusal" in latest) throw latest.refusal;
    return replaceItems(current, [next]);
  });
});

/** A bulk choice never replaces anything the user or AI has begun. */
const isUntouched = (item: Item) =>
  !item.locked &&
  item.decision === undefined &&
  item.draft === undefined &&
  item.assigned !== "you" &&
  item.changes.every((change) => change.choice === undefined);

const takesInBulk = (loaded: LoadedItem, choice: DecideManyInput["choice"]) => {
  if (choice === "ai") return true;
  if (isRemoved(loaded.item)) return false;
  if (choice === "both" && changesIn(loaded).length === 0) return false;
  return allowedChoices(loaded).includes(choice);
};

const decideInBulk = Effect.fn("UpstreamMergeDecisions.decideInBulk")(function* (
  runId: RunId,
  loaded: LoadedItem,
  choice: DecideManyInput["choice"],
) {
  const saved: Saved =
    choice === "ai"
      ? { picks: NO_PICKS, assigned: "ai" }
      : yield* decideWhole(runId, loaded, choice);
  return yield* nextItem(runId, loaded, saved);
});

const checkBulkStep = (run: Run) =>
  run.step === "decide" ? null : invalidState("Files are chosen together only while you decide.");

const decideMany = Effect.fn("UpstreamMergeDecisions.decideMany")(function* (
  run: Run,
  { paths, choice }: DecideManyInput,
) {
  const refusal = checkBulkStep(run);
  if (refusal !== null) return yield* refusal;
  const wanted = new Set(paths);
  const items = run.items.filter((item) => wanted.has(item.path));
  if (items.length !== wanted.size) {
    return yield* invalidState("Some of these files are not part of this merge.");
  }
  const loaded = yield* loadItems(run, items.filter(isUntouched));
  const accepted = loaded.filter((entry) => takesInBulk(entry, choice));
  const next = yield* Effect.forEach(accepted, (entry) => decideInBulk(run.runId, entry, choice));
  return yield* changeRun(run.runId, (current) => {
    const moved = checkBulkStep(current);
    if (moved !== null) throw moved;
    const revisions = new Map(current.items.map((item) => [item.path, item.revision]));
    // An item that changed meanwhile is skipped, like any other that no longer qualifies.
    const unchanged = next.filter((item) => revisions.get(item.path) === item.revision - 1);
    return replaceItems(current, unchanged);
  });
});

const make = Effect.gen(function* () {
  const services = yield* Effect.context<DecisionsServices>();
  const provided =
    <Args extends ReadonlyArray<unknown>, A, E>(
      method: (...args: Args) => Effect.Effect<A, E, DecisionsServices>,
    ) =>
    (...args: Args) =>
      method(...args).pipe(Effect.provideContext(services));

  return DecisionsModule.of({
    content: provided(contentOf),
    decide: provided(decide),
    decideMany: provided(decideMany),
    lock: provided(lockItems),
    reopenForAi: provided(reopenForAi),
    reopenForUser: provided(reopenForUser),
    reapply: provided(reapply),
    settleFromFolder: provided(settleFromFolder),
  });
});

export const layer = Layer.effect(DecisionsModule, make);
