import type { Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import { AsyncResult } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { Button } from "../../facade";
import { useMergeCommand, useStopOutput, useStopOutputRetry } from "../mergeState";
import type { StageProps } from "../mergeView.logic";

function focusOnAttach(element: HTMLElement | null) {
  element?.focus();
}

function FullOutput({ run }: { readonly run: Run }) {
  const gt = useGT();
  return (
    <div ref={focusOnAttach} tabIndex={-1} role="region" aria-label={gt`Full output`}>
      <OutputContent run={run} />
    </div>
  );
}

function OutputContent({ run }: { readonly run: Run }) {
  const output = useStopOutput(run);
  const retry = useStopOutputRetry(run);
  if (output === null || AsyncResult.isInitial(output) || output.waiting) {
    return (
      <p role="status" className="text-sm text-muted-foreground italic">
        <T>Loading output…</T>
      </p>
    );
  }
  if (AsyncResult.isFailure(output)) {
    return (
      <div className="flex flex-wrap items-center gap-3">
        <p role="alert" className="text-sm text-destructive-foreground">
          <T>Could not read full output.</T>
        </p>
        <Button
          variant="outline"
          size="sm"
          onClick={(event) => {
            // The button gives way to the loading text, so the region keeps the focus.
            event.currentTarget.closest<HTMLElement>("[role=region]")?.focus();
            retry();
          }}
        >
          <T>Try again</T>
        </Button>
      </div>
    );
  }
  if (!AsyncResult.isSuccess(output)) return null;
  return (
    <div className="space-y-2">
      {output.value.truncated ? (
        <p className="text-xs text-muted-foreground italic">
          <T>Earlier output not shown</T>
        </p>
      ) : null}
      <pre className="max-h-96 overflow-auto rounded-lg border bg-muted/25 p-4 font-mono text-xs whitespace-pre-wrap">
        {output.value.text}
      </pre>
    </div>
  );
}

export function StoppedStage({ run, view }: StageProps) {
  const gt = useGT();
  const [showOutput, setShowOutput] = useState(false);
  const [attemptedStop, setAttemptedStop] = useState<string | null>(null);
  const action = run.stop?.action;
  const command = useMergeCommand(action === "rebuild" ? "rebuild" : "continueRun");
  const lines = run.stop?.lines ?? [];
  // Unrelated saves raise the revision, so the stop itself says whether an error is still current.
  const stopKey = JSON.stringify([run.runId, run.stop?.step, run.stop?.code, lines]);
  const actionLabel =
    action === "rebuild"
      ? command.pending
        ? gt`Rebuilding the merge…`
        : gt`Rebuild the merge`
      : command.pending
        ? gt`Trying again…`
        : gt`Try again`;

  return (
    <section className="space-y-4">
      <h2 className="text-xl font-semibold">{view.headline}</h2>
      {lines.length === 0 ? null : (
        <div className="space-y-2 rounded-lg border border-destructive/32 bg-destructive/4 p-4 font-mono text-sm break-words whitespace-pre-wrap">
          {lines.map((line, index) => (
            <div
              // oxlint-disable-next-line react/no-array-index-key -- stop lines keep their position and may repeat
              key={index}
              className={
                /^(fatal|error):/i.test(line)
                  ? "font-semibold text-destructive-foreground"
                  : "text-muted-foreground"
              }
            >
              {line}
            </div>
          ))}
        </div>
      )}
      {command.error === null || attemptedStop !== stopKey ? null : (
        <p role="alert" className="text-sm text-destructive-foreground">
          {command.error.message}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {action !== "retry" && action !== "rebuild" ? null : (
          <Button
            disabled={!command.allowed || command.pending}
            onClick={() => {
              setAttemptedStop(stopKey);
              void command.run({ runId: run.runId });
            }}
          >
            {actionLabel}
          </Button>
        )}
        {run.stop?.hasOutput && !showOutput ? (
          <Button variant="outline" onClick={() => setShowOutput(true)}>
            <T>Show full output</T>
          </Button>
        ) : null}
      </div>
      {showOutput ? <FullOutput run={run} /> : null}
    </section>
  );
}

export function Banner(_props: StageProps) {
  return null;
}
