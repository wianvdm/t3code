import { T, useGT, Var } from "gt-react";
import { CheckIcon, ChevronDownIcon, ChevronUpIcon, PanelLeftIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../facade";
import type { MergeView, StepRow, Translate } from "./mergeView.logic";

function StepDetails({
  row,
  detailsOpen,
}: {
  readonly row: StepRow;
  readonly detailsOpen: boolean;
}) {
  // Muted text is too faint on the current row's accent background.
  const detailColor = row.state === "current" ? "text-accent-foreground" : "text-muted-foreground";
  return (
    <span className="min-w-0 flex-1">
      <span
        className={
          detailsOpen
            ? "block truncate"
            : "block truncate @min-[801px]/merge:@max-[1050px]/merge:sr-only"
        }
      >
        {row.name}
      </span>
      {row.detail === null ? null : (
        <span
          className={
            detailsOpen
              ? `mt-0.5 block text-xs ${detailColor}`
              : `mt-0.5 block text-xs ${detailColor} @min-[801px]/merge:@max-[1101px]/merge:hidden`
          }
        >
          {row.detail}
        </span>
      )}
    </span>
  );
}

function stepStateLabel(state: StepRow["state"], gt: Translate) {
  const labels = {
    done: gt`done`,
    current: gt`current`,
    waiting: gt`waiting`,
    skipped: gt`skipped`,
  };
  return labels[state];
}

function StepRows({
  view,
  detailsOpen,
}: {
  readonly view: MergeView;
  readonly detailsOpen: boolean;
}) {
  const gt = useGT();
  return (
    <ol className="flex min-w-0 flex-col gap-0.5">
      {view.steps.map((row) => (
        <li
          key={row.step}
          aria-current={row.state === "current" ? "step" : undefined}
          className="flex min-w-0 items-start gap-1.5 rounded-md px-2 py-1.5 text-sm data-[state=current]:bg-accent"
          data-state={row.state}
        >
          <span
            className={`flex size-5 shrink-0 items-center justify-center rounded-full text-xs ${
              row.state === "current"
                ? "bg-primary text-primary-foreground"
                : row.state === "done"
                  ? "text-success"
                  : "border text-muted-foreground"
            }`}
          >
            {row.state === "done" ? (
              <CheckIcon aria-hidden="true" className="size-3.5" />
            ) : (
              row.number
            )}
          </span>
          <StepDetails row={row} detailsOpen={detailsOpen} />
          <span className="sr-only">{stepStateLabel(row.state, gt)}</span>
        </li>
      ))}
    </ol>
  );
}

export function StepList({ view }: { readonly view: MergeView }) {
  const gt = useGT();
  const [allSteps, setAllSteps] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const collapsible = ["decide", "self-decide", "handoff"].includes(view.screen);
  if (view.steps.length === 0 || view.currentStep === null) return null;

  return (
    <div className="shrink-0 @max-[801px]/merge:w-full @min-[801px]/merge:border-r">
      <div className="hidden items-center justify-between gap-2 border-b px-3 py-2 @max-[801px]/merge:flex">
        <span className="min-w-0 truncate text-sm">
          <T>
            Step <Var>{view.currentStep.number}</Var> of <Var>{view.steps.length}</Var> ·{" "}
            <Var>{view.currentStep.name}</Var>
          </T>
        </span>
        <Button
          variant="ghost"
          size="xs"
          aria-expanded={allSteps}
          onClick={() => setAllSteps((open) => !open)}
        >
          {allSteps ? <T>Hide steps</T> : <T>All steps</T>}
          {allSteps ? <ChevronUpIcon aria-hidden="true" /> : <ChevronDownIcon aria-hidden="true" />}
        </Button>
      </div>
      <nav
        aria-label={gt`Merge steps`}
        className={`w-52 p-2 @max-[1100px]/merge:w-46 @max-[801px]/merge:w-full ${
          allSteps ? "" : "@max-[801px]/merge:hidden"
        } ${
          collapsible && !detailsOpen
            ? "@min-[801px]/merge:@max-[1100px]/merge:w-10.5 @min-[1050px]/merge:@max-[1100px]/merge:w-35"
            : ""
        }`}
      >
        {collapsible ? (
          <div className="mb-1 hidden @max-[1100px]/merge:block @max-[801px]/merge:hidden">
            <Button
              variant="ghost"
              size="xs"
              aria-label={detailsOpen ? gt`Hide step details` : gt`Show step details`}
              aria-expanded={detailsOpen}
              onClick={() => setDetailsOpen((open) => !open)}
            >
              <PanelLeftIcon
                aria-hidden="true"
                className={detailsOpen ? "hidden" : "@min-[1050px]/merge:hidden"}
              />
              <span className={detailsOpen ? undefined : "hidden @min-[1050px]/merge:inline"}>
                {detailsOpen ? <T>Hide step details</T> : <T>Show step details</T>}
              </span>
            </Button>
          </div>
        ) : null}
        <StepRows view={view} detailsOpen={!collapsible || detailsOpen} />
      </nav>
    </div>
  );
}
