import { Link, useLocation } from "@tanstack/react-router";
import type { EnvironmentId } from "@t3tools/contracts";
import type {
  Blocker,
  Check,
  Release,
  Run,
  Trial,
  UnreadableFile,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import { part, plural, T, useGT, useLocale, Var } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";

import {
  buildThreadRouteParams,
  Button,
  cn,
  Tooltip,
  TooltipPopup,
  TooltipTrigger,
} from "~/plusplus/facade";
import { useEffect, useRef, useState, type ComponentType, type ReactNode } from "react";

import { Spinner, useCopyToClipboard } from "~/plusplus/facade.upstreamMerge";
import {
  ActionButton,
  ActionErrors,
  AskAiToFixButton,
  CancelButton,
  CannotRetryNote,
  CloseMergeButton,
  CommitButton,
  ContinueRunButton,
  ContinueToShipButton,
  DiscardButton,
  mergeBlockReason,
  MergeIntoMainButton,
  OpenPullRequestButton,
  PushButton,
  RebuildButton,
  RemoteReadAt,
  RunChecksButton,
  StoppedActions as StopExit,
  TakeBackButton,
} from "./MergeActions";
import type { MergeCommand, MergeHandle } from "./mergeState";
import { closeReview, openReview, useMergeCommand, useMergeRetry } from "./mergeState";
import { problemCount, useFixPaths } from "./FindingEditor";
import { mergeDuration, mergeFixHereLabel, mergeSastDate, toneDotClass } from "./mergeCopy";
import {
  mergeCounts,
  type MergeSource,
  type MergeView,
  type ScreenName,
  type Translate,
} from "./mergeView.logic";
import { useOpenUpstreamMerge } from "./openUpstreamMerge";
import { AnsweredRequests, RequestCard } from "./RequestCard";
import { ImportantActivity, KeptBranches } from "./RunActivity";

function UnreadableList({ entries }: { readonly entries: ReadonlyArray<UnreadableFile> }) {
  if (entries.length === 0) return null;
  return (
    <ul className="space-y-2 rounded-md border border-destructive/40 p-3 text-xs">
      {entries.map((entry) => (
        <li key={`${entry.path}:${entry.error}`} className="space-y-1">
          <p className="font-mono break-all">{entry.path}</p>
          <p className="wrap-anywhere text-destructive-foreground">{entry.error}</p>
        </li>
      ))}
    </ul>
  );
}

function ConnectionNotices({ view }: { readonly view: MergeView }) {
  return (
    <>
      {view.reconnecting ? (
        <p role="status" className="text-xs text-muted-foreground">
          <T>Reconnecting…</T>
        </p>
      ) : null}
      {view.accessUnknown ? (
        <p role="alert" className="rounded-md border border-warning/50 p-3 text-xs">
          <T>Could not check your GitHub access.</T>
        </p>
      ) : null}
    </>
  );
}

function OfferNumbers({ trial }: { readonly trial: Trial }) {
  const gt = useGT();
  const locale = useLocale();
  const number = new Intl.NumberFormat(locale);
  return (
    <dl className="grid grid-cols-3 gap-2 text-xs">
      <div className="rounded-md border border-border p-2">
        <dt className="text-base leading-tight font-semibold whitespace-nowrap">
          {number.format(trial.commits)}
        </dt>
        <dd className="text-muted-foreground">
          {gt`${plural({ count: trial.commits }, { one: part`commit`, other: part`commits` })}`}
        </dd>
      </div>
      <div className="rounded-md border border-border p-2">
        <dt className="text-base leading-tight font-semibold whitespace-nowrap">
          {number.format(trial.filesBoth)}
        </dt>
        <dd className="text-muted-foreground">
          {gt`${plural({ count: trial.filesBoth }, { one: part`file you both changed`, other: part`files you both changed` })}`}
        </dd>
      </div>
      <div className="rounded-md border border-border p-2">
        <dt className="text-base leading-tight font-semibold whitespace-nowrap">
          <T>
            About <Var>{number.format(trial.estimate)}</Var>
          </T>
        </dt>
        <dd className="text-muted-foreground">
          {gt`${plural({ count: trial.estimate }, { one: part`item to decide`, other: part`items to decide` })}`}
        </dd>
      </div>
    </dl>
  );
}

function OfferDetails({
  release,
  blocker,
}: {
  readonly release: Release;
  readonly blocker: Blocker | undefined;
}) {
  const gt = useGT();
  const locale = useLocale();
  const number = new Intl.NumberFormat(locale);
  const trial = release.trial;
  const canMerge =
    blocker?.kind === "history"
      ? gt`No. Git finds no shared history.`
      : blocker?.kind === "folder"
        ? gt`Not yet. An old merge folder is in the way.`
        : blocker !== undefined
          ? blocker.message
          : gt`Yes. Shared history checked, no old merge folder.`;
  return (
    <dl className="space-y-3 border-t border-border pt-3 text-xs">
      {release.publishedAt !== undefined && release.previousTag !== undefined ? (
        <div>
          <dt className="font-medium">
            <T>Released</T>
          </dt>
          <dd className="mt-1 text-muted-foreground">
            {gt`${{ date: mergeSastDate(release.publishedAt, locale) }} (SAST). You are on ${{ previousTag: release.previousTag }}.`}
          </dd>
        </div>
      ) : null}
      {trial !== undefined && release.previousTag !== undefined ? (
        <div>
          <dt className="font-medium">
            <T>Size</T>
          </dt>
          <dd className="mt-1 text-muted-foreground">
            {gt`${plural({ commitCount: trial.commits }, { one: part`${{ commitLabel: number.format(trial.commits) }} commit`, other: part`${{ commitLabel: number.format(trial.commits) }} commits` })}, ${plural({ fileCount: trial.filesChanged }, { one: part`${{ fileLabel: number.format(trial.filesChanged) }} file`, other: part`${{ fileLabel: number.format(trial.filesChanged) }} files` })} changed since ${{ previousTag: release.previousTag }}`}
          </dd>
        </div>
      ) : null}
      {trial !== undefined ? (
        <div>
          <dt className="font-medium">
            <T>Your fork</T>
          </dt>
          <dd className="mt-1 text-muted-foreground">
            {gt`Also changed ${{ count: number.format(trial.filesBoth) }} of those files`}
          </dd>
        </div>
      ) : null}
      <div>
        <dt className="font-medium">
          <T>When you start</T>
        </dt>
        <dd className="mt-1 text-muted-foreground">
          <T>
            A separate folder and branch are made and rules check the files. No thread until you
            hand items to AI.
          </T>
        </dd>
      </div>
      <div>
        <dt className="font-medium">
          <T>Can it merge?</T>
        </dt>
        <dd className="mt-1 text-muted-foreground">{canMerge}</dd>
      </div>
    </dl>
  );
}

function blockerReason(blocker: Blocker, gt: Translate): string {
  if (blocker.kind === "history") {
    return gt`Part of the history you share with upstream is missing here, so git refuses the merge.`;
  }
  if (blocker.kind === "folder") {
    return gt`An older merge left its folder or branch here. It has to go first.`;
  }
  return blocker.message;
}

function fixLabel(blocker: Blocker, gt: Translate): string {
  if (blocker.kind === "history") return gt`Get the missing history`;
  if (blocker.kind === "folder") return gt`Remove the old folder`;
  return gt`Check again`;
}

function fixingLabel(blocker: Blocker, gt: Translate): string {
  if (blocker.kind === "history") return gt`Getting the missing history`;
  if (blocker.kind === "folder") return gt`Removing the old folder`;
  return gt`Checking…`;
}

const sameStrings = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  left.length === right.length && left.every((value, index) => value === right[index]);

function OfferVerdict({ blocker }: { readonly blocker: Blocker | undefined }) {
  const gt = useGT();
  return (
    <section
      className={`rounded-md p-3 ${blocker === undefined ? "bg-info/10" : "bg-destructive/10"}`}
    >
      <p className="text-xs">
        <T>Should I merge this now?</T>
      </p>
      <p className="mt-1 text-sm font-semibold">
        {blocker === undefined ? <T>Yes, nothing is in the way</T> : <T>Not yet</T>}
      </p>
      <p className="mt-1 text-sm">
        {blocker === undefined ? (
          <T>Starting changes nothing on main.</T>
        ) : (
          blockerReason(blocker, gt)
        )}
      </p>
    </section>
  );
}

function FixProgress({ blocker }: { readonly blocker: Blocker }) {
  const progress = blocker.progress;
  if (progress === undefined) return null;
  const done = progress.done ?? 0;
  return (
    <div
      role="progressbar"
      aria-label={progress.label}
      aria-valuemin={0}
      aria-valuemax={progress.total}
      aria-valuenow={progress.total === undefined ? undefined : done}
      className="text-xs text-muted-foreground"
    >
      {progress.label}
      {progress.total !== undefined ? ` ${done}/${progress.total}` : null}
    </div>
  );
}

interface FolderConfirmationValue {
  readonly fileCount: number;
  readonly files: ReadonlyArray<string>;
  readonly commits: ReadonlyArray<string>;
}

function FolderConfirmation({
  confirmation,
  contentsChanged,
}: {
  readonly confirmation: FolderConfirmationValue;
  readonly contentsChanged: boolean;
}) {
  const gt = useGT();
  const { copyToClipboard } = useCopyToClipboard();
  const boxRef = useRef<HTMLDivElement>(null);
  const fileCount = confirmation.fileCount;
  const commits = confirmation.commits;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focus follows the newly mounted destructive confirmation
  useEffect(() => boxRef.current?.focus(), []);
  return (
    <div
      ref={boxRef}
      role="alert"
      tabIndex={-1}
      className="space-y-2 rounded-md border border-warning/50 p-3 text-xs outline-none focus:ring-2 focus:ring-ring focus:ring-inset"
    >
      {commits.length > 0 ? (
        <div className="space-y-2">
          <p className="font-medium">
            {gt`${plural({ commitCount: commits.length }, { one: part`${{ commitCount: commits.length }} commit exists only here and would be lost.`, other: part`${{ commitCount: commits.length }} commits exist only here and would be lost.` })}`}
          </p>
          <ul className="space-y-2">
            {commits.map((sha) => {
              const command = `git branch keep-${sha.slice(0, 7)} ${sha}`;
              return (
                <li key={sha} className="space-y-1 font-mono break-all">
                  <code>{sha}</code>
                  <div className="flex items-start gap-2">
                    <code className="min-w-0 flex-1 break-all">{command}</code>
                    <Button size="xs" variant="outline" onClick={() => copyToClipboard(command)}>
                      <T context="verb, copies text">Copy</T>
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
          <p>
            <T>Run the command to keep a commit, then try again.</T>
          </p>
        </div>
      ) : null}
      {fileCount > 0 ? (
        <>
          <p className="font-medium">
            {gt`${plural({ fileCount }, { one: part`${{ fileCount }} file is still in the old folder.`, other: part`${{ fileCount }} files are still in the old folder.` })}`}
          </p>
          <ul className="max-h-32 space-y-1 overflow-y-auto font-mono break-all text-muted-foreground">
            {confirmation.files.map((path) => (
              <li key={path}>{path}</li>
            ))}
          </ul>
        </>
      ) : null}
      {contentsChanged ? (
        <p>
          <T>This changed. Check the new list before confirming again.</T>
        </p>
      ) : null}
      <p>
        {fileCount > 0 && commits.length > 0 ? (
          <T>Confirm again to remove the folder with these files and commits.</T>
        ) : commits.length > 0 ? (
          <T>Confirm again to remove the folder with these commits.</T>
        ) : (
          <T>Confirm again to remove the folder with these files.</T>
        )}
      </p>
    </div>
  );
}

export interface OfferCommands {
  readonly start: MergeCommand<"start">;
  readonly setOffer: MergeCommand<"setOffer">;
  readonly fix: MergeCommand<"fixBlocker">;
  readonly cancelFix: MergeCommand<"cancelFix">;
  readonly checkRelease: MergeCommand<"checkRelease">;
}

export function ReleaseOffer({
  merge,
  onClose,
  commands,
}: {
  readonly merge: MergeHandle;
  readonly onClose: () => void;
  readonly commands: OfferCommands;
}) {
  const gt = useGT();
  const openPage = useOpenUpstreamMerge();
  const { start, setOffer, fix, cancelFix, checkRelease } = commands;
  const [more, setMore] = useState(false);
  const [startRequested, setStartRequested] = useState(false);
  const startRequestedRef = useRef(false);
  const [offerAction, setOfferAction] = useState<"later" | "skip" | null>(null);
  const [fixTarget, setFixTarget] = useState<{
    readonly projectId: string;
    readonly tag: string;
    readonly kind: Blocker["kind"];
  } | null>(null);
  const [checkTarget, setCheckTarget] = useState<{
    readonly projectId: string;
    readonly tag: string;
  } | null>(null);
  const [confirmedFiles, setConfirmedFiles] = useState<{
    readonly projectId: string;
    readonly tag: string;
    readonly count: number;
    readonly files: ReadonlyArray<string>;
    readonly commits: ReadonlyArray<string>;
  } | null>(null);

  if (merge.source.state !== "ready" || merge.projectRef === null) return null;
  const { release } = merge.source.snapshot;
  const { view } = merge;
  const { projectId } = merge.projectRef;
  const tag = release.tag;
  const blocker = release.blocker;
  const trial = release.trial;
  const fixing = blocker !== undefined && (blocker.fix === "running" || fix.pending);
  const filesRefused =
    fix.error?.code === "has_files" &&
    fixTarget?.projectId === projectId &&
    fixTarget.tag === tag &&
    fixTarget.kind === "folder" &&
    fix.error.input.kind === "folder" &&
    fix.error.input.projectId === projectId;
  const folderConfirmation: FolderConfirmationValue | null =
    filesRefused &&
    !fixing &&
    blocker?.kind === "folder" &&
    blocker.fileCount !== undefined &&
    blocker.files !== undefined
      ? {
          fileCount: blocker.fileCount,
          files: blocker.files,
          commits: blocker.commits ?? [],
        }
      : null;
  const folderContentsChanged =
    folderConfirmation !== null &&
    confirmedFiles?.projectId === projectId &&
    confirmedFiles.tag === tag &&
    (confirmedFiles.count !== folderConfirmation.fileCount ||
      !sameStrings(confirmedFiles.files, folderConfirmation.files) ||
      !sameStrings(confirmedFiles.commits, folderConfirmation.commits));
  const fixError =
    fix.error !== null &&
    fixTarget?.projectId === projectId &&
    fixTarget.tag === tag &&
    fixTarget.kind === blocker?.kind &&
    fix.error.input.kind === blocker?.kind
      ? fix.error
      : null;
  const showVerdict = release.state === "ready" || release.state === "blocked";
  const checkError =
    checkRelease.error !== null && checkTarget?.projectId === projectId && checkTarget.tag === tag
      ? checkRelease.error
      : null;

  const changeOffer = async (to: "later" | "skip") => {
    if (tag === undefined) return;
    setOfferAction(to);
    const succeeded = await setOffer.run({ projectId, tag, to });
    setOfferAction(null);
    if (succeeded) onClose();
  };

  const startMerge = async () => {
    if (tag === undefined || startRequestedRef.current) return;
    startRequestedRef.current = true;
    setStartRequested(true);
    const succeeded = await start.run({ projectId, tag });
    startRequestedRef.current = false;
    setStartRequested(false);
    if (!succeeded) return;
    onClose();
    openPage();
  };

  const runReleaseCheck = async () => {
    if (tag === undefined) return;
    setCheckTarget({ projectId, tag });
    await checkRelease.run({ projectId });
  };

  const runFix = async () => {
    if (blocker === undefined || tag === undefined) return;
    if (blocker.kind === "tools" || blocker.kind === "app-outdated") {
      await runReleaseCheck();
      return;
    }
    setFixTarget({ projectId, tag, kind: blocker.kind });
    if (folderConfirmation !== null) {
      setConfirmedFiles({
        projectId,
        tag,
        count: folderConfirmation.fileCount,
        files: folderConfirmation.files,
        commits: folderConfirmation.commits,
      });
    }
    await fix.run({
      projectId,
      kind: blocker.kind,
      ...(folderConfirmation === null
        ? {}
        : {
            confirmFiles: folderConfirmation.fileCount,
            confirmed: {
              files: folderConfirmation.files,
              commits: folderConfirmation.commits,
            },
          }),
    });
  };

  if (tag === undefined) return null;

  const usesReleaseCheck = blocker?.kind === "tools" || blocker?.kind === "app-outdated";
  const fixAllowed = usesReleaseCheck ? checkRelease.allowed : fix.allowed;
  const actionPending = fixing || (usesReleaseCheck && checkRelease.pending);
  const fixActions =
    blocker === undefined || release.state !== "blocked" ? null : (
      <div className="flex flex-wrap items-center gap-1">
        <Button
          size="xs"
          variant={
            folderConfirmation !== null && folderConfirmation.commits.length > 0
              ? "destructive"
              : "default"
          }
          disabled={!fixAllowed}
          aria-disabled={!fixAllowed || actionPending}
          onClick={() => {
            if (!actionPending) void runFix();
          }}
        >
          {actionPending ? <Spinner size="sm" aria-hidden="true" /> : null}
          {actionPending ? fixingLabel(blocker, gt) : fixLabel(blocker, gt)}
        </Button>
        {fixing ? (
          <Button
            size="xs"
            variant="outline"
            disabled={!cancelFix.allowed || cancelFix.pending}
            onClick={() => void cancelFix.run({ projectId })}
          >
            {cancelFix.pending ? gt`Cancelling…` : gt`Cancel`}
          </Button>
        ) : null}
      </div>
    );

  return (
    <div className="space-y-3">
      <div className="space-y-2">
        {showVerdict ? (
          <OfferVerdict blocker={release.state === "blocked" ? blocker : undefined} />
        ) : (
          <div className="flex items-center gap-2">
            {view.screen === "release-checking" ? <Spinner size="sm" /> : null}
            <h2 className="text-sm font-semibold">{view.headline}</h2>
          </div>
        )}
        {view.screen === "release-check-failed" ? (
          <div className="space-y-2">
            {release.error !== undefined ? (
              <p className="text-xs text-destructive-foreground">{release.error}</p>
            ) : null}
            <Button
              variant="outline"
              size="xs"
              disabled={!checkRelease.allowed || checkRelease.pending}
              onClick={() => void runReleaseCheck()}
            >
              {checkRelease.pending ? gt`Checking…` : gt`Try again`}
            </Button>
          </div>
        ) : null}
      </div>

      {folderConfirmation !== null ? (
        <FolderConfirmation
          confirmation={folderConfirmation}
          contentsChanged={folderContentsChanged}
        />
      ) : null}
      {fixActions}
      {blocker?.error !== undefined ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          {blocker.error}
        </p>
      ) : null}
      {fixError !== null && fixError.code !== "has_files" ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          {fixError.message}
        </p>
      ) : null}
      {!folderConfirmation && blocker !== undefined && fixing ? (
        <FixProgress blocker={blocker} />
      ) : null}

      {trial !== undefined && showVerdict ? (
        <>
          <OfferNumbers trial={trial} />
          <p className="text-xs text-muted-foreground">
            {release.state === "blocked"
              ? gt`Estimate from a trial merge: git tried the merge in about ${{ duration: mergeDuration(trial.durationMs, gt) }} and wrote nothing. The exact list comes after the rules run. You can hand any of them to AI. Starting changes nothing on main.`
              : gt`Estimate from a trial merge: git tried the merge in about ${{ duration: mergeDuration(trial.durationMs, gt) }} and wrote nothing. The exact list comes after the rules run. You can hand any of them to AI.`}
          </p>
        </>
      ) : null}

      {release.notesUrl !== undefined ? (
        <a
          href={release.notesUrl}
          target="_blank"
          rel="noreferrer"
          className="inline-block text-xs text-info-foreground underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {gt`See what is in ${{ tag }}`}
        </a>
      ) : null}

      {fixing && cancelFix.error !== null ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          {cancelFix.error.message}
        </p>
      ) : null}
      {start.error !== null &&
      start.error.input.projectId === projectId &&
      start.error.input.tag === tag ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          {start.error.message}
        </p>
      ) : null}
      {setOffer.error !== null &&
      setOffer.error.input.projectId === projectId &&
      setOffer.error.input.tag === tag ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          {setOffer.error.message}
        </p>
      ) : null}
      {checkError !== null ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          {checkError.message}
        </p>
      ) : null}

      <div className="flex flex-wrap gap-1">
        {view.offer?.startable === true ? (
          <Button
            size="xs"
            disabled={!start.allowed || start.pending || startRequested}
            onClick={() => void startMerge()}
          >
            {start.pending || startRequested ? <Spinner size="sm" aria-hidden="true" /> : null}
            {start.pending || startRequested ? gt`Starting…` : gt`Start merge`}
          </Button>
        ) : null}
        {release.attention === "new" &&
        (release.state === "ready" || release.state === "blocked") ? (
          <Button
            size="xs"
            variant="outline"
            disabled={!setOffer.allowed || setOffer.pending}
            onClick={() => void changeOffer("later")}
          >
            {offerAction === "later" ? gt`Keeping it here…` : gt`Not now`}
          </Button>
        ) : null}
        {release.state === "ready" || release.state === "blocked" ? (
          <Button
            size="xs"
            variant="ghost"
            disabled={!setOffer.allowed || setOffer.pending}
            onClick={() => void changeOffer("skip")}
          >
            {offerAction === "skip" ? gt`Skipping…` : gt`Skip this release`}
          </Button>
        ) : null}
      </div>

      {release.attention === "new" && (release.state === "ready" || release.state === "blocked") ? (
        <p className="text-xs text-muted-foreground">
          <T>Not now keeps it here. Skip stays quiet until a newer release.</T>
        </p>
      ) : release.state === "ready" || release.state === "blocked" ? (
        <p className="text-xs text-muted-foreground">
          <T>Skip stays quiet until a newer release.</T>
        </p>
      ) : null}

      {release.state === "ready" || release.state === "blocked" ? (
        <div>
          <Button
            size="xs"
            variant="ghost"
            aria-expanded={more}
            onClick={() => setMore((current) => !current)}
          >
            {more ? <ChevronUpIcon aria-hidden="true" /> : <ChevronDownIcon aria-hidden="true" />}
            {more ? gt`Less` : gt`More`}
          </Button>
          {more ? <OfferDetails release={release} blocker={blocker} /> : null}
        </div>
      ) : null}
    </div>
  );
}

function ReleaseOfferState(props: { readonly merge: MergeHandle; readonly onClose: () => void }) {
  const commands: OfferCommands = {
    start: useMergeCommand("start"),
    setOffer: useMergeCommand("setOffer"),
    fix: useMergeCommand("fixBlocker"),
    cancelFix: useMergeCommand("cancelFix"),
    checkRelease: useMergeCommand("checkRelease"),
  };
  return <ReleaseOffer {...props} commands={commands} />;
}

interface ActionsProps {
  readonly run: Run;
  readonly view: MergeView;
  /** Closes the panel on the way to the merge page. */
  readonly openPage: () => void;
}

function ButtonRow({ children }: { readonly children: ReactNode }) {
  return <div className="flex flex-wrap items-center gap-2">{children}</div>;
}

function Note({ children }: { readonly children: ReactNode }) {
  return <p className="text-xs text-muted-foreground">{children}</p>;
}

function CommitSha({ sha }: { readonly sha: string }) {
  return (
    <p className="text-xs text-muted-foreground">
      <T>Merge commit</T>{" "}
      <Tooltip>
        <TooltipTrigger render={<code />}>{sha.slice(0, 10)}</TooltipTrigger>
        <TooltipPopup>{sha}</TooltipPopup>
      </Tooltip>
    </p>
  );
}

// The panel holds no drafts, so the page's review sends the handoff: it knows what is unsaved.
function OpensPageNote() {
  return (
    <Note>
      <T>Opens the merge page, where you confirm it.</T>
    </Note>
  );
}

function HandOverActions({ run, view, openPage }: ActionsProps) {
  const gt = useGT();
  const number = new Intl.NumberFormat(useLocale());
  const { left, forAi } = mergeCounts(run);
  const leftLabel = number.format(left);
  const label =
    view.screen === "decide" && forAi === 0
      ? gt`${plural(
          { leftCount: left },
          {
            one: part`Hand ${{ leftLabel }} undecided item to AI`,
            other: part`Hand ${{ leftLabel }} undecided items to AI`,
          },
        )}`
      : gt`${plural(
          { leftCount: left },
          {
            one: part`Hand ${{ leftLabel }} item to AI`,
            other: part`Hand ${{ leftLabel }} items to AI`,
          },
        )}`;
  const review = () => {
    openReview("handoff", run.runId);
    openPage();
  };
  return (
    <>
      <ButtonRow>
        <Button size="sm" onClick={review}>
          {label}
        </Button>
      </ButtonRow>
      {view.screen === "handoff" ? <OpensPageNote /> : null}
    </>
  );
}

// Continuing locks every choice, and only the page knows whether one is still unsaved.
function SelfDecideActions({ openPage }: ActionsProps) {
  return (
    <>
      <ButtonRow>
        <Button size="sm" onClick={openPage}>
          <T>Continue to checks</T>
        </Button>
      </ButtonRow>
      <OpensPageNote />
    </>
  );
}

function YoursCard({ view, openPage }: ActionsProps) {
  return (
    <section className="space-y-2 rounded-md border border-warning/50 p-3">
      <h3 className="text-sm font-medium">
        <T>Yours to decide</T>
      </h3>
      <p className="text-sm wrap-anywhere">{view.need}</p>
      <Button size="sm" onClick={openPage}>
        <T>Decide it on the page</T>
      </Button>
    </section>
  );
}

function AiActions(props: ActionsProps) {
  const { run, view } = props;
  return (
    <>
      <RequestCard run={run} view={view} compact />
      {view.screen === "yours-to-decide" ? <YoursCard {...props} /> : null}
      <AnsweredRequests run={run} />
    </>
  );
}

/** The refused steps say why in the headline; the others list it here. */
function StopLines({ run, view }: ActionsProps) {
  if (view.screen !== "stopped" && view.screen !== "ai-stopped") return null;
  const lines = run.stop?.lines ?? [];
  if (lines.length === 0) return null;
  return (
    <p className="rounded-md border border-destructive/40 p-3 font-mono text-xs wrap-anywhere whitespace-pre-wrap">
      {lines.join("\n")}
    </p>
  );
}

function AiStopButtons({ run, view }: ActionsProps) {
  const gt = useGT();
  const action = run.stop?.action;
  return (
    <>
      {action === "none" ? <CannotRetryNote view={view} /> : null}
      <ButtonRow>
        {action === "retry" ? (
          <ContinueRunButton
            run={run}
            view={view}
            size="sm"
            label={gt`Let AI continue`}
            pendingLabel={gt`Continuing…`}
          />
        ) : null}
        {action === "rebuild" ? <RebuildButton run={run} view={view} size="sm" /> : null}
        {action === "none" ? (
          <RebuildButton run={run} view={view} size="sm" variant="outline" />
        ) : null}
        <TakeBackButton run={run} view={view} size="sm" variant="outline" />
      </ButtonRow>
    </>
  );
}

function StoppedActions(props: ActionsProps) {
  const { run, view } = props;
  const ai = view.screen === "ai-stopped";
  return (
    <>
      <StopLines {...props} />
      {ai ? <AiStopButtons {...props} /> : <StopExit run={run} view={view} size="sm" />}
      <ActionErrors names={["continueRun", "takeBack", "rebuild"]} run={run} />
    </>
  );
}

function ReadyChecksActions({ run, view }: ActionsProps) {
  return (
    <>
      <ButtonRow>
        <RunChecksButton run={run} view={view} size="sm" />
      </ButtonRow>
      <ActionErrors names={["runChecks"]} run={run} />
    </>
  );
}

function RunningChecksActions({ run, view }: ActionsProps) {
  return (
    <>
      <ButtonRow>
        <CancelButton run={run} view={view} size="sm" />
      </ButtonRow>
      <ActionErrors names={["cancel"]} run={run} />
    </>
  );
}

function FailedChecksActions({ run, view, openPage }: ActionsProps) {
  const gt = useGT();
  const failed = run.checks.results.filter((check) => check.state === "failed");
  const onlyYours = failed
    .flatMap((check) => check.findings)
    .filter((finding) => finding.userOnly === true).length;
  const count = problemCount(failed);
  const editable = useFixPaths(run, failed).items.length;
  // With nothing but the user's own steps left, neither an editor nor AI can help.
  const fixable = count > 0 || onlyYours === 0;
  const self = view.screen === "self-checks";
  const here =
    editable === 0 ? null : (
      <Button key="here" size="sm" variant={self ? "default" : "outline"} onClick={openPage}>
        {mergeFixHereLabel(editable, gt)}
      </Button>
    );
  const askAi = (
    <AskAiToFixButton
      key="ai"
      run={run}
      view={view}
      size="sm"
      variant={self && editable > 0 ? "outline" : "default"}
      count={count}
    />
  );
  return (
    <>
      <ButtonRow>
        {fixable ? (self ? [here, askAi] : [askAi, here]) : null}
        {/* With no file to edit here, the other way is the merge folder and a new run. */}
        {onlyYours > 0 || editable === 0 ? (
          <RunChecksButton
            run={run}
            view={view}
            size="sm"
            variant={fixable ? "outline" : "default"}
            label={gt`Run the checks again`}
          />
        ) : null}
      </ButtonRow>
      {fixable && run.ai === undefined ? (
        <Note>
          <T>This creates a merge thread.</T>
        </Note>
      ) : null}
      <ActionErrors names={["askAiToFix", "runChecks"]} run={run} />
    </>
  );
}

function ChecksPassActions({ run, view }: ActionsProps) {
  const gt = useGT();
  // The same screen while the commit is being made, which has nothing left to press.
  if (view.tone === "working") return null;
  const hasUserOnly = run.checks.results.some((check) =>
    check.findings.some((finding) => finding.userOnly === true),
  );
  return (
    <>
      <ButtonRow>
        <CommitButton run={run} view={view} size="sm" />
        {hasUserOnly ? (
          <RunChecksButton
            run={run}
            view={view}
            size="sm"
            variant="outline"
            label={gt`Run the checks again`}
          />
        ) : null}
      </ButtonRow>
      <ActionErrors names={["commit", "runChecks"]} run={run} />
    </>
  );
}

function CompleteActions({ run, view }: ActionsProps) {
  return (
    <>
      <ButtonRow>
        <ContinueToShipButton run={run} view={view} size="sm" />
      </ButtonRow>
      <ActionErrors names={["continueToShip"]} run={run} />
    </>
  );
}

function PushActions({ run, view }: ActionsProps) {
  return (
    <>
      {run.commit === undefined ? null : <CommitSha sha={run.commit.sha} />}
      <ButtonRow>
        <PushButton run={run} view={view} size="sm" />
      </ButtonRow>
      <RemoteReadAt run={run} command="push" className="text-xs" />
      <ActionErrors names={["push"]} run={run} />
    </>
  );
}

function OpenPullRequestActions({ run, view }: ActionsProps) {
  return (
    <>
      <ButtonRow>
        <OpenPullRequestButton run={run} view={view} size="sm" />
      </ButtonRow>
      <RemoteReadAt run={run} command="openPullRequest" className="text-xs" />
      {view.screen === "ship-pr" ? (
        <Note>
          <T>To stop now, delete the branch on GitHub.</T>
        </Note>
      ) : null}
      <ActionErrors names={["openPullRequest"]} run={run} />
    </>
  );
}

function MergeIntoMainActions({ run, view }: ActionsProps) {
  const gt = useGT();
  // Merged already: the headline says origin/main is being read, and nothing is left to press.
  if (run.ship?.mergedAt !== undefined) return null;
  const reason = mergeBlockReason(run, gt);
  const sha = run.ship?.pushedSha;
  return (
    <>
      {sha === undefined ? null : <CommitSha sha={sha} />}
      <ButtonRow>
        <MergeIntoMainButton run={run} view={view} size="sm" />
      </ButtonRow>
      {reason === null ? null : <Note>{reason}</Note>}
      <RemoteReadAt run={run} command="mergeIntoMain" className="text-xs" />
      {view.screen === "ship-ci" ? (
        <Note>
          <T>To stop now, close the pull request on GitHub.</T>
        </Note>
      ) : null}
      <ActionErrors names={["mergeIntoMain"]} run={run} />
    </>
  );
}

function FailedCiCheck({ check }: { readonly check: Check }) {
  if (check.url === undefined) return <li className="wrap-anywhere">{check.label}</li>;
  return (
    <li className="wrap-anywhere">
      <a
        href={check.url}
        target="_blank"
        rel="noreferrer"
        className="text-info-foreground underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        {check.label}
      </a>
    </li>
  );
}

/** Checks that only carry commands for the user leave nothing to edit or to hand to AI. */
const onlyForUser = (check: Check) =>
  check.findings.length > 0 && check.findings.every((finding) => finding.userOnly === true);

function CiFixActions({ run, view, openPage }: ActionsProps) {
  const gt = useGT();
  const failed = run.ship?.requiredChecks.filter((check) => check.state === "failed") ?? [];
  const editable = useFixPaths(run, failed).items.length;
  return (
    <>
      <ButtonRow>
        {editable === 0 ? null : (
          <Button size="sm" onClick={openPage}>
            <T>Fix it here</T>
          </Button>
        )}
        <ActionButton
          name="askAiToFix"
          input={{ runId: run.runId }}
          run={run}
          view={view}
          size="sm"
          variant={editable === 0 ? "default" : "outline"}
          label={gt`Ask AI to fix them`}
          pendingLabel={gt`Asking AI…`}
        />
      </ButtonRow>
      <ActionErrors names={["askAiToFix"]} run={run} />
    </>
  );
}

function CiFailedActions(props: ActionsProps) {
  const { run } = props;
  const failed = run.ship?.requiredChecks.filter((check) => check.state === "failed") ?? [];
  // A stopped run takes no fix; it is retried or rebuilt.
  const stopped = run.status === "stopped";
  const nothingToFix = failed.length > 0 && failed.every(onlyForUser);
  return (
    <>
      <ul className="space-y-1 text-sm">
        {failed.map((check) => (
          <FailedCiCheck key={check.id} check={check} />
        ))}
      </ul>
      {stopped ? <StoppedActions {...props} /> : null}
      {stopped || nothingToFix ? null : <CiFixActions {...props} />}
    </>
  );
}

function MainMovedActions({ run, view }: ActionsProps) {
  return (
    <>
      <ButtonRow>
        <RebuildButton run={run} view={view} size="sm" />
      </ButtonRow>
      <ActionErrors names={["rebuild"]} run={run} />
    </>
  );
}

function CloseActions({ run, view }: ActionsProps) {
  return (
    <>
      <KeptBranches run={run} className="text-xs leading-5" />
      <ButtonRow>
        <CloseMergeButton run={run} view={view} size="sm" />
      </ButtonRow>
      {view.screen === "discard-gone" ? null : (
        <Note>
          <T>Puts the button back to rest and archives the merge thread, if there is one.</T>
        </Note>
      )}
      <ActionErrors names={["close"]} run={run} />
    </>
  );
}

function DiscardActions({ run, view }: ActionsProps) {
  const gt = useGT();
  const aiWorked = mergeCounts(run).ai > 0 || (run.checks.fixed?.ai ?? 0) > 0;
  return (
    <>
      <div className="space-y-1 rounded-md border border-destructive/50 bg-destructive/5 p-3 text-sm wrap-anywhere">
        <p>
          {aiWorked
            ? gt`You lose your choices, AI's work and the merge folder. main is not touched.`
            : gt`You lose your choices and the merge folder. main is not touched.`}
        </p>
        {run.commit === undefined ? null : (
          <p>{gt`The local merge commit ${{ sha: run.commit.sha.slice(0, 10) }} is lost too.`}</p>
        )}
      </div>
      <ButtonRow>
        <DiscardButton run={run} view={view} size="sm" />
        <Button size="sm" variant="outline" onClick={closeReview}>
          <T>Keep this merge</T>
        </Button>
      </ButtonRow>
      <ActionErrors names={["discard"]} run={run} />
    </>
  );
}

function RemovingActions() {
  return (
    <Note>
      <T>Start stays unavailable until the folder is gone.</T>
    </Note>
  );
}

function RemovalFailedActions({ run, view }: ActionsProps) {
  const gt = useGT();
  const lockedPath = run.removal?.lockedPath;
  return (
    <>
      {lockedPath === undefined ? null : (
        <code className="block text-xs break-all">{lockedPath}</code>
      )}
      <ButtonRow>
        <ContinueRunButton
          run={run}
          view={view}
          size="sm"
          label={gt`Try again`}
          pendingLabel={gt`Trying again…`}
        />
      </ButtonRow>
      <ActionErrors names={["continueRun"]} run={run} />
    </>
  );
}

/** While a removal is under way, continuing carries on with it. */
function resumeLabel(run: Run, gt: ReturnType<typeof useGT>): string {
  if (run.removal === undefined) return gt`Continue this merge`;
  return run.removal.reason === "close" ? gt`Continue closing` : gt`Continue removing`;
}

function ResumeActions({ run, view, openPage }: ActionsProps) {
  const gt = useGT();
  const discard = () => {
    openReview("discard", run.runId);
    openPage();
  };
  return (
    <>
      <ButtonRow>
        <ContinueRunButton
          run={run}
          view={view}
          size="sm"
          label={resumeLabel(run, gt)}
          pendingLabel={gt`Continuing…`}
        />
        {view.canDiscard && run.removal === undefined ? (
          <Button size="sm" variant="ghost" onClick={discard}>
            <T>Discard merge</T>
          </Button>
        ) : null}
      </ButtonRow>
      <ActionErrors names={["continueRun"]} run={run} />
    </>
  );
}

const SCREEN_ACTIONS: Readonly<Partial<Record<ScreenName, ComponentType<ActionsProps>>>> = {
  decide: HandOverActions,
  handoff: HandOverActions,
  "self-decide": SelfDecideActions,
  "ai-question": AiActions,
  "ai-working": AiActions,
  "ai-reopen": AiActions,
  "yours-to-decide": AiActions,
  "ai-stopped": StoppedActions,
  stopped: StoppedActions,
  "push-refused": StoppedActions,
  "pr-refused": StoppedActions,
  "merge-refused": StoppedActions,
  checks: ReadyChecksActions,
  "checks-running": RunningChecksActions,
  "checks-failed": FailedChecksActions,
  "self-checks": FailedChecksActions,
  "checks-pass": ChecksPassActions,
  complete: CompleteActions,
  "self-complete": CompleteActions,
  "ship-push": PushActions,
  "self-ship": PushActions,
  "ship-pr": OpenPullRequestActions,
  "pr-closed": OpenPullRequestActions,
  "ship-ci": MergeIntoMainActions,
  "ship-merge": MergeIntoMainActions,
  "ci-failed": CiFailedActions,
  "main-moved": MainMovedActions,
  merged: CloseActions,
  "self-merged": CloseActions,
  outside: CloseActions,
  "discard-gone": CloseActions,
  discard: DiscardActions,
  "discard-removing": RemovingActions,
  "removal-failed": RemovalFailedActions,
  resume: ResumeActions,
};

/** These screens show the need inside their own card. */
const NEED_IN_ACTIONS: ReadonlySet<ScreenName> = new Set([
  "ai-question",
  "ai-reopen",
  "yours-to-decide",
]);

/** The steps only the user can take, which the push must not hide. */
function UserOnlySteps({ run, view }: { readonly run: Run; readonly view: MergeView }) {
  const { copyToClipboard } = useCopyToClipboard();
  const over = run.status === "done" || run.status === "removing" || run.status === "discarded";
  if (over || view.screen === "discard") return null;
  const found = [...run.checks.results, ...(run.ship?.requiredChecks ?? [])]
    .flatMap((check) => check.findings)
    .filter((finding) => finding.userOnly === true);
  // After the push both lists can carry the same step.
  const steps = [...new Map(found.map((step) => [JSON.stringify(step), step])).entries()];
  if (steps.length === 0) return null;
  return (
    <ul className="space-y-2">
      {steps.map(([key, step]) => (
        <li key={key} className="space-y-2 rounded-md border border-warning/50 p-3 text-xs">
          <p className="wrap-anywhere whitespace-pre-wrap">{step.message}</p>
          {step.commands?.map((command) => (
            <div key={command} className="flex items-start gap-2">
              <code className="min-w-0 flex-1 break-all whitespace-pre-wrap">{command}</code>
              <Button size="xs" variant="outline" onClick={() => copyToClipboard(command)}>
                <T context="verb, copies text">Copy</T>
              </Button>
            </div>
          ))}
        </li>
      ))}
    </ul>
  );
}

function ThreadLinkButton({
  run,
  environmentId,
}: {
  readonly run: Run;
  readonly environmentId: EnvironmentId;
}) {
  if (run.ai === undefined) return null;
  return (
    <Button
      size="sm"
      variant="outline"
      render={
        <Link
          to="/$environmentId/$threadId"
          params={buildThreadRouteParams({ environmentId, threadId: run.ai.threadId })}
        />
      }
    >
      <T>Open AI thread</T>
    </Button>
  );
}

function RunFooter({
  merge,
  run,
  view,
  openPage,
}: {
  readonly merge: MergeHandle;
  readonly run: Run;
  readonly view: MergeView;
  readonly openPage: () => void;
}) {
  const onMergePage =
    useLocation({ select: (location) => location.pathname }) === "/upstream-merge";
  const environmentId = merge.projectRef?.environmentId;
  // Asking and resuming offer their own discard.
  const canDiscard = view.canDiscard && view.screen !== "discard" && view.screen !== "resume";
  if (onMergePage && run.ai === undefined && !canDiscard) return null;
  const discard = () => {
    openReview("discard", run.runId);
    openPage();
  };
  return (
    <footer className="flex flex-wrap items-center gap-2 border-t border-border p-3">
      {onMergePage ? null : (
        <Button size="sm" variant="outline" onClick={openPage}>
          <T>Open merge page</T>
        </Button>
      )}
      {environmentId === undefined ? null : (
        <ThreadLinkButton run={run} environmentId={environmentId} />
      )}
      {canDiscard ? (
        <div className="ml-auto">
          <Button size="sm" variant="ghost" onClick={discard}>
            <T>Discard…</T>
          </Button>
        </div>
      ) : null}
    </footer>
  );
}

function RunPanel({
  merge,
  onClose,
}: {
  readonly merge: MergeHandle;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const openMergeRoute = useOpenUpstreamMerge();
  if (merge.source.state !== "ready") return null;
  const run = merge.source.snapshot.run;
  if (run === null) return null;
  const view = merge.runView ?? merge.view;
  const openPage = () => {
    onClose();
    openMergeRoute();
  };
  const Actions = SCREEN_ACTIONS[view.screen];
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div data-slot="merge-panel-body" className="min-h-0 flex-1 overflow-y-auto">
        <div className="space-y-3 px-3 py-3">
          <ConnectionNotices view={view} />
          <div className="space-y-1">
            <h2 className="text-sm font-semibold wrap-anywhere whitespace-pre-wrap">
              {view.headline}
            </h2>
            {view.currentStep !== null && view.screen !== "discard-gone" ? (
              <p className="text-xs text-muted-foreground">
                {gt`Step ${{ number: view.currentStep.number }} of 7: ${{ name: view.currentStep.name }}`}
              </p>
            ) : null}
            {view.countsLine !== null ? <p className="text-xs">{view.countsLine}</p> : null}
          </div>
          {view.need !== null && !NEED_IN_ACTIONS.has(view.screen) ? (
            <section
              className={cn(
                "rounded-md border p-3 text-sm wrap-anywhere",
                view.tone === "waiting" ? "border-warning/50 bg-warning/5" : "border-border",
              )}
            >
              {view.need}
            </section>
          ) : null}
          <UserOnlySteps run={run} view={view} />
          <ImportantActivity run={run} className="max-h-[33dvh] text-xs leading-5" />
          {Actions === undefined ? null : (
            <div data-slot="merge-panel-actions" className="space-y-2">
              <Actions run={run} view={view} openPage={openPage} />
            </div>
          )}
          {view.newerTag !== null ? (
            <p className="rounded-md border border-info/40 bg-info/5 p-3 text-xs">
              {gt`${{ tag: view.newerTag }} is also out. You can merge it after this one.`}
            </p>
          ) : null}
          <UnreadableList entries={view.unreadable} />
        </div>
      </div>
      <RunFooter merge={merge} run={run} view={view} openPage={openPage} />
    </div>
  );
}

function LoadFailure({ source, view }: { readonly source: MergeSource; readonly view: MergeView }) {
  const retry = useMergeRetry();
  return (
    <div className="space-y-3">
      {view.unreadable.some((entry) => entry.error === view.headline) ? null : (
        <h2 className="text-sm font-semibold">{view.headline}</h2>
      )}
      {source.state === "failed" && view.headline !== source.error ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          {source.error}
        </p>
      ) : null}
      <UnreadableList entries={view.unreadable} />
      <Button size="sm" variant="outline" onClick={retry}>
        <T>Try again</T>
      </Button>
    </div>
  );
}

export function MergePanel({
  merge,
  onClose,
}: {
  readonly merge: MergeHandle;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const offered = merge.view.offer !== null;
  const run =
    merge.source.state === "ready" && merge.source.snapshot.run?.status !== "closed"
      ? merge.source.snapshot.run
      : null;
  const view = offered || run === null ? merge.view : (merge.runView ?? merge.view);
  const title = merge.view.offer?.tag ?? run?.tag;
  const loading = merge.source.state === "loading" || view.screen === "loading";
  const failed = merge.source.state === "failed" || view.screen === "load-failed";

  return (
    <div className="flex max-h-(--available-height) min-h-0 w-full flex-1 flex-col overflow-hidden bg-popover max-[700px]:h-dvh">
      <header className="flex items-center gap-2 border-b border-border px-3 py-2">
        <span
          aria-hidden="true"
          className={cn("size-2 shrink-0 rounded-full", toneDotClass[view.tone])}
        />
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-sm leading-5 font-semibold">
            {title === undefined ? gt`Upstream` : gt`Merge ${{ tag: title }}`}
          </h1>
        </div>
        <Button size="xs" variant="ghost" onClick={onClose}>
          <T>Hide</T>
        </Button>
      </header>
      {!offered && run !== null ? (
        <RunPanel merge={merge} onClose={onClose} />
      ) : (
        <div data-slot="merge-panel-body" className="min-h-0 flex-1 overflow-y-auto">
          <div className="space-y-3 px-3 py-3">
            <ConnectionNotices view={view} />
            {loading ? (
              <p role="status" className="flex items-center gap-2 text-sm">
                <Spinner size="sm" />
                <T>Loading the merge…</T>
              </p>
            ) : null}
            {failed ? <LoadFailure source={merge.source} view={view} /> : null}
            {!loading && !failed && view.screen !== "access-unknown" ? (
              <>
                <ReleaseOfferState merge={merge} onClose={onClose} />
                <UnreadableList entries={view.unreadable} />
              </>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
