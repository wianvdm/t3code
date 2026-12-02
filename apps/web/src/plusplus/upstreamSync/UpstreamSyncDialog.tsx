import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import type { UpstreamSyncRun } from "@t3tools/contracts/plusplus/upstreamSync";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { useDesktopUpdateState } from "~/state/desktopUpdate";
import {
  startUpstreamMerge,
  useUpstreamMergeEligible,
  useUpstreamRelease,
} from "../state/upstreamRelease";
import { shouldDeferUpstreamMerge } from "../upstreamRelease.logic";
import {
  deriveUpstreamSyncView,
  type UpstreamSyncPhaseRow,
  type UpstreamSyncStopGroup,
  type UpstreamSyncStopRow,
  upstreamSyncActions,
} from "./upstreamSync.logic";
import {
  upstreamSyncCommands,
  upstreamSyncDialogOpenAtom,
  useForkUpstreamSync,
} from "./upstreamSyncState";

type Translate = ReturnType<typeof useGT>;
type PendingConfirmation = "finish" | "discard-finished";

export function statusLabel(status: UpstreamSyncRun["status"], gt: Translate): string {
  switch (status) {
    case "running":
      return gt("Running");
    case "halted":
      return gt("Stopped for review");
    case "ready":
      return gt("Ready to finish");
    case "interrupted":
      return gt("Interrupted");
    case "cancelled":
      return gt("Cancelled");
    case "finished":
      return gt("Finished");
    case "failed":
      return gt("Failed");
    case "discarded":
      return gt("Discarded");
  }
}

function phaseLabel(phase: UpstreamSyncPhaseRow["phase"], gt: Translate): string {
  switch (phase) {
    case "preflight":
      return gt("Preflight");
    case "setup":
      return gt("Setup");
    case "prepare":
      return gt("Prepare");
    case "verify":
      return gt("Verify");
    case "finish":
      return gt("Finish", { $context: "name of the last phase of an upstream merge" });
  }
}

function phaseStateLabel(state: UpstreamSyncPhaseRow["state"], gt: Translate): string {
  switch (state) {
    case "pending":
      return gt("Waiting", { $context: "phase has not started yet" });
    case "active":
      return gt("In progress");
    case "completed":
      return gt("Done", { $context: "phase completed" });
    case "failed":
      return gt("Failed");
    case "stopped":
      return gt("Stopped", { $context: "phase was stopped before it finished" });
  }
}

function PhaseList({ phases }: { readonly phases: ReadonlyArray<UpstreamSyncPhaseRow> }) {
  const gt = useGT();
  return (
    <ol className="flex flex-wrap gap-x-4 gap-y-1 text-sm" aria-label={gt("Phases")}>
      {phases.map((row) => (
        <li
          key={row.phase}
          className={row.state === "failed" ? "text-destructive" : "text-foreground"}
        >
          <span className="font-medium">{phaseLabel(row.phase, gt)}</span>{" "}
          <span className="text-muted-foreground">{phaseStateLabel(row.state, gt)}</span>
        </li>
      ))}
    </ol>
  );
}

function StopRow({ row }: { readonly row: UpstreamSyncStopRow }) {
  return (
    <li className="flex flex-col gap-0.5 text-sm">
      {row.numeral === "" ? null : <span className="font-medium">{row.numeral}</span>}
      {row.path === undefined ? null : <span className="font-mono break-all">{row.path}</span>}
      {row.seamId === undefined ? null : (
        <span className="font-mono text-xs text-muted-foreground">{row.seamId}</span>
      )}
      <span className="text-muted-foreground">{row.reason}</span>
    </li>
  );
}

function StopGroups({ groups }: { readonly groups: ReadonlyArray<UpstreamSyncStopGroup> }) {
  const gt = useGT();
  if (groups.length === 0) return null;
  return (
    <section
      aria-label={gt("Stops", { $context: "list of places the merge stopped for review" })}
      className="space-y-3"
    >
      <h3 className="text-sm font-medium text-destructive">
        <T>Needs inference</T>
      </h3>
      {groups.map((group) => (
        <div key={group.stop} className="space-y-1.5 rounded-md border border-destructive/32 p-3">
          <p className="text-sm font-medium text-destructive">
            {group.numeral} {gt("Stop {number}", { number: group.stop })}
          </p>
          <ul className="space-y-2">
            {group.rows.map((row) => (
              <StopRow key={row.key} row={row} />
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}

function FlagList({ flags }: { readonly flags: ReadonlyArray<UpstreamSyncStopRow> }) {
  const gt = useGT();
  if (flags.length === 0) return null;
  return (
    <section
      aria-label={gt("Flags", { $context: "list of merge findings that do not stop the sync" })}
      className="space-y-1.5"
    >
      <h3 className="text-sm font-medium text-warning-foreground">
        <T context="list of merge findings that do not stop the sync">Flags</T>
      </h3>
      <ul className="space-y-2">
        {flags.map((row) => (
          <StopRow key={row.key} row={row} />
        ))}
      </ul>
    </section>
  );
}

function RunSummary({ run }: { readonly run: UpstreamSyncRun }) {
  const gt = useGT();
  const view = deriveUpstreamSyncView(run);
  return (
    <div className="space-y-4">
      <PhaseList phases={view.phases} />
      {view.lanes === null ? null : (
        <p className="flex gap-6 text-sm">
          <span className="text-warning-foreground">
            {gt("{count} merged clean", { count: view.lanes.mergedClean })}
          </span>
          <span className="text-destructive">
            {gt("{count} conflicted", { count: view.lanes.conflicted })}
          </span>
        </p>
      )}
      {view.gates.length === 0 ? null : (
        <ul className="space-y-0.5 text-sm" aria-label={gt("Gates")}>
          {view.gates.map((gate) => (
            <li key={gate.gate} className={gate.status === "failed" ? "text-destructive" : ""}>
              {gate.status === "passed"
                ? gt("{gate} passed", { gate: gate.gate })
                : gt("{gate} failed", { gate: gate.gate })}
              {gate.detail === undefined ? null : (
                <span className="text-muted-foreground">{` ${gate.detail}`}</span>
              )}
            </li>
          ))}
        </ul>
      )}
      {view.haltReason === undefined ? null : (
        <p
          className={
            run.status === "halted" || run.status === "failed"
              ? "text-sm text-destructive"
              : "text-sm text-muted-foreground"
          }
        >
          {view.haltReason}
        </p>
      )}
      <StopGroups groups={view.stopGroups} />
      <FlagList flags={view.flags} />
      {view.pushCommands.length === 0 ? null : (
        <section className="space-y-1.5">
          <p className="text-sm">
            <T>The merge is committed locally. Push and open the pull request yourself:</T>
          </p>
          <pre className="overflow-x-auto rounded-md bg-muted p-3 font-mono text-xs">
            {[...view.pushCommands, ...view.pullRequestCommands].join("\n")}
          </pre>
          <p className="text-xs text-muted-foreground">
            <T>
              Open the pull request with the upstream-sync label and merge it with a merge commit.
            </T>
          </p>
        </section>
      )}
    </div>
  );
}

function failureMessage(result: Parameters<typeof squashAtomCommandFailure>[0], fallback: string) {
  const error = squashAtomCommandFailure(result);
  return error instanceof Error ? error.message : fallback;
}

function RunActions(props: {
  readonly environmentId: EnvironmentId;
  readonly run: UpstreamSyncRun;
  readonly integrated: boolean;
  readonly onClose: () => void;
  readonly onError: (message: string | null) => void;
}) {
  const gt = useGT();
  const { environmentId, run } = props;
  const actions = upstreamSyncActions(run);
  const canOperate = useAtomValue(upstreamSyncCommands.start.permissionAtom(environmentId));
  const deferred = shouldDeferUpstreamMerge(useDesktopUpdateState());
  const [confirming, setConfirming] = useState<PendingConfirmation | null>(null);
  const [busy, setBusy] = useState(false);
  const cancel = useAtomCommand(upstreamSyncCommands.cancel, { reportFailure: false });
  const resume = useAtomCommand(upstreamSyncCommands.resume, { reportFailure: false });
  const rerun = useAtomCommand(upstreamSyncCommands.rerun, { reportFailure: false });
  const finish = useAtomCommand(upstreamSyncCommands.finish, { reportFailure: false });
  const discard = useAtomCommand(upstreamSyncCommands.discard, { reportFailure: false });
  const commandInput = { environmentId, input: { runId: run.runId } };

  const perform = async (command: typeof cancel): Promise<boolean> => {
    setBusy(true);
    props.onError(null);
    setConfirming(null);
    const result = await command(commandInput);
    setBusy(false);
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return true;
    props.onError(failureMessage(result, gt("The command failed.")));
    return false;
  };

  const discardAndCreateDraft = async () => {
    if (!(await perform(discard))) return;
    props.onClose();
    void startUpstreamMerge(run.tag);
  };

  const retry = actions.retry === "rerun" ? rerun : resume;
  const retryLabel =
    run.status === "interrupted" || run.status === "cancelled"
      ? gt("Resume", { $context: "button that continues an interrupted sync" })
      : gt("Re-run");

  if (confirming === "finish") {
    return (
      <DialogFooter>
        <p className="mr-auto text-sm">
          {gt("Finish commits the verified merge on {branch}. Nothing is pushed.", {
            branch: run.branch,
          })}
        </p>
        <Button variant="outline" disabled={busy} onClick={() => setConfirming(null)}>
          <T>Back</T>
        </Button>
        <Button disabled={busy} onClick={() => void perform(finish)}>
          <T>Confirm finish</T>
        </Button>
      </DialogFooter>
    );
  }

  if (confirming === "discard-finished") {
    return (
      <DialogFooter>
        <p className="mr-auto text-sm text-warning-foreground">
          {props.integrated
            ? gt("Discard removes {branch} and its worktree from this checkout.", {
                branch: run.branch,
              })
            : gt("Discard removes {branch} and its worktree from this checkout. Push it first.", {
                branch: run.branch,
              })}
        </p>
        <Button variant="outline" disabled={busy} onClick={() => setConfirming(null)}>
          <T>Back</T>
        </Button>
        <Button variant="destructive" disabled={busy} onClick={() => void perform(discard)}>
          <T>Confirm discard</T>
        </Button>
      </DialogFooter>
    );
  }

  return (
    <DialogFooter>
      {actions.cancel ? (
        <Button
          variant="outline"
          disabled={busy || !canOperate}
          onClick={() => void perform(cancel)}
        >
          <T>Cancel sync</T>
        </Button>
      ) : null}
      {actions.discard ? (
        <Button
          variant="destructive-outline"
          disabled={busy || !canOperate}
          onClick={() =>
            run.status === "finished" ? setConfirming("discard-finished") : void perform(discard)
          }
        >
          <T>Discard</T>
        </Button>
      ) : null}
      {actions.discardAndCreateDraft ? (
        <Button
          variant="outline"
          disabled={busy || !canOperate || deferred}
          onClick={() => void discardAndCreateDraft()}
        >
          <T>Discard and create merge draft</T>
        </Button>
      ) : null}
      {actions.retry === null ? null : (
        <Button
          variant="outline"
          disabled={busy || !canOperate}
          onClick={() => void perform(retry)}
        >
          {retryLabel}
        </Button>
      )}
      {actions.finish ? (
        <Button disabled={busy || !canOperate} onClick={() => setConfirming("finish")}>
          <T>Finish merge</T>
        </Button>
      ) : null}
    </DialogFooter>
  );
}

function StartPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly tag: string | null;
  readonly onError: (message: string | null) => void;
}) {
  const gt = useGT();
  const deferred = shouldDeferUpstreamMerge(useDesktopUpdateState());
  const canOperate = useAtomValue(upstreamSyncCommands.start.permissionAtom(props.environmentId));
  const start = useAtomCommand(upstreamSyncCommands.start, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const { tag } = props;

  if (tag === null) {
    return (
      <DialogPanel>
        <p className="text-sm text-muted-foreground">
          <T>No upstream release is waiting to be merged.</T>
        </p>
      </DialogPanel>
    );
  }

  const handleStart = async () => {
    setBusy(true);
    props.onError(null);
    const result = await start({
      environmentId: props.environmentId,
      input: { projectId: props.projectId, tag },
    });
    setBusy(false);
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    props.onError(failureMessage(result, gt("Could not start the merge.")));
  };

  return (
    <>
      <DialogPanel>
        <p className="text-sm">
          {gt(
            "Upstream {tag} is not yet merged into main. The merge runs in its own worktree. Nothing is pushed.",
            { tag },
          )}
        </p>
        {deferred ? (
          <p className="text-sm text-muted-foreground">
            <T>Update the fork app first, then start the merge.</T>
          </p>
        ) : null}
      </DialogPanel>
      <DialogFooter>
        <Button disabled={busy || deferred || !canOperate} onClick={() => void handleStart()}>
          <T>Start merge</T>
        </Button>
      </DialogFooter>
    </>
  );
}

/** Mounted once from the ++ runner so the pill, the settings row and the toast action share it. */
export function UpstreamSyncDialog() {
  const gt = useGT();
  const open = useAtomValue(upstreamSyncDialogOpenAtom);
  const eligible = useUpstreamMergeEligible();
  const { projectRef, run } = useForkUpstreamSync(eligible);
  const release = useUpstreamRelease();
  const [actionError, setActionError] = useState<string | null>(null);

  const close = () => {
    setActionError(null);
    appAtomRegistry.set(upstreamSyncDialogOpenAtom, false);
  };
  const unmergedTag = release?.kind === "unmerged" ? release.tag : null;
  const newerTag = run?.status === "finished" && unmergedTag !== run.tag ? unmergedTag : null;
  const startTag = run === null ? unmergedTag : newerTag;
  const integrated = release?.kind === "merged" && release.tag === run?.tag;

  return (
    <Dialog open={open && eligible} onOpenChange={(next) => (next ? undefined : close())}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            {run === null ? gt("Merge upstream") : gt("Merge upstream {tag}", { tag: run.tag })}
          </DialogTitle>
          <DialogDescription>
            {run === null
              ? gt("Start a merge of the latest upstream release.")
              : statusLabel(run.status, gt)}
          </DialogDescription>
        </DialogHeader>
        {actionError === null ? null : (
          <p className="px-6 text-sm text-destructive">{actionError}</p>
        )}
        {run !== null && projectRef !== null ? (
          <>
            <DialogPanel>
              <RunSummary run={run} />
            </DialogPanel>
            <RunActions
              environmentId={projectRef.environmentId}
              run={run}
              integrated={integrated}
              onClose={close}
              onError={setActionError}
            />
          </>
        ) : null}
        {(run === null || newerTag !== null) && projectRef !== null ? (
          <StartPanel
            environmentId={projectRef.environmentId}
            projectId={projectRef.projectId}
            tag={startTag}
            onError={setActionError}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}
