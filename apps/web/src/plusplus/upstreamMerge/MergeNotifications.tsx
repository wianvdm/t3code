import type { Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import { useRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useEffect, useRef } from "react";

import { toastManager } from "~/plusplus/facade";
import { getClientSettings, hasDesktopNotifications } from "~/plusplus/facade.upstreamMerge";
import { useMerge } from "./mergeState";
import { mergeView, type ScreenName, type Tone } from "./mergeView.logic";
import { useOpenUpstreamMerge } from "./openUpstreamMerge";

const MERGE_PAGE_PATH = "/upstream-merge";

const ATTENTION_SCREENS: ReadonlySet<ScreenName> = new Set<ScreenName>([
  "decide",
  "self-decide",
  "yours-to-decide",
  "ai-question",
  "ai-reopen",
  "ai-stopped",
  "stopped",
  "resume",
  "push-refused",
  "pr-refused",
  "pr-closed",
  "merge-refused",
  "main-moved",
  "removal-failed",
  "checks-failed",
  "self-checks",
  "checks-pass",
  "ci-failed",
  "ship-merge",
  "merged",
  "self-merged",
  "outside",
]);

interface Notice {
  readonly title: string;
  readonly body: string;
  readonly tag: string;
  readonly tone: Tone;
  readonly actionLabel: string;
  readonly open: () => void;
}

/** Changes when the run starts to need the user for something else, and only then. */
function attentionKey(run: Run | null, screen: ScreenName): string | null {
  // A seen result flips back here when a newer release is skipped; it was already announced.
  if (run === null || run.seenAt !== undefined) return null;
  if (screen === "checks" && run.step === "ai" && run.status === "waiting") {
    const aiTookPart = run.ai !== undefined || run.items.some((item) => item.decision?.by === "ai");
    return aiTookPart ? `${run.runId}:ai-checks` : null;
  }
  if (!ATTENTION_SCREENS.has(screen)) return null;
  // Rules can finish with nothing left, and a user can undo their last choice: one call for both.
  const call = screen === "self-decide" ? "decide" : screen;
  const request = run.ai?.requests.find((entry) => entry.answer === undefined);
  return `${run.runId}:${call}:${request?.id ?? ""}`;
}

function showToast({ title, body, tone, actionLabel, open }: Notice) {
  if (!getClientSettings().inAppNotificationsEnabled) return;
  const toastId = toastManager.add({
    type: tone === "failed" ? "error" : tone === "done" ? "success" : "warning",
    title,
    description: body,
    data: { hideCopyButton: true },
    actionProps: {
      children: actionLabel,
      onClick: () => {
        toastManager.close(toastId);
        open();
      },
    },
  });
}

function showSystemNotification({ title, body, tag, open }: Notice) {
  const { notificationMode } = getClientSettings();
  if (
    !hasDesktopNotifications(notificationMode) ||
    typeof Notification === "undefined" ||
    Notification.permission !== "granted"
  )
    return;
  try {
    const notification = new Notification(title, {
      body,
      tag,
      silent: notificationMode !== "notifications-and-sound",
    });
    notification.addEventListener("click", () => {
      notification.close();
      window.focus();
      void window.desktopBridge?.revealWindow().catch(() => undefined);
      open();
    });
  } catch {
    // Some browsers expose Notification but reject desktop presentation.
  }
}

/** Calls the user back to a merge that needs them. Mounted outside the sidebar, which is lazy. */
export function MergeNotifications() {
  const gt = useGT();
  const router = useRouter();
  const openMergePage = useOpenUpstreamMerge();
  const { source, projectRef } = useMerge();
  const seen = useRef<{
    readonly projectKey: string | null;
    readonly key: string | null;
  } | null>(null);
  const projectKey =
    projectRef === null ? null : `${projectRef.environmentId}:${projectRef.projectId}`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Raises toasts and OS notifications, outside React, as the server's merge state moves.
  useEffect(() => {
    if (seen.current !== null && seen.current.projectKey !== projectKey) seen.current = null;
    // The last key outlives a disconnect, so the replay only speaks for what changed meanwhile.
    if (source.state !== "ready" || source.reconnecting) return;
    if (source.snapshot.access === "denied") {
      seen.current = null;
      return;
    }
    const { run } = source.snapshot;
    const view = mergeView(source, null, gt);
    const key = attentionKey(run, view.screen);
    const previous = seen.current;
    seen.current = { projectKey, key };
    if (previous === null || previous.key === key || key === null || run === null) return;

    const notice: Notice = {
      title: gt`Merge ${{ tag: run.tag }}`,
      body: view.headline,
      // Windows closes a toast that reuses a tag, so each change needs its own.
      tag: `upstream-merge:${run.runId}:${run.revision}`,
      tone: view.tone,
      actionLabel: gt`Open merge page`,
      open: openMergePage,
    };
    const focused = document.visibilityState === "visible" && document.hasFocus();
    if (!focused) showSystemNotification(notice);
    if (focused && router.state.location.pathname === MERGE_PAGE_PATH) return;
    showToast(notice);
  }, [source, projectKey, gt, router, openMergePage]);

  return null;
}
