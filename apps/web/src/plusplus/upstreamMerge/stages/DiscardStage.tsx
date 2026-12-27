import type { Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import { T, useGT } from "gt-react";
import type { MouseEvent } from "react";
import { flushSync } from "react-dom";

import { Button } from "../../facade";
import { closeReview, useMergeCommand } from "../mergeState";
import type { StageProps } from "../mergeView.logic";

/** Closing removes the pressed button, so focus moves to what takes its place. */
function keepMerge(event: MouseEvent<HTMLButtonElement>) {
  const stage = event.currentTarget.closest<HTMLElement>("[data-merge-stage]");
  flushSync(closeReview);
  const target = stage?.querySelector("h2") ?? stage;
  if (target === null) return;
  target.tabIndex = -1;
  target.focus();
}

function DiscardChoice({ run }: { readonly run: Run }) {
  const gt = useGT();
  const discard = useMergeCommand("discard");
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="outline" onClick={keepMerge}>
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

export function DiscardStage({ run, view }: StageProps) {
  return (
    <section className="space-y-4">
      <h2 className="text-xl font-semibold">{view.headline}</h2>
      {view.screen === "discard" ? <DiscardChoice run={run} /> : null}
    </section>
  );
}

export function Banner(_props: StageProps) {
  return null;
}
