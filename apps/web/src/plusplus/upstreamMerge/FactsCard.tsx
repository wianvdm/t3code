import type { Fact, FactName, Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import { part, plural, T, useGT } from "gt-react";
import { CheckIcon, Clock3Icon, XIcon } from "lucide-react";

import { Badge } from "../facade.upstreamMerge";
import { mergeCheckCount, mergeItemCount } from "./mergeCopy";
import { mergeCounts, type Translate } from "./mergeView.logic";

const ALL_FACTS: ReadonlyArray<FactName> = [
  "no-conflicts",
  "checks-pass",
  "merge-commit",
  "branch-pushed",
  "pr-open",
  "ci-green",
  "tag-in-main",
];

function factLabel(name: FactName, gt: Translate): string {
  switch (name) {
    case "no-conflicts":
      return gt`No conflicts left`;
    case "checks-pass":
      return gt`Checks pass`;
    case "merge-commit":
      return gt`Merge commit has upstream tag as second parent`;
    case "branch-pushed":
      return gt`Branch pushed`;
    case "pr-open":
      return gt`PR open`;
    case "ci-green":
      return gt`CI green`;
    case "tag-in-main":
      return gt`Tag reachable from origin/main`;
  }
}

function waitingEvidence(name: FactName, run: Run, gt: Translate): string {
  const counts = mergeCounts(run);
  switch (name) {
    case "no-conflicts": {
      if (run.step === "rules") {
        return gt`Will be counted once the rules have checked every file.`;
      }
      if (counts.undecided > 0) {
        return gt`${{ undecided: mergeItemCount(counts.undecided, gt) }} ${plural(
          { count: counts.undecided },
          { one: "is", other: "are" },
        )} undecided. ${{ forAi: counts.forAi }} ${plural(
          { count: counts.forAi },
          { one: "is", other: "are" },
        )} for AI.`;
      }
      return gt`${{ left: mergeItemCount(counts.left, gt) }} left for AI or waiting for you.`;
    }
    case "checks-pass": {
      if (run.checks.state !== "failed") return gt`Will read the result of every check.`;
      const count = run.checks.results.filter((check) => check.state === "failed").length;
      return gt`${{ checks: mergeCheckCount(count, gt) }} failed. They are shown together so they can be fixed in one pass.`;
    }
    case "merge-commit":
      return gt`Will read both parents from git once the merge commit exists.`;
    case "branch-pushed":
      return gt`Will read origin for the merge branch.`;
    case "pr-open":
      return gt`Will read the pull request list.`;
    case "ci-green":
      return gt`Will read the pull request checks.`;
    case "tag-in-main":
      return gt`Will read whether origin/main reaches ${{ tag: run.tag }}.`;
  }
}

function recordedResults(count: number, gt: Translate): string {
  return gt`${plural(
    { count },
    {
      one: part`${{ count }} item has a recorded result.`,
      other: part`All ${{ count }} items have a recorded result.`,
    },
  )}`;
}

/** Null when the text names something the run does not hold, as after a merge made elsewhere. */
function passedEvidence(name: FactName, run: Run, gt: Translate): string | null {
  switch (name) {
    case "no-conflicts":
      return recordedResults(mergeCounts(run).total, gt);
    case "checks-pass":
      return gt`The full check list passes.`;
    case "merge-commit": {
      const commit = run.commit;
      if (commit === undefined) return null;
      return gt`${{ sha: commit.sha.slice(0, 10) }} has parents ${{ forkSha: commit.parents[0].slice(0, 10) }} and ${{ upSha: commit.parents[1].slice(0, 10) }}.`;
    }
    case "branch-pushed":
      return gt`The merge branch is on origin.`;
    case "pr-open": {
      const pr = run.ship?.prNumber;
      if (pr === undefined) return null;
      return run.status === "done" ? gt`PR #${{ pr }} was opened.` : gt`PR #${{ pr }} is open.`;
    }
    case "ci-green":
      return gt`Required checks pass on the pull request.`;
    case "tag-in-main":
      return gt`Git reaches ${{ tag: run.tag }} from origin/main.`;
  }
}

/** A finished merge has nothing left to wait for. */
function isFinished(run: Run): boolean {
  return run.outside === true || run.status === "done";
}

function evidence(name: FactName, fact: Fact, run: Run, gt: Translate): string | null {
  if (fact.state === "failed") {
    if (isFinished(run)) return fact.evidence ?? null;
    return fact.evidence ?? waitingEvidence(name, run, gt);
  }
  if (fact.state !== "yes") {
    if (!isFinished(run)) return waitingEvidence(name, run, gt);
    return fact.evidence ?? gt`Not found for this merge.`;
  }
  return passedEvidence(name, run, gt) ?? fact.evidence ?? null;
}

function missingLabel(fact: Fact, run: Run, gt: Translate): string {
  if (fact.state === "unknown") return gt`Unknown`;
  return isFinished(run) ? gt`No` : gt`Not yet`;
}

function FactState({ fact, run }: { readonly fact: Fact; readonly run: Run }) {
  const gt = useGT();
  if (fact.state === "yes") {
    return (
      <>
        <CheckIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-success" />
        <span className="sr-only">
          <T>Yes</T>
        </span>
      </>
    );
  }
  if (fact.state === "failed") {
    return (
      <>
        <XIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-destructive" />
        <span className="sr-only">
          <T>Failed</T>
        </span>
      </>
    );
  }
  return (
    <>
      <Clock3Icon
        aria-hidden="true"
        className={`mt-0.5 size-4 shrink-0 ${fact.state === "unknown" ? "text-muted-foreground/60" : "text-muted-foreground"}`}
      />
      <span className="sr-only">{missingLabel(fact, run, gt)}</span>
    </>
  );
}

export function FactsCard({
  run,
  facts = ALL_FACTS,
  title,
}: {
  readonly run: Run;
  readonly facts?: ReadonlyArray<FactName>;
  readonly title?: string;
}) {
  const gt = useGT();
  return (
    <section className="min-w-0 space-y-3 rounded-lg border p-4">
      <h3 className="text-sm font-medium">{title ?? gt`Read from the repository`}</h3>
      <ul className="space-y-3">
        {facts.map((name) => {
          const fact = run.facts[name];
          const text = evidence(name, fact, run, gt);
          return (
            <li key={name} className="flex min-w-0 items-start gap-2 text-sm">
              <FactState fact={fact} run={run} />
              <div className="min-w-0">
                <p className="font-medium break-words">
                  <span>{factLabel(name, gt)}</span>
                  {fact.state === "no" && !isFinished(run) ? (
                    <Badge variant="outline" size="sm" aria-hidden="true" className="ml-2">
                      <T>Not yet</T>
                    </Badge>
                  ) : null}
                </p>
                {text === null ? null : (
                  <p className="text-xs break-words text-muted-foreground">{text}</p>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
