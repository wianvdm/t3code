import { useAtomValue } from "@effect/atom-react";
import type { ScopedProjectRef } from "@t3tools/contracts";
import type { Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { CopyIcon, FolderOpenIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState, type ComponentType } from "react";

import { buildThreadRouteParams, Button, serverEnvironment, useAtomCommand } from "../facade";
import {
  isElectron,
  shellEnvironment,
  SidebarInset,
  Spinner,
  useCopyToClipboard,
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbText,
  workspaceAreaProps,
  WorkspacePageHeader,
} from "../facade.upstreamMerge";
import { ConflictList } from "./ConflictList";
import { toneDotClass } from "./mergeCopy";
import { openReview, useMerge, useMergeCommand, useMergeRetry } from "./mergeState";
import type { ConflictSelection, MergeView, ScreenName, StageProps, Tone } from "./mergeView.logic";
import { ActivityHistory, ImportantActivity } from "./RunActivity";
import { SkippedList } from "./SkippedList";
import { StepList } from "./StepList";
import { AiStage, Banner as AiBanner } from "./stages/AiStage";
import { ChecksStage, Banner as ChecksBanner } from "./stages/ChecksStage";
import { CommitStage, Banner as CommitBanner } from "./stages/CommitStage";
import { DecideStage, Banner as DecideBanner } from "./stages/DecideStage";
import { DiscardStage, Banner as DiscardBanner } from "./stages/DiscardStage";
import { HandoffStage, Banner as HandoffBanner } from "./stages/HandoffStage";
import { MergedStage, Banner as MergedBanner } from "./stages/MergedStage";
import { ResumeStage, Banner as ResumeBanner } from "./stages/ResumeStage";
import { RulesStage, Banner as RulesBanner } from "./stages/RulesStage";
import { ShipStage, Banner as ShipBanner } from "./stages/ShipStage";
import { StoppedStage, Banner as StoppedBanner } from "./stages/StoppedStage";

type StageRenderProps = StageProps & ConflictSelection;
interface StageEntry {
  readonly stage: ComponentType<StageRenderProps>;
  readonly banner: ComponentType<StageRenderProps>;
}

const STOPPED_STAGE: StageEntry = { stage: StoppedStage, banner: StoppedBanner };
const SCREEN_STAGES: Readonly<Partial<Record<ScreenName, StageEntry>>> = {
  rules: { stage: RulesStage, banner: RulesBanner },
  decide: { stage: DecideStage, banner: DecideBanner },
  "self-decide": { stage: DecideStage, banner: DecideBanner },
  handoff: { stage: HandoffStage, banner: HandoffBanner },
  "ai-question": { stage: AiStage, banner: AiBanner },
  "ai-working": { stage: AiStage, banner: AiBanner },
  "ai-reopen": { stage: AiStage, banner: AiBanner },
  "yours-to-decide": { stage: AiStage, banner: AiBanner },
  "ai-stopped": { stage: AiStage, banner: AiBanner },
  checks: { stage: ChecksStage, banner: ChecksBanner },
  "checks-running": { stage: ChecksStage, banner: ChecksBanner },
  "checks-failed": { stage: ChecksStage, banner: ChecksBanner },
  "self-checks": { stage: ChecksStage, banner: ChecksBanner },
  "ai-fixing-checks": { stage: ChecksStage, banner: ChecksBanner },
  "checks-pass": { stage: ChecksStage, banner: ChecksBanner },
  complete: { stage: CommitStage, banner: CommitBanner },
  "self-complete": { stage: CommitStage, banner: CommitBanner },
  "ship-push": { stage: ShipStage, banner: ShipBanner },
  "self-ship": { stage: ShipStage, banner: ShipBanner },
  "push-refused": { stage: ShipStage, banner: ShipBanner },
  "ship-pr": { stage: ShipStage, banner: ShipBanner },
  "pr-refused": { stage: ShipStage, banner: ShipBanner },
  "pr-closed": { stage: ShipStage, banner: ShipBanner },
  "ship-ci": { stage: ShipStage, banner: ShipBanner },
  "ci-failed": { stage: ShipStage, banner: ShipBanner },
  "ship-merge": { stage: ShipStage, banner: ShipBanner },
  "merge-refused": { stage: ShipStage, banner: ShipBanner },
  "main-moved": { stage: ShipStage, banner: ShipBanner },
  merged: { stage: MergedStage, banner: MergedBanner },
  "self-merged": { stage: MergedStage, banner: MergedBanner },
  outside: { stage: MergedStage, banner: MergedBanner },
  discard: { stage: DiscardStage, banner: DiscardBanner },
  "discard-removing": { stage: DiscardStage, banner: DiscardBanner },
  "discard-gone": { stage: DiscardStage, banner: DiscardBanner },
  "removal-failed": { stage: DiscardStage, banner: DiscardBanner },
  resume: { stage: ResumeStage, banner: ResumeBanner },
};

const DISCARD_SCREENS: ReadonlySet<ScreenName> = new Set([
  "discard",
  "discard-removing",
  "discard-gone",
  "removal-failed",
]);
const RETRY_SCREENS: ReadonlySet<ScreenName> = new Set(["access-unknown", "load-failed"]);
const HEADLINE_SCREENS: ReadonlySet<ScreenName> = new Set(["no-access", ...RETRY_SCREENS]);

function ToneDot({ tone }: { readonly tone: Tone }) {
  return (
    <span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${toneDotClass[tone]}`} />
  );
}

function NoRunHeader() {
  const gt = useGT();
  return (
    <WorkspacePageHeader electron={isElectron} className="border-b">
      <WorkspaceBreadcrumb ariaLabel={gt`Upstream merge breadcrumb`} className="min-w-0 flex-1">
        <WorkspaceBreadcrumbItem current>
          <h1 className="truncate">
            <WorkspaceBreadcrumbText>
              <T>Upstream merge</T>
            </WorkspaceBreadcrumbText>
          </h1>
        </WorkspaceBreadcrumbItem>
      </WorkspaceBreadcrumb>
    </WorkspacePageHeader>
  );
}

function UnreadableEntries({ view }: { readonly view: MergeView }) {
  if (view.unreadable.length === 0) return null;
  return (
    <div role="alert" className="space-y-2 rounded-lg border border-warning/32 p-3 text-sm">
      {view.unreadable.map((file) => (
        <div key={`${file.path}:${file.error}`}>
          <div className="font-mono text-xs break-all">{file.path}</div>
          <div className="text-muted-foreground wrap-anywhere">{file.error}</div>
        </div>
      ))}
    </div>
  );
}

function RunPage({
  run,
  view,
  projectRef,
}: {
  readonly run: Run;
  readonly view: MergeView;
  readonly projectRef: ScopedProjectRef;
}) {
  const gt = useGT();
  const { copyToClipboard } = useCopyToClipboard();
  const config = useAtomValue(serverEnvironment.configValueAtom(projectRef.environmentId));
  const openInEditor = useAtomCommand(shellEnvironment.openInEditor, { reportFailure: false });
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [narrowConflicts, setNarrowConflicts] = useState(false);
  const [shownScreen, setShownScreen] = useState(view.screen);
  const stageContainer = useRef<HTMLDivElement>(null);
  const previousFocus = useRef<{
    readonly screen: ScreenName;
    readonly element: Element | null;
    readonly insideStage: boolean;
  } | null>(null);
  if (shownScreen !== view.screen) {
    setShownScreen(view.screen);
    if (DISCARD_SCREENS.has(view.screen)) setNarrowConflicts(false);
  }
  const hasConflicts = (view.currentStep?.number ?? 1) >= 2 && view.screen !== "discard-gone";
  const hasFolder = run.status !== "discarded" && run.status !== "closed";
  const thread = run.ai;
  const stageProps = { run, view, selectedPath, onSelectPath: setSelectedPath };
  const stage = SCREEN_STAGES[view.screen] ?? STOPPED_STAGE;
  const canOpenFolder = config?.availableEditors.includes("file-manager") ?? false;
  const pushed = run.facts["branch-pushed"].state === "yes" || run.ship?.pushedSha !== undefined;
  const showPushedDiscardNote =
    pushed && !view.canDiscard && !["done", "removing", "discarded", "closed"].includes(run.status);
  // Two questions in a row share a headline, so what is asked is part of what is announced.
  const spoken =
    view.tone === "waiting" && view.need !== null ? `${view.headline} ${view.need}` : view.headline;
  const announcement = ["waiting", "failed", "done"].includes(view.tone) ? spoken : "";
  const rememberFocus = useEffectEvent((element: HTMLElement) => {
    previousFocus.current = {
      screen: view.screen,
      element,
      insideStage: stageContainer.current?.contains(element) ?? false,
    };
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- remembers the control focused before a server-driven stage replacement.
  useEffect(() => {
    const onFocus = (event: FocusEvent) => {
      if (event.target instanceof HTMLElement) rememberFocus(event.target);
    };
    document.addEventListener("focusin", onFocus);
    return () => document.removeEventListener("focusin", onFocus);
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores keyboard focus after the focused stage or control is removed.
  useEffect(() => {
    const previous = previousFocus.current;
    if (previous === null || previous.screen === view.screen) return;
    // What the user is still typing into keeps the focus.
    if (previous.element?.isConnected && previous.element === document.activeElement) return;
    const vanished = previous.element !== null && !previous.element.isConnected;
    if (!previous.insideStage && !vanished) return;
    const heading = stageContainer.current?.querySelector<HTMLElement>(
      "[data-stage-heading], h1, h2",
    );
    if (!heading) return;
    // Not every stage's heading is focusable by itself, and focus() would then do nothing.
    if (!heading.hasAttribute("tabindex")) heading.tabIndex = -1;
    heading.focus();
  }, [view.screen]);

  return (
    <>
      <p
        role="status"
        aria-live="polite"
        aria-atomic="true"
        aria-label={gt`Merge status`}
        className="sr-only"
      >
        {announcement}
      </p>
      <WorkspacePageHeader
        electron={isElectron}
        className="h-auto! min-h-[var(--workspace-topbar-height)]! max-h-none! border-b py-2"
      >
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-2">
          <div className="min-w-0 flex-1">
            <WorkspaceBreadcrumb ariaLabel={gt`Upstream merge breadcrumb`} className="min-w-0">
              <WorkspaceBreadcrumbItem current>
                <div className="flex min-w-0 items-center gap-2">
                  <ToneDot tone={view.tone} />
                  <h1 className="truncate">
                    <WorkspaceBreadcrumbText>
                      {gt`Merge ${{ tag: run.tag }}`}
                    </WorkspaceBreadcrumbText>
                  </h1>
                </div>
              </WorkspaceBreadcrumbItem>
            </WorkspaceBreadcrumb>
            <p className="text-xs text-muted-foreground">{view.headline}</p>
            {view.countsLine === null ? null : (
              <p className="text-xs text-muted-foreground">{view.countsLine}</p>
            )}
            {view.need === null ? null : (
              <p className="text-xs text-muted-foreground">{view.need}</p>
            )}
            {hasFolder ? (
              <div className="mt-1 flex flex-wrap items-center gap-2">
                <code className="min-w-0 text-xs break-all text-muted-foreground">
                  {run.worktreePath}
                </code>
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() => copyToClipboard(run.worktreePath, undefined)}
                >
                  <CopyIcon aria-hidden="true" />
                  <T>Copy</T>
                </Button>
                {canOpenFolder ? (
                  <Button
                    variant="outline"
                    size="xs"
                    title={gt`Open in the file manager`}
                    onClick={() =>
                      void openInEditor({
                        environmentId: projectRef.environmentId,
                        input: { cwd: run.worktreePath, editor: "file-manager" },
                      })
                    }
                  >
                    <FolderOpenIcon aria-hidden="true" />
                    <T>Open</T>
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2 @max-[560px]/merge:w-full">
            {hasConflicts ? (
              <div className="hidden @max-[801px]/merge:block">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setNarrowConflicts((show) => !show)}
                >
                  {narrowConflicts ? <T>Back to stage</T> : <T>Conflicts</T>}
                </Button>
              </div>
            ) : null}
            {thread === undefined ? null : (
              <Button
                variant="outline"
                size="sm"
                render={
                  <Link
                    to="/$environmentId/$threadId"
                    params={buildThreadRouteParams({
                      environmentId: projectRef.environmentId,
                      threadId: thread.threadId,
                    })}
                  />
                }
              >
                <T>Open AI thread</T>
              </Button>
            )}
            {view.canDiscard && view.screen !== "discard" ? (
              <Button
                variant="destructive-outline"
                size="sm"
                onClick={() => {
                  setNarrowConflicts(false);
                  openReview("discard", run.runId);
                }}
              >
                <T>Discard</T>
              </Button>
            ) : null}
          </div>
          {showPushedDiscardNote ? (
            <p className="w-full text-xs text-muted-foreground">
              <T>The branch is already pushed. Close it on GitHub instead.</T>
            </p>
          ) : null}
        </div>
      </WorkspacePageHeader>

      <div className="scrollbar-gutter-both flex min-h-0 flex-1 flex-col overflow-y-auto">
        {view.reconnecting ||
        view.accessUnknown ||
        view.newerTag !== null ||
        view.unreadable.length > 0 ? (
          <div className="space-y-3 border-b px-5 py-3">
            {view.reconnecting ? (
              <p role="status" className="text-sm text-muted-foreground">
                <T>Reconnecting…</T>
              </p>
            ) : null}
            {view.accessUnknown ? (
              <p role="alert" className="text-sm text-warning-foreground">
                <T>Could not check your GitHub access.</T>
              </p>
            ) : null}
            {view.newerTag === null ? null : (
              <p className="rounded-lg border p-3 text-sm">
                {gt`${{ tag: view.newerTag }} is also out. You can merge it after this one.`}
              </p>
            )}
            <UnreadableEntries view={view} />
          </div>
        ) : null}

        <stage.banner {...stageProps} />
        <div className="flex flex-1 flex-col @min-[801px]/merge:flex-row">
          <StepList view={view} />
          <div
            className={`min-w-0 flex-1 p-4 @min-[801px]/merge:p-5 ${hasConflicts && narrowConflicts ? "@max-[801px]/merge:hidden" : ""}`}
          >
            <div className="mx-auto w-full max-w-3xl space-y-4">
              <ImportantActivity run={run} className="max-h-[33dvh] text-sm" />
              <div ref={stageContainer} data-merge-stage>
                <stage.stage {...stageProps} />
              </div>
              <ActivityHistory run={run} />
            </div>
          </div>
          {hasConflicts ? (
            <aside
              aria-label={gt`Conflicts`}
              className={`w-full shrink-0 border-t p-4 @min-[801px]/merge:block @min-[801px]/merge:w-68 @min-[801px]/merge:border-t-0 @min-[801px]/merge:border-l @min-[801px]/merge:@max-[1100px]/merge:w-58 ${
                narrowConflicts ? "block" : "hidden"
              }`}
            >
              <h2 className="mb-3 text-sm font-medium">
                <T>Conflicts</T>
              </h2>
              <ConflictList run={run} selectedPath={selectedPath} onSelectPath={setSelectedPath} />
              <SkippedList run={run} />
            </aside>
          ) : null}
        </div>
      </div>
    </>
  );
}

export function UpstreamMergePage() {
  const { source, view, runView, projectRef } = useMerge();
  const retry = useMergeRetry();
  // For an unreadable run file the headline is that file's error, which is listed with its path.
  const headlineListed = view.unreadable.some((file) => file.error === view.headline);
  const markSeen = useMergeCommand("markSeen");
  const markedRun = useRef<string | null>(null);
  const pendingSeenRun = useRef<string | null>(null);
  const run = source.state === "ready" ? source.snapshot.run : null;
  const doneRunId =
    runView !== null && projectRef !== null && run?.status === "done" && run.seenAt === undefined
      ? run.runId
      : null;
  const reportDoneSeen = useEffectEvent(async (runId: string) => {
    // `run` is the newest one: a lost snapshot, or a result another client saw, needs no report.
    if (run === null || run.seenAt !== undefined) return;
    if (!markSeen.allowed || markedRun.current === runId) return;
    markedRun.current = runId;
    const succeeded = await markSeen.run({ runId });
    if (!succeeded && markedRun.current === runId) markedRun.current = null;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reports a visible done run once when its page is left
  useEffect(() => {
    if (doneRunId === null) return;
    if (pendingSeenRun.current === doneRunId) pendingSeenRun.current = null;
    return () => {
      pendingSeenRun.current = doneRunId;
      queueMicrotask(() => {
        if (pendingSeenRun.current !== doneRunId) return;
        pendingSeenRun.current = null;
        void reportDoneSeen(doneRunId);
      });
    };
  }, [doneRunId]);

  return (
    <SidebarInset
      {...workspaceAreaProps("upstream-merge", 1)}
      className="@container/merge h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        {run !== null && runView !== null && projectRef !== null ? (
          <RunPage run={run} view={runView} projectRef={projectRef} />
        ) : (
          <>
            <NoRunHeader />
            <div className="flex min-h-0 flex-1 items-center justify-center p-6">
              <div className="w-full max-w-lg space-y-4 text-center">
                {view.screen === "loading" ? (
                  <div className="flex items-center justify-center gap-2">
                    <Spinner />
                    <p>
                      <T>Loading the merge…</T>
                    </p>
                  </div>
                ) : null}
                {HEADLINE_SCREENS.has(view.screen) && !headlineListed ? (
                  <p role="alert">{view.headline}</p>
                ) : null}
                {run === null && view.screen !== "loading" && !HEADLINE_SCREENS.has(view.screen) ? (
                  <p>
                    <T>Start the merge first. There is nothing to show yet.</T>
                  </p>
                ) : null}
                <UnreadableEntries view={view} />
                {RETRY_SCREENS.has(view.screen) ? (
                  <div>
                    <Button onClick={retry}>
                      <T>Try again</T>
                    </Button>
                  </div>
                ) : null}
                {run === null && view.reconnecting ? (
                  <p role="status">
                    <T>Reconnecting…</T>
                  </p>
                ) : null}
              </div>
            </div>
          </>
        )}
      </div>
    </SidebarInset>
  );
}
