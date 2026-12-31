import * as Effect from "effect/Effect";
import { Command } from "effect/cli";

import type { UpstreamSyncEvent } from "@t3tools/contracts/plusplus/upstreamSync";

import { type PathDecision, syncStartedEvent } from "../upstreamResolver.ts";
import {
  INDEX_ABSENT,
  LOCKFILE_PATH,
  type UpstreamSyncOptions,
  upstreamReleaseRef,
  runWithSharedOptions,
} from "./core.ts";
import { emitEvents, say } from "./events.ts";
import { type ResolverRecord, readResolverRecord } from "./records.ts";
import { readStagedRegistry, mergeRoutedStops } from "./lockfile.ts";
import {
  indexStates,
  worktreeHash,
  classifyUpstreamPaths,
  applyResolution,
  lowestStopOf,
  strayConflictStops,
  haltedPathsOf,
  recordResolution,
  recordedEntries,
  prepareFactsOf,
  resolutionEvents,
  haltedError,
} from "./apply.ts";
import { workflowGateIssues, workflowStops } from "./gates.ts";
import { readRegistryAt, resolveContext, requirePendingMerge } from "./mergeState.ts";

const EDITED_UNSTAGED_REASON =
  "edited in the working tree but not staged; stage it, then run resolve";
const HAND_STAGED_RULE = "kept: staged by hand after a stop";
const INDEX_UNMERGED = "unmerged";

interface WaitingPaths {
  readonly stagedByHand: Array<PathDecision>;
  readonly editedUnstaged: Array<PathDecision>;
  readonly retry: Array<PathDecision>;
}

// A halted path with a different stage-0 entry was staged by a person or agent and is never
// touched. One whose working file moved without staging stays a stop. Lockfiles always regenerate.
const partitionWaiting = Effect.fn("upstream-sync.partitionWaiting")(function* (
  cwd: string,
  input: { readonly decisions: ReadonlyArray<PathDecision>; readonly record: ResolverRecord },
) {
  const states = yield* indexStates(cwd);
  const waiting: WaitingPaths = { stagedByHand: [], editedUnstaged: [], retry: [] };
  for (const entry of input.decisions) {
    const recorded = input.record.paths[entry.path];
    const failedRegeneration =
      entry.path === LOCKFILE_PATH &&
      (input.record.stops?.some((stop) => stop.path === entry.path) ?? false);
    if (recorded === undefined || (!recorded.halted && !failedRegeneration)) continue;
    if (entry.path === LOCKFILE_PATH) {
      waiting.retry.push(entry);
      continue;
    }
    const index = states.get(entry.path) ?? INDEX_ABSENT;
    if (index !== recorded.index && index !== INDEX_UNMERGED) {
      waiting.stagedByHand.push(entry);
      continue;
    }
    if ((yield* worktreeHash(cwd, entry.path)) !== recorded.worktree) {
      waiting.editedUnstaged.push(entry);
      continue;
    }
    waiting.retry.push(entry);
  }
  return waiting;
});

// The staged registry carries a person's row edits, but once verify has staged the refresh its
// rows are re-keyed and its upstreamRef is the tag, which would diff the tag against itself. From
// then on the paths are classified against the fork's committed registry, as verify does.
const readResolveRegistry = Effect.fn("upstream-sync.readResolveRegistry")(function* (cwd: string) {
  const committed = yield* readRegistryAt(cwd, "HEAD");
  const staged = yield* readStagedRegistry(cwd);
  return staged.upstreamRef === committed.upstreamRef ? staged : committed;
});

// Re-runs the resolver on the stops a person or agent has worked on.
export const resolveUpstreamSync = Effect.fn("upstream-sync.resolve")(function* (
  options: UpstreamSyncOptions,
) {
  const { cwd, tag } = yield* resolveContext(options);
  yield* requirePendingMerge(cwd, tag);
  const record = yield* readResolverRecord(cwd, tag);
  const registry = yield* readResolveRegistry(cwd);
  const releaseRef = upstreamReleaseRef(tag);
  const decisions = yield* classifyUpstreamPaths(cwd, { registry, targetRef: releaseRef });
  const waiting = yield* partitionWaiting(cwd, { decisions, record });
  const waitingCount =
    waiting.stagedByHand.length + waiting.editedUnstaged.length + waiting.retry.length;
  yield* emitEvents(options, [
    syncStartedEvent({ tag, upstreamRef: registry.upstreamRef, pathCount: waitingCount }),
  ]);

  const regenerationStops = yield* applyResolution(cwd, {
    decisions: waiting.retry,
    targetRef: releaseRef,
  });
  const stillHalted = [...waiting.retry, ...waiting.editedUnstaged];
  const editedStops = waiting.editedUnstaged.map((entry) => ({
    stop: lowestStopOf(entry),
    path: entry.path,
    reason: EDITED_UNSTAGED_REASON,
  }));
  const strays = yield* strayConflictStops(cwd, haltedPathsOf(stillHalted));
  const workflowIssues = yield* workflowGateIssues(
    cwd,
    { upstreamRef: registry.upstreamRef, targetRef: releaseRef },
    registry.workflows,
  );
  const stops = [
    ...mergeRoutedStops([
      ...waiting.retry.flatMap((entry) => (entry.path === LOCKFILE_PATH ? [] : entry.stops)),
      ...regenerationStops,
      ...strays,
    ]),
    ...editedStops,
    ...workflowStops(workflowIssues),
  ];
  yield* recordResolution(cwd, {
    entries: [
      ...recordedEntries(waiting.retry).map((entry) =>
        entry.path === LOCKFILE_PATH ? { ...entry, halted: regenerationStops.length > 0 } : entry,
      ),
      ...waiting.stagedByHand.map((entry) => ({ path: entry.path, halted: false })),
    ],
    kept: record.paths,
    carried: prepareFactsOf(record),
  });
  yield* emitEvents(options, [
    ...waiting.stagedByHand.map((entry): UpstreamSyncEvent => ({
      _tag: "pathResolved",
      path: entry.path,
      class: entry.class,
      rule: HAND_STAGED_RULE,
    })),
    ...resolutionEvents(waiting.retry, stops),
  ]);
  if (stops.length > 0) return yield* haltedError(stops, []);
  yield* say(options, `Resolved every stop of ${tag}. Run verify --tag ${tag}.`);
});

export const resolveCommand = Command.make("resolve").pipe(
  Command.withDescription("Re-run the resolver on the stops of a pending merge."),
  Command.withHandler(() => runWithSharedOptions(resolveUpstreamSync)),
);
