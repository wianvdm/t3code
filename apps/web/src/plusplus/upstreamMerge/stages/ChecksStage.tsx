import type { Check, Finding, Item, Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import { part, plural, T, useGT } from "gt-react";

import {
  CheckRows,
  FindingEditor,
  problemCount,
  SaveFixButton,
  useFixPaths,
} from "../FindingEditor";
import {
  ActionErrors,
  AskAiToFixButton,
  CancelButton,
  CommitButton,
  RunChecksButton,
} from "../MergeActions";
import { mergeCheckCount, mergeFixHereLabel, mergeFixRunsChecks } from "../mergeCopy";
import {
  mergeCounts,
  type ConflictSelection,
  type MergeView,
  type StageProps,
  type Translate,
} from "../mergeView.logic";
import { AnsweredRequests } from "../RequestCard";
import { holdsText, useResolver } from "../resolver/useResolver";
import { StageAlert, StageCard, StageRow, StageRows, StageTitle } from "./StageParts";

function ChecksTitle() {
  const gt = useGT();
  return (
    <StageTitle
      heading={gt`Checks`}
      text={gt`All checks run in one pass and every failure shows at once.`}
    />
  );
}

/** Only the AI step takes a decision, so later steps say why the item cannot be decided yet. */
function DecideLater({ run }: { readonly run: Run }) {
  const aiOnTurn = run.ai?.state === "working" || run.ai?.state === "waiting";
  return (
    <p className="text-sm text-muted-foreground">
      {aiOnTurn ? (
        <T>You can decide this when AI's turn ends.</T>
      ) : (
        <T>The merge is past the AI step, so this cannot be decided here.</T>
      )}
    </p>
  );
}

/** A choice the server never got is named here, where its editor is not shown. */
function UnsavedText({ run }: { readonly run: Run }) {
  const gt = useGT();
  const resolver = useResolver(run);
  const unsaved = run.items.find((item) => resolver.failureOf(item.path) !== null);
  if (unsaved === undefined) return null;
  const { path } = unsaved;
  return (
    <p role="status" className="rounded-lg border border-warning/32 p-3 text-sm break-words">
      {holdsText(resolver.drafts[path])
        ? gt`${{ path }} has text that is not saved. It is kept here.`
        : gt`${{ path }} has a choice that is not saved.`}
    </p>
  );
}

/** The items the user still owes a decision, which hold the checks back. */
function WaitingItems({ run, items }: { readonly run: Run; readonly items: ReadonlyArray<Item> }) {
  const gt = useGT();
  return (
    <StageRows>
      {items.map((item) => (
        <StageRow
          key={item.path}
          state="waiting"
          label={item.title}
          detail={<span className="font-mono text-xs break-all">{item.path}</span>}
        >
          <p className="text-muted-foreground">{gt`Yours to decide`}</p>
          {run.step === "ai" ? null : <DecideLater run={run} />}
        </StageRow>
      ))}
    </StageRows>
  );
}

function ReadyToRun({ run, view }: StageProps) {
  const gt = useGT();
  return (
    <>
      <StageCard title={gt`What runs`}>
        <StageRows>
          <StageRow state="idle" label={gt`Types and lint`} detail={gt`Every changed package.`} />
          <StageRow
            state="idle"
            label={gt`Tests`}
            detail={gt`Including the ones your fork added.`}
          />
          <StageRow
            state="idle"
            label={gt`Lockfile and generated files`}
            detail={gt`Rebuilt from the merged sources.`}
          />
        </StageRows>
      </StageCard>
      <ActionErrors names={["runChecks"]} run={run} />
      <div className="flex flex-wrap gap-2">
        <RunChecksButton run={run} view={view} />
      </div>
    </>
  );
}

/** While AI fixes CI findings, the rows that matter are the pull request's. */
function shownChecks(run: Run): ReadonlyArray<Check> {
  return run.step === "ship" ? (run.ship?.requiredChecks ?? []) : run.checks.results;
}

function Running({ run, view }: StageProps) {
  const gt = useGT();
  return (
    <>
      <StageCard title={gt`Check results`}>
        <CheckRows checks={shownChecks(run)} run={run} />
      </StageCard>
      <ActionErrors names={["cancel", "askAiToFix", "saveFix", "runChecks"]} run={run} />
      {run.checks.state === "running" ? (
        <div className="flex flex-wrap gap-2">
          <CancelButton run={run} view={view} />
        </div>
      ) : null}
    </>
  );
}

const hasUserOnly = (checks: ReadonlyArray<Check>) =>
  checks.some((check) => check.findings.some((finding) => finding.userOnly === true));

function FailureAlert({ run, problems }: { readonly run: Run; readonly problems: number }) {
  const gt = useGT();
  const count = mergeCounts(run).total;
  if (problems === 0) return null;
  return (
    <StageAlert
      tone="failed"
      heading={gt`${plural(
        { count: problems },
        {
          one: part`${{ count: problems }} new finding from the checks`,
          other: part`${{ count: problems }} new findings from the checks`,
        },
      )}`}
    >
      {gt`${plural(
        { count },
        {
          one: part`${{ count }} item is decided. These were found by the checks, not left over.`,
          other: part`All ${{ count }} items are decided. These were found by the checks, not left over.`,
        },
      )}`}
    </StageAlert>
  );
}

interface FixProps extends StageProps {
  readonly failed: ReadonlyArray<Check>;
}

/** The editors, both ways to fix, and which of the two leads. */
function Fixes({ run, view, failed }: FixProps) {
  const gt = useGT();
  const { items: itemPaths, others: otherPaths } = useFixPaths(run, failed);
  const findings: ReadonlyArray<Finding> = failed.flatMap((check) => check.findings);
  const problems = problemCount(failed);
  const fixesByHand = view.screen === "self-checks" && itemPaths.length > 0;
  const editor = (path: string) => (
    <FindingEditor key={path} run={run} path={path} findings={findings} />
  );

  return (
    <>
      {itemPaths.length === 0 ? null : (
        <section className="min-w-0 space-y-3">
          <h3 className="text-sm font-medium">{gt`Fix it here`}</h3>
          <p className="text-sm text-muted-foreground">
            {mergeFixRunsChecks(itemPaths.length, gt)}
          </p>
          {itemPaths.map(editor)}
          <div className="flex flex-wrap gap-2">
            <SaveFixButton
              run={run}
              view={view}
              variant={fixesByHand ? "default" : "outline"}
              label={mergeFixHereLabel(itemPaths.length, gt)}
              pendingLabel={gt`Saving the fix…`}
            />
          </div>
        </section>
      )}
      {otherPaths.map(editor)}
      <ActionErrors names={["saveFix", "askAiToFix", "runChecks"]} run={run} />
      {problems === 0 ? null : (
        <div className="space-y-2">
          <div className="flex flex-wrap gap-2">
            <AskAiToFixButton
              run={run}
              view={view}
              count={problems}
              variant={fixesByHand ? "outline" : "default"}
            />
          </div>
          {run.ai === undefined ? (
            <p className="text-sm text-muted-foreground">
              <T>This creates a merge thread.</T>
            </p>
          ) : null}
        </div>
      )}
    </>
  );
}

function RunAgain({ run, view }: StageProps) {
  const gt = useGT();
  return (
    <div className="flex flex-wrap gap-2">
      <RunChecksButton run={run} view={view} variant="outline" label={gt`Run the checks again`} />
    </div>
  );
}

function Failed({ run, view }: StageProps) {
  const gt = useGT();
  const checks = run.checks.results;
  const failed = checks.filter((check) => check.state === "failed");
  // With no file to edit here, the other way is the merge folder and a new run.
  const nothingToEdit = useFixPaths(run, failed).items.length === 0;
  return (
    <>
      <FailureAlert run={run} problems={problemCount(failed)} />
      <StageCard title={gt`Check results`}>
        <CheckRows checks={checks} run={run} />
      </StageCard>
      <Fixes run={run} view={view} failed={failed} />
      {nothingToEdit || hasUserOnly(checks) ? <RunAgain run={run} view={view} /> : null}
    </>
  );
}

function fixedSentences(run: Run, gt: Translate): string {
  const { you, ai } = run.checks.fixed ?? { you: 0, ai: 0 };
  const sentences = [
    ai === 0 ? null : gt`AI fixed ${{ checks: mergeCheckCount(ai, gt) }}.`,
    you === 0 ? null : gt`You fixed ${{ checks: mergeCheckCount(you, gt) }}.`,
  ].filter((sentence) => sentence !== null);
  return sentences.length === 0 ? gt`Nothing needed fixing.` : sentences.join(" ");
}

function Finishing({ view }: { readonly view: MergeView }) {
  return (
    <p role="status" className="text-sm text-muted-foreground">
      {view.headline}
    </p>
  );
}

function Passed({ run, view }: StageProps) {
  const gt = useGT();
  const checks = run.checks.results;
  const finishing = run.step === "commit" && run.status === "running";
  return (
    <>
      <StageAlert tone="done" heading={gt`All checks pass`}>
        {fixedSentences(run, gt)}
      </StageAlert>
      <StageCard title={gt`Check results`}>
        <CheckRows checks={checks} run={run} />
      </StageCard>
      <ActionErrors names={["commit", "runChecks"]} run={run} />
      {finishing ? (
        <Finishing view={view} />
      ) : (
        <div className="flex flex-wrap gap-2">
          <CommitButton run={run} view={view} />
        </div>
      )}
      {!finishing && hasUserOnly(checks) ? <RunAgain run={run} view={view} /> : null}
    </>
  );
}

function ChecksBody({ run, view }: StageProps) {
  if (view.screen === "checks") return <ReadyToRun run={run} view={view} />;
  if (view.screen === "checks-pass") return <Passed run={run} view={view} />;
  if (view.screen === "checks-failed" || view.screen === "self-checks") {
    return <Failed run={run} view={view} />;
  }
  return <Running run={run} view={view} />;
}

export function ChecksStage({ run, view }: StageProps & ConflictSelection) {
  const waiting = run.items.filter(
    (item) => item.decision === undefined && item.assigned === "you",
  );
  return (
    <section className="min-w-0 space-y-4">
      <ChecksTitle />
      <UnsavedText run={run} />
      {waiting.length > 0 ? (
        <WaitingItems run={run} items={waiting} />
      ) : (
        <ChecksBody run={run} view={view} />
      )}
      <AnsweredRequests run={run} />
    </section>
  );
}

export function Banner(_props: StageProps & ConflictSelection) {
  return null;
}
