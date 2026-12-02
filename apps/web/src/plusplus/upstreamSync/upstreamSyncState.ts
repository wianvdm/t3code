import { useAtomValue } from "@effect/atom-react";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ScopedProjectRef } from "@t3tools/contracts";
import {
  UPSTREAM_SYNC_WS_METHODS,
  type UpstreamSyncRun,
} from "@t3tools/contracts/plusplus/upstreamSync";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect } from "react";

import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useProjects } from "../../state/entities";
import { pickForkProject } from "../upstreamRelease.logic";
import { activeUpstreamSyncRun } from "./upstreamSync.logic";

const UPSTREAM_SYNC_POLL_INTERVAL_MS = 2000;

/** Bumped after every command so the current-run query reads again, whichever surface issued it. */
const upstreamSyncChangeCountAtom = Atom.make(0).pipe(
  Atom.keepAlive,
  Atom.withLabel("upstream-sync:change-count"),
);

const upstreamSyncRefreshAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => [
    get(environmentCatalog.sessionGenerationAtom(environmentId)),
    get(upstreamSyncChangeCountAtom),
  ]).pipe(Atom.withLabel(`upstream-sync:refresh:${environmentId}`)),
);

const upstreamSyncCurrent = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:plusplus:upstream-sync:current",
  tag: UPSTREAM_SYNC_WS_METHODS.current,
  staleTimeMs: 0,
  refreshTrigger: ({ environmentId }) => upstreamSyncRefreshAtom(environmentId),
});

const noRunAtom = Atom.make(AsyncResult.success<UpstreamSyncRun | null>(null)).pipe(
  Atom.withLabel("upstream-sync:no-run"),
);

function currentRunAtom(projectRef: ScopedProjectRef | null) {
  return projectRef === null
    ? noRunAtom
    : upstreamSyncCurrent({
        environmentId: projectRef.environmentId,
        input: { projectId: projectRef.projectId },
      });
}

const bumpChangeCount = () =>
  Effect.sync(() => appAtomRegistry.update(upstreamSyncChangeCountAtom, (count) => count + 1));

const upstreamSyncCommand = <
  Tag extends (typeof UPSTREAM_SYNC_WS_METHODS)[keyof typeof UPSTREAM_SYNC_WS_METHODS],
>(
  tag: Tag,
) =>
  createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: `environment-data:plusplus:upstream-sync:${tag}`,
    tag,
    onSettled: bumpChangeCount,
  });

export const upstreamSyncCommands = {
  start: upstreamSyncCommand(UPSTREAM_SYNC_WS_METHODS.start),
  cancel: upstreamSyncCommand(UPSTREAM_SYNC_WS_METHODS.cancel),
  resume: upstreamSyncCommand(UPSTREAM_SYNC_WS_METHODS.resume),
  rerun: upstreamSyncCommand(UPSTREAM_SYNC_WS_METHODS.rerun),
  finish: upstreamSyncCommand(UPSTREAM_SYNC_WS_METHODS.finish),
  discard: upstreamSyncCommand(UPSTREAM_SYNC_WS_METHODS.discard),
};

export const upstreamSyncDialogOpenAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("upstream-sync:dialog-open"),
);

export function openUpstreamSyncDialog(): void {
  appAtomRegistry.set(upstreamSyncDialogOpenAtom, true);
}

/**
 * The fork's current sync run. `current` reads it on mount, after every command and on every new
 * session. The subscribe stream stays unused: its tag is missing from the client runtime's
 * `EnvironmentSubscriptionRpcTag`, so a running sync is followed by polling `current`.
 */
function useUpstreamSyncRun(projectRef: ScopedProjectRef | null): UpstreamSyncRun | null {
  const current = useAtomValue(currentRunAtom(projectRef));
  return activeUpstreamSyncRun(AsyncResult.getOrElse(current, () => null));
}

/** The fork project and its run, once the caller's gates let the merge UI show. */
export function useForkUpstreamSync(eligible: boolean) {
  const projectRef = pickForkProject(useProjects());
  return { projectRef, run: useUpstreamSyncRun(eligible ? projectRef : null) };
}

/** Mount once: every reader shares the same `current` atom this refreshes. */
export function useUpstreamSyncPolling(
  projectRef: ScopedProjectRef | null,
  running: boolean,
): void {
  const environmentId = projectRef?.environmentId;
  const projectId = projectRef?.projectId;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the current run while the server drives it
  useEffect(() => {
    if (!running || environmentId === undefined || projectId === undefined) return;
    const handle = setInterval(
      () => appAtomRegistry.refresh(currentRunAtom({ environmentId, projectId })),
      UPSTREAM_SYNC_POLL_INTERVAL_MS,
    );
    return () => clearInterval(handle);
  }, [environmentId, projectId, running]);
}
