import type { Removal, Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import { T, useGT, useLocale } from "gt-react";

import { Button } from "../../facade";
import { FactsCard } from "../FactsCard";
import { ActionErrors, ContinueRunButton } from "../MergeActions";
import { mergeStepName } from "../mergeCopy";
import { openReview } from "../mergeState";
import { mergeCounts, type ConflictSelection, type StageProps } from "../mergeView.logic";
import { AnsweredRequests } from "../RequestCard";
import { useResolver } from "../resolver/useResolver";
import { StageBanner, StageCard, StageRow, StageRows, StageStats, StageTitle } from "./StageParts";

type ResumeProps = StageProps & ConflictSelection;

function interruptedRemovalLabel(stage: Removal["stage"], gt: ReturnType<typeof useGT>): string {
  switch (stage) {
    case "stop-work":
      return gt`Stop merge work`;
    case "folder":
      return gt`Remove the merge folder`;
    case "branch":
      return gt`Remove the merge branch`;
    case "verify":
      return gt`Check both are gone`;
  }
}

/** The first item whose typed text or refused save only this client holds. */
function useUnsavedPath(run: Run): string | undefined {
  const resolver = useResolver(run);
  const isUnsaved = (path: string) => {
    if (resolver.failureOf(path) !== null) return true;
    const draft = resolver.drafts[path];
    if (draft === undefined) return false;
    return draft.text !== null || Object.values(draft.changes).some((edit) => edit.text !== null);
  };
  return run.items.find((item) => item.locked !== true && isUnsaved(item.path))?.path;
}

function InterruptedRemoval({ run, view, removal }: StageProps & { readonly removal: Removal }) {
  const gt = useGT();
  return (
    <section className="min-w-0 space-y-4">
      <StageTitle heading={gt`Ready to resume`} />
      <StageCard title={gt`Interrupted step`}>
        <StageRows>
          <StageRow
            state="waiting"
            label={gt`Removal`}
            detail={interruptedRemovalLabel(removal.stage, gt)}
          />
          <StageRow
            state="waiting"
            label={gt`Removal is paused`}
            detail={gt`It continues when you resume.`}
          />
        </StageRows>
      </StageCard>
      <ActionErrors names={["continueRun"]} run={run} />
      <div>
        <ContinueRunButton
          run={run}
          view={view}
          label={removal.reason === "close" ? gt`Continue closing` : gt`Continue removing`}
          pendingLabel={gt`Continuing…`}
        />
      </div>
      <AnsweredRequests run={run} />
    </section>
  );
}

function InterruptedStep({ run, view }: StageProps) {
  const gt = useGT();
  const numberFormat = new Intl.NumberFormat(useLocale());
  const counts = mergeCounts(run);
  const handedOver = run.ai !== undefined || counts.forAi > 0;
  const readsRemotes = run.step === "ship" || run.step === "land";
  const aiWork = run.step === "ai" || run.ai?.state === "working";
  const step = mergeStepName(run.step, gt);
  const unsavedPath = useUnsavedPath(run);
  const stats = [
    { value: numberFormat.format(counts.you), label: gt`your choices kept` },
    {
      value: numberFormat.format(counts.ai),
      label: run.ai === undefined ? gt`results kept` : gt`AI results kept`,
    },
    {
      value: numberFormat.format(counts.left),
      label: handedOver ? gt`left for AI` : gt`not decided yet`,
    },
  ];

  return (
    <section className="min-w-0 space-y-4">
      <StageTitle heading={gt`Ready to resume`} text={gt`Your merge is saved on this page.`} />
      {unsavedPath === undefined ? null : (
        <p role="status" className="rounded-lg border border-warning/32 p-3 text-sm break-words">
          {gt`${{ path: unsavedPath }} has text that is not saved. It is kept here.`}
        </p>
      )}
      <StageStats entries={stats} />
      <StageCard title={gt`Interrupted step`}>
        <StageRows>
          <StageRow
            state="waiting"
            label={step}
            detail={gt`The app restarted here. Saved work is kept.`}
          />
          {run.step === "rules" ? (
            // The restart may have cut the making of the folder short, so nothing vouches for it.
            <StageRow state="waiting" label={gt`The rules start again from the saved state.`} />
          ) : (
            <StageRow
              state="done"
              label={gt`Merge folder is intact`}
              detail={<code className="font-mono text-xs break-all">{run.worktreePath}</code>}
            />
          )}
          {run.step === "rules" ? null : (
            <StageRow
              state="done"
              label={gt`Choices and locks restored`}
              detail={gt`Nothing is redone.`}
            />
          )}
          <StageRow
            state="waiting"
            label={aiWork ? gt`AI work is paused` : gt`Paused at ${{ step }}`}
            detail={gt`It continues when you resume.`}
          />
        </StageRows>
      </StageCard>
      {readsRemotes ? (
        <>
          <StageCard title={gt`Before shipping continues`}>
            <p className="text-sm">
              <T>Origin and GitHub are read again first.</T>
            </p>
          </StageCard>
          <FactsCard run={run} />
        </>
      ) : null}
      <ActionErrors names={["continueRun"]} run={run} />
      <div className="flex flex-wrap items-center gap-2">
        <ContinueRunButton
          run={run}
          view={view}
          label={gt`Continue this merge`}
          pendingLabel={gt`Continuing this merge…`}
        />
        {view.canDiscard ? (
          <Button variant="outline" onClick={() => openReview("discard", run.runId)}>
            <T>Discard merge</T>
          </Button>
        ) : null}
      </div>
      <AnsweredRequests run={run} />
    </section>
  );
}

export function ResumeStage({ run, view }: ResumeProps) {
  if (run.removal === undefined) return <InterruptedStep run={run} view={view} />;
  return <InterruptedRemoval run={run} view={view} removal={run.removal} />;
}

export function Banner({ run, view }: ResumeProps) {
  const gt = useGT();
  const unsaved = useUnsavedPath(run) !== undefined;
  if (run.removal !== undefined) {
    return <StageBanner heading={gt`Merge paused`} text={view.headline} />;
  }
  if (run.step === "ai") {
    return (
      <StageBanner
        heading={gt`Merge paused`}
        text={
          unsaved
            ? gt`The app restarted during AI work.`
            : gt`The app restarted during AI work. Nothing is lost.`
        }
      />
    );
  }
  const step = mergeStepName(run.step, gt);
  return (
    <StageBanner
      heading={gt`Merge paused`}
      text={
        unsaved
          ? gt`The app restarted during ${{ step }}.`
          : gt`The app restarted during ${{ step }}. Nothing is lost.`
      }
    />
  );
}
