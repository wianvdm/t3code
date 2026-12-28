import type { MergeCommit } from "@t3tools/contracts/plusplus/upstreamMerge";
import { T, useGT, Var } from "gt-react";

import { Tooltip, TooltipPopup, TooltipTrigger } from "../../facade";
import { FactsCard } from "../FactsCard";
import { ActionErrors, ContinueToShipButton } from "../MergeActions";
import type { StageProps } from "../mergeView.logic";
import { AnsweredRequests } from "../RequestCard";
import { StageCard, StageRow, StageRows, StageTitle } from "./StageParts";

export function CommitBlock({
  commit,
  tag,
}: {
  readonly commit: MergeCommit;
  readonly tag: string;
}) {
  const gt = useGT();
  return (
    <div className="min-w-0 space-y-2 rounded-lg border p-4 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">
          <T>Merge commit</T>
        </span>
        <Tooltip>
          <TooltipTrigger render={<code className="font-mono text-xs break-all" />}>
            {commit.sha.slice(0, 10)}
          </TooltipTrigger>
          <TooltipPopup>{commit.sha}</TooltipPopup>
        </Tooltip>
      </div>
      <p className="break-words text-muted-foreground">
        <T>
          Parents: <Var>{commit.parents[0].slice(0, 10)}</Var> (your fork),{" "}
          <Var>{commit.parents[1].slice(0, 10)}</Var> (<Var>{tag}</Var>).
        </T>
      </p>
      <span className="sr-only">
        {gt`Full commit ${{ sha: commit.sha }} with parents ${{ forkSha: commit.parents[0] }} and ${{ upSha: commit.parents[1] }}`}
      </span>
    </div>
  );
}

function NextSteps({ tag }: { readonly tag: string }) {
  const steps = [
    { id: "push", label: <T>Push the merge branch</T> },
    { id: "pr", label: <T>Open the pull request</T> },
    { id: "ci", label: <T>CI on the pull request</T> },
    {
      id: "main",
      label: (
        <T>
          <Var>{tag}</Var> reachable from origin/main
        </T>
      ),
    },
  ];
  return (
    <StageCard title={<T>Next</T>}>
      <StageRows>
        {steps.map((step) => (
          <StageRow key={step.id} state="waiting" label={step.label} detail={<T>Not yet.</T>} />
        ))}
      </StageRows>
    </StageCard>
  );
}

export function CommitStage({ run, view }: StageProps) {
  const gt = useGT();
  return (
    <section className="space-y-4">
      <StageTitle heading={<T>Merged locally</T>} text={<T>Read from the repository.</T>} />
      <div className="space-y-2">
        <ContinueToShipButton run={run} view={view} />
        <ActionErrors names={["continueToShip"]} run={run} />
      </div>
      {run.commit === undefined ? null : <CommitBlock commit={run.commit} tag={run.tag} />}
      <FactsCard
        run={run}
        facts={["no-conflicts", "checks-pass", "merge-commit"]}
        title={gt`Read from the repository`}
      />
      <NextSteps tag={run.tag} />
      <AnsweredRequests run={run} />
    </section>
  );
}

export function Banner(_props: StageProps) {
  return null;
}
