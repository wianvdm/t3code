import type { Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import { part, plural, T, useGT } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../facade";
import { Badge } from "../facade.upstreamMerge";
import {
  skippedBreakdown,
  skippedRows,
  skippedTotals,
  visibleItems,
} from "./resolver/resolver.logic";

export function SkippedList({ run }: { readonly run: Run }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const items = visibleItems(run);
  const rows = skippedRows(items, gt);
  const totals = skippedTotals(items);
  return (
    <section aria-label={gt`Skipped upstream changes`} className="mt-4 border-t pt-3 text-xs">
      <Button
        size="xs-multiline"
        variant="ghost"
        aria-expanded={open}
        className="w-full justify-start"
        onClick={() => setOpen((current) => !current)}
      >
        {open ? <ChevronUpIcon aria-hidden="true" /> : <ChevronDownIcon aria-hidden="true" />}
        <span className="min-w-0 text-left">
          <T>Skipped upstream changes</T>
        </span>
        <span className="ml-auto">
          <Badge variant={totals.files > 0 ? "warning" : "secondary"}>
            {gt`${plural(
              { count: totals.files },
              {
                one: part`${{ count: totals.files }} file`,
                other: part`${{ count: totals.files }} files`,
              },
            )}`}
          </Badge>
        </span>
      </Button>
      {open ? (
        <div className="space-y-3 px-2 pt-3">
          {totals.files === 0 ? null : (
            <p className="font-medium">{skippedBreakdown(totals, gt)}</p>
          )}
          {rows.length === 0 ? (
            <p role="status" className="text-muted-foreground">
              <T>No upstream changes have been skipped.</T>
            </p>
          ) : (
            <ul className="space-y-3">
              {rows.map((row) => (
                <li
                  key={`${row.path}:${row.text}`}
                  className="space-y-1 border-t pt-2 first:border-t-0 first:pt-0"
                >
                  <div className="flex items-start gap-2">
                    <code className="min-w-0 flex-1 break-all">{row.path}</code>
                    {row.byAi ? <Badge variant="success">{gt`AI`}</Badge> : null}
                  </div>
                  <p className="text-muted-foreground">{row.text}</p>
                </li>
              ))}
            </ul>
          )}
          <p className="text-muted-foreground">
            <T>
              Keep ours keeps your fork's version. Git records the whole release as merged and will
              not offer that upstream change again.
            </T>
          </p>
        </div>
      ) : null}
    </section>
  );
}
