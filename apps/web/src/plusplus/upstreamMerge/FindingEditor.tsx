import { useAtomSet, useAtomValue } from "@effect/atom-react";
import type {
  Check,
  Finding,
  FixedFile,
  ItemContent,
  Run,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { useEffect, useEffectEvent, useState, type ComponentProps } from "react";

import { Button, Textarea } from "../facade";
import { mergeDuration } from "./mergeCopy";
import { useGuardedCommand } from "./MergeActions";
import { useItemContent, useItemContentRetry, useMergeCommand } from "./mergeState";
import type { MergeView, Translate } from "./mergeView.logic";
import { CommandList, StageRow, StageRows } from "./stages/StageParts";

const SECOND_MS = 1000;

interface FixDraft {
  readonly text: string;
  /** The file's text when typing began. */
  readonly base: string;
  /** The file can no longer be edited here, so the text is kept but not sent. */
  readonly held: boolean;
}

type DraftsByPath = Readonly<Record<string, FixDraft>>;

// Outside the components, so typed text outlives the stage that shows it.
const draftsByRun = Atom.family((_runId: string) =>
  Atom.make<DraftsByPath>({}).pipe(Atom.keepAlive),
);

/** A textarea reports every line ending as a line feed. */
const toLineFeeds = (text: string) => text.replaceAll("\r\n", "\n");

function editableText(content: ItemContent | null): string | null {
  if (content === null || content.binary || content.tooLarge) return null;
  return content.result;
}

function withoutPath(drafts: DraftsByPath, path: string): DraftsByPath {
  const { [path]: _dropped, ...rest } = drafts;
  return rest;
}

function typed(
  drafts: DraftsByPath,
  edit: { readonly path: string; readonly text: string; readonly saved: string | null },
): DraftsByPath {
  const { path, text, saved } = edit;
  if (saved !== null && toLineFeeds(saved) === text) return withoutPath(drafts, path);
  const base = drafts[path]?.base ?? saved ?? "";
  return { ...drafts, [path]: { text, base, held: false } };
}

/** A draft goes only when the loaded file holds its text. */
function reconciled(drafts: DraftsByPath, content: ItemContent): DraftsByPath {
  const { path } = content;
  const draft = drafts[path];
  if (draft === undefined) return drafts;
  const saved = editableText(content);
  if (saved !== null && toLineFeeds(saved) === draft.text) return withoutPath(drafts, path);
  const held = saved === null;
  return held === draft.held ? drafts : { ...drafts, [path]: { ...draft, held } };
}

interface FixDrafts {
  /** Every file with typed text, named by a finding or not. Show an editor for each. */
  readonly paths: ReadonlyArray<string>;
  /** What `saveFix` sends. */
  readonly files: ReadonlyArray<FixedFile>;
}

export function useFixDrafts(run: Run): FixDrafts {
  const entries = Object.entries(useAtomValue(draftsByRun(run.runId)));
  return {
    paths: entries.map(([path]) => path),
    files: entries
      .filter(([, draft]) => !draft.held)
      .map(([path, { base, text }]) => ({
        path,
        text: base.includes("\r\n") ? text.replaceAll("\n", "\r\n") : text,
      })),
  };
}

/** A warning the user has to act on is not a problem; a failed check without findings is one. */
export function problemCount(failed: ReadonlyArray<Check>): number {
  return failed.reduce((total, check) => {
    if (check.findings.length === 0) return total + 1;
    return total + check.findings.filter((finding) => finding.userOnly !== true).length;
  }, 0);
}

/** The files to fix, from the findings and from typed text, split by whether they can be edited. */
export function useFixPaths(run: Run, failed: ReadonlyArray<Check>) {
  const drafts = useFixDrafts(run);
  const named = failed
    .flatMap((check) => check.findings)
    .flatMap((finding) =>
      finding.userOnly === true || finding.path === undefined ? [] : [finding.path],
    );
  const paths = [...new Set([...named, ...drafts.paths])];
  const isItem = (path: string) => run.items.some((item) => item.path === path);
  return {
    items: paths.filter(isItem),
    others: paths.filter((path) => !isItem(path)),
    files: drafts.files,
  };
}

/** Drops what an accepted save sent. Text typed after the press stays, on top of what was sent. */
function withoutSent(drafts: DraftsByPath, sent: ReadonlyArray<FixedFile>): DraftsByPath {
  return sent.reduce(withoutSentFile, drafts);
}

function withoutSentFile(drafts: DraftsByPath, file: FixedFile): DraftsByPath {
  const draft = drafts[file.path];
  if (draft === undefined) return drafts;
  if (toLineFeeds(file.text) === draft.text) return withoutPath(drafts, file.path);
  return { ...drafts, [file.path]: { ...draft, base: file.text } };
}

interface SaveFixButtonProps {
  readonly run: Run;
  readonly view: MergeView;
  readonly label: string;
  readonly pendingLabel: string;
  readonly variant?: ComponentProps<typeof Button>["variant"];
}

/**
 * Sends the typed files and forgets them once the server has them, also when this button is gone
 * by then: a later failure must not offer the old text over what was written since.
 */
export function SaveFixButton({
  run,
  view,
  label,
  pendingLabel,
  variant = "default",
}: SaveFixButtonProps) {
  const { allowed, busy, send } = useGuardedCommand("saveFix", run);
  const { files } = useFixDrafts(run);
  const update = useAtomSet(draftsByRun(run.runId));

  const save = async () => {
    const sent = [...files];
    const accepted = await send({ runId: run.runId, files: sent });
    if (accepted) update((drafts) => withoutSent(drafts, sent));
  };

  return (
    <Button
      variant={variant}
      disabled={files.length === 0 || busy || !allowed || view.reconnecting}
      onClick={(event) => {
        if (event.detail > 1) return;
        void save();
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" && event.repeat) event.preventDefault();
      }}
    >
      {busy ? pendingLabel : label}
    </Button>
  );
}

function FindingList({ findings }: { readonly findings: ReadonlyArray<Finding> }) {
  const gt = useGT();
  if (findings.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        <T>No check names this file now. Your text is kept.</T>
      </p>
    );
  }
  return (
    <ul className="space-y-1 text-sm">
      {findings.map((finding) => (
        <li
          key={`${finding.line ?? ""}:${finding.message}`}
          className="break-words whitespace-pre-wrap"
        >
          {finding.line === undefined ? null : (
            <span className="font-medium">{gt`Line ${{ line: finding.line }}`} </span>
          )}
          {finding.message}
        </li>
      ))}
    </ul>
  );
}

function notEditableReason(content: ItemContent, gt: Translate): string {
  if (content.binary) return gt`This is a binary file, so it cannot be edited here.`;
  if (content.tooLarge) return gt`This file is too large to edit here.`;
  return gt`There is no file text to edit here.`;
}

/** The server's file moved on while the user typed; both stay readable. */
function ChangedFile({
  saved,
  onTakeSaved,
}: {
  readonly saved: string;
  readonly onTakeSaved: () => void;
}) {
  return (
    <div className="space-y-2 rounded-md border border-warning/50 p-2 text-sm">
      <p>
        <T>
          This file changed after you started typing. Your text is kept, and saving it replaces the
          file.
        </T>
      </p>
      <details className="space-y-2">
        <summary className="cursor-pointer">
          <T>Show the file as it is now</T>
        </summary>
        <pre className="max-h-64 overflow-auto rounded-md border border-border p-2 font-mono text-xs break-all whitespace-pre-wrap">
          {saved}
        </pre>
        <Button variant="outline" size="xs" onClick={onTakeSaved}>
          <T>Use the file as it is now</T>
        </Button>
      </details>
    </div>
  );
}

function ItemFile({ run, path }: { readonly run: Run; readonly path: string }) {
  const gt = useGT();
  const result = useItemContent(run, path);
  const retry = useItemContentRetry(run, path);
  const update = useAtomSet(draftsByRun(run.runId));
  const draft = useAtomValue(draftsByRun(run.runId))[path];
  const { allowed } = useMergeCommand("saveFix");
  const content = result === null ? null : Option.getOrNull(AsyncResult.value(result));
  const failed = result !== null && AsyncResult.isFailure(result) && !result.waiting;
  const saved = editableText(content);
  const value = draft?.text ?? (saved === null ? null : toLineFeeds(saved));

  // The file may have changed while the editor was away, without its item changing.
  const readAgain = useEffectEvent(retry);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes the cached file, which the server's merge folder may have changed
  useEffect(() => readAgain(), []);

  // A cached load still being read again may be older than the typed text, so it decides nothing.
  const settled = result?.waiting === false ? content : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- feeds the server's file to the draft store, which outlives the editor
  useEffect(() => {
    if (settled === null) return;
    update((drafts) => reconciled(drafts, settled));
  }, [settled, update]);

  const changed =
    draft !== undefined && saved !== null && toLineFeeds(saved) !== toLineFeeds(draft.base);

  return (
    <div className="space-y-2">
      {failed ? (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <p role="alert" className="text-destructive-foreground">
            <T>Could not load the file.</T>
          </p>
          <Button variant="outline" size="xs" onClick={retry}>
            <T>Try again</T>
          </Button>
        </div>
      ) : content === null ? (
        <p role="status" className="text-sm text-muted-foreground">
          <T>Loading the file…</T>
        </p>
      ) : saved === null ? (
        <p className="text-sm text-muted-foreground">
          {notEditableReason(content, gt)}{" "}
          {draft === undefined ? (
            <T>Ask AI to fix it.</T>
          ) : (
            <T>Your text is kept here but will not be saved.</T>
          )}
        </p>
      ) : null}
      {value === null ? null : (
        <div className="font-mono">
          <Textarea
            aria-label={gt`Contents of ${{ path }}`}
            value={value}
            disabled={!allowed}
            readOnly={draft?.held === true}
            spellCheck={false}
            onChange={(event) => {
              const text = event.target.value;
              update((drafts) => typed(drafts, { path, text, saved }));
            }}
          />
        </div>
      )}
      {changed ? (
        <ChangedFile
          saved={saved}
          onTakeSaved={() => update((drafts) => withoutPath(drafts, path))}
        />
      ) : null}
    </div>
  );
}

/** One file of the findings: what the checks said and, for a merged item, its text to fix. */
export function FindingEditor({
  run,
  path,
  findings,
}: {
  readonly run: Run;
  readonly path: string;
  readonly findings: ReadonlyArray<Finding>;
}) {
  const isItem = run.items.some((item) => item.path === path);
  return (
    <div className="min-w-0 space-y-2">
      <h4 className="font-mono text-xs font-semibold break-all">{path}</h4>
      <FindingList
        findings={findings.filter((finding) => finding.path === path && finding.userOnly !== true)}
      />
      {isItem ? (
        <ItemFile run={run} path={path} />
      ) : (
        <p className="text-sm text-muted-foreground">
          <T>This file is not one of the merged items, so it cannot be edited here.</T>
        </p>
      )}
    </div>
  );
}

const isTicking = (check: Check) => check.state === "running" && check.startedAt !== undefined;

/** One timer for the whole list, and only while a row is counting. */
function useElapsedClock(checks: ReadonlyArray<Check>): number {
  const [now, setNow] = useState(() => Date.now());
  const ticking = checks.some(isTicking);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- an interval timer, so elapsed time follows the wall clock
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => setNow(Date.now()), SECOND_MS);
    return () => clearInterval(timer);
  }, [ticking]);
  return now;
}

function elapsedMs(check: Check, now: number): number | null {
  if (check.startedAt === undefined) return null;
  const started = Date.parse(check.startedAt);
  if (check.endedAt !== undefined) return Date.parse(check.endedAt) - started;
  return check.state === "running" ? now - started : null;
}

function checkStateWord(state: Check["state"], gt: Translate): string {
  if (state === "queued") return gt({ context: "check state" })`Queued`;
  if (state === "running") return gt({ context: "check state" })`Running`;
  if (state === "passed") return gt({ context: "check state" })`Passed`;
  if (state === "failed") return gt({ context: "check state" })`Failed`;
  return gt({ context: "check state" })`Skipped`;
}

const ROW_STATES = {
  queued: "waiting",
  running: "working",
  passed: "done",
  failed: "failed",
  skipped: "idle",
} as const;

interface FixContext {
  readonly run: Run;
  /** The finding to start with, when there are several. */
  readonly first: Finding | null;
}

function fixContext(run: Run, checks: ReadonlyArray<Check>): FixContext {
  const findings = checks
    .filter((check) => check.state === "failed")
    .flatMap((check) => check.findings.filter((finding) => finding.userOnly !== true));
  const editable = findings.find((finding) => run.items.some((item) => item.path === finding.path));
  return { run, first: findings.length > 1 ? (editable ?? null) : null };
}

function nextMove(
  { check, finding }: { readonly check: Check; readonly finding: Finding },
  { run, first }: FixContext,
  gt: Translate,
): string | null {
  if (finding.userOnly === true) return gt`Only you can do this.`;
  if (check.state !== "failed" || run.ai?.state === "working") return null;
  if (finding === first) return gt`Fix this one first.`;
  const editable = run.items.some((item) => item.path === finding.path);
  return editable ? gt`Fix it below.` : gt`Ask AI to fix it.`;
}

function CheckFinding({
  check,
  finding,
  context,
}: {
  readonly check: Check;
  readonly finding: Finding;
  readonly context: FixContext;
}) {
  const gt = useGT();
  const move = nextMove({ check, finding }, context, gt);
  return (
    <li className="min-w-0 space-y-1">
      <p className="break-words whitespace-pre-wrap">{finding.message}</p>
      {finding.path === undefined ? null : (
        <p className="font-mono text-xs break-all text-muted-foreground">
          {finding.line === undefined ? finding.path : `${finding.path}:${finding.line}`}
        </p>
      )}
      {move === null ? null : <p className="text-muted-foreground">{move}</p>}
      {finding.commands === undefined ? null : <CommandList commands={finding.commands} />}
    </li>
  );
}

function CheckRow({
  check,
  now,
  context,
}: {
  readonly check: Check;
  readonly now: number;
  readonly context: FixContext;
}) {
  const gt = useGT();
  const elapsed = elapsedMs(check, now);
  return (
    <StageRow
      state={ROW_STATES[check.state]}
      label={check.label}
      detail={
        <>
          <span>{checkStateWord(check.state, gt)}</span>
          {elapsed === null ? null : (
            <>
              <span aria-hidden="true"> · </span>
              <span>{mergeDuration(elapsed, gt)}</span>
            </>
          )}
        </>
      }
    >
      {check.url === undefined ? null : (
        <a href={check.url} target="_blank" rel="noreferrer" className="underline">
          <T>Open the log</T>
        </a>
      )}
      {check.findings.length === 0 ? null : (
        <ul className="min-w-0 space-y-2">
          {check.findings.map((finding) => (
            <CheckFinding
              key={`${finding.path ?? ""}:${finding.line ?? ""}:${finding.message}`}
              check={check}
              finding={finding}
              context={context}
            />
          ))}
        </ul>
      )}
    </StageRow>
  );
}

/** Every check with its state, time and findings, so one failure hides none. */
export function CheckRows({
  checks,
  run,
}: {
  readonly checks: ReadonlyArray<Check>;
  readonly run: Run;
}) {
  const now = useElapsedClock(checks);
  const context = fixContext(run, checks);
  return (
    <StageRows>
      {checks.map((check) => (
        <CheckRow key={check.id} check={check} now={now} context={context} />
      ))}
    </StageRows>
  );
}
