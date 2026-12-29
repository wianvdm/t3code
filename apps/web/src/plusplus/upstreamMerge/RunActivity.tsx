import type { Activity, Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import {
  isImportantActivity,
  KEEP_BRANCH,
} from "@t3tools/plusplus-extensions/upstreamMergeActivity";
import { useGT } from "gt-react";
import { CheckIcon, ChevronDownIcon, ChevronUpIcon, CopyIcon } from "lucide-react";
import { useState } from "react";

import { Button, useRelativeTimeState } from "../facade";
import { useCopyToClipboard } from "../facade.upstreamMerge";

/** The lines a user must see, oldest first. A repeated text counts from its newest entry. */
function importantEntries({ activity, stepStartedAt }: Run): ReadonlyArray<Activity> {
  const important = activity.filter(({ at, text }) => {
    const scope = isImportantActivity(text);
    return scope === "always" || (scope === "step" && at >= stepStartedAt);
  });
  const newest = new Map(important.map((entry) => [entry.text, entry]));
  return important.filter((entry) => newest.get(entry.text) === entry);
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
      <span className="inline-flex items-center align-bottom whitespace-nowrap">
        <code className="text-xs">{branch}</code>
        <CopyBranchButton branch={branch} />
      </span>
      {rest.join("")}
    </>
  );
}

function Entry({ entry }: { readonly entry: Activity }) {
  const time = useRelativeTimeState(entry.at);
  return (
    <li className="flex items-start gap-3 text-sm">
      <p className="min-w-0 flex-1 wrap-anywhere">
        <EntryText text={entry.text} />
      </p>
      {time.status === "relative" ? (
        <time dateTime={entry.at} className="shrink-0 text-xs leading-5 text-muted-foreground">
          {time.label}
        </time>
      ) : null}
    </li>
  );
}

const entryKey = ({ at, text }: Activity) => `${at}:${text}`;

export function RunActivity({ run }: { readonly run: Run }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const important = importantEntries(run);
  if (run.activity.length === 0) return null;
  return (
    <section aria-label={gt`Activity`} className="mx-auto mt-6 w-full max-w-3xl space-y-2">
      {important.length === 0 ? null : (
        <ul className="space-y-2 rounded-lg border p-3">
          {important.map((entry) => (
            <Entry key={entryKey(entry)} entry={entry} />
          ))}
        </ul>
      )}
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
        <ul className="space-y-2 px-3">
          {run.activity.toReversed().map((entry) => (
            <Entry key={entryKey(entry)} entry={entry} />
          ))}
        </ul>
      ) : null}
    </section>
  );
}
