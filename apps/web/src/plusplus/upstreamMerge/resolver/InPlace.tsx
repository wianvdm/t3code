import { T, useGT } from "gt-react";

import { Button } from "../../facade";
import { Checkbox } from "../../facade.upstreamMerge";
import { CodeBlock, type CodeRow } from "./CodeBlock";
import { ItemChoices, ItemHeader } from "./ItemHeader";
import { HandEditors, ResultPane } from "./ResultPane";
import { hasTwoSides, isEditable, type ResolvedChange, type Side } from "./resolver.logic";
import type { ViewProps } from "./SideBySide";

function inPlaceRows(
  change: ResolvedChange,
  labels: { readonly ours: string; readonly upstream: string; readonly below: string },
): CodeRow[] {
  const rows: CodeRow[] = change.before.map((text, index) => ({
    kind: "line",
    text,
    number: change.line - change.before.length + index,
    tone: "context",
  }));
  for (const side of ["ours", "upstream"] as const) {
    rows.push({ kind: "label", text: labels[side], tone: side });
    rows.push(
      ...change[side].map((text, index) => ({
        kind: "line" as const,
        text,
        number: change.line + index,
        tone: side,
      })),
    );
  }
  rows.push({ kind: "label", text: labels.below, tone: "context" });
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

function ChangeToggle({
  run,
  resolved,
  change,
  side,
  resolver,
}: Pick<ViewProps, "run" | "resolved" | "resolver"> & {
  readonly change: ResolvedChange;
  readonly side: Side;
}) {
  const gt = useGT();
  const label = side === "ours" ? gt`Your fork` : gt`Upstream`;
  const picked = change.picked[side];
  const selected = change[side].length > 0 && picked.length === change[side].length;
  const disabled = !resolver.allowed || !isEditable(run, resolved.item) || change.locked;
  return (
    <label className="flex items-center gap-2 text-xs">
      <Checkbox
        aria-label={gt`Choose this change: ${{ side: label }}`}
        checked={selected}
        disabled={disabled || change[side].length === 0}
        onCheckedChange={(on) =>
          resolver.pickSide(resolved.item, { id: change.id, side, on: on === true })
        }
      />
      {gt`Choose this change: ${{ side: label }}`}
    </label>
  );
}

export function InPlace(props: ViewProps) {
  const { run, resolved, options, position, resolver } = props;
  const gt = useGT();
  const labels = {
    ours: gt`Your fork`,
    upstream: gt`Upstream`,
    below: gt`Unchanged lines below`,
  };
  const editable = resolver.allowed && isEditable(run, resolved.item);
  return (
    <div className="space-y-4">
      <ItemHeader resolved={resolved} position={position} />
      <ItemChoices run={run} resolved={resolved} options={options} resolver={resolver} keyed={[]} />
      {resolved.changes.map((change) => (
        <section key={change.id} className="space-y-2" aria-label={change.label}>
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-medium">
              {change.label}{" "}
              <span className="text-muted-foreground">{gt`line ${{ line: change.line }}`}</span>
            </h3>
            {hasTwoSides(resolved.item) ? (
              <div className="flex flex-wrap gap-3">
                <ChangeToggle {...props} change={change} side="ours" />
                <ChangeToggle {...props} change={change} side="upstream" />
              </div>
            ) : null}
          </div>
          <CodeBlock
            path={resolved.item.path}
            label={change.label}
            rows={inPlaceRows(change, labels)}
          />
          <ResultPane run={run} resolved={resolved} change={change} resolver={resolver} />
        </section>
      ))}
      {resolved.changes.length === 0 ? (
        <ResultPane run={run} resolved={resolved} change={null} resolver={resolver} />
      ) : null}
      <HandEditors run={run} resolved={resolved} resolver={resolver} />
      <Button
        size="sm"
        variant="outline"
        disabled={!editable || resolved.changes.some((change) => change.locked)}
        onClick={() => resolver.clear(resolved.item)}
      >
        <T>Clear decision</T>
      </Button>
    </div>
  );
}
