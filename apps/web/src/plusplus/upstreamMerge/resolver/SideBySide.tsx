import type { ItemContent, Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import { T, useGT } from "gt-react";
import { useId } from "react";

import { Checkbox } from "../../facade.upstreamMerge";
import { CodeBlock, type CodeRow } from "./CodeBlock";
import { ItemChoices, ItemHeader } from "./ItemHeader";
import { FileText, HandEditors, ResultPane } from "./ResultPane";
import {
  hasTwoSides,
  isEditable,
  type ChoiceOption,
  type ResolvedChange,
  type ResolvedItem,
  type Side,
} from "./resolver.logic";
import type { ResolverHandle } from "./useResolver";

export type ViewProps = {
  readonly run: Run;
  readonly resolved: ResolvedItem;
  readonly content: ItemContent | null;
  readonly options: ReadonlyArray<ChoiceOption>;
  readonly position: { readonly index: number; readonly total: number };
  readonly resolver: ResolverHandle;
};

function selectedRows(change: ResolvedChange, side: Side): ReadonlySet<number> {
  // A side can have thousands of lines, so membership must not scan the picks per line.
  const picked = new Set(change.picked[side]);
  return new Set(change[side].flatMap((_, index) => (picked.has(index + 1) ? [index] : [])));
}

function SidePicker({
  run,
  resolved,
  change,
  side,
  resolver,
  changeLabelId,
}: {
  readonly run: Run;
  readonly resolved: ResolvedItem;
  readonly change: ResolvedChange;
  readonly side: Side;
  readonly resolver: ResolverHandle;
  readonly changeLabelId: string;
}) {
  const gt = useGT();
  const sideLabelId = useId();
  const wholeLabelId = useId();
  const lines = change[side];
  const label = side === "upstream" ? gt`Upstream` : gt`Your fork`;
  const rows: CodeRow[] = lines.map((text, index) => ({
    kind: "line",
    text,
    number: change.line + index,
    tone: side,
  }));
  const disabled = !resolver.allowed || !isEditable(run, resolved.item) || change.locked;
  const selected = selectedRows(change, side);
  return (
    <div className="min-w-0 space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 id={sideLabelId} className="text-xs font-semibold">
          {label}
        </h4>
        <label className="flex items-center gap-2 text-xs">
          <Checkbox
            aria-labelledby={`${wholeLabelId} ${sideLabelId} ${changeLabelId}`}
            checked={change.picked.sides[side]}
            disabled={disabled}
            onCheckedChange={(on) =>
              resolver.pickSide(resolved.item, { id: change.id, side, on: on === true })
            }
          />
          <span id={wholeLabelId}>
            <T>Choose this whole side</T>
          </span>
        </label>
      </div>
      <CodeBlock
        path={resolved.item.path}
        label={`${label}: ${change.label}`}
        rows={rows}
        selection={{
          selected,
          disabled,
          onToggle: (rowIndex, on) =>
            resolver.pickLine(resolved.item, {
              id: change.id,
              side,
              line: rowIndex + 1,
              on,
            }),
          rowLabel: (rowIndex) =>
            gt`Choose ${{ side: label }} line ${{ line: rowIndex + 1 }} of ${{ change: change.label }}`,
        }}
      />
    </div>
  );
}

function readOnlyRows(
  change: ResolvedChange,
  labels: { readonly upstream: string; readonly ours: string },
): CodeRow[] {
  const rows: CodeRow[] = change.before.map((text, index) => ({
    kind: "line",
    text,
    number: change.line - change.before.length + index,
    tone: "context",
  }));
  for (const side of ["upstream", "ours"] as const) {
    if (change[side].length === 0) continue;
    rows.push({
      kind: "label",
      text: labels[side],
      tone: side,
    });
    rows.push(
      ...change[side].map((text, index) => ({
        kind: "line" as const,
        text,
        number: change.line + index,
        tone: side,
      })),
    );
  }
  rows.push(
    ...change.after.map((text, index) => ({
      kind: "line" as const,
      text,
      number: change.line + change.base.length + index,
      tone: "context" as const,
    })),
  );
  return rows;
}

export function OneSidedChange({
  resolved,
  change,
}: Pick<ViewProps, "resolved"> & {
  readonly change: ResolvedChange;
}) {
  const gt = useGT();
  const labels = { upstream: gt`Upstream`, ours: gt`Your fork` };
  return (
    <CodeBlock path={resolved.item.path} label={change.label} rows={readOnlyRows(change, labels)} />
  );
}

function SideBySideChange(props: ViewProps & { readonly change: ResolvedChange }) {
  const { run, resolved, change, resolver } = props;
  const gt = useGT();
  const changeLabelId = useId();
  return (
    <section className="space-y-2" aria-label={change.label}>
      <h3 className="text-sm font-medium wrap-anywhere">
        <span id={changeLabelId}>{change.label}</span>{" "}
        <span className="text-muted-foreground">{gt`line ${{ line: change.line }}`}</span>
      </h3>
      {hasTwoSides(resolved.item) ? (
        <div
          data-merge-side-columns
          className="grid grid-cols-1 gap-3 @min-[641px]/merge:grid-cols-2"
        >
          <SidePicker {...props} side="upstream" changeLabelId={changeLabelId} />
          <SidePicker {...props} side="ours" changeLabelId={changeLabelId} />
        </div>
      ) : (
        <OneSidedChange resolved={resolved} change={change} />
      )}
      <ResultPane run={run} resolved={resolved} change={change} resolver={resolver} />
    </section>
  );
}

export function SideBySide(props: ViewProps) {
  const { run, resolved, options, position, resolver } = props;
  return (
    <div className="space-y-4">
      <ItemHeader resolved={resolved} position={position} />
      <ItemChoices run={run} resolved={resolved} options={options} resolver={resolver} keyed={[]} />
      {resolved.changes.map((change) => (
        <SideBySideChange key={change.id} {...props} change={change} />
      ))}
      {resolved.changes.length === 0 ? (
        <ResultPane run={run} resolved={resolved} change={null} resolver={resolver} />
      ) : null}
      <HandEditors run={run} resolved={resolved} resolver={resolver} />
      <FileText run={run} resolved={resolved} resolver={resolver} />
    </div>
  );
}
