import type { Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import { part, plural, T, useGT } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import { useState } from "react";

import { Button, cn } from "../facade";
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
        size="xs"
        variant="ghost"
        aria-expanded={open}
        className="w-full justify-start"
        onClick={() => setOpen((current) => !current)}
      >
        {open ? <ChevronUpIcon aria-hidden="true" /> : <ChevronDownIcon aria-hidden="true" />}
        <T>Skipped upstream changes</T>
        <span
          className={cn(
            "ml-auto rounded-sm px-1.5 py-0.5 text-3xs leading-none",
            totals.files > 0
              ? "bg-warning/10 text-warning-foreground"
              : "bg-secondary text-secondary-foreground",
          )}
        >
          {gt`${plural(
            { count: totals.files },
            {
              one: part`${{ count: totals.files }} file`,
              other: part`${{ count: totals.files }} files`,
            },
          )}`}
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
                    {row.byAi ? (
                      <span className="shrink-0 rounded-sm bg-success/10 px-1.5 py-0.5 text-3xs leading-none text-success-foreground">
                        <T>AI</T>
                      </span>
                    ) : null}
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
