import { useAtomValue } from "@effect/atom-react";
import {
  createEnvironmentRpcCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  MergeFailure,
  UPSTREAM_MERGE_WS_METHODS,
  type ChangeDecision,
  type Decision,
  type DecideManyInput,
  type Item,
  type ItemContent,
  type Run,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect } from "react";

import { appAtomRegistry, connectionAtomRuntime } from "../../facade";
import { createUpstreamMergeAtoms, useItemContent, useMerge } from "../mergeState";
import {
  ALL_ITEMS,
  blankIsUndecided,
  bulkPaths,
  EMPTY_DRAFT,
  isPlacedByHand,
  resolveItem,
  type ChangeEdit,
  type ChoiceOption,
  type ConflictFilter,
  type Drafts,
  type ItemDraft,
  type Side,
  type Slot,
  type ViewMode,
} from "./resolver.logic";

const DEBOUNCE_MS = 600;
const LABEL = "environment-data:plusplus:upstream-merge:resolver";
const FILE_TARGET = "text";

type SaveFailure = { readonly code: string; readonly message: string };

export type ResolverHandle = {
  readonly allowed: boolean;
  readonly drafts: Drafts;
  /** Anything unsent, queued or in flight. A refused save is not: see `failureOf`. */
  readonly saving: boolean;
  failureOf(path: string): SaveFailure | null;
  choose(item: Item, option: ChoiceOption): void;
  pickSide(
    item: Item,
    change: { readonly id: string; readonly side: Side; readonly on: boolean },
  ): void;
  pickLine(
    item: Item,
    change: {
      readonly id: string;
      readonly side: Side;
      readonly line: number;
      readonly on: boolean;
    },
  ): void;
  editChange(item: Item, change: { readonly id: string; readonly text: string }): void;
  editFile(item: Item, text: string): void;
  useLines(item: Item, change: { readonly id: string | null; readonly text: string }): void;
  flush(item: Item): void;
  clear(item: Item): void;
  finish(item: Item): void;
  chooseMany(paths: ReadonlyArray<string>, option: ChoiceOption): void;
  retry(item: Item): void;
};

type Typed = Pick<ItemDraft, "changes" | "text">;

type Write = {
  /** Null finishes the item. */
  readonly decision: Decision | null;
  /** The pick a whole-item write shows before the server answers. */
  readonly slot: Slot | null;
  /** What a whole-item write dropped from the draft, to restore if it is refused. */
  readonly discarded: Typed | null;
};

/** An answered write the subscription has not shown yet. */
type Awaiting = {
  readonly write: Write;
  /** The item's revision the write was made on. */
  readonly revision: number;
  /** The run's revision the server answered with. */
  readonly answered: number;
};

/** A saved write whose draft part stays until the server's state shows it. */
type Sent = { readonly write: Write; readonly revision: number; readonly at: number };

type LinePick = {
  readonly id: string;
  readonly side: Side;
  /** Null picks the whole side. */
  readonly line: number | null;
  readonly on: boolean;
};

type PathState = {
  readonly draft: ItemDraft;
  /** Line picks waiting for the content that says how many lines there are. */
  readonly picks: ReadonlyArray<LinePick>;
  /** Editors with a running debounce. */
  readonly typing: ReadonlyArray<string>;
  readonly queue: ReadonlyArray<Write>;
  readonly inFlight: Write | null;
  readonly awaiting: Awaiting | null;
  readonly settling: ReadonlyArray<Sent>;
  /** A bulk choice waiting for this item's own work, to be judged again afterwards. */
  readonly deferred: ChoiceOption | null;
  readonly failure: (SaveFailure & { readonly writes: ReadonlyArray<Write> }) | null;
};

type Paths = Readonly<Record<string, PathState>>;

type Store = {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: Run["projectId"];
  readonly runId: Run["runId"];
  readonly paths: Atom.Writable<Paths>;
  /** The newest version of each item seen, so no write goes out on an older revision. */
  readonly items: Map<string, Item>;
  readonly timers: Map<
    string,
    { readonly path: string; readonly target: string; readonly handle: number }
  >;
  runRevision: number;
  consumers: number;
  stopWatching: (() => void) | null;
};

const IDLE_PATH: PathState = {
  draft: EMPTY_DRAFT,
  picks: [],
  typing: [],
  queue: [],
  inFlight: null,
  awaiting: null,
  settling: [],
  deferred: null,
  failure: null,
};

const decideCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: `${LABEL}:decide`,
  tag: UPSTREAM_MERGE_WS_METHODS.decide,
});
const decideManyCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: `${LABEL}:decide-many`,
  tag: UPSTREAM_MERGE_WS_METHODS.decideMany,
});
const finishItemCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: `${LABEL}:finish-item`,
  tag: UPSTREAM_MERGE_WS_METHODS.finishItem,
});

const isMergeFailure = Schema.is(MergeFailure);

function saveFailure(cause: Parameters<typeof squashAtomCommandFailure>[0]): SaveFailure {
  const error = squashAtomCommandFailure(cause);
  return {
    code: isMergeFailure(error) ? error.code : "operation_failed",
    message: error instanceof Error ? error.message : String(error),
  };
}

const stores = new Map<string, Store>();

const storeKey = (environmentId: EnvironmentId | null, runId: Run["runId"]) =>
  `${environmentId ?? ""}:${runId}`;

/** A project has one run at a time, so a new one means the others are closed. */
function discardOtherRuns(environmentId: EnvironmentId | null, run: Run): void {
  for (const [key, store] of stores) {
    if (store.environmentId !== environmentId || store.projectId !== run.projectId) continue;
    stores.delete(key);
    // Called while rendering, so the atoms are emptied after it.
    queueMicrotask(() => empty(store));
  }
}

function storeFor(environmentId: EnvironmentId | null, run: Run): Store {
  const key = storeKey(environmentId, run.runId);
  const existing = stores.get(key);
  if (existing !== undefined) return existing;
  discardOtherRuns(environmentId, run);
  const store: Store = {
    environmentId,
    projectId: run.projectId,
    runId: run.runId,
    paths: Atom.make<Paths>({}).pipe(Atom.keepAlive, Atom.withLabel(`${LABEL}:paths`)),
    items: new Map(),
    timers: new Map(),
    runRevision: 0,
    consumers: 0,
    stopWatching: null,
  };
  stores.set(key, store);
  return store;
}

/** Forgets everything about a run that is gone. */
function empty(store: Store): void {
  for (const { handle } of store.timers.values()) window.clearTimeout(handle);
  store.timers.clear();
  store.items.clear();
  store.runRevision = 0;
  if (Object.keys(pathsOf(store)).length > 0) appAtomRegistry.set(store.paths, {});
  stopWhenDrained(store);
}

const pathsOf = (store: Store) => appAtomRegistry.get(store.paths);
const stateOf = (store: Store, path: string) => pathsOf(store)[path] ?? IDLE_PATH;

function update(store: Store, path: string, change: (state: PathState) => PathState): void {
  const current = stateOf(store, path);
  const next = change(current);
  if (next === current) return;
  appAtomRegistry.set(store.paths, { ...pathsOf(store), [path]: next });
}

function note(store: Store, item: Item): Item {
  const known = store.items.get(item.path);
  if (known !== undefined && known.revision >= item.revision) return known;
  store.items.set(item.path, item);
  return item;
}

function changeOf(decision: Decision | null) {
  return decision !== null && "changes" in decision ? decision.changes[0] : undefined;
}

function textOf(decision: Decision | null): string | undefined {
  return decision !== null && "text" in decision ? decision.text : undefined;
}

/** Which part of the item a write replaces. */
function targetOf({ decision }: Write): string {
  if (decision === null) return "finish";
  if ("changes" in decision) return `change:${decision.changes[0]?.id ?? ""}`;
  return "text" in decision ? FILE_TARGET : "whole";
}

const isWhole = (write: Write) => targetOf(write) === "whole";
const isClear = ({ decision }: Write) => decision !== null && "clear" in decision;

function isUnsent(state: PathState): boolean {
  return (
    state.typing.length > 0 ||
    state.picks.length > 0 ||
    state.queue.length > 0 ||
    state.inFlight !== null ||
    state.deferred !== null
  );
}

/** Nothing of the item's own is left between this client and the server. */
function isDrained(state: PathState): boolean {
  const waiting = state.typing.length + state.picks.length + state.queue.length;
  return (
    waiting === 0 &&
    state.settling.length === 0 &&
    state.inFlight === null &&
    state.awaiting === null
  );
}

/** The newest write for this part that still stands: a whole-item write after it voids it. */
function latestFor(state: PathState, target: string): Write | null {
  const writes = [
    ...state.settling.map((sent) => sent.write),
    ...(state.inFlight === null ? [] : [state.inFlight]),
    ...state.queue,
  ];
  let latest: Write | null = null;
  for (const write of writes) {
    if (isWhole(write)) latest = null;
    if (targetOf(write) === target) latest = write;
  }
  return latest;
}

function withoutRefused(
  failure: PathState["failure"],
  isReplaced: (write: Write) => boolean,
): PathState["failure"] {
  if (failure === null) return null;
  const writes = failure.writes.filter((write) => !isReplaced(write));
  return writes.length === 0 ? null : { ...failure, writes };
}

/**
 * A user action replaces a refused whole-item pick and what was refused for the same part. A save
 * that only runs later, such as a debounce, leaves the refused pick in place.
 */
const afterUserAction = (state: PathState, target: string) => ({
  deferred: null,
  failure: withoutRefused(state.failure, (write) => isWhole(write) || targetOf(write) === target),
});

function queueWith(queue: ReadonlyArray<Write>, next: Write): ReadonlyArray<Write> {
  const kept = isWhole(next)
    ? queue.filter((write) => write.decision === null || isWhole(write))
    : queue.filter((write) => targetOf(write) !== targetOf(next));
  return [...kept, next];
}

function enqueue(store: Store, path: string, write: Write): void {
  const state = stateOf(store, path);
  if (!isWhole(write)) {
    const latest = latestFor(state, targetOf(write));
    if (latest !== null && JSON.stringify(latest.decision) === JSON.stringify(write.decision))
      return;
  }
  update(store, path, (current) => ({
    ...current,
    queue: queueWith(current.queue, write),
    failure: isWhole(write)
      ? null
      : withoutRefused(current.failure, (refused) => targetOf(refused) === targetOf(write)),
  }));
  pump(store, path);
}

function pump(store: Store, path: string): void {
  const state = stateOf(store, path);
  const write = state.queue[0];
  const item = store.items.get(path);
  if (write === undefined || item === undefined) return;
  if (state.inFlight !== null || state.awaiting !== null) return;
  update(store, path, (current) => ({
    ...current,
    queue: current.queue.slice(1),
    inFlight: write,
  }));
  void send(store, write, item);
}

type Attempt = {
  readonly write: Write;
  readonly path: string;
  readonly revision: number;
  readonly at: number;
};

async function send(store: Store, write: Write, item: Item): Promise<void> {
  const { environmentId, runId } = store;
  if (environmentId === null) return;
  const { path, revision } = item;
  const attempt = attemptOn(write, item);
  const result =
    write.decision === null
      ? await runAtomCommand(appAtomRegistry, finishItemCommand, {
          environmentId,
          input: { runId, path },
        })
      : await runAtomCommand(appAtomRegistry, decideCommand, {
          environmentId,
          input: { runId, path, revision, decision: write.decision },
        });
  if (AsyncResult.isSuccess(result)) confirm(store, attempt, result.value.revision);
  else refuse(store, attempt, saveFailure(result));
  stopWhenDrained(store);
}

function confirm(store: Store, attempt: Attempt, answered: number): void {
  const { write, path, revision, at } = attempt;
  update(store, path, (state) => ({
    ...state,
    inFlight: null,
    awaiting: { write, revision, answered },
    settling:
      write.decision === null ? state.settling : [...state.settling, { write, revision, at }],
  }));
  advance(store, path);
}

/** Keeps only what the user typed; the rest of the draft was a guess at the server's answer. */
function typedOnly(draft: ItemDraft, item: Item | undefined): ItemDraft {
  const changes = Object.fromEntries(
    Object.entries(draft.changes).filter(([, edit]) => edit.text !== null),
  );
  const editorsOpen = draft.picked === "ours" && item !== undefined && isPlacedByHand(item);
  return { picked: editorsOpen ? "ours" : null, cleared: false, changes, text: draft.text };
}

/** Brings back what was typed; the line ticks a refused pick dropped were never typed. */
function restoreDiscarded(draft: ItemDraft, { discarded }: Write): ItemDraft {
  if (discarded === null) return draft;
  const typed = Object.entries(discarded.changes).filter(([, edit]) => edit.text !== null);
  return {
    ...draft,
    changes: { ...Object.fromEntries(typed), ...draft.changes },
    text: draft.text ?? discarded.text,
  };
}

/** The writes that save what a draft's editors hold. */
function editorWrites({ changes, text }: ItemDraft): Write[] {
  const writes = Object.entries(changes).flatMap(([id, edit]) =>
    edit.text === null ? [] : [editorWrite(id, edit.text)],
  );
  return text === null ? writes : [...writes, fileWrite(text, false)];
}

function refuse(store: Store, attempt: Attempt, failure: SaveFailure): void {
  const { write, path } = attempt;
  update(store, path, (state) => {
    const unsaved = [...(state.failure?.writes ?? []), write, ...state.queue];
    const writes = unsaved.reduce<ReadonlyArray<Write>>(queueWith, []);
    const typed = typedOnly(state.draft, store.items.get(path));
    // A refused whole-item write leaves the saved choice to show, so hand editors close.
    const kept = unsaved.some(isWhole) ? { ...typed, picked: null } : typed;
    // Text a refused pick had dropped is on screen again, so a retry sends it, ahead of that pick.
    const restored = editorWrites(unsaved.reduce(restoreDiscarded, EMPTY_DRAFT)).filter((dropped) =>
      writes.every((next) => targetOf(next) !== targetOf(dropped)),
    );
    return {
      ...state,
      draft: unsaved.reduce(restoreDiscarded, kept),
      picks: [],
      queue: [],
      inFlight: null,
      deferred: null,
      failure: { ...failure, writes: [...restored, ...writes] },
    };
  });
}

function sameLines(left: ReadonlyArray<number>, right: ReadonlyArray<number>): boolean {
  return left.length === right.length && left.every((line, index) => line === right[index]);
}

function withoutChange(draft: ItemDraft, write: Write): ItemDraft {
  const change = changeOf(write.decision);
  const edit = change === undefined ? undefined : draft.changes[change.id];
  if (change === undefined || edit === undefined) return draft;
  // A blank editor saved as undecided has no text to match, so it stays blank.
  const unchanged =
    edit.text === null
      ? sameLines(edit.upstreamLines, change.upstreamLines ?? []) &&
        sameLines(edit.oursLines, change.oursLines ?? [])
      : edit.text === change.text;
  if (!unchanged) return draft;
  const { [change.id]: _saved, ...changes } = draft.changes;
  return { ...draft, changes };
}

/** A newer value of the same part is on its way, even if it reads like the saved one. */
function isSuperseded(state: PathState, write: Write): boolean {
  const target = targetOf(write);
  const newer = [state.inFlight, ...state.queue].some(
    (next) => next !== null && (isWhole(next) || targetOf(next) === target),
  );
  return newer || state.typing.includes(target);
}

/** The draft once the server shows this write, keeping what the user changed since. */
function withoutSaved(state: PathState, draft: ItemDraft, write: Write): ItemDraft {
  if (isSuperseded(state, write)) return draft;
  if (changeOf(write.decision) !== undefined) return withoutChange(draft, write);
  const { decision } = write;
  if (decision !== null && "text" in decision) {
    const unfinishedBlank = !decision.complete && decision.text.trim() === "";
    if (unfinishedBlank || draft.text !== decision.text) return draft;
    return { ...draft, text: null };
  }
  if (isClear(write)) return { ...draft, cleared: false };
  return draft.picked === write.slot ? { ...draft, picked: null } : draft;
}

function settle(state: PathState, isShown: (sent: Sent) => boolean): PathState {
  const shown = state.settling.filter(isShown);
  if (shown.length === 0) return state;
  return {
    ...state,
    draft: shown.reduce((draft, sent) => withoutSaved(state, draft, sent.write), state.draft),
    settling: state.settling.filter((sent) => !shown.includes(sent)),
  };
}

const needsContent = ({ write }: Sent) => !isWhole(write);

/** Once the server shows the decision and nothing local is left, the hand pick would hide it. */
function closeHandPick(state: PathState, item: Item | undefined): PathState {
  const { draft } = state;
  if (draft.picked !== "ours" || item?.decision === undefined || !isPlacedByHand(item))
    return state;
  const localWork = draft.text !== null || Object.keys(draft.changes).length > 0;
  if (localWork || isUnsent(state) || state.awaiting !== null || state.settling.length > 0)
    return state;
  return { ...state, draft: { ...draft, picked: null } };
}

/** The draft without what was only guessed for a write that changed nothing. Typed text stays. */
function withoutGuess(state: PathState, write: Write): ItemDraft {
  const typed = textOf(write.decision) ?? changeOf(write.decision)?.text;
  return typed === undefined ? withoutSaved(state, state.draft, write) : state.draft;
}

/** Stops waiting once the item moved on, or once the run shows the write left the item alone. */
function release(store: Store, state: PathState, item: Item | undefined): PathState {
  const { awaiting } = state;
  if (awaiting === null || item === undefined) return state;
  if (item.revision > awaiting.revision) return { ...state, awaiting: null };
  if (store.runRevision < awaiting.answered) return state;
  const released = {
    ...state,
    awaiting: null,
    settling: state.settling.filter((sent) => sent.write !== awaiting.write),
  };
  return { ...released, draft: withoutGuess(released, awaiting.write) };
}

const bulkWrite = (option: ChoiceOption & { readonly choice: DecideManyInput["choice"] }) => ({
  decision: wholeDecision(option.choice),
  slot: option.slot,
  discarded: null,
});

/** Judges a parked bulk choice by what the item is once its own work is done. */
function applyDeferred(store: Store, path: string): void {
  const state = stateOf(store, path);
  const { deferred, draft, failure } = state;
  const item = store.items.get(path);
  if (deferred === null || item === undefined || !isDrained(state)) return;
  update(store, path, (current) => ({ ...current, deferred: null }));
  if (failure !== null || !isBulk(deferred)) return;
  const drafts = { [path]: draft };
  if (bulkPaths({ items: [item], drafts, option: deferred, scope: ALL_ITEMS }).length === 0) return;
  update(store, path, (current) => ({
    ...current,
    draft: { ...current.draft, picked: deferred.slot, cleared: false },
  }));
  enqueue(store, path, bulkWrite(deferred));
}

function proceed(store: Store, path: string): void {
  update(store, path, (state) => closeHandPick(state, store.items.get(path)));
  applyDeferred(store, path);
  pump(store, path);
}

/** Moves a path on once the subscription shows a newer run. */
function advance(store: Store, path: string): void {
  const item = store.items.get(path);
  const revision = item?.revision ?? 0;
  update(store, path, (state) => {
    const settled = settle(state, (sent) => !needsContent(sent) && sent.revision < revision);
    return release(store, settled, item);
  });
  proceed(store, path);
}

/** A run older than what the store knows replaced it, so nothing awaited will arrive. */
function rewind(store: Store): void {
  store.items.clear();
  store.runRevision = 0;
  for (const path of Object.keys(pathsOf(store))) {
    update(store, path, (state) => ({
      ...state,
      awaiting: null,
      settling: [],
      draft: isUnsent(state) ? state.draft : typedOnly(state.draft, undefined),
    }));
  }
}

function observe(store: Store, run: Run): void {
  if (run.runId !== store.runId) return;
  if (run.status === "closed" || run.status === "discarded") {
    empty(store);
    return;
  }
  if (run.revision < store.runRevision) rewind(store);
  store.runRevision = run.revision;
  for (const item of run.items) note(store, item);
  for (const path of Object.keys(pathsOf(store))) advance(store, path);
}

function nextLines(current: ReadonlyArray<number>, pick: LinePick, count: number): number[] {
  const { line, on } = pick;
  if (line === null) return on ? Array.from({ length: count }, (_, index) => index + 1) : [];
  const others = current.filter((picked) => picked !== line);
  return on ? [...others, line].toSorted((left, right) => left - right) : others;
}

function applyPick(store: Store, content: ItemContent, pick: LinePick): void {
  const { path } = content;
  const item = store.items.get(path);
  if (item === undefined) return;
  const { draft } = stateOf(store, path);
  const change = resolveItem({ item, content, draft }).changes.find(({ id }) => id === pick.id);
  if (change === undefined) return;
  const upstreamLines = [...change.picked.upstream];
  const oursLines = [...change.picked.ours];
  const lines = nextLines(change.picked[pick.side], pick, change[pick.side].length);
  const edit: ChangeEdit = {
    upstreamLines: pick.side === "upstream" ? lines : upstreamLines,
    oursLines: pick.side === "ours" ? lines : oursLines,
    text: null,
  };
  cancel(store, path, `change:${pick.id}`);
  update(store, path, (state) => ({
    ...state,
    ...afterUserAction(state, `change:${pick.id}`),
    draft: {
      ...state.draft,
      picked: state.draft.picked === "ai" ? null : state.draft.picked,
      changes: { ...state.draft.changes, [pick.id]: edit },
    },
  }));
  enqueue(store, path, {
    decision: {
      changes: [
        {
          id: pick.id,
          choice: "custom",
          upstreamLines: edit.upstreamLines,
          oursLines: edit.oursLines,
        },
      ],
    },
    slot: null,
    discarded: null,
  });
}

/** `at` is when the content was fetched. */
function takeContent(store: Store, content: ItemContent, at: number): void {
  const { path } = content;
  const { picks } = stateOf(store, path);
  if (picks.length > 0) {
    update(store, path, (state) => ({ ...state, picks: [] }));
    for (const pick of picks) applyPick(store, content, pick);
  }
  const revision = store.items.get(path)?.revision ?? 0;
  update(store, path, (state) =>
    settle(state, (sent) => needsContent(sent) && sent.revision < revision && sent.at <= at),
  );
  proceed(store, path);
}

/** The one item whose content the queue needs: to count lines, or to show a saved edit. */
function contentPathOf(paths: Paths, run: Run): string | null {
  const entries = Object.entries(paths);
  const picking = entries.find(([, state]) => state.picks.length > 0);
  if (picking !== undefined) return picking[0];
  const saved = entries.find(([path, state]) => {
    const revision = run.items.find((item) => item.path === path)?.revision ?? 0;
    return state.settling.some((sent) => needsContent(sent) && sent.revision < revision);
  });
  return saved?.[0] ?? null;
}

const timerKey = (path: string, target: string) => `${path}\0${target}`;

function cancel(store: Store, path: string, target: string): void {
  const key = timerKey(path, target);
  const timer = store.timers.get(key);
  if (timer === undefined) return;
  window.clearTimeout(timer.handle);
  store.timers.delete(key);
  update(store, path, (state) => ({
    ...state,
    typing: state.typing.filter((typing) => typing !== target),
  }));
}

function cancelAll(store: Store, path: string): void {
  for (const target of stateOf(store, path).typing) cancel(store, path, target);
}

const changeWrite = (change: ChangeDecision): Write => ({
  decision: { changes: [change] },
  slot: null,
  discarded: null,
});

/** An emptied editor is saved as undecided, so the choice saved before it does not stand. */
const editorWrite = (id: string, text: string) =>
  changeWrite({ id, choice: "custom", ...(text.trim() === "" ? {} : { text }) });

const fileWrite = (text: string, complete: boolean): Write => ({
  decision: { text, complete },
  slot: null,
  discarded: null,
});

/** Saves what an editor holds. */
function autosave(store: Store, path: string, target: string): void {
  cancel(store, path, target);
  const { draft } = stateOf(store, path);
  if (target === FILE_TARGET) {
    if (draft.text !== null) enqueue(store, path, fileWrite(draft.text, false));
    return;
  }
  const id = target.slice("change:".length);
  const text = draft.changes[id]?.text ?? null;
  if (text !== null) enqueue(store, path, editorWrite(id, text));
}

function flushPath(store: Store, path: string): void {
  for (const target of stateOf(store, path).typing) autosave(store, path, target);
}

function debounce(store: Store, path: string, target: string): void {
  cancel(store, path, target);
  const handle = window.setTimeout(() => autosave(store, path, target), DEBOUNCE_MS);
  store.timers.set(timerKey(path, target), { path, target, handle });
  update(store, path, (state) => ({ ...state, typing: [...state.typing, target] }));
}

function withText(draft: ItemDraft, id: string | null, text: string): ItemDraft {
  const picked = draft.picked === "ai" ? null : draft.picked;
  if (id === null) return { ...draft, picked, text };
  const edit = draft.changes[id];
  const changes = {
    ...draft.changes,
    [id]: { upstreamLines: edit?.upstreamLines ?? [], oursLines: edit?.oursLines ?? [], text },
  };
  return { ...draft, picked, changes };
}

function typeText(store: Store, item: Item, change: { id: string | null; text: string }): void {
  const { path } = note(store, item);
  const target = change.id === null ? FILE_TARGET : `change:${change.id}`;
  update(store, path, (state) => ({
    ...state,
    ...afterUserAction(state, target),
    draft: withText(state.draft, change.id, change.text),
  }));
}

function confirmLines(store: Store, item: Item, change: { id: string | null; text: string }): void {
  const { id, text } = change;
  const { path } = note(store, item);
  typeText(store, item, change);
  cancel(store, path, id === null ? FILE_TARGET : `change:${id}`);
  if (id !== null) {
    const undecided = text.trim() === "" && blankIsUndecided(item);
    const saved = { id, choice: "custom" as const, ...(undecided ? {} : { text }) };
    enqueue(store, path, changeWrite(saved));
    return;
  }
  if (text.trim() === "" && blankIsUndecided(item)) return;
  enqueue(store, path, fileWrite(text, true));
}

/** Replaces the whole item: line picks and typed text go with it. */
function decideWhole(store: Store, item: Item, write: Write): void {
  const { path } = note(store, item);
  cancelAll(store, path);
  const { draft } = stateOf(store, path);
  update(store, path, (state) => ({
    ...state,
    picks: [],
    deferred: null,
    failure: null,
    draft: {
      picked: write.slot,
      cleared: isClear(write),
      changes: {},
      text: null,
    },
  }));
  enqueue(store, path, {
    ...write,
    discarded: { changes: draft.changes, text: draft.text },
  });
}

function wholeDecision(choice: Exclude<ChoiceOption["choice"], "by-hand">): Decision {
  return choice === "ai" ? { leaveForAi: true } : { choice };
}

/** Whether the server holds, or is about to hold, a choice that hand placing replaces. */
function hasOtherChoice(state: PathState, item: Item): boolean {
  const pending = latestFor(state, "whole");
  if (pending !== null) return !isClear(pending);
  if (item.assigned === "ai") return true;
  // A saved "custom" is the hand placement itself.
  return item.decision !== undefined && item.decision.choice !== "custom";
}

function placeByHand(store: Store, item: Item, slot: Slot): void {
  const latest = note(store, item);
  const { path } = latest;
  if (hasOtherChoice(stateOf(store, path), latest)) {
    decideWhole(store, latest, { decision: { clear: true }, slot, discarded: null });
    return;
  }
  // Only the editors open. Nothing is saved until there is text. A saved hand placement opens
  // them by itself, and a pick on top of it would show it as unfinished.
  update(store, path, (state) => ({
    ...state,
    ...afterUserAction(state, "whole"),
    draft: latest.decision === undefined ? { ...state.draft, picked: slot } : state.draft,
  }));
}

function choose(store: Store, item: Item, option: ChoiceOption): void {
  if (option.choice === "by-hand") {
    placeByHand(store, item, option.slot);
    return;
  }
  const decision = wholeDecision(option.choice);
  decideWhole(store, item, { decision, slot: option.slot, discarded: null });
}

function addPick(store: Store, item: Item, pick: LinePick): void {
  const { path } = note(store, item);
  update(store, path, (state) => ({ ...state, deferred: null, picks: [...state.picks, pick] }));
}

function finish(store: Store, item: Item): void {
  const { path } = note(store, item);
  // Finishing now would lock the item without the text whose save was refused.
  if (stateOf(store, path).failure !== null) return;
  flushPath(store, path);
  enqueue(store, path, { decision: null, slot: null, discarded: null });
}

const isBulk = (
  option: ChoiceOption,
): option is ChoiceOption & { readonly choice: DecideManyInput["choice"] } =>
  option.choice !== "by-hand";

async function chooseMany(
  store: Store,
  paths: ReadonlyArray<string>,
  option: ChoiceOption,
): Promise<void> {
  const { environmentId, runId } = store;
  if (environmentId === null || !isBulk(option)) return;
  const write: Write = bulkWrite(option);
  const idle: Attempt[] = [];
  for (const path of paths) {
    const item = store.items.get(path);
    if (item === undefined) continue;
    flushPath(store, path);
    if (!isDrained(stateOf(store, path))) {
      update(store, path, (state) => ({ ...state, deferred: option }));
      continue;
    }
    update(store, path, (state) => ({
      ...state,
      draft: { ...state.draft, picked: option.slot, cleared: false },
      inFlight: write,
      failure: null,
    }));
    idle.push(attemptOn(write, item));
  }
  if (idle.length === 0) return;
  const result = await runAtomCommand(appAtomRegistry, decideManyCommand, {
    environmentId,
    input: { runId, paths: idle.map(({ path }) => path), choice: option.choice },
  });
  for (const attempt of idle) {
    if (AsyncResult.isSuccess(result)) confirm(store, attempt, result.value.revision);
    else refuse(store, attempt, saveFailure(result));
  }
  stopWhenDrained(store);
}

function attemptOn(write: Write, { path, revision }: Item): Attempt {
  return { write, path, revision, at: Date.now() };
}

function reapply(draft: ItemDraft, write: Write): ItemDraft {
  const change = changeOf(write.decision);
  if (change !== undefined) {
    if (draft.changes[change.id] !== undefined) return draft;
    const ticked = change.upstreamLines !== undefined;
    const edit: ChangeEdit = {
      upstreamLines: [...(change.upstreamLines ?? [])],
      oursLines: [...(change.oursLines ?? [])],
      text: ticked ? null : (change.text ?? ""),
    };
    return { ...draft, changes: { ...draft.changes, [change.id]: edit } };
  }
  const text = textOf(write.decision);
  if (text !== undefined) return { ...draft, text: draft.text ?? text };
  if (write.decision === null) return draft;
  return { picked: write.slot, cleared: isClear(write), changes: {}, text: null };
}

function retry(store: Store, item: Item): void {
  const { path } = note(store, item);
  flushPath(store, path);
  const { failure } = stateOf(store, path);
  if (failure === null) return;
  update(store, path, (state) => ({
    ...state,
    draft: failure.writes.reduce(reapply, state.draft),
    queue: [...failure.writes, ...state.queue],
    failure: null,
  }));
  pump(store, path);
}

/** Work that only moves, or is only seen to be moot, while the run is watched. */
const needsWatch = (store: Store) =>
  Object.values(pathsOf(store)).some(
    (state) => state.queue.length > 0 || state.deferred !== null || state.failure !== null,
  );

let awayAtoms: ReturnType<typeof createUpstreamMergeAtoms> | null = null;

function stopWhenDrained(store: Store): void {
  if (store.stopWatching === null || needsWatch(store)) return;
  store.stopWatching();
  store.stopWatching = null;
}

/**
 * With the page left nothing renders the run, so a write waiting for the item's new revision would
 * sit here. Watch the run until the queue is empty, and drop the store if the run is closed.
 */
function watchWhileAway(store: Store): void {
  const { environmentId, projectId } = store;
  if (environmentId === null || store.stopWatching !== null || !needsWatch(store)) return;
  awayAtoms ??= createUpstreamMergeAtoms(connectionAtomRuntime);
  store.stopWatching = appAtomRegistry.subscribe(
    awayAtoms.source({ environmentId, projectId }),
    (current) => {
      if (current.state !== "ready") return;
      const { run } = current.snapshot;
      if (run?.runId === store.runId) {
        observe(store, run);
        return;
      }
      stores.delete(storeKey(environmentId, store.runId));
      empty(store);
    },
    { immediate: true },
  );
  stopWhenDrained(store);
}

function leave(store: Store): void {
  store.consumers -= 1;
  // A remount in the same commit is not leaving.
  queueMicrotask(() => {
    if (store.consumers > 0) return;
    flushStore(store);
    watchWhileAway(store);
  });
}

function flushStore(store: Store): void {
  for (const path of Object.keys(pathsOf(store))) flushPath(store, path);
}

/** A save refused for a lock can never be sent, so it is not worth a warning. */
const hasUnsent = (store: Store) =>
  Object.values(pathsOf(store)).some(
    (state) => isUnsent(state) || (state.failure !== null && state.failure.code !== "locked"),
  );

window.addEventListener("pagehide", () => stores.forEach(flushStore));
window.addEventListener("beforeunload", (event) => {
  if ([...stores.values()].some(hasUnsent)) event.preventDefault();
});

function attach(store: Store): () => void {
  store.consumers += 1;
  store.stopWatching?.();
  store.stopWatching = null;
  return () => leave(store);
}

function draftsOf(paths: Paths): Drafts {
  return Object.fromEntries(
    Object.entries(paths)
      .filter(([, { draft }]) => !isEmptyDraft(draft))
      .map(([path, { draft }]) => [path, draft]),
  );
}

function isEmptyDraft({ picked, cleared, changes, text }: ItemDraft): boolean {
  return picked === null && !cleared && text === null && Object.keys(changes).length === 0;
}

export function useResolver(run: Run): ResolverHandle {
  const environmentId = useMerge().projectRef?.environmentId ?? null;
  const store = storeFor(environmentId, run);
  const paths = useAtomValue(store.paths);
  const allowed = useAtomValue(decideCommand.permissionAtom(environmentId));
  const contentPath = contentPathOf(paths, run);
  const content = useItemContent(run, contentPath);
  // A new line pick on the open item changes this, which applies it without new content.
  const contentState = contentPath === null ? undefined : paths[contentPath];

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- counts the store's mounted consumers, so it flushes when the page is left
  useEffect(() => attach(store), [store]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- feeds the server's run and item content to the send queue
  useEffect(() => {
    observe(store, run);
    if (contentState === undefined || content === null) return;
    if (!AsyncResult.isSuccess(content) || content.waiting) return;
    takeContent(store, content.value, content.timestamp);
  }, [store, run, content, contentState]);

  const whenAllowed = (action: () => void) => {
    if (allowed) action();
  };
  return {
    allowed,
    drafts: draftsOf(paths),
    saving: Object.values(paths).some(isUnsent),
    failureOf: (path) => paths[path]?.failure ?? null,
    choose: (item, option) => whenAllowed(() => choose(store, item, option)),
    pickSide: (item, { id, side, on }) =>
      whenAllowed(() => addPick(store, item, { id, side, on, line: null })),
    pickLine: (item, pick) => whenAllowed(() => addPick(store, item, pick)),
    editChange: (item, change) =>
      whenAllowed(() => {
        typeText(store, item, change);
        debounce(store, item.path, `change:${change.id}`);
      }),
    editFile: (item, text) =>
      whenAllowed(() => {
        typeText(store, item, { id: null, text });
        debounce(store, item.path, FILE_TARGET);
      }),
    useLines: (item, change) => whenAllowed(() => confirmLines(store, item, change)),
    flush: (item) => whenAllowed(() => flushPath(store, item.path)),
    clear: (item) =>
      whenAllowed(() =>
        decideWhole(store, item, { decision: { clear: true }, slot: null, discarded: null }),
      ),
    finish: (item) => whenAllowed(() => finish(store, item)),
    chooseMany: (selected, option) => whenAllowed(() => void chooseMany(store, selected, option)),
    retry: (item) => whenAllowed(() => retry(store, item)),
  };
}

type DecideViewState = { readonly view: ViewMode; readonly filter: ConflictFilter };

const decideViews = Atom.family((_runId: string) =>
  Atom.make<DecideViewState>({ view: "side-by-side", filter: ALL_ITEMS }).pipe(
    Atom.keepAlive,
    Atom.withLabel(`${LABEL}:view`),
  ),
);

export function useDecideView(run: Run): DecideViewState & {
  readonly setView: (view: ViewMode) => void;
  readonly setFilter: (filter: ConflictFilter) => void;
} {
  const atom = decideViews(run.runId);
  const state = useAtomValue(atom);
  return {
    ...state,
    setView: (view) => appAtomRegistry.set(atom, { ...appAtomRegistry.get(atom), view }),
    setFilter: (filter) => appAtomRegistry.set(atom, { ...appAtomRegistry.get(atom), filter }),
  };
}
