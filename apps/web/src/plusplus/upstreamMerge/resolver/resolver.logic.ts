import type {
  ChangeDecision,
  Item,
  ItemContent,
  ItemKind,
  Run,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import { part, plural } from "gt-react";

import type { Translate } from "../mergeView.logic";

export type Side = "upstream" | "ours";
export type ViewMode = "side-by-side" | "in-place" | "one-at-a-time";
export type Slot = "upstream" | "ours" | "both" | "ai";
export type ChoiceOption = {
  readonly slot: Slot;
  readonly choice: "upstream" | "ours" | "both" | "reapply" | "rebuild" | "by-hand" | "ai";
  readonly label: string;
  readonly help: string;
  readonly warning: string | null;
};
export type ContentLimits = { readonly binary: boolean; readonly tooLarge: boolean };
type WholeChoice = Exclude<ChangeDecision["choice"], "custom">;
export type ChangeEdit = {
  readonly upstreamLines: number[];
  readonly oursLines: number[];
  readonly text: string | null;
  readonly whole: WholeChoice | null;
};
export type ItemDraft = {
  readonly picked: Slot | null;
  readonly cleared: boolean;
  readonly changes: Record<string, ChangeEdit>;
  readonly text: string | null;
};
export const EMPTY_DRAFT: ItemDraft = { picked: null, cleared: false, changes: {}, text: null };
export type ResolvedChange = {
  readonly id: string;
  readonly label: string;
  readonly line: number;
  readonly before: ReadonlyArray<string>;
  readonly base: ReadonlyArray<string>;
  readonly upstream: ReadonlyArray<string>;
  readonly ours: ReadonlyArray<string>;
  readonly after: ReadonlyArray<string>;
  readonly picked: {
    readonly upstream: number[];
    readonly ours: number[];
    readonly sides: { readonly upstream: boolean; readonly ours: boolean };
  };
  readonly text: string | null;
  readonly decided: boolean;
  readonly locked: boolean;
  readonly result: string[] | null;
  readonly leavesOutUpstream: boolean;
};
export type ItemStatus =
  | "waiting"
  | "started"
  | "for-ai"
  | "partial"
  | "you"
  | "ai"
  | "rule"
  | "undecided";
export type ResolvedItem = {
  readonly item: Item;
  readonly status: ItemStatus;
  readonly picked: Slot | "custom" | null;
  readonly byHand: boolean;
  readonly changes: ResolvedChange[];
  readonly decidedChanges: number;
  readonly totalChanges: number;
  readonly text: string | null;
  readonly decidedBy: "you" | "ai" | "rule" | null;
  readonly locked: boolean;
};
export type ConflictFilter = {
  readonly status: "all" | "undecided" | "you" | "ai";
  readonly kind: ItemKind | null;
  readonly area: string | null;
};
export const ALL_ITEMS: ConflictFilter = { status: "all", kind: null, area: null };
export type Drafts = Readonly<Record<string, ItemDraft>>;

type ChangeContent = ItemContent["changes"][number];
type ChangeShape = {
  readonly base: ReadonlyArray<string>;
  readonly upstream: ReadonlyArray<string>;
  readonly ours: ReadonlyArray<string>;
};
type DecidedBy = ResolvedItem["decidedBy"];

const KIND_ORDER: ReadonlyArray<ItemKind> = [
  "both-changed",
  "needs-place",
  "upstream-deleted",
  "fork-test",
  "generated",
];

function makeOption(input: ChoiceOption): ChoiceOption {
  return input;
}

function genericAi(gt: Translate): ChoiceOption {
  return makeOption({
    slot: "ai",
    choice: "ai",
    label: gt`Leave for AI`,
    help: gt`AI will work on this item and can ask you to reopen a decision.`,
    warning: null,
  });
}

export function skipWarning(gt: Translate): string {
  return gt`Git still records the whole release as merged and will not offer this skipped upstream change again.`;
}

function deletedOptions(gt: Translate): ChoiceOption[] {
  const warning = skipWarning(gt);
  return [
    makeOption({
      slot: "ours",
      choice: "ours",
      label: gt`Keep my file`,
      help: gt`Keep the file and your changes, skipping upstream's deletion. Git still records the whole release as merged and will not offer this skipped upstream change again.`,
      warning,
    }),
    makeOption({
      slot: "upstream",
      choice: "upstream",
      label: gt`Delete it too, drop my changes`,
      help: gt`Accept upstream's deletion and drop your fork's changes.`,
      warning: null,
    }),
    makeOption({
      slot: "ai",
      choice: "ai",
      label: gt`Let AI move my changes to the new code`,
      help: gt`AI will move your changes and can ask you to reopen a decision.`,
      warning: null,
    }),
  ];
}

/** A fork test too large or binary to re-apply takes the fork's whole file. */
function keepForkFile(gt: Translate): ChoiceOption {
  return makeOption({
    slot: "ours",
    choice: "ours",
    label: gt`Keep my file`,
    help: gt`Your fork keeps its version. Git still records the whole release as merged and will not offer this skipped upstream change again.`,
    warning: skipWarning(gt),
  });
}

function allChoiceOptions(item: Item, gt: Translate): ChoiceOption[] {
  if (isDeleted(item)) return deletedOptions(gt);
  if (item.kind === "both-changed") {
    const warning = skipWarning(gt);
    return [
      makeOption({
        slot: "upstream",
        choice: "upstream",
        label: gt`Take upstream`,
        help: gt`Use upstream's version for this change.`,
        warning: null,
      }),
      makeOption({
        slot: "ours",
        choice: "ours",
        label: gt`Keep ours`,
        help: gt`Your fork keeps its version. Git still records the whole release as merged and will not offer this skipped upstream change again.`,
        warning,
      }),
      makeOption({
        slot: "both",
        choice: "both",
        label: gt`Keep both`,
        help: gt`Put both changes in the result, then review the lines.`,
        warning: null,
      }),
      genericAi(gt),
    ];
  }
  if (item.kind === "needs-place") {
    return [
      makeOption({
        slot: "ours",
        choice: "by-hand",
        label: gt`Place my change by hand`,
        help: gt`Edit your fork's lines and place them in upstream's rewritten code.`,
        warning: null,
      }),
      makeOption({
        slot: "upstream",
        choice: "upstream",
        label: gt`Drop my change, use upstream's code`,
        help: gt`Use upstream's rewritten code and drop your fork's change.`,
        warning: null,
      }),
      makeOption({
        slot: "ai",
        choice: "ai",
        label: gt`Let AI place my change`,
        help: gt`AI will place your fork's change and can ask you to reopen a decision.`,
        warning: null,
      }),
    ];
  }
  if (item.kind === "fork-test") {
    return [
      makeOption({
        slot: "ours",
        choice: "reapply",
        label: gt`Re-apply my edit`,
        help: gt`Re-apply your deliberate test edit on upstream's file.`,
        warning: null,
      }),
      makeOption({
        slot: "upstream",
        choice: "upstream",
        label: gt`Use upstream's file, drop my edit`,
        help: gt`Use upstream's file and drop your deliberate test edit.`,
        warning: null,
      }),
      genericAi(gt),
    ];
  }
  if (item.canRebuild === true) {
    const warning = skipWarning(gt);
    return [
      makeOption({
        slot: "upstream",
        choice: "rebuild",
        label: gt`Rebuild it`,
        help: gt`Rebuild this generated file from the settled sources.`,
        warning: null,
      }),
      makeOption({
        slot: "ours",
        choice: "ours",
        label: gt`Keep my file as it is`,
        help: gt`Keep the current generated file, skipping upstream's generated changes. Git still records the whole release as merged and will not offer this skipped upstream change again.`,
        warning,
      }),
      genericAi(gt),
    ];
  }
  return [
    makeOption({
      slot: "ours",
      choice: "by-hand",
      label: gt`Merge it by hand`,
      help: gt`There is no rebuild step for this file. Enter the merged lines yourself.`,
      warning: null,
    }),
    makeOption({
      slot: "ai",
      choice: "ai",
      label: gt`Let AI merge it`,
      help: gt`AI will merge the two versions and can ask you to reopen a decision.`,
      warning: null,
    }),
  ];
}

export function choiceOptions(
  item: Item,
  limits: ContentLimits | null,
  gt: Translate,
): ChoiceOption[] {
  const options = allChoiceOptions(item, gt);
  if (limits?.binary !== true && limits?.tooLarge !== true) return options;
  return options.flatMap((entry) => {
    if (entry.choice === "reapply") return [keepForkFile(gt)];
    return entry.choice === "both" || entry.choice === "by-hand" ? [] : [entry];
  });
}

export function kindOptions(
  items: ReadonlyArray<Item>,
  kind: ItemKind,
  gt: Translate,
): ChoiceOption[] {
  const candidates = items.filter((item) => item.kind === kind && !isDeleted(item));
  const rebuildable = candidates.filter((item) => item.canRebuild === true);
  const optionsFor = kind === "generated" && rebuildable.length > 0 ? rebuildable : candidates;
  const first = optionsFor[0];
  if (first === undefined) return [];
  return choiceOptions(first, null, gt).filter((option) => option.choice !== "by-hand");
}

export function choiceLabel(item: Item, gt: Translate): string | null {
  const decision = item.decision;
  if (decision === undefined) return null;
  if (decision.choice === "custom") {
    if (isPlacedByHand(item)) {
      return (
        choiceOptions(item, null, gt).find((option) => option.choice === "by-hand")?.label ?? null
      );
    }
    return gt`Custom line selection`;
  }
  // Only a file that cannot be re-applied is saved as "ours", and the lists hold no content to say so.
  if (item.kind === "fork-test" && decision.choice === "ours") return keepForkFile(gt).label;
  return (
    choiceOptions(item, null, gt).find((option) => option.choice === decision.choice)?.label ?? null
  );
}

export function kindLabel(kind: ItemKind, gt: Translate): string {
  switch (kind) {
    case "both-changed":
      return gt`Both sides changed`;
    case "needs-place":
      return gt`Your change needs a new place`;
    case "upstream-deleted":
      return gt`Upstream deleted this file`;
    case "fork-test":
      return gt`Your own test edit`;
    case "generated":
      return gt`Generated file`;
  }
}

export function isDeleted(item: Item): boolean {
  return item.kind === "upstream-deleted" || item.upstreamDeleted === true;
}

export function hasTwoSides(item: Item): boolean {
  return item.kind === "both-changed" && !isDeleted(item);
}

export function isPlacedByHand(item: Item): boolean {
  if (isDeleted(item)) return false;
  return item.kind === "needs-place" || (item.kind === "generated" && item.canRebuild !== true);
}

export function textLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split(/\r\n|\r|\n/);
  if (/(?:\r\n|\r|\n)$/.test(text)) lines.pop();
  return lines;
}

function selectedLines(lines: ReadonlyArray<string>, selected: ReadonlyArray<number>): string[] {
  return selected.flatMap((line) => {
    const value = lines[line - 1];
    return value === undefined ? [] : [value];
  });
}

export function changeResult(change: ChangeShape, decision: ChangeDecision): string[] | null {
  switch (decision.choice) {
    case "upstream":
      return [...change.upstream];
    case "ours":
      return [...change.ours];
    case "both":
      return [...change.upstream, ...change.ours];
    case "custom": {
      if (decision.text !== undefined) return textLines(decision.text);
      const upstream = selectedLines(change.upstream, decision.upstreamLines ?? []);
      const ours = selectedLines(change.ours, decision.oursLines ?? []);
      return upstream.length + ours.length === 0 ? null : [...upstream, ...ours];
    }
  }
}

export function buildResult(input: {
  readonly fork: string;
  readonly segments: ReadonlyArray<
    | { readonly lines: string[] }
    | { readonly change: ChangeShape; readonly decision: ChangeDecision | null }
  >;
}): string | null {
  const lines: string[] = [];
  for (const segment of input.segments) {
    if ("lines" in segment) {
      lines.push(...segment.lines);
      continue;
    }
    if (segment.decision === null) return null;
    const result = changeResult(segment.change, segment.decision);
    if (result === null) return null;
    lines.push(...result);
  }
  if (lines.length === 0) return "";
  const ending = input.fork.includes("\r\n") ? "\r\n" : input.fork.includes("\r") ? "\r" : "\n";
  const finalEnding = /(?:\r\n|\r|\n)$/.test(input.fork) ? ending : "";
  return `${lines.join(ending)}${finalEnding}`;
}

export function blankIsUndecided(item: Item): boolean {
  return item.kind === "needs-place" && item.changes.length > 0;
}

function lineNumbers(count: number): number[] {
  return Array.from({ length: count }, (_, index) => index + 1);
}

function customDecision(id: string, edit: ChangeEdit): ChangeDecision {
  if (edit.whole) return { id, choice: edit.whole };
  if (edit.text !== null) return { id, choice: "custom", text: edit.text };
  return {
    id,
    choice: "custom",
    upstreamLines: edit.upstreamLines,
    oursLines: edit.oursLines,
  };
}

function savedCustomDecision(change: ChangeContent): ChangeDecision {
  return {
    id: change.id,
    choice: "custom",
    ...(change.text === undefined ? {} : { text: change.text }),
    ...(change.upstreamLines === undefined ? {} : { upstreamLines: [...change.upstreamLines] }),
    ...(change.oursLines === undefined ? {} : { oursLines: [...change.oursLines] }),
  };
}

function wholeChoice(choice: Slot): WholeChoice | null {
  if (choice === "upstream" || choice === "ours" || choice === "both") return choice;
  return null;
}

function serverWholeChoice(item: Item): WholeChoice | null {
  switch (item.decision?.choice) {
    case "upstream":
    case "rebuild":
      return "upstream";
    case "ours":
    case "reapply":
      return "ours";
    case "both":
      return "both";
    default:
      return null;
  }
}

function activeWholeChoice(item: Item, draft: ItemDraft, byHand: boolean): WholeChoice | null {
  if (draft.cleared && draft.picked === null) return null;
  if (draft.picked !== null) {
    // Hand placing has no whole choice: only a change's own lines decide it.
    if (byHand && draft.picked === "ours") return null;
    return wholeChoice(draft.picked);
  }
  if (item.assigned === "ai") return null;
  return serverWholeChoice(item);
}

function handPicked(item: Item, draft: ItemDraft): boolean {
  if (!isPlacedByHand(item)) return false;
  if (draft.picked !== null && draft.picked !== "ai") return draft.picked === "ours";
  // Beside a locked change the editors are the only place left to decide the others.
  const open = draft.picked === "ai" || item.assigned === "ai" || item.decision === undefined;
  if (open && item.changes.some((change) => change.locked === true)) return true;
  if (draft.picked === "ai" || draft.cleared || item.assigned === "ai") return false;
  if (item.decision !== undefined) {
    return (
      item.decision.by === "you" &&
      (item.decision.choice === "ours" || item.decision.choice === "custom")
    );
  }
  return item.draft !== undefined || item.changes.some((change) => change.choice === "custom");
}

function pickedLines(
  change: ChangeContent,
  decision: ChangeDecision | null,
): ResolvedChange["picked"] {
  if (decision === null) {
    return { upstream: [], ours: [], sides: { upstream: false, ours: false } };
  }
  if (decision.choice === "custom") {
    const upstream = [...(decision.upstreamLines ?? [])];
    const ours = [...(decision.oursLines ?? [])];
    const sides = {
      upstream: holdsEveryLine(upstream, change.upstream.length),
      ours: holdsEveryLine(ours, change.ours.length),
    };
    return { upstream, ours, sides };
  }
  const sides = { upstream: decision.choice !== "ours", ours: decision.choice !== "upstream" };
  return {
    upstream: sides.upstream ? lineNumbers(change.upstream.length) : [],
    ours: sides.ours ? lineNumbers(change.ours.length) : [],
    sides,
  };
}

/** A side without lines has nothing to tick, so only a whole choice can pick it. */
function holdsEveryLine(picked: ReadonlyArray<number>, count: number): boolean {
  const ticked = new Set(picked);
  return count > 0 && lineNumbers(count).every((line) => ticked.has(line));
}

function leavesOutUpstream(
  upstream: ReadonlyArray<string>,
  result: ReadonlyArray<string> | null,
): boolean {
  if (result === null) return false;
  // Counted, not searched: both sides can have thousands of lines.
  const unused = new Map<string, number>();
  for (const line of result) unused.set(line, (unused.get(line) ?? 0) + 1);
  for (const line of upstream) {
    const count = unused.get(line) ?? 0;
    if (count === 0) return true;
    unused.set(line, count - 1);
  }
  return false;
}

/** "Clear decision" and "Leave for AI" drop what was saved, except under a lock. */
function ignoresSaved(draft: ItemDraft): boolean {
  return draft.cleared || draft.picked === "ai";
}

function savedDecision(change: ChangeContent, choice: ChangeDecision["choice"]): ChangeDecision {
  return choice === "custom" ? savedCustomDecision(change) : { id: change.id, choice };
}

/** Whether "Re-apply my edit", which shares the fork's slot, is the pick or else the saved choice. */
function isReapplied(item: Item, draft: ItemDraft): boolean {
  if (item.kind !== "fork-test" || isDeleted(item)) return false;
  if (draft.picked !== null) return draft.picked === "ours";
  return item.decision?.choice === "reapply";
}

/** As the server re-applies: the fork's lines only where the fork changed them, else upstream's. */
function reappliedChoice({ ours, base }: ChangeShape): WholeChoice {
  const untouched =
    ours.length === base.length && ours.every((line, index) => line === base[index]);
  return untouched ? "upstream" : "ours";
}

function decisionForChange(input: {
  readonly item: Item;
  readonly change: ChangeContent;
  readonly draft: ItemDraft;
  readonly whole: WholeChoice | null;
}): ChangeDecision | null {
  const { item, change, draft } = input;
  const reapplied = input.whole !== null && isReapplied(item, draft);
  const whole = reapplied ? reappliedChoice(change) : input.whole;
  const saved = item.changes.find((candidate) => candidate.id === change.id);
  if (saved?.locked === true && saved.choice !== undefined) {
    return savedDecision(change, saved.choice);
  }
  const edit = draft.changes[change.id];
  if (edit !== undefined) return customDecision(change.id, edit);
  if (draft.picked !== null && whole !== null) return { id: change.id, choice: whole };
  if (!ignoresSaved(draft) && saved?.choice !== undefined) {
    return savedDecision(change, saved.choice);
  }
  return whole === null ? null : { id: change.id, choice: whole };
}

// React's development build walks every array prop whose identity changed, and with thousands of
// lines that walk was most of a tick. So an array that comes out the same is handed on as the same.
const lastResults = new WeakMap<ChangeContent, string[]>();
const lastUpstreamPicks = new WeakMap<ChangeContent, number[]>();
const lastOursPicks = new WeakMap<ChangeContent, number[]>();

function kept<Value>(
  cache: WeakMap<ChangeContent, Value[]>,
  change: ChangeContent,
  next: Value[],
): Value[] {
  const last = cache.get(change);
  if (last?.length === next.length && last.every((value, index) => value === next[index])) {
    return last;
  }
  cache.set(change, next);
  return next;
}

function resolveChange(input: {
  readonly item: Item;
  readonly change: ChangeContent;
  readonly draft: ItemDraft;
  readonly whole: WholeChoice | null;
  readonly byHand: boolean;
}): ResolvedChange {
  const { item, change, draft, whole, byHand } = input;
  const decision = decisionForChange({ item, change, draft, whole });
  const edit = draft.changes[change.id];
  const saved = item.changes.find((candidate) => candidate.id === change.id);
  let result = decision === null ? null : changeResult(change, decision);
  if (typeof edit?.text === "string" && edit.text.trim() === "") result = null;
  const replaced = decision !== null && decision.choice !== "custom";
  const dropped = saved?.locked !== true && (replaced || ignoresSaved(draft));
  const ownText = edit?.text ?? (dropped ? undefined : change.text);
  const picked = pickedLines(change, decision);
  // A hand editor shows what would be saved, and the fork's lines only while nothing would be.
  const text = ownText ?? (byHand ? (result ?? change.ours).join("\n") : null);
  return {
    id: change.id,
    label: change.label,
    line: change.line,
    before: change.before,
    base: change.base,
    upstream: change.upstream,
    ours: change.ours,
    after: change.after,
    picked: {
      upstream: kept(lastUpstreamPicks, change, picked.upstream),
      ours: kept(lastOursPicks, change, picked.ours),
      sides: picked.sides,
    },
    text,
    decided: result !== null,
    locked: item.locked === true || saved?.locked === true,
    result: result === null ? null : kept(lastResults, change, result),
    leavesOutUpstream: leavesOutUpstream(change.upstream, result),
  };
}

function hasLocalDecision(edit: ChangeEdit | undefined): boolean {
  if (edit === undefined) return false;
  if (edit.whole) return true;
  if (edit.text !== null) return edit.text.trim() !== "";
  return edit.upstreamLines.length + edit.oursLines.length > 0;
}

function metadataDecidedChanges(item: Item, draft: ItemDraft, byHand: boolean): number {
  const whole = activeWholeChoice(item, draft, byHand);
  return item.changes.filter((change) => {
    if (change.locked === true && change.choice !== undefined) return true;
    const edit = draft.changes[change.id];
    if (edit !== undefined) return hasLocalDecision(edit);
    if (!ignoresSaved(draft) && change.choice !== undefined) return true;
    return whole !== null;
  }).length;
}

function decidedCountWithoutContent(item: Item, draft: ItemDraft, byHand: boolean): number {
  const hasLocalWork = Object.keys(draft.changes).length > 0 || draft.text !== null;
  if (!draft.cleared && draft.picked === null && !hasLocalWork && item.decision !== undefined) {
    return item.changes.length;
  }
  return metadataDecidedChanges(item, draft, byHand);
}

/** The user's pick, or the server's mark until something local supersedes it. */
function isMarkedForAi(item: Item, draft: ItemDraft): boolean {
  if (draft.picked === "ai") return true;
  if (draft.picked !== null || draft.cleared || item.assigned !== "ai") return false;
  // A blank editor holds nothing that could supersede the mark.
  return (
    !draft.text?.trim() && !Object.values(draft.changes).some((edit) => hasLocalDecision(edit))
  );
}

function pickedForItem(item: Item, draft: ItemDraft, byHand: boolean): ResolvedItem["picked"] {
  if (isMarkedForAi(item, draft)) return "ai";
  if (byHand) return "ours";
  // Whole text beside changes is no line selection, and saying so would move the changes on save.
  const wholeFile = item.changes.length === 0 && draft.text !== null;
  const edited = wholeFile || Object.keys(draft.changes).length > 0;
  if (draft.picked !== null) return edited ? "custom" : draft.picked;
  if (draft.cleared) return edited ? "custom" : null;
  if (edited) return "custom";
  switch (item.decision?.choice) {
    case "upstream":
    case "rebuild":
      return "upstream";
    case "ours":
    case "reapply":
      return "ours";
    case "both":
      return "both";
    case "custom":
      return "custom";
    default:
      return item.changes.some((change) => change.choice !== undefined) ? "custom" : null;
  }
}

function decidedByForItem(input: {
  readonly item: Item;
  readonly draft: ItemDraft;
  readonly byHand: boolean;
  readonly decidedChanges: number;
  readonly totalChanges: number;
  readonly whole: WholeChoice | null;
}): DecidedBy {
  const { item, draft, byHand, decidedChanges, totalChanges, whole } = input;
  const hasLocalWork = Object.keys(draft.changes).length > 0 || draft.text !== null;
  if (isMarkedForAi(item, draft)) return null;
  if (!draft.cleared && draft.picked === null && !hasLocalWork && item.decision !== undefined) {
    return item.decision.by;
  }
  if (draft.text !== null) return null;
  if (byHand) {
    if (!hasLocalWork || totalChanges === 0) return null;
    return decidedChanges === totalChanges ? "you" : null;
  }
  if (totalChanges === 0 && whole !== null) return "you";
  if (totalChanges > 0 && decidedChanges === totalChanges) return "you";
  return null;
}

function hasUnconfirmedEditor(draft: ItemDraft): boolean {
  if (draft.text !== null) return true;
  return Object.values(draft.changes).some(
    (edit) => typeof edit.text === "string" && edit.text.trim() === "",
  );
}

function statusForResolution(input: {
  readonly item: Item;
  readonly draft: ItemDraft;
  readonly byHand: boolean;
  readonly decidedBy: DecidedBy;
  readonly decidedChanges: number;
  readonly totalChanges: number;
}): ItemStatus {
  const { item, draft, byHand, decidedBy, decidedChanges, totalChanges } = input;
  if (decidedBy !== null) return decidedBy;
  if (item.assigned === "you") return "waiting";
  if (isMarkedForAi(item, draft)) return "for-ai";
  const keptByServer = item.draft !== undefined && !draft.cleared;
  if (hasUnconfirmedEditor(draft) || byHand || keptByServer) return "started";
  if (totalChanges > 1 && decidedChanges > 0) return "partial";
  return "undecided";
}

export function resolveItem(input: {
  readonly item: Item;
  readonly content: ItemContent | null;
  readonly draft: ItemDraft;
}): ResolvedItem {
  const { item, content, draft } = input;
  const byHand = handPicked(item, draft);
  const whole = activeWholeChoice(item, draft, byHand);
  const changes = (content?.changes ?? []).map((change) =>
    resolveChange({ item, change, draft, whole, byHand }),
  );
  const totalChanges = item.changes.length;
  const decidedChanges = content
    ? changes.filter((change) => change.decided).length
    : decidedCountWithoutContent(item, draft, byHand);
  const decidedBy = decidedByForItem({
    item,
    draft,
    byHand,
    decidedChanges,
    totalChanges,
    whole,
  });
  const status = statusForResolution({
    item,
    draft,
    byHand,
    decidedBy,
    decidedChanges,
    totalChanges,
  });
  return {
    item,
    status,
    picked: pickedForItem(item, draft, byHand),
    byHand,
    changes,
    decidedChanges,
    totalChanges,
    text: draft.text ?? content?.result ?? null,
    decidedBy,
    locked: item.locked === true,
  };
}

/** The user decided an item with changes through its whole text, so no change holds a choice. */
export function isDecidedByText(item: Item): boolean {
  if (item.decision?.by !== "you" || item.decision.choice !== "custom") return false;
  return item.changes.length > 0 && item.changes.every((change) => change.choice === undefined);
}

/**
 * The whole-file text of an item with changes: what the user typed, else what the server keeps.
 * Null once another choice has taken its place. Items without changes have their own file editor.
 */
export function wholeText(resolved: ResolvedItem, draft: ItemDraft): string | null {
  const { item } = resolved;
  if (item.changes.length === 0) return null;
  if (draft.text !== null) return draft.text;
  // Opening the hand editors picks nothing until they are used.
  const picked = draft.picked !== null && !resolved.byHand;
  if (picked || draft.cleared || Object.keys(draft.changes).length > 0) return null;
  const kept = item.decision === undefined ? item.draft !== undefined : isDecidedByText(item);
  // With nothing typed, the resolved text is the loaded content's.
  return kept ? resolved.text : null;
}

/** The server refuses a whole-file text over a locked change, a removed file or a rebuilt one. */
export function takesWholeText(item: Item): boolean {
  if (isDeleted(item) || item.canRebuild === true) return false;
  return item.locked !== true && item.changes.every((change) => change.locked !== true);
}

export function itemStatus(item: Item, draft: ItemDraft): ItemStatus {
  return resolveItem({ item, content: null, draft }).status;
}

export function visibleItems(run: Run): Item[] {
  return run.items.filter((item) => item.decision?.by !== "rule");
}

function matchesKindAndArea(item: Item, filter: ConflictFilter): boolean {
  if (filter.kind !== null && item.kind !== filter.kind) return false;
  return filter.area === null || item.area === filter.area;
}

function unresolvedStatus(status: ItemStatus): boolean {
  return ["waiting", "started", "partial", "undecided"].includes(status);
}

export function filterItems(
  items: ReadonlyArray<Item>,
  filter: ConflictFilter,
  drafts: Drafts,
): Item[] {
  return items.filter((item) => {
    if (!matchesKindAndArea(item, filter)) return false;
    const status = itemStatus(item, drafts[item.path] ?? EMPTY_DRAFT);
    if (filter.status === "all") return true;
    if (filter.status === "undecided") return unresolvedStatus(status);
    if (filter.status === "you") return status === "you";
    return status === "ai" || status === "for-ai";
  });
}

export function queueItems(items: ReadonlyArray<Item>, filter: ConflictFilter): Item[] {
  return items.filter((item) => matchesKindAndArea(item, filter));
}

export function shownItems(input: {
  readonly items: ReadonlyArray<Item>;
  readonly filter: ConflictFilter;
  readonly drafts: Drafts;
  readonly openPath: string | null;
}): Item[] {
  const { items, filter, drafts, openPath } = input;
  const matching = new Set(filterItems(items, filter, drafts).map((item) => item.path));
  return queueItems(items, filter).filter(
    (item) => matching.has(item.path) || item.path === openPath,
  );
}

export function openPath(input: {
  readonly items: ReadonlyArray<Item>;
  readonly filter: ConflictFilter;
  readonly drafts: Drafts;
  readonly view: ViewMode;
  readonly selectedPath: string | null;
}): string | null {
  const { items, filter, drafts, view, selectedPath } = input;
  const scoped = queueItems(items, filter);
  if (scoped.some((item) => item.path === selectedPath)) return selectedPath;
  const oneAtATime = view === "one-at-a-time";
  const matching = oneAtATime ? scoped : filterItems(items, filter, drafts);
  const undecided = matching.filter((item) =>
    unresolvedStatus(itemStatus(item, drafts[item.path] ?? EMPTY_DRAFT)),
  );
  const withCode = oneAtATime ? undefined : undecided.find((item) => item.changes.length > 0);
  return (withCode ?? undecided[0] ?? matching[0])?.path ?? null;
}

export function nextUndecided(input: {
  readonly queue: ReadonlyArray<Item>;
  readonly drafts: Drafts;
  readonly path: string;
}): string | null {
  const { queue, drafts, path } = input;
  const start = queue.findIndex((item) => item.path === path);
  for (let offset = 1; offset <= queue.length; offset += 1) {
    const item = queue[(start + offset + queue.length) % queue.length];
    if (item === undefined) continue;
    const status = itemStatus(item, drafts[item.path] ?? EMPTY_DRAFT);
    if (unresolvedStatus(status)) return item.path;
  }
  return null;
}

function hasNoChoice(item: Item, draft: ItemDraft): boolean {
  if (item.assigned === "you") return false;
  if (draft.picked !== null || Object.keys(draft.changes).length > 0 || draft.text !== null) {
    return false;
  }
  if (draft.cleared) return true;
  return (
    item.decision === undefined &&
    item.draft === undefined &&
    item.assigned === undefined &&
    !item.changes.some((change) => change.choice !== undefined)
  );
}

function acceptsBulkChoice(item: Item, option: ChoiceOption): boolean {
  if (option.choice === "ai") return true;
  if (isDeleted(item)) return false;
  if (option.choice === "by-hand") return false;
  if (option.choice === "both" && item.changes.length === 0) return false;
  if (item.kind === "both-changed") {
    return option.choice === "upstream" || option.choice === "ours" || option.choice === "both";
  }
  if (item.kind === "needs-place") return option.choice === "upstream";
  if (item.kind === "fork-test") {
    return option.choice === "upstream" || option.choice === "reapply";
  }
  if (item.canRebuild === true) {
    return option.choice === "rebuild" || option.choice === "ours";
  }
  return false;
}

function canLeaveForAi(item: Item, draft: ItemDraft): boolean {
  // A blank whole-file editor holds nothing the user would lose.
  if (item.assigned === "you" || draft.text?.trim()) return false;
  return unresolvedStatus(itemStatus(item, draft));
}

export function bulkPaths(input: {
  readonly items: ReadonlyArray<Item>;
  readonly drafts: Drafts;
  readonly option: ChoiceOption;
  readonly scope: ConflictFilter;
}): string[] {
  const { items, drafts, option, scope } = input;
  return items.flatMap((item) => {
    if (!matchesKindAndArea(item, scope)) return [];
    const draft = drafts[item.path] ?? EMPTY_DRAFT;
    if (option.choice === "ai") return canLeaveForAi(item, draft) ? [item.path] : [];
    if (!hasNoChoice(item, draft) || !acceptsBulkChoice(item, option)) return [];
    return [item.path];
  });
}

export function isEditable(run: Run, item: Item): boolean {
  if (run.step !== "decide" && run.step !== "ai") return false;
  if (run.status !== "running" && run.status !== "waiting") return false;
  return item.locked !== true && item.decision?.by !== "ai";
}

export function refusalText(run: Run, item: Item, gt: Translate): string | null {
  if (isEditable(run, item)) return null;
  if (item.decision?.by === "ai") return gt`AI has already resolved this item.`;
  if (item.locked === true) {
    return gt`Your choice is locked. It can change only if AI asks to reopen it.`;
  }
  return gt`Items can be decided once the rules are done, and until the checks start.`;
}

function keptReason(item: Item, gt: Translate): string {
  if (isDeleted(item)) return gt`Kept your file, skipping upstream's deletion.`;
  if (item.kind === "generated") {
    return gt`Kept your generated file, skipping upstream's generated changes.`;
  }
  return gt`Kept your fork's version, skipping upstream's change.`;
}

export function skippedRows(
  items: ReadonlyArray<Item>,
  gt: Translate,
): Array<{ readonly path: string; readonly text: string; readonly byAi: boolean }> {
  return items.flatMap((item) => {
    const decision = item.decision;
    const skipped = decision?.skipped;
    if (decision === undefined || skipped === undefined) return [];
    const reason = skipped.whole
      ? keptReason(item, gt)
      : gt`Your result leaves out upstream's change.`;
    const labels = skipped.labels.length > 0 ? skipped.labels : [null];
    return labels.map((label) => ({
      path: item.path,
      text: label === null ? reason : `${reason} ${label}`,
      byAi: decision.by === "ai",
    }));
  });
}

export function skippedTotals(items: ReadonlyArray<Item>): {
  readonly files: number;
  readonly whole: number;
  readonly partly: number;
} {
  const skipped = items.flatMap((item) =>
    item.decision?.skipped === undefined ? [] : [item.decision.skipped],
  );
  const whole = skipped.filter((entry) => entry.whole).length;
  return { files: skipped.length, whole, partly: skipped.length - whole };
}

export function skippedBreakdown(totals: ReturnType<typeof skippedTotals>, gt: Translate): string {
  const parts: string[] = [];
  if (totals.whole > 0) {
    const count = totals.whole;
    parts.push(
      gt`${plural(
        { count },
        { one: part`${{ count }} whole file`, other: part`${{ count }} whole files` },
      )}`,
    );
  }
  if (totals.partly > 0 && totals.whole > 0) {
    parts.push(gt`${{ count: totals.partly }} partly`);
  } else if (totals.partly > 0) {
    const count = totals.partly;
    parts.push(
      gt`${plural(
        { count },
        { one: part`${{ count }} file partly`, other: part`${{ count }} files partly` },
      )}`,
    );
  }
  return parts.length > 0 ? parts.join(", ") : gt`No files`;
}

/** An editor the server has not confirmed, or a hand pick its decision has not yet given way to. */
function isUnconfirmed(item: Item, draft: ItemDraft): boolean {
  if (draft.picked === "ai") return false;
  if (hasUnconfirmedEditor(draft)) return true;
  if (draft.picked !== "ours" || !isPlacedByHand(item)) return false;
  return draft.cleared || item.decision?.choice !== "custom";
}

export function unconfirmedItems(items: ReadonlyArray<Item>, drafts: Drafts): Item[] {
  return items.filter(
    (item) => item.decision?.by === "you" && isUnconfirmed(item, drafts[item.path] ?? EMPTY_DRAFT),
  );
}

export function startedItems(items: ReadonlyArray<Item>, drafts: Drafts): Item[] {
  return items.filter((item) => itemStatus(item, drafts[item.path] ?? EMPTY_DRAFT) === "started");
}

export function handoffTable(
  items: ReadonlyArray<Item>,
): Array<{ readonly kind: ItemKind; readonly you: number; readonly ai: number }> {
  return KIND_ORDER.map((kind) => {
    const matching = items.filter((item) => item.kind === kind && item.decision?.by !== "rule");
    return {
      kind,
      you: matching.filter((item) => item.decision?.by === "you").length,
      ai: matching.filter((item) => item.decision?.by !== "you").length,
    };
  });
}
