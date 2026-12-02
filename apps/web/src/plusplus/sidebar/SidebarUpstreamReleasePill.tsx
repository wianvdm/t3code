import { useGT } from "gt-react";

import {
  useUpstreamMergeEligible,
  useUpstreamRelease,
  useUpstreamReleasePolling,
} from "../state/upstreamRelease";
import { useDesktopUpdateState } from "../../state/desktopUpdate";
import { cn } from "../../lib/utils";
import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { statusLabel } from "../upstreamSync/UpstreamSyncDialog";
import { openUpstreamSyncDialog, useForkUpstreamSync } from "../upstreamSync/upstreamSyncState";
import {
  isUpstreamReleaseNotificationBuild,
  shouldDeferUpstreamMerge,
} from "../upstreamRelease.logic";

function SidebarUpstreamReleasePillContent() {
  const gt = useGT();
  useUpstreamReleasePolling();
  const eligible = useUpstreamMergeEligible();
  const result = useUpstreamRelease();
  const desktopUpdateState = useDesktopUpdateState();
  const { run } = useForkUpstreamSync(eligible);

  if (!eligible || (run === null && result?.kind !== "unmerged")) {
    return null;
  }

  const tag = run?.tag ?? (result?.kind === "unmerged" ? result.tag : "");
  const deferred = run === null && shouldDeferUpstreamMerge(desktopUpdateState);
  const title =
    run !== null
      ? gt("Upstream {tag} merge: {status}", { tag, status: statusLabel(run.status, gt) })
      : deferred
        ? gt("Upstream {tag} ready, install fork update first", { tag })
        : gt("Upstream {tag} ready to merge", { tag });
  const description =
    run !== null
      ? gt("Open the upstream {tag} merge to see its progress. Nothing is pushed.", { tag })
      : deferred
        ? gt(
            "Upstream release {tag} is not yet merged into main. Install the pending fork update before merging upstream.",
            { tag },
          )
        : gt(
            "Upstream release {tag} is not yet merged into main. Click to merge it in its own worktree. Nothing is pushed.",
            { tag },
          );

  const handleClick = () => {
    if (deferred) {
      return;
    }
    openUpstreamSyncDialog();
  };

  return (
    <div
      data-sidebar-pill="upstream-release"
      className="group/provider-update relative flex min-w-0 flex-col overflow-hidden rounded-md border border-sidebar-border/70 text-xs shadow-xs transition-colors bg-sidebar-control-surface text-sidebar-foreground group-has-[button[data-provider-update-main]:hover]/provider-update:bg-sidebar-row-hover"
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              aria-label={description}
              aria-disabled={deferred || undefined}
              data-provider-update-main
              className={cn(
                "relative z-[1] flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left",
                deferred ? "cursor-not-allowed opacity-60" : "cursor-pointer",
              )}
              onClick={handleClick}
            >
              <PullRequestGlyph.merged className="size-3.5 shrink-0" />
              <span className="min-w-0 wrap-break-word">{title}</span>
            </button>
          }
        />
        <TooltipPopup side="top">{description}</TooltipPopup>
      </Tooltip>
    </div>
  );
}

export function SidebarUpstreamReleasePill() {
  if (!isUpstreamReleaseNotificationBuild) {
    return null;
  }

  return <SidebarUpstreamReleasePillContent />;
}
