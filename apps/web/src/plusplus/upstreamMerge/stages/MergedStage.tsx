import { part, plural, T, useGT, Var } from "gt-react";

import { FactsCard } from "../FactsCard";
import { mergeCounts } from "../mergeView.logic";
import { ActionErrors, CloseMergeButton } from "../MergeActions";
import type { StageProps } from "../mergeView.logic";
import { AnsweredRequests } from "../RequestCard";
import { KeptBranches } from "../RunActivity";
import { CommitBlock } from "./CommitStage";
import { StageAlert, StageBanner, StageTitle } from "./StageParts";

function SelfMerged({ run, view }: StageProps) {
  const gt = useGT();
  if (view.screen !== "self-merged") return null;
  const total = mergeCounts(run).total;
  return (
    <StageAlert tone="done" heading={<T>You decided everything yourself</T>}>
      {gt`${plural(
        { count: total },
        {
          one: part`${{ count: total }} decision is yours.`,
          other: part`All ${{ count: total }} decisions are yours.`,
        },
      )}`}
    </StageAlert>
  );
}

function Closing({ run, view }: StageProps) {
  return (
    <div className="space-y-2">
      <KeptBranches run={run} className="text-sm" />
      <CloseMergeButton run={run} view={view} />
      <ActionErrors names={["close"]} run={run} />
      <p className="text-sm text-muted-foreground">
        <T>Puts the button back to rest and archives the merge thread, if there is one.</T>
      </p>
    </div>
  );
}

export function MergedStage({ run, view }: StageProps) {
  const gt = useGT();
  const outside = run.outside === true;
  return (
    <section className="space-y-4">
      <StageTitle
        heading={<T>Merged into main</T>}
        text={
          outside ? (
            <T>
              Found in the repository. The same seven tests apply to a merge finished elsewhere.
            </T>
          ) : (
            <T>
              <Var>{run.tag}</Var> is reachable from origin/main. Read from the repository.
            </T>
          )
        }
      />
      {outside ? <Closing run={run} view={view} /> : <SelfMerged run={run} view={view} />}
      {run.commit === undefined ? null : <CommitBlock commit={run.commit} tag={run.tag} />}
      <FactsCard run={run} title={gt`Completion tests`} />
      {outside ? null : <Closing run={run} view={view} />}
      <AnsweredRequests run={run} />
    </section>
  );
}

export function Banner({ run }: StageProps) {
  if (run.outside !== true) return null;
  return (
    <StageBanner
      tone="done"
      heading={<T>Finished outside the app</T>}
      text={<T>Recognised from the repository, not from a report.</T>}
    />
  );
}
