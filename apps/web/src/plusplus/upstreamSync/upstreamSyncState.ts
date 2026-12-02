import { useAtomValue } from "@effect/atom-react";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ScopedProjectRef } from "@t3tools/contracts";
import {
  UPSTREAM_SYNC_WS_METHODS,
  type UpstreamSyncRun,
} from "@t3tools/contracts/plusplus/upstreamSync";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom } from "effect/reactivity";

import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useProjects } from "../../state/entities";
import { pickForkProject } from "../upstreamRelease.logic";
import { activeUpstreamSyncRun, applyUpstreamSyncStreamItem } from "./upstreamSync.logic";

/** Bumped after a start or discard, the two commands that change which run is current. */
const upstreamSyncRunChangeCountAtom = Atom.make(0).pipe(
  Atom.keepAlive,
  Atom.withLabel("upstream-sync:run-change-count"),
);

const upstreamSyncRefreshAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => [
    get(environmentCatalog.sessionGenerationAtom(environmentId)),
    get(upstreamSyncRunChangeCountAtom),
  ]).pipe(Atom.withLabel(`upstream-sync:refresh:${environmentId}`)),
);

const upstreamSyncCurrent = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:plusplus:upstream-sync:current",
  tag: UPSTREAM_SYNC_WS_METHODS.current,
  staleTimeMs: 0,
  refreshTrigger: ({ environmentId }) => upstreamSyncRefreshAtom(environmentId),
});

const upstreamSyncHandoffPrompt = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:plusplus:upstream-sync:handoff-prompt",
  tag: UPSTREAM_SYNC_WS_METHODS.handoffPrompt,
  staleTimeMs: 0,
  refreshTrigger: ({ environmentId }) => upstreamSyncRefreshAtom(environmentId),
});

// A reconnect restarts the stream, which opens with a snapshot, so the fold needs no repair.
const upstreamSyncRunStream = createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "environment-data:plusplus:upstream-sync:subscribe",
  tag: UPSTREAM_SYNC_WS_METHODS.subscribe,
  transform: (stream) =>
    stream.pipe(Stream.scan(() => null as UpstreamSyncRun | null, applyUpstreamSyncStreamItem)),
});

const noRunAtom = Atom.make(AsyncResult.success<UpstreamSyncRun | null>(null)).pipe(
  Atom.withLabel("upstream-sync:no-run"),
);

const bumpRunChangeCount = () =>
  Effect.sync(() => appAtomRegistry.update(upstreamSyncRunChangeCountAtom, (count) => count + 1));

const upstreamSyncCommand = <
  Tag extends Exclude<
    (typeof UPSTREAM_SYNC_WS_METHODS)[keyof typeof UPSTREAM_SYNC_WS_METHODS],
    typeof UPSTREAM_SYNC_WS_METHODS.subscribe
  >,
>(
  tag: Tag,
  onSettled?: typeof bumpRunChangeCount,
) =>
  createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: `environment-data:plusplus:upstream-sync:${tag}`,
    tag,
    ...(onSettled === undefined ? {} : { onSettled }),
  });

export const upstreamSyncCommands = {
  start: upstreamSyncCommand(UPSTREAM_SYNC_WS_METHODS.start, bumpRunChangeCount),
  cancel: upstreamSyncCommand(UPSTREAM_SYNC_WS_METHODS.cancel),
  resume: upstreamSyncCommand(UPSTREAM_SYNC_WS_METHODS.resume),
  rerun: upstreamSyncCommand(UPSTREAM_SYNC_WS_METHODS.rerun),
  finish: upstreamSyncCommand(UPSTREAM_SYNC_WS_METHODS.finish),
  discard: upstreamSyncCommand(UPSTREAM_SYNC_WS_METHODS.discard, bumpRunChangeCount),
  recordHandoff: upstreamSyncCommand(UPSTREAM_SYNC_WS_METHODS.recordHandoff),
};

export function failureMessage(
  result: Parameters<typeof squashAtomCommandFailure>[0],
  fallback: string,
): string {
  const error = squashAtomCommandFailure(result);
  return error instanceof Error ? error.message : fallback;
}

export const upstreamSyncDialogOpenAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("upstream-sync:dialog-open"),
);

export function openUpstreamSyncDialog(): void {
  appAtomRegistry.set(upstreamSyncDialogOpenAtom, true);
}

/** `current` names the run on mount and after a reconnect; the stream then carries its changes. */
function useUpstreamSyncRun(projectRef: ScopedProjectRef | null): UpstreamSyncRun | null {
  const current = useAtomValue(
    projectRef === null
      ? noRunAtom
      : upstreamSyncCurrent({
          environmentId: projectRef.environmentId,
          input: { projectId: projectRef.projectId },
        }),
  );
  const currentRun = AsyncResult.getOrElse(current, () => null);
  const streamed = useAtomValue(
    projectRef === null || currentRun === null
      ? noRunAtom
      : upstreamSyncRunStream({
          environmentId: projectRef.environmentId,
          input: { runId: currentRun.runId },
        }),
  );
  return activeUpstreamSyncRun(AsyncResult.getOrElse(streamed, () => null) ?? currentRun);
}

/** The fork project and its run, once the caller's gates let the merge UI show. */
export function useForkUpstreamSync(eligible: boolean) {
  const projectRef = pickForkProject(useProjects());
  return { projectRef, run: useUpstreamSyncRun(eligible ? projectRef : null) };
}

/** The agent prompt for the run's stops, as the server builds it. */
export function useUpstreamSyncHandoffPrompt(environmentId: EnvironmentId, runId: string) {
  return useAtomValue(upstreamSyncHandoffPrompt({ environmentId, input: { runId } }));
}
