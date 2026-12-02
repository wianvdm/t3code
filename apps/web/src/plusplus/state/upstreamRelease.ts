import { useAtomValue } from "@effect/atom-react";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-react";
import { useEffect } from "react";

import {
  isUpstreamCacheEntryFresh,
  isUpstreamReleaseNotificationBuild,
  pickForkProject,
  readCachedUpstreamRelease,
  refreshUpstreamReleaseIfStale,
  refreshUpstreamReleaseNow,
  shouldDeferUpstreamMerge,
  UPSTREAM_POLL_INTERVAL_MS,
  type UpstreamReleaseResult,
} from "../upstreamRelease.logic";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { useLiveRefresh } from "../../hooks/useLiveRefresh";
import { m } from "../../i18n/messages";
import { openUpstreamSyncDialog } from "../upstreamSync/upstreamSyncState";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readDesktopUpdateState } from "../../state/desktopUpdate";
import { readProjects, useProjects } from "../../state/entities";
import {
  noUpstreamMergeAccessAtom,
  readUpstreamMergeAccess,
  upstreamMergeAccess,
} from "./upstreamMergeAccess";

function getInitialUpstreamReleaseState(): UpstreamReleaseResult | null {
  if (!isUpstreamReleaseNotificationBuild) {
    return null;
  }
  const cached = readCachedUpstreamRelease();
  if (!cached || !isUpstreamCacheEntryFresh(cached, Date.now())) {
    return null;
  }
  return cached.result;
}

export const upstreamReleaseStateAtom = Atom.make<UpstreamReleaseResult | null>(
  getInitialUpstreamReleaseState(),
).pipe(Atom.keepAlive, Atom.withLabel("upstream-release:state"));

async function refreshAndPublishIfStale(): Promise<void> {
  const result = await refreshUpstreamReleaseIfStale();
  appAtomRegistry.set(upstreamReleaseStateAtom, result);
}

/** Only the fork checkout's environment can authorize its upstream-merge UI. */
export function useUpstreamMergeEligible(): boolean {
  const projects = useProjects();
  const projectRef = isUpstreamReleaseNotificationBuild ? pickForkProject(projects) : null;
  const access = useAtomValue(
    projectRef === null
      ? noUpstreamMergeAccessAtom
      : upstreamMergeAccess({ environmentId: projectRef.environmentId, input: {} }),
  );
  return projectRef !== null && AsyncResult.getOrElse(access, () => false);
}

export function useUpstreamReleasePolling(): void {
  const eligible = useUpstreamMergeEligible();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- checks GitHub once when a matching fork checkout appears
  useEffect(() => {
    if (!eligible) {
      return;
    }
    void refreshAndPublishIfStale();
  }, [eligible]);

  useLiveRefresh(eligible ? () => void refreshAndPublishIfStale() : null, {
    enabled: eligible,
    key: "upstream-release",
    intervalMs: UPSTREAM_POLL_INTERVAL_MS,
  });
}

export function useUpstreamRelease(): UpstreamReleaseResult | null {
  return useAtomValue(upstreamReleaseStateAtom);
}

export async function runManualUpstreamCheck(): Promise<void> {
  const projectRef = isUpstreamReleaseNotificationBuild ? pickForkProject(readProjects()) : null;
  if (projectRef === null || !(await readUpstreamMergeAccess(projectRef.environmentId))) {
    return;
  }

  const result = await refreshUpstreamReleaseNow();
  appAtomRegistry.set(upstreamReleaseStateAtom, result);

  if (result.kind === "unknown") {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Could not check upstream releases")),
        description: result.reason,
      }),
    );
    return;
  }

  if (result.kind === "unmerged") {
    const shouldDeferMerge = shouldDeferUpstreamMerge(readDesktopUpdateState());
    const toastId = toastManager.add(
      stackedThreadToast({
        type: "info",
        title: m(msg("Upstream {tag} is ready to merge"), { tag: result.tag }),
        ...(shouldDeferMerge
          ? {
              description: m(msg("Update the fork first, then merge upstream.")),
            }
          : {
              actionProps: {
                children: m(msg("Merge upstream")),
                onClick: () => {
                  toastManager.close(toastId);
                  openUpstreamSyncDialog();
                },
              },
            }),
      }),
    );
  }
}
