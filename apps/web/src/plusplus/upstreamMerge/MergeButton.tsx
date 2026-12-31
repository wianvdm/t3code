import { useLocation } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from "react";

import { cn } from "~/plusplus/facade";
import { Popover, PopoverPopup, PopoverTrigger } from "~/plusplus/facade.upstreamMerge";
import { MergePanel } from "./MergePanel";
import { toneDotClass } from "./mergeCopy";
import { useMerge, useMergeCommand } from "./mergeState";
import type { MergeCommand, MergeHandle } from "./mergeState";
import type { Tone } from "./mergeView.logic";

const NARROW_PANEL_QUERY = "(max-width: 700px)";

function subscribeToNarrowPanel(onChange: () => void) {
  const media = window.matchMedia(NARROW_PANEL_QUERY);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

function useNarrowPanel(): boolean {
  return useSyncExternalStore(
    subscribeToNarrowPanel,
    () => window.matchMedia(NARROW_PANEL_QUERY).matches,
  );
}

const toneBorder: Readonly<Record<Tone, string>> = {
  idle: "border-transparent",
  new: "border-info/40 bg-info/5",
  ready: "border-border",
  working: "border-border",
  waiting: "border-warning/50",
  failed: "border-destructive/50",
  done: "border-transparent",
};

export function MergeButtonView({
  merge,
  markSeen,
}: {
  readonly merge: MergeHandle;
  readonly markSeen: MergeCommand<"markSeen">;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const narrow = useNarrowPanel();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const sentSeenTarget = useRef<string | null>(null);
  const pendingSeenTarget = useRef<string | null>(null);
  const pathname = useLocation({ select: (location) => location.pathname });
  const button = merge.view.button;
  const [lastButton, setLastButton] = useState(button);
  const shownButton = button ?? (open && merge.source.state === "loading" ? lastButton : null);
  const targetGone = button === null && merge.source.state !== "loading";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the trigger survives a transient loading snapshot while open
  useEffect(() => {
    if (button === null) return;
    // oxlint-disable-next-line react/set-state-in-effect -- retain the last renderable trigger for loading
    setLastButton((current) =>
      current?.label === button.label &&
      current.detail === button.detail &&
      current.badge === button.badge
        ? current
        : button,
    );
  }, [button]);

  const markDoneSeen = useEffectEvent(async (targetKey: string, runId: string) => {
    const currentRun = merge.source.state === "ready" ? merge.source.snapshot.run : null;
    const project = merge.projectRef;
    const currentTarget =
      project === null || currentRun === null
        ? null
        : `${project.environmentId}:${project.projectId}:${currentRun.runId}`;
    if (
      currentTarget !== targetKey ||
      currentRun?.status !== "done" ||
      currentRun.seenAt !== undefined
    )
      return;
    if (!markSeen.allowed || sentSeenTarget.current === targetKey) return;
    sentSeenTarget.current = targetKey;
    const succeeded = await markSeen.run({ runId });
    if (!succeeded && sentSeenTarget.current === targetKey) sentSeenTarget.current = null;
  });

  const closePanel = useEffectEvent(() => setOpen(false));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- navigation is an external event that dismisses the popup
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- navigation closes local popup state
    if (pathname.length > 0) closePanel();
  }, [pathname]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a removed offer or run cannot leave its panel open
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- losing the target resets local popup state
    if (targetGone) closePanel();
  }, [targetGone]);

  const doneRunId =
    open && merge.source.state === "ready" && merge.source.snapshot.run?.status === "done"
      ? merge.source.snapshot.run.seenAt === undefined
        ? merge.source.snapshot.run.runId
        : null
      : null;
  const doneTargetKey =
    doneRunId === null || merge.projectRef === null
      ? null
      : `${merge.projectRef.environmentId}:${merge.projectRef.projectId}:${doneRunId}`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- leaving a done panel sends the server-owned seen marker
  useEffect(() => {
    if (doneTargetKey === null || doneRunId === null) return;
    if (pendingSeenTarget.current === doneTargetKey) pendingSeenTarget.current = null;
    return () => {
      pendingSeenTarget.current = doneTargetKey;
      queueMicrotask(() => {
        if (pendingSeenTarget.current !== doneTargetKey) return;
        pendingSeenTarget.current = null;
        void markDoneSeen(doneTargetKey, doneRunId);
      });
    };
  }, [doneTargetKey, doneRunId]);

  if (shownButton === null) return null;

  const changeOpen = (next: boolean, reason?: string) => {
    setOpen(next);
    if (!next && reason !== "outside-press" && reason !== "focus-out") {
      queueMicrotask(() => triggerRef.current?.focus());
    }
  };

  return (
    <Popover open={open} onOpenChange={(next, details) => changeOpen(next, details.reason)}>
      <PopoverTrigger
        render={
          <button
            ref={triggerRef}
            type="button"
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-label={gt`Open upstream merge: ${{ label: shownButton.label }}, ${{ detail: shownButton.detail }}`}
            className={cn(
              "flex w-full min-w-0 cursor-pointer items-start gap-2 rounded-md border px-2 py-1.5 text-left text-sidebar-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              toneBorder[merge.view.tone],
            )}
          >
            <span
              aria-hidden="true"
              className={cn("mt-1.5 size-2 shrink-0 rounded-full", toneDotClass[merge.view.tone])}
            />
            <span className="min-w-0 flex-1">
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="truncate text-xs font-medium">{shownButton.label}</span>
                {shownButton.badge ? (
                  <span className="ml-auto shrink-0 text-3xs font-medium text-info-foreground">
                    {gt`New`}
                  </span>
                ) : null}
              </span>
              <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                {shownButton.detail}
              </span>
            </span>
          </button>
        }
      />
      {open ? (
        <PopoverPopup
          side="right"
          align="end"
          width="md"
          padding="none"
          sideOffset={0}
          keepMounted={!narrow}
          collisionAvoidance={{ side: "shift", align: "none", fallbackAxisSide: "none" }}
          aria-label={gt`Upstream merge`}
          className="max-[700px]:fixed max-[700px]:inset-0 max-[700px]:h-dvh max-[700px]:w-screen max-[700px]:max-w-none"
        >
          <MergePanel merge={merge} onClose={() => setOpen(false)} />
        </PopoverPopup>
      ) : null}
    </Popover>
  );
}

export function MergeButton() {
  const markSeen = useMergeCommand("markSeen");
  return <MergeButtonView merge={useMerge()} markSeen={markSeen} />;
}
