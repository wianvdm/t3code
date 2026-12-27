import { T, useGT } from "gt-react";

import { Button } from "../../facade";
import { closeReview, useMergeCommand } from "../mergeState";
import type { StageProps } from "../mergeView.logic";

export function DiscardStage({ run, view }: StageProps) {
  const gt = useGT();
  const discard = useMergeCommand("discard");
  if (view.screen !== "discard") return null;

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="outline" onClick={closeReview}>
        <T>Keep this merge</T>
      </Button>
      <Button
        variant="destructive"
        disabled={!discard.allowed || discard.pending}
        onClick={() => void discard.run({ runId: run.runId })}
      >
        {discard.pending ? gt`Discarding…` : <T>Discard merge work</T>}
      </Button>
      {discard.error?.input.runId !== run.runId ? null : (
        <p role="alert" className="w-full text-sm text-destructive-foreground">
          {discard.error.message}
        </p>
      )}
    </div>
  );
}

export function Banner(_props: StageProps) {
  return null;
}
