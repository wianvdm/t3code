import type { Check, Finding, Run, Ship } from "@t3tools/contracts/plusplus/upstreamMerge";
import { T, useGT, useLocale, Var } from "gt-react";
import type { ReactNode } from "react";

import { Tooltip, TooltipPopup, TooltipTrigger } from "../../facade";
import { FactsCard } from "../FactsCard";
import { CheckRows, FindingEditor, SaveFixButton, useFixDrafts } from "../FindingEditor";
import { mergeChecksFailedOnPr, mergeDuration, mergeSastTime } from "../mergeCopy";
import {
  ActionButton,
  ActionErrors,
  mergeBlockReason,
  MergeIntoMainButton,
  OpenPullRequestButton,
  PushButton,
  RebuildButton,
  StoppedActions,
} from "../MergeActions";
import type { StageProps, Translate } from "../mergeView.logic";
import { AnsweredRequests } from "../RequestCard";
import { CommandList, StageAlert, StageCard, StageRow, StageRows, StageTitle } from "./StageParts";

type StepId = "push" | "pr" | "ci" | "merge";
type ShipStageName = Ship["stage"];

const STEP_IDS: ReadonlyArray<StepId> = ["push", "pr", "ci", "merge"];
const SHIP_COMMANDS = [
  "push",
  "openPullRequest",
  "mergeIntoMain",
  "continueRun",
  "rebuild",
] as const;
const FIX_COMMANDS = ["saveFix", "askAiToFix"] as const;

function currentStep(stage: ShipStageName): StepId {
  if (stage === "open-pr" || stage === "pr-closed") return "pr";
  if (stage === "ci" || stage === "ci-failed") return "ci";
  if (stage === "ready" || stage === "main-moved") return "merge";
  return "push";
}

function rowState(step: StepId, current: StepId, failed: boolean) {
  const difference = STEP_IDS.indexOf(step) - STEP_IDS.indexOf(current);
  if (difference < 0) return "done" as const;
  if (difference > 0) return "waiting" as const;
  return failed ? ("failed" as const) : ("working" as const);
}

function stepState(step: StepId, run: Run, failed: boolean) {
  const current = currentStep(run.ship?.stage ?? "push");
  if (step === "merge" && run.ship?.mergedAt !== undefined) return "done" as const;
  // The pull request stays open while a fix waits to be pushed.
  if (step === "pr" && current === "push" && run.ship?.prNumber !== undefined) {
    return "done" as const;
  }
  return rowState(step, current, failed);
}

function stepLabel(step: StepId) {
  if (step === "push") return <T>Push the merge branch</T>;
  if (step === "pr") return <T>Open the pull request</T>;
  if (step === "ci") return <T>Wait for CI</T>;
  return <T>Merge the pull request</T>;
}

function openedDetail(run: Run, gt: Translate, locale: string): string {
  const pr = run.ship?.prNumber;
  if (pr === undefined) return gt`The pull request is open.`;
  const openedAt = run.ship?.openedAt;
  if (openedAt === undefined) return gt`PR #${{ pr }} opened.`;
  return gt`PR #${{ pr }} opened at ${{ time: mergeSastTime(openedAt, locale) }} SAST.`;
}

function mergedDetail(run: Run, gt: Translate, locale: string): string {
  const mergedAt = run.ship?.mergedAt;
  if (mergedAt === undefined) return gt`The pull request is merged.`;
  const time = mergeSastTime(mergedAt, locale);
  const openedAt = run.ship?.openedAt;
  if (openedAt === undefined) return gt`Merged at ${{ time }} SAST.`;
  const duration = mergeDuration(Date.parse(mergedAt) - Date.parse(openedAt), gt);
  return gt`Merged at ${{ time }} SAST, ${{ duration }} after opening.`;
}

function doneDetail(step: StepId, run: Run, gt: Translate, locale: string): string {
  if (step === "push") return gt`${{ branch: run.branch }} goes to origin.`;
  if (step === "pr") return openedDetail(run, gt, locale);
  if (step === "ci") return gt`Merge is offered only once CI is green.`;
  return mergedDetail(run, gt, locale);
}

function nextDetail(step: StepId, tag: string): ReactNode {
  if (step === "push") return <T>Next. Then origin is read for the branch.</T>;
  if (step === "pr") return <T>Next. Then the pull request is read from GitHub.</T>;
  if (step === "ci") {
    return <T>Next. Check results are read; merge is offered only once CI is green.</T>;
  }
  return (
    <T>
      Next. Then origin/main is read for <Var>{tag}</Var>.
    </T>
  );
}

interface UserInstruction {
  readonly key: string;
  readonly finding: Finding;
}

function userInstructions(run: Run): UserInstruction[] {
  const checks = [...run.checks.results, ...(run.ship?.requiredChecks ?? [])];
  const findings = checks.flatMap((check) =>
    check.findings.filter((finding) => finding.userOnly === true),
  );
  const unique = new Map<string, UserInstruction>();
  for (const finding of findings) {
    const key = JSON.stringify([finding.path, finding.line, finding.message, finding.commands]);
    unique.set(key, { key, finding });
  }
  return [...unique.values()];
}

function UserInstructions({ run }: { readonly run: Run }) {
  const instructions = userInstructions(run);
  if (instructions.length === 0) return null;
  return (
    <ul className="min-w-0 space-y-3 rounded-md border border-warning/50 p-3">
      {instructions.map(({ key, finding }) => (
        <li key={key} className="min-w-0 space-y-2 text-sm">
          <p className="break-words whitespace-pre-wrap">{finding.message}</p>
          {finding.path === undefined ? null : (
            <p className="font-mono text-xs break-all">{finding.path}</p>
          )}
          {finding.commands === undefined ? null : <CommandList commands={finding.commands} />}
        </li>
      ))}
    </ul>
  );
}

function ShippingSteps({ run, view }: StageProps) {
  const gt = useGT();
  const locale = useLocale();
  return (
    <StageRows>
      {STEP_IDS.map((step) => {
        const state = stepState(step, run, view.tone === "failed");
        const detail =
          state === "done" ? (
            doneDetail(step, run, gt, locale)
          ) : state === "waiting" ? (
            <T>Not yet.</T>
          ) : (
            nextDetail(step, run.tag)
          );
        return (
          <StageRow key={step} state={state} label={stepLabel(step)} detail={detail}>
            {step === "push" ? <UserInstructions run={run} /> : null}
            {step === "merge" && run.ship?.mergedAt !== undefined ? (
              <p className="text-muted-foreground">{nextDetail(step, run.tag)}</p>
            ) : null}
          </StageRow>
        );
      })}
    </StageRows>
  );
}

function ShaAction({
  sha,
  children,
}: {
  readonly sha: string | undefined;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      {children}
      {sha === undefined ? null : (
        <Tooltip>
          <TooltipTrigger
            render={<code className="font-mono text-xs break-all text-muted-foreground" />}
          >
            {sha.slice(0, 10)}
          </TooltipTrigger>
          <TooltipPopup>{sha}</TooltipPopup>
        </Tooltip>
      )}
    </div>
  );
}

function newestRead(run: Run): string | undefined {
  return Object.values(run.facts)
    .flatMap((fact) => (fact.checkedAt === undefined ? [] : [fact.checkedAt]))
    .toSorted()
    .at(-1);
}

/** Right after a Continue the facts can be older than it, so the user sees their age. */
function PushAction({ run, view }: StageProps) {
  const gt = useGT();
  const locale = useLocale();
  const readAt = newestRead(run);
  return (
    <div className="space-y-2">
      <ShaAction sha={run.commit?.sha}>
        <PushButton run={run} view={view} />
      </ShaAction>
      {readAt === undefined ? null : (
        <p className="text-sm text-muted-foreground">
          {gt`Read from origin and GitHub at ${{ time: mergeSastTime(readAt, locale) }} SAST.`}
        </p>
      )}
    </div>
  );
}

function MergeAction({ run, view }: StageProps) {
  const gt = useGT();
  if (run.ship?.mergedAt !== undefined) return null;
  const reason = mergeBlockReason(run, gt);
  return (
    <div className="space-y-2">
      <ShaAction sha={run.ship?.pushedSha ?? run.commit?.sha}>
        <MergeIntoMainButton run={run} view={view} />
      </ShaAction>
      {reason === null ? null : <p className="text-sm text-muted-foreground">{reason}</p>}
    </div>
  );
}

function PrimaryAction({ run, view }: StageProps) {
  const stage = run.ship?.stage ?? "push";
  if (["push-refused", "pr-refused", "merge-refused"].includes(view.screen)) {
    return <StoppedActions run={run} view={view} />;
  }
  if (view.screen === "main-moved") return <RebuildButton run={run} view={view} />;
  if (stage === "push" || stage === "push-fix") return <PushAction run={run} view={view} />;
  if (stage === "open-pr" || stage === "pr-closed") {
    return (
      <ShaAction sha={run.ship?.pushedSha ?? run.commit?.sha}>
        <OpenPullRequestButton run={run} view={view} />
      </ShaAction>
    );
  }
  if (stage === "ci" || stage === "ready") return <MergeAction run={run} view={view} />;
  return null;
}

function StopLines({ run }: { readonly run: Run }) {
  const lines = run.stop?.lines ?? [];
  if (lines.length === 0) return null;
  return (
    <div className="space-y-1 rounded-lg border border-destructive/32 bg-destructive/4 p-4 font-mono text-sm break-words whitespace-pre-wrap text-destructive-foreground">
      {lines.map((line, index) => (
        // oxlint-disable-next-line react/no-array-index-key -- stop lines keep their position and may repeat
        <p key={index}>{line}</p>
      ))}
    </div>
  );
}

function failedFindings(checks: ReadonlyArray<Check>): Finding[] {
  return checks.flatMap((check) => check.findings.filter((finding) => finding.userOnly !== true));
}

/** A check that only carries commands for the user leaves nothing for AI. */
function onlyForUser(check: Check): boolean {
  return check.findings.length > 0 && check.findings.every((finding) => finding.userOnly === true);
}

function AskAiToFixChecks({ run, view }: StageProps) {
  const gt = useGT();
  return (
    <ActionButton
      name="askAiToFix"
      input={{ runId: run.runId }}
      run={run}
      view={view}
      label={gt`Ask AI to fix them`}
      pendingLabel={gt`Asking AI…`}
    />
  );
}

function CiFixes({ run, view }: StageProps) {
  const gt = useGT();
  const failed = (run.ship?.requiredChecks ?? []).filter((check) => check.state === "failed");
  const findings = failedFindings(failed);
  const shownChecks = failed.map((check) => ({
    ...check,
    findings: check.findings.filter((finding) => finding.userOnly !== true),
  }));
  const drafts = useFixDrafts(run);
  const paths = [
    ...new Set([
      ...findings.flatMap((finding) => (finding.path === undefined ? [] : [finding.path])),
      ...drafts.paths,
    ]),
  ];
  const count = failed.length;
  const nothingForAi = count > 0 && failed.every(onlyForUser);
  // A stopped run refuses both fixes until it goes on.
  const stopped = run.status === "stopped";
  const askAi = nothingForAi ? null : <AskAiToFixChecks run={run} view={view} />;
  return (
    <>
      <StageAlert tone="failed" heading={mergeChecksFailedOnPr(count, gt)} />
      <StageCard title={<T>CI results</T>}>
        <CheckRows checks={shownChecks} run={run} />
      </StageCard>
      {paths.length === 0 ? (
        <div className="space-y-2">
          {stopped ? <StoppedActions run={run} view={view} /> : askAi}
          <ActionErrors names={FIX_COMMANDS} run={run} />
        </div>
      ) : (
        <StageCard title={<T>Fix it here</T>}>
          <div className="space-y-4">
            {stopped ? null : (
              <p className="text-sm text-muted-foreground">
                <T>Saving a fix runs the checks again.</T>
              </p>
            )}
            {paths.map((path) => (
              <FindingEditor key={path} run={run} path={path} findings={findings} />
            ))}
            {stopped ? (
              <StoppedActions run={run} view={view} />
            ) : (
              <div className="flex flex-wrap gap-2">
                <SaveFixButton
                  run={run}
                  view={view}
                  label={gt`Fix it here`}
                  pendingLabel={gt`Saving the fixes…`}
                />
                <AskAiToFixChecks run={run} view={view} />
              </div>
            )}
            <ActionErrors names={FIX_COMMANDS} run={run} />
          </div>
        </StageCard>
      )}
    </>
  );
}

function PushFixDetail({ run }: { readonly run: Run }) {
  const previous = run.ship?.pushedSha;
  const current = run.commit?.sha;
  if (previous === undefined || current === undefined) return null;
  return (
    <p className="text-sm break-words text-muted-foreground">
      <T>
        Replaces <Var>{previous.slice(0, 10)}</Var> on origin with <Var>{current.slice(0, 10)}</Var>
        .
      </T>
    </p>
  );
}

function ShipNotes({ run, view }: StageProps) {
  if (view.screen === "main-moved") {
    return (
      <p className="text-sm text-muted-foreground">
        <T>Your choices are kept.</T>
      </p>
    );
  }
  if (view.screen === "pr-closed") {
    return (
      <p className="text-sm text-muted-foreground">
        <T>Discard is allowed again.</T>
      </p>
    );
  }
  if (run.ship?.stage === "push-fix") return <PushFixDetail run={run} />;
  if (view.screen === "ship-pr") {
    return (
      <p className="text-sm text-muted-foreground">
        <T>To stop now, delete the branch on GitHub.</T>
      </p>
    );
  }
  if (view.screen === "ship-ci") {
    return (
      <p className="text-sm text-muted-foreground">
        <T>To stop now, close the pull request on GitHub.</T>
      </p>
    );
  }
  return null;
}

export function ShipStage({ run, view }: StageProps) {
  const merging = ["ship-merge", "merge-refused", "main-moved"].includes(view.screen);
  // CI failures bring their own buttons below, so the card has no foot to fill.
  const ciFailed = view.screen === "ci-failed";
  return (
    <section className="@container/ship space-y-4">
      <StageTitle
        heading={merging ? <T>Merge into main</T> : <T>Push and PR</T>}
        text={<T>Each step is read back before the next one is offered.</T>}
      />
      <StopLines run={run} />
      <ShipNotes run={run} view={view} />
      {/* Two cards of 280 px and the gap between them. */}
      <div className="grid items-start gap-4 @min-[576px]/ship:grid-cols-2">
        <StageCard
          title={<T>Steps</T>}
          footer={
            ciFailed ? null : (
              <div className="space-y-2">
                <PrimaryAction run={run} view={view} />
                <ActionErrors names={[...SHIP_COMMANDS, ...FIX_COMMANDS]} run={run} />
              </div>
            )
          }
        >
          <ShippingSteps run={run} view={view} />
        </StageCard>
        <FactsCard run={run} />
      </div>
      {ciFailed ? (
        <>
          <ActionErrors names={SHIP_COMMANDS} run={run} />
          <CiFixes run={run} view={view} />
        </>
      ) : null}
      <AnsweredRequests run={run} />
    </section>
  );
}

export function Banner(_props: StageProps) {
  return null;
}
