import type { Check, Finding, Item, Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import { part, plural, T, useGT } from "gt-react";

import { CheckRows, FindingEditor, useFixDrafts } from "../FindingEditor";
import {
  ActionButton,
  ActionErrors,
  AskAiToFixButton,
  CancelButton,
  CommitButton,
  RunChecksButton,
} from "../MergeActions";
import { mergeCheckCount, mergeCountWord } from "../mergeCopy";
import {
  mergeCounts,
  type ConflictSelection,
  type MergeView,
  type StageProps,
  type Translate,
} from "../mergeView.logic";
import { AnsweredRequests } from "../RequestCard";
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

/** The items the user still owes a decision, which hold the checks back. */
function WaitingItems({ items }: { readonly items: ReadonlyArray<Item> }) {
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
      {run.status === "running" ? (
        <div className="flex flex-wrap gap-2">
          <CancelButton run={run} view={view} />
        </div>
      ) : null}
    </>
  );
}

/** A warning the user has to act on is not a failure. */
function problemCount(failed: ReadonlyArray<Check>): number {
  return failed.reduce((total, check) => {
    if (check.findings.length === 0) return total + 1;
    return total + check.findings.filter((finding) => finding.userOnly !== true).length;
  }, 0);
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
  readonly findings: ReadonlyArray<Finding>;
  readonly problems: number;
}

/** The editors, both ways to fix, and which of the two leads. */
function Fixes({ run, view, findings, problems }: FixProps) {
  const gt = useGT();
  const drafts = useFixDrafts(run);
  const named = findings.flatMap((finding) =>
    finding.userOnly === true || finding.path === undefined ? [] : [finding.path],
  );
  const paths = [...new Set([...named, ...drafts.paths])];
  const isItem = (path: string) => run.items.some((item) => item.path === path);
  const itemPaths = paths.filter(isItem);
  const otherPaths = paths.filter((path) => !isItem(path));
  const files = mergeCountWord(itemPaths.length, gt);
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
            {gt`Fixing ${{ files }} runs the checks again.`}
          </p>
          {itemPaths.map(editor)}
          <div className="flex flex-wrap gap-2">
            <ActionButton
              name="saveFix"
              input={{ runId: run.runId, files: drafts.files }}
              run={run}
              view={view}
              variant={fixesByHand ? "default" : "outline"}
              disabled={drafts.files.length === 0}
              label={gt`Fix ${{ files }} here`}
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
  const problems = problemCount(failed);
  return (
    <>
      <FailureAlert run={run} problems={problems} />
      <StageCard title={gt`Check results`}>
        <CheckRows checks={checks} run={run} />
      </StageCard>
      <Fixes
        run={run}
        view={view}
        findings={failed.flatMap((check) => check.findings)}
        problems={problems}
      />
      {hasUserOnly(checks) ? <RunAgain run={run} view={view} /> : null}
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
      {waiting.length > 0 ? <WaitingItems items={waiting} /> : <ChecksBody run={run} view={view} />}
      <AnsweredRequests run={run} />
    </section>
  );
}

export function Banner(_props: StageProps & ConflictSelection) {
  return null;
}
