import { useAtomValue } from "@effect/atom-react";
import {
  createEnvironmentRpcCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  createEnvironmentSessionAtoms,
  sessionDeniesScope,
} from "@t3tools/client-runtime/state/session";
import { clientRpcRequiredScopes, type EnvironmentId } from "@t3tools/contracts";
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
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { useEffect } from "react";

import { appAtomRegistry, connectionAtomRuntime } from "../../facade";
import { isElectron } from "../../facade.upstreamMerge";
import { createUpstreamMergeAtoms, useItemContent, useMerge } from "../mergeState";
import {
  ALL_ITEMS,
  blankIsUndecided,
  bulkPaths,
  EMPTY_DRAFT,
  isEditable,
  isPlacedByHand,
  resolveItem,
  textLines,
  type ChangeEdit,
  type ChoiceOption,
  type ConflictFilter,
  type Drafts,
  type ItemDraft,
  type ResolvedChange,
  type Side,
  type Slot,
  type ViewMode,
} from "./resolver.logic";

const DEBOUNCE_MS = 600;
const LABEL = "environment-data:plusplus:upstream-merge:resolver";
const FILE_TARGET = "text";
/** The server answered as if it saved, but its state does not show the write. */
const NOT_SAVED: SaveFailure = { code: "not_saved", message: "" };

type SaveFailure = { readonly code: string; readonly message: string };

export type ResolverHandle = {
  readonly allowed: boolean;
  /** The host said no. A session still being read is not allowed yet, but not denied either. */
  readonly denied: boolean;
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
  /** A finish is queued, or answered and not yet shown. */
  isFinishing(path: string): boolean;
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
type Sent = {
  readonly write: Write;
  readonly revision: number;
  readonly answered: number;
  /** When the write was sent and when the server answered it, to judge how old content is. */
  readonly sentAt: number;
  readonly answeredAt: number;
};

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
  /**
   * The item revision the user's unsent work was made on. Only this client's own saves raise it, so a
   * change by someone else in between is refused as stale instead of overwritten.
   */
  readonly base: number | null;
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
  /** One higher after the run was replaced by an older one. */
  epoch: number;
  run: Run | null;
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
  base: null,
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

const sessionAtoms = createEnvironmentSessionAtoms(connectionAtomRuntime);
const decideScopes = clientRpcRequiredScopes(UPSTREAM_MERGE_WS_METHODS.decide, undefined);
const decideDeniedAtom = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make((get) => {
    if (environmentId === null) return false;
    const session = get(sessionAtoms.sessionStateAtom(environmentId));
    return decideScopes.some((scope) => sessionDeniesScope(session, scope));
  }),
);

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
    epoch: 0,
    run: null,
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
  store.run = null;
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

const isChangeWrite = (write: Write) => changeOf(write.decision) !== undefined;
const isTextWrite = (write: Write) => targetOf(write) === FILE_TARGET;

/** The server keeps either a file's whole text or its changes' choices, never both. */
function replacesTarget(write: Write, target: string): boolean {
  if (isTextWrite(write)) return target.startsWith("change:");
  return isChangeWrite(write) && target === FILE_TARGET;
}

/** Whether this write takes the place of an earlier one. */
const replaces = (next: Write, earlier: Write) =>
  targetOf(earlier) === targetOf(next) || replacesTarget(next, targetOf(earlier));

/** The newest write for this part that still stands: one that replaces the part voids it. */
function latestFor(state: PathState, target: string): Write | null {
  const writes = [
    ...state.settling.map((sent) => sent.write),
    ...(state.inFlight === null ? [] : [state.inFlight]),
    ...state.queue,
  ];
  let latest: Write | null = null;
  for (const write of writes) {
    if (isWhole(write) || replacesTarget(write, target)) latest = null;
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
  if (writes.length === failure.writes.length) return failure;
  return writes.length === 0 ? null : { ...failure, writes };
}

/**
 * A user action replaces a refused whole-item pick and what was refused for the same part. A save
 * that only runs later, such as a debounce, leaves the failure in place.
 */
function afterUserAction(state: PathState, target: string) {
  const failure = withoutRefused(
    state.failure,
    (write) => isWhole(write) || targetOf(write) === target,
  );
  return { deferred: null, failure: failure?.writes.length === 0 ? null : failure };
}

const basedOn = (state: PathState, item: Item) => state.base ?? item.revision;

function queueWith(queue: ReadonlyArray<Write>, next: Write): ReadonlyArray<Write> {
  const kept = isWhole(next)
    ? queue.filter((write) => write.decision === null || isWhole(write))
    : queue.filter((write) => !replaces(next, write));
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
      : withoutRefused(current.failure, (refused) => replaces(write, refused)),
  }));
  pump(store, path);
}

function pump(store: Store, path: string): void {
  const state = stateOf(store, path);
  const write = state.queue[0];
  const item = store.items.get(path);
  if (write === undefined || item === undefined) return;
  if (state.inFlight !== null || state.awaiting !== null) return;
  const revision = basedOn(state, item);
  update(store, path, (current) => ({
    ...current,
    queue: current.queue.slice(1),
    inFlight: write,
    base: revision,
  }));
  void send(store, write, { path, revision });
}

type Attempt = {
  readonly write: Write;
  readonly path: string;
  readonly revision: number;
  readonly at: number;
  readonly epoch: number;
};

type Target = Pick<Item, "path" | "revision">;

async function send(store: Store, write: Write, target: Target): Promise<void> {
  const { environmentId, runId } = store;
  if (environmentId === null) return;
  const { path, revision } = target;
  const attempt = attemptOn(store, write, target);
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

/**
 * The draft without what a saved write replaced on the server: a change takes the whole-file text's
 * place, and a text the changes' place. Work still on its way keeps its draft.
 */
function withoutReplaced(state: PathState, write: Write): ItemDraft {
  const { draft, typing, picks, queue } = state;
  if (isChangeWrite(write)) {
    const textPending = typing.includes(FILE_TARGET) || queue.some(isTextWrite);
    return draft.text === null || textPending ? draft : { ...draft, text: null };
  }
  if (!isTextWrite(write) || Object.keys(draft.changes).length === 0) return draft;
  const changePending =
    picks.length > 0 ||
    typing.some((target) => target !== FILE_TARGET) ||
    queue.some(isChangeWrite);
  return changePending ? draft : { ...draft, changes: {} };
}

function confirm(store: Store, attempt: Attempt, answered: number): void {
  const { write, path, revision, at, epoch } = attempt;
  // The run was replaced since this was sent, so the state that answered it is gone.
  if (epoch !== store.epoch) {
    refuse(store, attempt, NOT_SAVED);
    return;
  }
  const sent = { write, revision, answered, sentAt: at, answeredAt: Date.now() };
  update(store, path, (state) => {
    const settling = write.decision === null ? state.settling : [...state.settling, sent];
    const saved = { ...state, settling, inFlight: null, queue: [] };
    return {
      ...state,
      inFlight: null,
      draft: withoutReplaced(state, write),
      awaiting: { write, revision, answered },
      // A replaced write is never judged: the server no longer holds it, and should not.
      settling: settling.filter((older) => !isSuperseded(saved, older.write)),
      // A failure with nothing left to resend goes once a later save succeeds.
      failure: state.failure?.writes.length === 0 ? null : state.failure,
    };
  });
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

const isSameTarget = (left: Write) => (right: Write) => targetOf(left) === targetOf(right);

/** Whether the user typed or ticked after the whole-item pick the draft was reset for. */
function hasLaterWork({ picks, typing, draft, queue }: PathState): boolean {
  return (
    picks.length > 0 ||
    typing.length > 0 ||
    draft.text !== null ||
    Object.keys(draft.changes).length > 0 ||
    queue.some((write) => write.decision !== null && !isWhole(write))
  );
}

function isInDraft({ changes, text }: ItemDraft, write: Write): boolean {
  const change = changeOf(write.decision);
  return change === undefined ? text !== null : changes[change.id] !== undefined;
}

function refuse(store: Store, attempt: Attempt, failure: SaveFailure): void {
  const { write, path } = attempt;
  update(store, path, (state) => {
    const unsaved = [...(state.failure?.writes ?? []), write, ...state.queue];
    // A pick the user has typed or ticked over is not kept: a retry would replace the later work.
    const overridden = hasLaterWork(state);
    const writes = unsaved
      .reduce<ReadonlyArray<Write>>(queueWith, [])
      .filter((next) => !overridden || !isWhole(next));
    const typed = typedOnly(state.draft, store.items.get(path));
    // A refused whole-item write leaves the saved choice to show, so hand editors close.
    const kept = unsaved.some(isWhole) ? { ...typed, picked: null } : typed;
    // Text a refused pick had dropped is on screen again, so a retry sends it, ahead of that pick.
    const restored = editorWrites(unsaved.reduce(restoreDiscarded, EMPTY_DRAFT)).filter(
      (dropped) => !writes.some(isSameTarget(dropped)) && !isInDraft(state.draft, dropped),
    );
    return {
      ...state,
      draft: unsaved.reduce(restoreDiscarded, kept),
      queue: [],
      inFlight: null,
      deferred: null,
      // A running debounce or a waiting line pick was made before this refusal, so it keeps the old
      // revision.
      base: state.typing.length > 0 || state.picks.length > 0 ? state.base : null,
      failure: { ...failure, writes: [...restored, ...writes] },
    };
  });
  // An older write this one would have replaced can now be judged.
  advance(store, path);
}

function sameLines<Line>(left: ReadonlyArray<Line>, right: ReadonlyArray<Line>): boolean {
  return left.length === right.length && left.every((line, index) => line === right[index]);
}

/** Whether the saved change holds exactly what this edit sent. */
function isSaved(edit: ChangeEdit, change: ChangeDecision): boolean {
  if (edit.text !== null) return edit.text === change.text;
  if (edit.whole !== null) return change.choice === edit.whole;
  return (
    change.choice === "custom" &&
    change.text === undefined &&
    sameLines(edit.upstreamLines, change.upstreamLines ?? []) &&
    sameLines(edit.oursLines, change.oursLines ?? [])
  );
}

function withoutChange(draft: ItemDraft, write: Write): ItemDraft {
  const change = changeOf(write.decision);
  const edit = change === undefined ? undefined : draft.changes[change.id];
  // A blank editor saved as undecided has no text to match, so it stays blank.
  if (change === undefined || edit === undefined || !isSaved(edit, change)) return draft;
  const { [change.id]: _saved, ...changes } = draft.changes;
  return { ...draft, changes };
}

/**
 * Whether a newer write for the same part, or a whole-item choice, came after this one, or is still
 * being typed. A refused one is gone from the queue, so it replaces nothing.
 */
function isSuperseded(state: PathState, write: Write): boolean {
  const target = targetOf(write);
  return latestFor(state, target) !== write || state.typing.includes(target);
}

/** The draft once the server shows this write, keeping what the user changed since. */
function withoutSaved(state: PathState, draft: ItemDraft, write: Write): ItemDraft {
  if (isSuperseded(state, write)) return draft;
  if (changeOf(write.decision) !== undefined) return withoutChange(draft, write);
  const { decision } = write;
  if (decision !== null && "text" in decision) {
    return draft.text === decision.text ? { ...draft, text: null } : draft;
  }
  if (isClear(write)) return { ...draft, cleared: false };
  return draft.picked === write.slot ? { ...draft, picked: null } : draft;
}

const sameText = (left: string, right: string) => sameLines(textLines(left), textLines(right));

/** The server saves a confirmed blank text empty. An unfinished one it keeps as typed. */
const savedBlankAsEmpty = (text: string) => (text.trim() === "" ? "" : text);

/** Whether the item and its content hold what this change or text write sent. */
function holds(item: Item, content: ItemContent, { decision }: Write): boolean {
  if (decision !== null && "text" in decision) {
    const kept = decision.complete ? savedBlankAsEmpty(decision.text) : decision.text;
    return sameText(content.result ?? "", kept);
  }
  const sent = changeOf(decision);
  if (sent === undefined) return false;
  const choice = item.changes.find(({ id }) => id === sent.id)?.choice;
  if (sent.choice !== "custom") return choice === sent.choice;
  const saved = content.changes.find(({ id }) => id === sent.id);
  if (sent.text !== undefined) {
    return saved?.text !== undefined && sameText(saved.text, savedBlankAsEmpty(sent.text));
  }
  return (
    saved?.text === undefined &&
    sameLines(saved?.upstreamLines ?? [], sent.upstreamLines ?? []) &&
    sameLines(saved?.oursLines ?? [], sent.oursLines ?? []) &&
    (sent.upstreamLines !== undefined || choice === undefined || choice === "custom")
  );
}

/** Offers writes the server does not show again, ahead of anything refused after them. */
function notSaved(failure: PathState["failure"], lost: ReadonlyArray<Write>): PathState["failure"] {
  if (lost.length === 0) return failure;
  const later = failure?.writes ?? [];
  const older = lost.filter((write) =>
    later.every((next) => JSON.stringify(next.decision) !== JSON.stringify(write.decision)),
  );
  return { ...(failure ?? NOT_SAVED), writes: [...older, ...later] };
}

/** Drops these writes from settling, keeps what they sent in the draft and offers them again. */
function markLost(state: PathState, lost: ReadonlyArray<Sent>): PathState {
  if (lost.length === 0) return state;
  const writes = lost.map((sent) => sent.write);
  return {
    ...state,
    settling: state.settling.filter((sent) => !lost.includes(sent)),
    draft: writes.reduce(
      (draft, write) => (isInDraft(draft, write) ? draft : reapply(draft, write)),
      state.draft,
    ),
    failure: notSaved(state.failure, writes),
  };
}

/** What the item itself records of a write, without its content. */
function reflects(item: Item, { decision }: Write): boolean {
  if (decision === null) return item.locked === true;
  if ("choice" in decision) return item.decision?.choice === decision.choice;
  if ("text" in decision) return item.draft !== undefined || item.decision !== undefined;
  if ("leaveForAi" in decision) return item.assigned === "ai";
  if ("clear" in decision) {
    return (
      item.decision === undefined &&
      item.assigned !== "ai" &&
      item.changes.every((change) => change.choice === undefined)
    );
  }
  return decision.changes.every((sent) => {
    const choice = item.changes.find(({ id }) => id === sent.id)?.choice;
    const undecided =
      sent.choice === "custom" && sent.text === undefined && sent.upstreamLines === undefined;
    return choice === (undecided ? undefined : sent.choice);
  });
}

/**
 * Whether the item's new revision is this write alone. A whole choice in the AI step and a finished
 * item are saved and then locked, which is two revisions.
 */
function isOwnStep(item: Item, write: Write, from: number): boolean {
  const locks = write.decision === null || "choice" in write.decision;
  const steps = item.revision - from;
  const locked = steps === 2 && locks && item.locked === true;
  return (steps === 1 || locked) && reflects(item, write);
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

/**
 * Stops waiting once the run shows everything the answer covered: either the item moved on, or the
 * write left it alone.
 */
function release(store: Store, state: PathState, item: Item | undefined): PathState {
  const { awaiting } = state;
  if (awaiting === null || item === undefined || store.runRevision < awaiting.answered)
    return state;
  const { write, revision } = awaiting;
  if (item.revision > revision) {
    // Anything but this client's save means someone else changed the item, so the base stays.
    const own = isOwnStep(item, write, revision);
    return { ...state, awaiting: null, base: own ? item.revision : revision };
  }
  // A whole choice the server skipped settles silently. Typed or ticked work is judged below.
  if (!isWhole(write)) return { ...state, awaiting: null };
  return {
    ...state,
    awaiting: null,
    settling: state.settling.filter((sent) => sent.write !== write),
    draft: withoutGuess(state, write),
  };
}

/**
 * Judges the typed and ticked writes that left the item as it was, so no content will follow. One
 * that a later write replaces waits until that write is answered.
 */
function judgeUntouched(store: Store, state: PathState, item: Item | undefined): PathState {
  if (item === undefined) return state;
  const untouched = state.settling.filter(
    (sent) =>
      needsContent(sent) &&
      sent.answered <= store.runRevision &&
      item.revision <= sent.revision &&
      !isSuperseded(state, sent.write),
  );
  if (untouched.length === 0) return state;
  const held = untouched.filter((sent) => reflects(item, sent.write));
  const lost = untouched.filter((sent) => !held.includes(sent));
  const settling = state.settling.filter((sent) => !held.includes(sent));
  return markLost({ ...state, settling }, lost);
}

const bulkWrite = (option: ChoiceOption & { readonly choice: DecideManyInput["choice"] }) => ({
  decision: wholeDecision(option.choice),
  slot: option.slot,
  discarded: null,
});

/** Shows a whole-item pick in place of the draft, keeping what that drops for a refusal. */
function replaceDraft(state: PathState, write: Write) {
  const { changes, text } = state.draft;
  return {
    draft: { picked: write.slot, cleared: isClear(write), changes: {}, text: null },
    write: { ...write, discarded: { changes, text } },
  };
}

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
  const next = replaceDraft(state, bulkWrite(deferred));
  update(store, path, (current) => ({ ...current, draft: next.draft, base: null }));
  enqueue(store, path, next.write);
}

/** With nothing left to send, the next action is made on whatever the item is then. */
function rebase(store: Store, path: string): void {
  update(store, path, (state) =>
    state.base === null || isUnsent(state) || state.awaiting !== null
      ? state
      : { ...state, base: null },
  );
}

function proceed(store: Store, path: string): void {
  update(store, path, (state) => closeHandPick(state, store.items.get(path)));
  applyDeferred(store, path);
  pump(store, path);
  rebase(store, path);
}

/** Moves a path on once the subscription shows a newer run. */
function advance(store: Store, path: string): void {
  const item = store.items.get(path);
  const revision = item?.revision ?? 0;
  update(store, path, (state) => {
    const settled = settle(state, (sent) => !needsContent(sent) && sent.revision < revision);
    return judgeUntouched(store, release(store, settled, item), item);
  });
  proceed(store, path);
}

/** A run older than what the store knows replaced it, so nothing awaited will arrive. */
function rewind(store: Store): void {
  store.runRevision = 0;
  store.epoch += 1;
  for (const path of Object.keys(pathsOf(store))) {
    update(store, path, (state) => {
      // Saved, says the answer, but never shown, and now the state it was saved in is gone.
      const unshown = state.settling
        .filter((sent) => needsContent(sent) && !isSuperseded(state, sent.write))
        .map((sent) => sent.write);
      const keep = isUnsent(state) || unshown.length > 0;
      return {
        ...state,
        awaiting: null,
        base: null,
        settling: [],
        draft: keep ? state.draft : typedOnly(state.draft, undefined),
        failure: notSaved(state.failure, unshown),
      };
    });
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
  store.run = run;
  // A full run replaces what is known. Only handlers, which may hold an older item, go through note.
  store.items.clear();
  for (const item of run.items) store.items.set(item.path, item);
  for (const path of Object.keys(pathsOf(store))) advance(store, path);
}

type Ticks = Pick<ChangeEdit, "upstreamLines" | "oursLines" | "whole">;

const allLines = (lines: ReadonlyArray<string>) =>
  Array.from({ length: lines.length }, (_, index) => index + 1);

/** How much of one side stays picked: all of it, none, or some lines. */
function sideAfter(change: ResolvedChange, side: Side, pick: LinePick) {
  if (side === pick.side) return pick.on ? "all" : "none";
  if (change.picked.sides[side]) return "all";
  return change.picked[side].length === 0 ? "none" : "part";
}

/** A toggled side that leaves every side whole or untouched is that choice, lines or not. */
function sideTicks(change: ResolvedChange, pick: LinePick): Ticks {
  const upstream = sideAfter(change, "upstream", pick);
  const ours = sideAfter(change, "ours", pick);
  const upstreamLines = upstream === "all" ? allLines(change.upstream) : [];
  const oursLines = ours === "all" ? allLines(change.ours) : [];
  if (upstream === "part" || ours === "part") {
    return {
      upstreamLines: upstream === "part" ? [...change.picked.upstream] : upstreamLines,
      oursLines: ours === "part" ? [...change.picked.ours] : oursLines,
      whole: null,
    };
  }
  if (upstream === "all" && ours === "all") return { upstreamLines, oursLines, whole: "both" };
  if (upstream === "all") return { upstreamLines, oursLines, whole: "upstream" };
  return { upstreamLines, oursLines, whole: ours === "all" ? "ours" : null };
}

function lineTicks(change: ResolvedChange, pick: LinePick & { readonly line: number }): Ticks {
  const others = change.picked[pick.side].filter((picked) => picked !== pick.line);
  const lines = pick.on ? [...others, pick.line].toSorted((left, right) => left - right) : others;
  return {
    upstreamLines: pick.side === "upstream" ? lines : [...change.picked.upstream],
    oursLines: pick.side === "ours" ? lines : [...change.picked.ours],
    whole: null,
  };
}

function ticksWrite(id: string, { upstreamLines, oursLines, whole }: Ticks): Write {
  if (whole !== null) return changeWrite({ id, choice: whole });
  // Nothing ticked is undecided.
  if (upstreamLines.length + oursLines.length === 0) return changeWrite({ id, choice: "custom" });
  return changeWrite({ id, choice: "custom", upstreamLines, oursLines });
}

function applyPick(store: Store, content: ItemContent, pick: LinePick): void {
  const { path } = content;
  const item = store.items.get(path);
  if (item === undefined) return;
  const { draft } = stateOf(store, path);
  const change = resolveItem({ item, content, draft }).changes.find(({ id }) => id === pick.id);
  if (change === undefined) return;
  const { line } = pick;
  const ticks = line === null ? sideTicks(change, pick) : lineTicks(change, { ...pick, line });
  cancel(store, path, `change:${pick.id}`);
  update(store, path, (state) => ({
    ...state,
    ...afterUserAction(state, `change:${pick.id}`),
    draft: {
      ...state.draft,
      picked: state.draft.picked === "ai" ? null : state.draft.picked,
      changes: { ...state.draft.changes, [pick.id]: { ...ticks, text: null } },
    },
  }));
  enqueue(store, path, ticksWrite(pick.id, ticks));
}

/** `freshAt` is when the content was fetched, null while it is refetching or the refetch failed. */
function takeContent(store: Store, content: ItemContent, freshAt: number | null): void {
  const { path } = content;
  const { picks } = stateOf(store, path);
  if (picks.length > 0) {
    update(store, path, (state) => ({ ...state, picks: [] }));
    // The sides never change within a run, so the last good content serves.
    for (const pick of picks) applyPick(store, content, pick);
  }
  const item = store.items.get(path);
  if (freshAt !== null && item !== undefined) verify(store, content, freshAt);
  proceed(store, path);
}

/**
 * Settles the writes this content holds. Content fetched after the answer that does not hold a write
 * keeps the draft and offers the write again; older content decides nothing.
 */
function verify(store: Store, content: ItemContent, freshAt: number): void {
  const { path } = content;
  const item = store.items.get(path);
  if (item === undefined) return;
  update(store, path, (state) => {
    const judged = state.settling.filter(
      (sent) =>
        needsContent(sent) &&
        sent.revision < item.revision &&
        sent.answered <= store.runRevision &&
        sent.sentAt <= freshAt &&
        (holds(item, content, sent.write) ||
          (sent.answeredAt <= freshAt && !isSuperseded(state, sent.write))),
    );
    if (judged.length === 0) return state;
    const lost = judged.filter((sent) => !holds(item, content, sent.write));
    const settled = settle(state, (sent) => judged.includes(sent) && !lost.includes(sent));
    return markLost(settled, lost);
  });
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
    [id]: {
      upstreamLines: edit?.upstreamLines ?? [],
      oursLines: edit?.oursLines ?? [],
      whole: null,
      text,
    },
  };
  return { ...draft, picked, changes };
}

function typeText(store: Store, item: Item, change: { id: string | null; text: string }): void {
  const { path } = note(store, item);
  const target = change.id === null ? FILE_TARGET : `change:${change.id}`;
  const latest = note(store, item);
  update(store, path, (state) => ({
    ...state,
    ...afterUserAction(state, target),
    base: basedOn(state, latest),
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
  const latest = note(store, item);
  const { path } = latest;
  cancelAll(store, path);
  const next = replaceDraft(stateOf(store, path), write);
  update(store, path, (state) => ({
    ...state,
    picks: [],
    deferred: null,
    failure: null,
    base: basedOn(state, latest),
    draft: next.draft,
  }));
  enqueue(store, path, next.write);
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
  const { draft, ...current } = stateOf(store, path);
  const clearing = latestFor({ draft, ...current }, "whole") !== null;
  if (latest.decision?.choice === "custom" && !clearing) return;
  update(store, path, (state) => ({
    ...state,
    ...afterUserAction(state, "whole"),
    base: basedOn(state, latest),
    draft: { ...state.draft, picked: slot },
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
  const latest = note(store, item);
  update(store, latest.path, (state) => ({
    ...state,
    deferred: null,
    base: basedOn(state, latest),
    picks: [...state.picks, pick],
  }));
}

/** The awaited answer is dropped only once the run shows the item's new revision. */
function isFinishing({ queue, inFlight, awaiting }: PathState): boolean {
  return [...queue, inFlight, awaiting?.write].some((write) => write?.decision === null);
}

/** A refused finish alone lost no text, so it may simply be asked again. */
function holdsUnsaved({ failure }: PathState): boolean {
  if (failure === null) return false;
  return failure.writes.length === 0 || failure.writes.some((write) => write.decision !== null);
}

function finish(store: Store, item: Item): void {
  const { path } = note(store, item);
  const state = stateOf(store, path);
  // Finishing now would lock the item without the text whose save was refused.
  if (isFinishing(state) || holdsUnsaved(state)) return;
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
  const idle: Attempt[] = [];
  for (const path of paths) {
    const item = store.items.get(path);
    // A refused save keeps its text and its "Try again": bulk leaves such an item alone.
    if (item === undefined || stateOf(store, path).failure !== null) continue;
    flushPath(store, path);
    if (!isDrained(stateOf(store, path))) {
      update(store, path, (state) => ({ ...state, deferred: option }));
      continue;
    }
    const state = stateOf(store, path);
    const next = replaceDraft(state, bulkWrite(option));
    const revision = basedOn(state, item);
    update(store, path, (current) => ({
      ...current,
      draft: next.draft,
      inFlight: next.write,
      base: revision,
    }));
    idle.push(attemptOn(store, next.write, { path, revision }));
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

function attemptOn(store: Store, write: Write, { path, revision }: Target): Attempt {
  return { write, path, revision, at: Date.now(), epoch: store.epoch };
}

function reapply(draft: ItemDraft, write: Write): ItemDraft {
  const change = changeOf(write.decision);
  if (change !== undefined) {
    const edit: ChangeEdit = {
      upstreamLines: [...(change.upstreamLines ?? [])],
      oursLines: [...(change.oursLines ?? [])],
      whole: change.choice === "custom" ? null : change.choice,
      text: change.text ?? null,
    };
    return { ...draft, changes: { ...draft.changes, [change.id]: edit } };
  }
  const text = textOf(write.decision);
  if (text !== undefined) return { ...draft, text };
  if (write.decision === null) return draft;
  return { picked: write.slot, cleared: isClear(write), changes: {}, text: null };
}

function retry(store: Store, item: Item): void {
  const { path, revision } = note(store, item);
  flushPath(store, path);
  const { failure } = stateOf(store, path);
  if (failure === null) return;
  update(store, path, (state) => ({
    ...state,
    base: revision,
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

/** Whether the draft holds lines the user typed, not only picks and ticks. */
export function holdsText(draft: ItemDraft | undefined): boolean {
  if (draft === undefined) return false;
  return draft.text !== null || Object.values(draft.changes).some((edit) => edit.text !== null);
}

/** Whether something here can still be saved, which a closing tab would lose. */
function hasUnsent(store: Store): boolean {
  const { run } = store;
  return Object.entries(pathsOf(store)).some(([path, state]) => {
    const item = store.items.get(path);
    // Refused text stays wanted although the present step no longer takes it.
    if (state.failure !== null && holdsText(state.draft)) return true;
    if (run !== null && item !== undefined && !isEditable(run, item)) return false;
    return isUnsent(state) || (state.failure !== null && state.failure.writes.length > 0);
  });
}

window.addEventListener("pagehide", () => stores.forEach(flushStore));
window.addEventListener("beforeunload", (event) => {
  // Electron closes without a word when this is prevented, and the flush on pagehide still runs.
  if (!isElectron && [...stores.values()].some(hasUnsent)) event.preventDefault();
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
  const gt = useGT();
  const environmentId = useMerge().projectRef?.environmentId ?? null;
  const store = storeFor(environmentId, run);
  const paths = useAtomValue(store.paths);
  const allowed = useAtomValue(decideCommand.permissionAtom(environmentId));
  const denied = useAtomValue(decideDeniedAtom(environmentId));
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
    const value = AsyncResult.value(content);
    if (Option.isNone(value)) return;
    const fresh = AsyncResult.isSuccess(content) && !content.waiting;
    takeContent(store, value.value, fresh ? content.timestamp : null);
  }, [store, run, content, contentState]);

  const whenAllowed = (action: () => void) => {
    if (allowed) action();
  };
  return {
    allowed,
    denied,
    drafts: draftsOf(paths),
    saving: Object.values(paths).some(isUnsent),
    failureOf: (path) => {
      const failure = paths[path]?.failure ?? null;
      if (failure?.code !== NOT_SAVED.code) return failure;
      return { code: failure.code, message: gt`This was not saved. Try again.` };
    },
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
    isFinishing: (path) => isFinishing(paths[path] ?? IDLE_PATH),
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
