import type { Removal, Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import { part, plural, T, useGT } from "gt-react";

import { Button } from "../../facade";
import { ActionErrors, CloseMergeButton, ContinueRunButton, DiscardButton } from "../MergeActions";
import { closeReview } from "../mergeState";
import { mergeCounts, type ConflictSelection, type StageProps } from "../mergeView.logic";
import { AnsweredRequests } from "../RequestCard";
import { KeptBranches } from "../RunActivity";
import {
  CopyButton,
  StageAlert,
  StageBanner,
  StageCard,
  StageRow,
  StageRows,
  StageTitle,
} from "./StageParts";

type DiscardProps = StageProps & ConflictSelection;
type RemovalStage = Removal["stage"];

const REMOVAL_STAGES: ReadonlyArray<RemovalStage> = ["stop-work", "folder", "branch", "verify"];

function choiceCount(count: number, gt: ReturnType<typeof useGT>): string {
  return gt`${plural(
    { count },
    {
      one: part`${{ count }} choice you made`,
      other: part`${{ count }} choices you made`,
    },
  )}`;
}

function aiResultCount(count: number, gt: ReturnType<typeof useGT>): string {
  return gt`${plural(
    { count },
    {
      one: part`${{ count }} item AI finished`,
      other: part`${{ count }} items AI finished`,
    },
  )}`;
}

function leftForAi(run: Run, gt: ReturnType<typeof useGT>): string {
  const count = mergeCounts(run).left;
  if (run.step === "decide") {
    return gt`${plural(
      { count },
      {
        one: part`${{ count }} was undecided.`,
        other: part`${{ count }} were undecided.`,
      },
    )}`;
  }
  return gt`${plural(
    { count },
    {
      one: part`${{ count }} was still left for AI.`,
      other: part`${{ count }} were still left for AI.`,
    },
  )}`;
}

function LossInventory({ run }: { readonly run: Run }) {
  const gt = useGT();
  const counts = mergeCounts(run);
  return (
    <StageCard title={gt`What is lost`}>
      <StageRows>
        {counts.you === 0 ? null : (
          <StageRow
            state="lost"
            label={choiceCount(counts.you, gt)}
            detail={gt`You would decide them again.`}
          />
        )}
        {run.ai === undefined && counts.ai === 0 ? null : (
          <StageRow
            state="lost"
            label={aiResultCount(counts.ai, gt)}
            detail={counts.left === 0 ? undefined : leftForAi(run, gt)}
          />
        )}
        <StageRow state="lost" label={gt`The merge folder and its branch`}>
          <div className="space-y-1 font-mono text-xs break-all text-muted-foreground">
            <div>{run.worktreePath}</div>
            <div>{run.branch}</div>
          </div>
        </StageRow>
        {run.commit === undefined ? null : (
          <StageRow state="lost" label={gt`The local merge commit`}>
            <code className="font-mono text-xs break-all text-muted-foreground">
              {run.commit.sha}
            </code>
          </StageRow>
        )}
      </StageRows>
    </StageCard>
  );
}

function DiscardConfirmation({ run, view }: StageProps) {
  const gt = useGT();
  return (
    <>
      <StageTitle heading={gt`Discard this merge?`} text={gt`This cannot be undone.`} />
      <StageAlert tone="failed" heading={gt`You lose the work on this merge`}>
        <p>{gt`Your fork and upstream stay as they are.`}</p>
      </StageAlert>
      <LossInventory run={run} />
      <ActionErrors names={["discard"]} run={run} />
      <div className="flex flex-wrap items-center gap-2">
        <DiscardButton run={run} view={view} />
        <Button variant="outline" onClick={closeReview}>
          <T>Keep this merge</T>
        </Button>
      </div>
      <AnsweredRequests run={run} />
    </>
  );
}

function removalLabel(stage: RemovalStage, hasAi: boolean, gt: ReturnType<typeof useGT>): string {
  switch (stage) {
    case "stop-work":
      return hasAi ? gt`Stop AI work` : gt`Stop merge work`;
    case "folder":
      return gt`Remove the merge folder`;
    case "branch":
      return gt`Remove the merge branch`;
    case "verify":
      return gt`Check both are gone`;
  }
}

function removalDetail(stage: RemovalStage, gt: ReturnType<typeof useGT>): string {
  switch (stage) {
    case "stop-work":
      return gt`No more changes are written.`;
    case "folder":
      return gt`This can take several minutes.`;
    case "branch":
      return gt`After the folder.`;
    case "verify":
      return gt`Read from disk and git.`;
  }
}

function removalRowState(
  index: number,
  currentIndex: number,
  removal: Run["removal"],
): "done" | "failed" | "waiting" | "working" {
  if (index < currentIndex) return "done";
  if (index > currentIndex) return "waiting";
  return removal?.error === undefined ? "working" : "failed";
}

function RemovalRows({ run }: { readonly run: Run }) {
  const gt = useGT();
  const removal = run.removal;
  const current = removal?.stage ?? "stop-work";
  const currentIndex = REMOVAL_STAGES.indexOf(current);
  return (
    <StageRows>
      {REMOVAL_STAGES.map((stage, index) => (
        <StageRow
          key={stage}
          state={removalRowState(index, currentIndex, removal)}
          label={removalLabel(stage, run.ai !== undefined, gt)}
          detail={removalDetail(stage, gt)}
        />
      ))}
    </StageRows>
  );
}

function RemovalFailure({ run, view }: StageProps) {
  const gt = useGT();
  const removal = run.removal;
  const error = removal?.error ?? gt`The removal stopped.`;
  const lockedPath = removal?.lockedPath;
  const copyText = lockedPath === undefined ? error : `${lockedPath}\n${error}`;
  return (
    <>
      <StageAlert tone="failed" heading={gt`The folder could not be removed.`}>
        <div className="space-y-2">
          {lockedPath === undefined ? null : (
            <code className="block font-mono text-xs break-all">{lockedPath}</code>
          )}
          <p className="whitespace-pre-wrap">{error}</p>
          <CopyButton text={copyText} label={gt`Copy error`} />
        </div>
      </StageAlert>
      <ActionErrors names={["continueRun"]} run={run} />
      <div>
        <ContinueRunButton
          run={run}
          view={view}
          label={gt`Try again`}
          pendingLabel={gt`Trying again…`}
        />
      </div>
    </>
  );
}

function RemovingMerge({ run, view }: StageProps) {
  const gt = useGT();
  const closing = run.removal?.reason === "close";
  const current = run.removal?.stage ?? "stop-work";
  const done = REMOVAL_STAGES.indexOf(current);
  return (
    <>
      <StageTitle
        heading={closing ? gt`Closing the merge` : gt`Removing the merge`}
        text={
          closing
            ? gt`${{ done }} of 4 steps done. The merged folder and branch are being removed. Start stays unavailable until both are checked and gone.`
            : gt`${{ done }} of 4 steps done. Start stays unavailable until the folder is checked and gone.`
        }
      />
      <StageCard title={gt`Steps`}>
        <RemovalRows run={run} />
      </StageCard>
      {run.removal?.error === undefined ? null : <RemovalFailure run={run} view={view} />}
    </>
  );
}

function DiscardedMerge({ run, view }: StageProps) {
  const gt = useGT();
  return (
    <>
      <StageTitle heading={gt`The merge is gone`} text={gt`Checked on disk and in git.`} />
      <StageCard title={gt`Verified gone`}>
        <StageRows>
          <StageRow
            state="done"
            label={gt`Merge folder not found`}
            detail={<code className="font-mono text-xs break-all">{run.worktreePath}</code>}
          />
          <StageRow
            state="done"
            label={gt`Merge branch not found`}
            detail={<code className="font-mono text-xs break-all">{run.branch}</code>}
          />
          <StageRow
            state="done"
            label={gt`Your fork is unchanged`}
            detail={gt`Nothing was pushed by this removal.`}
          />
        </StageRows>
      </StageCard>
      <ActionErrors names={["close"]} run={run} />
      <div className="space-y-2">
        <KeptBranches run={run} className="text-sm" />
        <CloseMergeButton run={run} view={view} />
      </div>
    </>
  );
}

export function DiscardStage({ run, view }: DiscardProps) {
  return (
    <section className="min-w-0 space-y-4">
      {view.screen === "discard" ? <DiscardConfirmation run={run} view={view} /> : null}
      {view.screen === "discard-removing" || view.screen === "removal-failed" ? (
        <RemovingMerge run={run} view={view} />
      ) : null}
      {view.screen === "discard-gone" ? <DiscardedMerge run={run} view={view} /> : null}
    </section>
  );
}

export function Banner({ run, view }: DiscardProps) {
  const gt = useGT();
  if (view.screen === "discard") {
    return (
      <StageBanner heading={gt`Discard merge`} text={gt`Nothing is removed until you confirm.`} />
    );
  }
  if (view.screen === "discard-removing" || view.screen === "removal-failed") {
    return (
      <StageBanner
        heading={run.removal?.reason === "close" ? gt`Close this merge` : gt`Discard merge`}
        text={gt`Start stays unavailable until the folder is gone.`}
      />
    );
  }
  if (view.screen === "discard-gone") {
    return (
      <StageBanner
        heading={gt`Discard merge`}
        text={gt`Folder and branch are gone, checked on disk and in git.`}
      />
    );
  }
  return null;
}
