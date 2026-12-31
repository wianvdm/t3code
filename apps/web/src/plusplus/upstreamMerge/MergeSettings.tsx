import type { Release, Run, UnreadableFile } from "@t3tools/contracts/plusplus/upstreamMerge";
import type { ScopedProjectRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";

import { Button, SettingsRow } from "~/plusplus/facade";
import { useMerge, useMergeCommand, useMergeRetry } from "./mergeState";
import type { MergeView, Translate } from "./mergeView.logic";
import { useOpenUpstreamMerge } from "./openUpstreamMerge";

interface ReleaseRowProps {
  readonly release: Release;
  readonly view: MergeView;
  readonly projectRef: ScopedProjectRef;
}

function upToDateLine(release: Release, gt: Translate): string | undefined {
  if (release.mergedTag !== undefined) {
    return gt`${{ tag: release.mergedTag }} is merged. Your fork is up to date.`;
  }
  const tag = release.previousTag ?? release.tag;
  return tag === undefined ? undefined : gt`Your fork is up to date with ${{ tag }}.`;
}

function releaseLine({ release, view }: ReleaseRowProps, gt: Translate): string | undefined {
  if (view.screen === "idle" || view.screen === "rest") return upToDateLine(release, gt);
  if (view.screen === "skipped" || view.offer !== null) return view.headline;
  return undefined;
}

function checkProblem(release: Release, commandError: string | undefined, gt: Translate) {
  if (commandError !== undefined) return gt`Could not reach GitHub. ${{ reason: commandError }}`;
  if (
    release.state === "blocked" &&
    release.blocker?.kind === "tools" &&
    release.tag === undefined
  ) {
    return release.blocker.message;
  }
  if (release.state !== "failed" || release.error === undefined) return undefined;
  // With a tag the release was found, so the failure is the trial merge's and GitHub answered.
  return release.tag === undefined
    ? gt`Could not reach GitHub. ${{ reason: release.error }}`
    : release.error;
}

function ReleaseRow(props: ReleaseRowProps) {
  const gt = useGT();
  const check = useMergeCommand("checkRelease");
  const { release, view, projectRef } = props;
  const problem = checkProblem(release, check.error?.message, gt);
  const checking = check.pending || release.state === "checking";
  const idleLabel = problem === undefined ? gt`Check now` : gt`Try again`;
  const notice = view.accessUnknown
    ? gt`Could not check your GitHub access.`
    : view.reconnecting
      ? gt`Reconnecting…`
      : problem;

  return (
    <SettingsRow
      title={gt`Upstream release`}
      description={releaseLine(props, gt)}
      status={notice}
      control={
        <Button
          size="sm"
          variant="outline"
          disabled={!check.allowed || checking || view.accessUnknown}
          onClick={() => void check.run({ projectId: projectRef.projectId })}
        >
          {checking ? gt`Checking…` : idleLabel}
        </Button>
      }
    />
  );
}

function SkippedReleases({ release, view, projectRef }: ReleaseRowProps) {
  const gt = useGT();
  const offer = useMergeCommand("setOffer");
  if (release.skipped.length === 0) return null;

  return (
    <SettingsRow title={gt`Skipped releases`} status={offer.error?.message}>
      <ul className="pb-3">
        {release.skipped.map((tag) => (
          <li key={tag} className="flex flex-wrap items-center gap-3 py-1">
            <span className="text-sm">{tag}</span>
            {tag === release.tag && release.notesUrl !== undefined ? (
              <a
                className="text-sm underline underline-offset-4"
                href={release.notesUrl}
                target="_blank"
                rel="noreferrer"
              >
                {gt`See what is in ${{ tag }}`}
              </a>
            ) : null}
            {tag === release.tag ? (
              <Button
                className="ml-auto"
                size="sm"
                variant="outline"
                disabled={!offer.allowed || offer.pending || view.accessUnknown}
                onClick={() => void offer.run({ projectId: projectRef.projectId, tag, to: "show" })}
              >
                {offer.pending ? gt`Showing…` : gt`Show it again`}
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
    </SettingsRow>
  );
}

function RunRow({ run, view }: { readonly run: Run; readonly view: MergeView }) {
  const gt = useGT();
  const openMergePage = useOpenUpstreamMerge();
  const merged = run.status === "done";

  return (
    <SettingsRow
      title={merged ? gt`${{ tag: run.tag }} is merged` : gt`Merge ${{ tag: run.tag }}`}
      // Once a merged run is seen, the view's headline is about a newer release, not this run.
      description={merged ? undefined : view.headline}
      control={
        <Button size="sm" variant="outline" onClick={openMergePage}>
          <T>Open merge page</T>
        </Button>
      }
    />
  );
}

function UnreadableRows({ files }: { readonly files: ReadonlyArray<UnreadableFile> }) {
  return files.map((file) => (
    <SettingsRow
      key={file.path}
      title={<span className="wrap-anywhere">{file.path}</span>}
      description={<span className="wrap-anywhere">{file.error}</span>}
    />
  ));
}

function LoadRows({ view }: { readonly view: MergeView }) {
  const gt = useGT();
  const retry = useMergeRetry();

  return (
    <>
      <SettingsRow
        title={gt`Upstream release`}
        // An unreadable run file's own row carries the error the headline repeats.
        description={view.unreadable.length === 0 ? view.headline : undefined}
        control={
          view.screen === "load-failed" ? (
            <Button size="sm" variant="outline" onClick={retry}>
              <T>Try again</T>
            </Button>
          ) : undefined
        }
      />
      <UnreadableRows files={view.unreadable} />
    </>
  );
}

export function MergeSettings() {
  const { source, view, runView, projectRef } = useMerge();
  if (view.screen === "unavailable" || view.screen === "no-access") return null;
  if (view.screen === "loading" || view.screen === "load-failed") return <LoadRows view={view} />;
  if (source.state !== "ready" || projectRef === null) return null;

  const { release, run } = source.snapshot;
  return (
    <>
      <ReleaseRow release={release} view={view} projectRef={projectRef} />
      <SkippedReleases release={release} view={view} projectRef={projectRef} />
      {run === null || run.status === "closed" || runView === null ? null : (
        <RunRow run={run} view={runView} />
      )}
      <UnreadableRows files={view.unreadable} />
    </>
  );
}
