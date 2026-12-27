import type {
  Access,
  Changed,
  Item,
  Release,
  Run,
  RunDelta,
  Snapshot,
  UnreadableFile,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import * as Equal from "effect/Equal";

import type { AgentStatus } from "./modules.ts";

/** Not part of `RunDelta`, or compared item by item. */
const FIELDS_NOT_COMPARED: ReadonlySet<string> = new Set([
  "version",
  "revision",
  "runId",
  "projectId",
  "items",
]);

const openRun = (run: Run | null): Run | null => (run?.status === "closed" ? null : run);

/** A closed run is no run. `unreadable` is left out when empty. */
export const snapshotOf: (state: {
  readonly access: Access;
  readonly release: Release;
  readonly run: Run | null;
  readonly unreadable: ReadonlyArray<UnreadableFile>;
}) => Snapshot = ({ access, release, run, unreadable }) => ({
  _tag: "snapshot",
  access,
  release,
  run: openRun(run),
  ...(unreadable.length > 0 && { unreadable }),
});

const changedFields = (before: Run, after: Run) => {
  const previous: Readonly<Record<string, unknown>> = before;
  const next: Readonly<Record<string, unknown>> = after;
  const fields = [...new Set([...Object.keys(before), ...Object.keys(after)])];
  return Object.fromEntries(
    fields
      .filter((field) => !FIELDS_NOT_COMPARED.has(field))
      .filter((field) => !Equal.equals(previous[field], next[field]))
      .map((field) => [field, next[field] ?? null]),
  );
};

const changedItems = (before: ReadonlyArray<Item>, after: ReadonlyArray<Item>) => {
  const previous = new Map(before.map((item) => [item.path, item]));
  return after.filter((item) => !Equal.equals(previous.get(item.path), item));
};

/** The changed fields of a saved change, always with `updatedAt`. */
export const runDelta: (before: Run, after: Run) => RunDelta = (before, after) => {
  const items = changedItems(before.items, after.items);
  const stageChanged = before.step !== after.step || before.status !== after.status;
  return {
    ...changedFields(before, after),
    ...(after.progress === undefined
      ? { progress: null }
      : stageChanged && { progress: after.progress }),
    ...(items.length > 0 && { items }),
    updatedAt: after.updatedAt,
  };
};

const hasOnlyAppendedItems = (before: Run, after: Run) =>
  before.items.every((item, index) => after.items[index]?.path === item.path);

const savedRunChange = (before: Run | null, after: Run) => {
  if (before === null || before.runId !== after.runId) return after;
  // Only a delta to `closed` leaves the client without a run.
  if (after.status !== "closed" && !hasOnlyAppendedItems(before, after)) return after;
  return runDelta(before, after);
};

/**
 * The event for a saved run. It holds the full run when `before` is null or another run, and when an
 * item is gone, because a delta cannot remove one.
 */
export const savedRunEvent: (before: Run | null, after: Run) => Changed = (before, after) => ({
  _tag: "changed",
  revision: after.revision,
  run: savedRunChange(before, after),
});

/** An event that saved nothing in `run`, which gives the revision. */
export const unsavedEvent: (
  run: Run | null,
  change: Pick<Changed, "release" | "access"> & { readonly run?: Pick<RunDelta, "progress"> },
) => Changed = (run, { run: progress, ...change }) => {
  const open = openRun(run);
  return {
    _tag: "changed",
    revision: open?.revision ?? 0,
    ...change,
    // The client holds no run to apply progress to, and would subscribe again.
    ...(open !== null && progress !== undefined && { run: progress }),
  };
};

const countItems = (items: ReadonlyArray<Item>): AgentStatus["counts"] => {
  const unsettled = items.filter((item) => item.decision?.by !== "rule");
  const unresolved = unsettled.filter((item) => item.decision === undefined);
  return {
    total: unsettled.length,
    you: unsettled.filter((item) => item.decision?.by === "you").length,
    ai: unsettled.filter((item) => item.decision?.by === "ai").length,
    forAi: unresolved.filter((item) => item.assigned === "ai").length,
    undecided: unresolved.filter((item) => item.assigned !== "ai").length,
    waiting: unresolved.filter((item) => item.assigned === "you").length,
  };
};

export const agentStatus: (run: Run) => AgentStatus = (run) => ({
  runId: run.runId,
  tag: run.tag,
  step: run.step,
  status: run.status,
  worktreePath: run.worktreePath,
  branch: run.branch,
  ...(run.progress !== undefined && { progress: run.progress }),
  counts: countItems(run.items),
  ...(run.ai !== undefined && { threadId: run.ai.threadId }),
  ...(run.stop !== undefined && { stop: run.stop }),
  items: run.items
    .filter((item) => item.decision === undefined)
    .map(({ path, kind, title }) => ({ path, kind, title })),
  requests: run.ai?.requests.filter((request) => request.answer === undefined) ?? [],
});
