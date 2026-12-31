import type { Activity, Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import {
  isImportantActivity,
  KEEP_BRANCH,
} from "@t3tools/plusplus-extensions/upstreamMergeActivity";
import { useGT, useLocale } from "gt-react";
import { CheckIcon, ChevronDownIcon, ChevronUpIcon, CopyIcon } from "lucide-react";
import { useState } from "react";

import { Button, cn, Tooltip, TooltipPopup, TooltipTrigger, useRelativeTimeState } from "../facade";
import { ScrollArea, useCopyToClipboard } from "../facade.upstreamMerge";
import { mergeSastDateTime } from "./mergeCopy";

/** The lines a user must see, oldest first. A repeated text counts from its newest entry. */
function importantEntries({ activity, stepStartedAt }: Run): ReadonlyArray<Activity> {
  const important = activity.filter(({ at, text }) => {
    const scope = isImportantActivity(text);
    return scope === "always" || (scope === "step" && at >= stepStartedAt);
  });
  const newest = new Map(important.map((entry) => [entry.text, entry]));
  return important.filter((entry) => newest.get(entry.text) === entry);
}

/** The first line about each branch, which says where the branch is. */
function branchTexts(run: Run): ReadonlyArray<string> {
  const byBranch = new Map<string, string>();
  for (const { text } of run.activity) {
    const branch = KEEP_BRANCH.exec(text)?.[0];
    if (branch !== undefined && !byBranch.has(branch)) byBranch.set(branch, text);
  }
  return [...byBranch.values()];
}

function CopyBranchButton({ branch }: { readonly branch: string }) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const label = isCopied ? gt`Copied` : gt`Copy ${{ label: branch }}`;
  return (
    <Button
      variant="ghost"
      size="icon-micro"
      aria-label={label}
      title={label}
      onClick={() => copyToClipboard(branch, undefined)}
    >
      {isCopied ? (
        <CheckIcon aria-hidden="true" className="size-3" />
      ) : (
        <CopyIcon aria-hidden="true" className="size-3" />
      )}
    </Button>
  );
}

function EntryText({ text }: { readonly text: string }) {
  const [before = "", branch, ...rest] = text.split(KEEP_BRANCH);
  if (branch === undefined) return text;
  return (
    <>
      {before}
      {/* Plain inline: a flex box here puts line breaks into the text a user selects and copies. */}
      <span className="whitespace-nowrap">
        <code className="text-xs">{branch}</code>
        <span className="inline-block align-bottom select-none">
          <CopyBranchButton branch={branch} />
        </span>
      </span>
      {rest.join("")}
    </>
  );
}

function Entry({ entry }: { readonly entry: Activity }) {
  const locale = useLocale();
  const time = useRelativeTimeState(entry.at);
  return (
    <li className="flex items-start gap-3">
      <p className="min-w-0 flex-1 wrap-anywhere">
        <EntryText text={entry.text} />
      </p>
      {time.status === "relative" ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <time
                dateTime={entry.at}
                className="shrink-0 text-xs leading-5 text-muted-foreground"
              />
            }
          >
            {time.label}
          </TooltipTrigger>
          <TooltipPopup>{mergeSastDateTime(entry.at, locale)}</TooltipPopup>
        </Tooltip>
      ) : null}
    </li>
  );
}

const entryKey = ({ at, text }: Activity) => `${at}:${text}`;

interface ActivityProps {
  readonly run: Run;
  readonly className: string;
}

/**
 * What the user must have seen before going on with the run or closing it. Newest first: the box
 * has a limited height, and the latest warning must not start below its edge.
 */
export function ImportantActivity({ run, className }: ActivityProps) {
  const important = importantEntries(run);
  if (important.length === 0) return null;
  return (
    <div role="note" className={cn("overflow-hidden rounded-lg border", className)}>
      {/* Its fade at the edge is what says that more lines are below. */}
      <ScrollArea scrollFade observeContent className="h-auto max-h-[inherit]">
        <ul className="space-y-2 p-3">
          {important.toReversed().map((entry) => (
            <Entry key={entryKey(entry)} entry={entry} />
          ))}
        </ul>
      </ScrollArea>
    </div>
  );
}

/** Names the branches again beside "Close this merge", after which no screen does. */
export function KeptBranches({ run, className }: ActivityProps) {
  return branchTexts(run).map((text) => (
    <p key={text} className={cn("wrap-anywhere", className)}>
      <EntryText text={text} />
    </p>
  ));
}

export function ActivityHistory({ run }: { readonly run: Run }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const shown = new Set(importantEntries(run).map(({ text }) => text));
  if (run.activity.every(({ text }) => shown.has(text))) return null;
  return (
    <section aria-label={gt`Activity`} className="space-y-2">
      <Button
        variant="ghost"
        size="xs"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      >
        {open ? <ChevronUpIcon aria-hidden="true" /> : <ChevronDownIcon aria-hidden="true" />}
        {gt`Activity`}
      </Button>
      {open ? (
        <ul className="space-y-2 px-3 text-sm">
          {run.activity.toReversed().map((entry) => (
            <Entry key={entryKey(entry)} entry={entry} />
          ))}
        </ul>
      ) : null}
    </section>
  );
}
