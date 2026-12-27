import { useLocation } from "@tanstack/react-router";
import type {
  Blocker,
  Release,
  Trial,
  UnreadableFile,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import { part, plural, T, useGT, useLocale, Var } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";

import { Button, cn } from "~/plusplus/facade";
import { useEffect, useRef, useState } from "react";

import { Spinner } from "~/plusplus/facade.upstreamMerge";
import type { MergeCommand, MergeHandle } from "./mergeState";
import { openReview, useMergeCommand, useMergeRetry } from "./mergeState";
import { mergeDuration, mergeSastDate, toneDotClass } from "./mergeCopy";
import type { MergeSource, MergeView, Translate } from "./mergeView.logic";
import { useOpenUpstreamMerge } from "./openUpstreamMerge";

function UnreadableList({ entries }: { readonly entries: ReadonlyArray<UnreadableFile> }) {
  if (entries.length === 0) return null;
  return (
    <ul className="space-y-2 rounded-md border border-destructive/40 p-3 text-xs">
      {entries.map((entry) => (
        <li key={`${entry.path}:${entry.error}`} className="space-y-1">
          <p className="font-mono break-all">{entry.path}</p>
          <p className="text-destructive-foreground">{entry.error}</p>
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
    return gt`The folder of a discarded merge is still here and has to go first.`;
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

function FolderConfirmation({
  blocker,
  filesChanged,
}: {
  readonly blocker: Blocker;
  readonly filesChanged: boolean;
}) {
  const gt = useGT();
  const boxRef = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focus follows the newly mounted destructive confirmation
  useEffect(() => boxRef.current?.focus(), []);
  return (
    <div
      ref={boxRef}
      role="alert"
      tabIndex={-1}
      className="space-y-2 rounded-md border border-warning/50 p-3 text-xs outline-none"
    >
      <p className="font-medium">
        {gt`${plural({ fileCount: blocker.fileCount ?? 0 }, { one: part`${{ fileCount: blocker.fileCount ?? 0 }} file is still in the old folder.`, other: part`${{ fileCount: blocker.fileCount ?? 0 }} files are still in the old folder.` })}`}
      </p>
      <ul className="max-h-32 space-y-1 overflow-y-auto font-mono break-all text-muted-foreground">
        {blocker.files?.map((path) => (
          <li key={path}>{path}</li>
        ))}
      </ul>
      {filesChanged ? (
        <p role="alert">
          <T>The files changed. Check the new list before confirming again.</T>
        </p>
      ) : null}
      <p>
        <T>Confirm again to remove the folder and these files.</T>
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
  const folderConfirmation =
    filesRefused &&
    !fixing &&
    blocker?.kind === "folder" &&
    blocker.fileCount !== undefined &&
    blocker.files !== undefined;
  const folderFilesChanged =
    folderConfirmation &&
    confirmedFiles?.projectId === projectId &&
    confirmedFiles.tag === tag &&
    confirmedFiles.count !== blocker.fileCount;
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
    const confirmFiles = folderConfirmation ? blocker.fileCount : undefined;
    if (confirmFiles !== undefined) setConfirmedFiles({ projectId, tag, count: confirmFiles });
    await fix.run({
      projectId,
      kind: blocker.kind,
      ...(confirmFiles === undefined ? {} : { confirmFiles }),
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

      {folderConfirmation ? (
        <FolderConfirmation blocker={blocker} filesChanged={folderFilesChanged} />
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

function RunPanel({
  merge,
  onClose,
}: {
  readonly merge: MergeHandle;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const openPage = useOpenUpstreamMerge();
  const onMergePage =
    useLocation({ select: (location) => location.pathname }) === "/upstream-merge";
  if (merge.source.state !== "ready") return null;
  const run = merge.source.snapshot.run;
  if (run === null) return null;
  const view = merge.runView ?? merge.view;
  const openMergePage = () => {
    onClose();
    openPage();
  };
  const discard = () => {
    openReview("discard", run.runId);
    openMergePage();
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div data-slot="merge-panel-body" className="min-h-0 flex-1 overflow-y-auto">
        <div className="space-y-3 px-3 py-3">
          <ConnectionNotices view={view} />
          <div className="space-y-1">
            <h2 className="text-sm font-semibold">{view.headline}</h2>
            {view.currentStep !== null ? (
              <p className="text-xs text-muted-foreground">
                {gt`Step ${{ number: view.currentStep.number }} of 7: ${{ name: view.currentStep.name }}`}
              </p>
            ) : null}
            {view.countsLine !== null ? <p className="text-xs">{view.countsLine}</p> : null}
          </div>
          {view.need !== null ? (
            <section className="rounded-md border border-warning/50 bg-warning/5 p-3 text-sm">
              {view.need}
            </section>
          ) : null}
          {view.newerTag !== null ? (
            <p className="rounded-md border border-info/40 bg-info/5 p-3 text-xs">
              {gt`${{ tag: view.newerTag }} is also out. You can merge it after this one.`}
            </p>
          ) : null}
          <UnreadableList entries={view.unreadable} />
        </div>
      </div>
      {!onMergePage || (run.step === "rules" && view.canDiscard) ? (
        <footer className="flex items-center gap-2 border-t border-border p-3">
          {!onMergePage ? (
            <Button size="sm" variant="outline" onClick={openMergePage}>
              <T>Open merge page</T>
            </Button>
          ) : null}
          {run.step === "rules" && view.canDiscard ? (
            <div className="ml-auto">
              <Button size="sm" variant="ghost" onClick={discard}>
                <T>Discard…</T>
              </Button>
            </div>
          ) : null}
        </footer>
      ) : null}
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
