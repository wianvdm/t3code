import type {
  Release,
  Run,
  Snapshot,
  Step,
  UnreadableFile,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import { getLocale, part, plural, type useGT } from "gt-react";

import {
  mergeCheckCount,
  mergeChecksFailed,
  mergeChecksFailedOnPr,
  mergeChecksFailedSentence,
  mergeItemCount,
  mergeStepName,
} from "./mergeCopy";

export type Translate = ReturnType<typeof useGT>;
export type Review = "handoff" | "discard" | null;
export type MergeSource =
  | { readonly state: "unavailable" }
  | { readonly state: "loading" }
  | { readonly state: "failed"; readonly error: string }
  | { readonly state: "ready"; readonly snapshot: Snapshot; readonly reconnecting: boolean };
export type Tone = "idle" | "new" | "ready" | "working" | "waiting" | "failed" | "done";
export type ScreenName =
  | "unavailable"
  | "no-access"
  | "access-unknown"
  | "loading"
  | "load-failed"
  | "idle"
  | "rest"
  | "found"
  | "later"
  | "skipped"
  | "release-checking"
  | "release-check-failed"
  | "blocked-history"
  | "blocked-folder"
  | "blocked-tools"
  | "blocked-app-outdated"
  | "rules"
  | "decide"
  | "self-decide"
  | "handoff"
  | "ai-question"
  | "ai-working"
  | "ai-reopen"
  | "yours-to-decide"
  | "ai-stopped"
  | "checks"
  | "checks-running"
  | "checks-failed"
  | "self-checks"
  | "ai-fixing-checks"
  | "checks-pass"
  | "complete"
  | "self-complete"
  | "ship-push"
  | "self-ship"
  | "push-refused"
  | "ship-pr"
  | "pr-refused"
  | "pr-closed"
  | "ship-ci"
  | "ci-failed"
  | "ship-merge"
  | "merge-refused"
  | "main-moved"
  | "merged"
  | "self-merged"
  | "outside"
  | "stopped"
  | "resume"
  | "discard"
  | "discard-removing"
  | "discard-gone"
  | "removal-failed";

export interface MergeCounts {
  readonly total: number;
  readonly you: number;
  readonly ai: number;
  readonly forAi: number;
  readonly left: number;
  readonly undecided: number;
  readonly waiting: number;
}

export interface StepRow {
  readonly step: Step;
  readonly number: number;
  readonly name: string;
  readonly state: "done" | "current" | "waiting" | "skipped";
  readonly detail: string | null;
}

export interface MergeView {
  readonly screen: ScreenName;
  readonly tone: Tone;
  readonly headline: string;
  readonly button: {
    readonly label: string;
    readonly detail: string;
    readonly badge: boolean;
  } | null;
  readonly need: string | null;
  readonly countsLine: string | null;
  readonly steps: ReadonlyArray<StepRow>;
  readonly currentStep: { readonly number: number; readonly name: string } | null;
  readonly offer: { readonly tag: string; readonly startable: boolean } | null;
  readonly newerTag: string | null;
  readonly canDiscard: boolean;
  readonly reconnecting: boolean;
  readonly accessUnknown: boolean;
  readonly unreadable: ReadonlyArray<UnreadableFile>;
}

const STEPS: ReadonlyArray<Step> = ["rules", "decide", "ai", "checks", "commit", "ship", "land"];
const UNREADABLE_RUN_PATH = /[\\/]upstream-merge[\\/]runs([\\/]|$)/;
const TAG_PATTERN = /^v(\d+)\.(\d+)\.(\d+)$/;

interface ReadyContext {
  readonly snapshot: Snapshot;
  readonly review: Review;
  readonly reconnecting: boolean;
}

interface RunMappingInput {
  readonly run: Run;
  readonly counts: MergeCounts;
  readonly review: Review;
}

interface RunMapping {
  readonly screen: ScreenName;
  readonly tone: Tone;
  readonly detail: string;
  readonly headline: string;
  readonly need: string | null;
}

interface ReleaseMapping {
  readonly screen: ScreenName;
  readonly tone: Tone;
  readonly headline: string;
  readonly need: string | null;
  readonly button: MergeView["button"];
  readonly offer: MergeView["offer"];
}

function staticView(input: {
  readonly screen: ScreenName;
  readonly tone: Tone;
  readonly headline: string;
  readonly button?: MergeView["button"];
  readonly need?: string | null;
  readonly reconnecting?: boolean;
  readonly accessUnknown?: boolean;
  readonly unreadable?: ReadonlyArray<UnreadableFile>;
}): MergeView {
  return {
    screen: input.screen,
    tone: input.tone,
    headline: input.headline,
    button: input.button ?? null,
    need: input.need ?? null,
    countsLine: null,
    steps: [],
    currentStep: null,
    offer: null,
    newerTag: null,
    canDiscard: false,
    reconnecting: input.reconnecting ?? false,
    accessUnknown: input.accessUnknown ?? false,
    unreadable: input.unreadable ?? [],
  };
}

export function mergeCounts(run: Run): MergeCounts {
  const counted = run.items.filter((item) => item.decision?.by !== "rule");
  const you = counted.filter((item) => item.decision?.by === "you").length;
  const ai = counted.filter((item) => item.decision?.by === "ai").length;
  const unresolved = counted.filter((item) => item.decision === undefined);
  const forAi = unresolved.filter((item) => item.assigned === "ai").length;
  const waiting = unresolved.filter((item) => item.assigned === "you").length;
  const left = counted.length - you - ai;
  return {
    total: counted.length,
    you,
    ai,
    forAi,
    left,
    undecided: left - forAi,
    waiting,
  };
}

function failedCheckCount(run: Run): number {
  return run.checks.results.filter((check) => check.state === "failed").length;
}

function failedCiCheckCount(run: Run): number {
  return run.ship?.requiredChecks.filter((check) => check.state === "failed").length ?? 0;
}

function aiFixedDetail(run: Run, gt: Translate): string | null {
  const count = run.checks.fixed?.ai ?? 0;
  if (count === 0) return null;
  return gt`AI fixed ${{ checks: mergeCheckCount(count, gt) }}`;
}

function userDecidedEverything(counts: MergeCounts): boolean {
  return counts.ai === 0 && counts.you === counts.total;
}

function waitsForChecks(run: Run): boolean {
  if (run.step !== "ai" || run.status !== "waiting") return false;
  if (run.ai?.requests.some((request) => request.answer === undefined)) return false;
  return run.items.every(
    (item) => item.decision !== undefined && (item.decision.by !== "you" || item.locked === true),
  );
}

function currentRunStep(run: Run): Step {
  if (run.status === "removing" && run.removal?.reason === "rebuild") return "rules";
  if (waitsForChecks(run)) return "checks";
  return run.step === "ship" && (run.ship?.stage === "ready" || run.ship?.stage === "main-moved")
    ? "land"
    : run.step;
}

export function canDiscardRun(run: Run): boolean {
  // An interrupted removal has another status, and it can only be continued.
  if (run.removal !== undefined || run.ship?.mergedAt !== undefined) return false;
  if (["done", "removing", "discarded", "closed"].includes(run.status)) return false;
  if (run.ship?.stage === "pr-closed") return true;
  return run.facts["branch-pushed"].state !== "yes" && run.ship?.pushedSha === undefined;
}

function stopReason(run: Run, gt: Translate): string {
  return run.stop?.lines.join("\n") || gt`The step stopped.`;
}

function mainMovedReason(run: Run, gt: Translate): string {
  return run.stop?.lines.join("\n") || gt`Main moved, so the pull request cannot be merged.`;
}

function stoppedMapping(input: RunMappingInput, gt: Translate): RunMapping {
  const { run, counts } = input;
  const step = currentRunStep(run);
  const name = mergeStepName(step, gt);
  const base = {
    tone: "failed" as const,
    detail: gt`Stopped: ${{ step: name }}`,
    need: null,
  };
  // A git stop in the AI step is about the branch: there is no AI work to continue or take back.
  const branchStopped = step === "ai" && run.stop?.code === "git";
  if (run.ship?.stage === "main-moved" && !branchStopped) {
    return { ...base, screen: "main-moved", headline: mainMovedReason(run, gt) };
  }
  if (step === "ai" && !branchStopped) {
    const count = counts.left - counts.waiting;
    return {
      ...base,
      screen: "ai-stopped",
      headline: gt`AI stopped with ${{ items: mergeItemCount(count, gt) }} left.`,
    };
  }
  if (step === "ship" || step === "land") {
    const stage = run.ship?.stage;
    if (stage === "ci-failed") {
      return { ...base, screen: "ci-failed", headline: stopReason(run, gt) };
    }
    const screen =
      stage === "ready"
        ? "merge-refused"
        : stage === "open-pr" || stage === "pr-closed"
          ? "pr-refused"
          : "push-refused";
    return { ...base, screen, headline: stopReason(run, gt) };
  }
  return { ...base, screen: "stopped", headline: gt`${{ step: name }} stopped.` };
}

/** Formats the rendered text: binding a string as the count would change the message ID. */
function groupCount(text: string, count: number): string {
  return text.replace(String(count), new Intl.NumberFormat(getLocale()).format(count));
}

function rulesHeadline(total: number | undefined, gt: Translate): string {
  if (total === undefined) return gt`Rules are checking files.`;
  const headline = gt`Rules are checking ${plural(
    { count: total },
    { one: part`${{ count: total }} file.`, other: part`${{ count: total }} files.` },
  )}`;
  return groupCount(headline, total);
}

function decideMapping(input: RunMappingInput, gt: Translate): RunMapping {
  const { counts, review } = input;
  if (review === "handoff" && counts.left > 0) {
    const count = counts.left;
    return {
      screen: "handoff",
      tone: "ready",
      detail: gt`Ready to hand over`,
      headline: gt`Check what goes to AI: ${{ items: mergeItemCount(count, gt) }}.`,
      need: gt`Hand them over, or go back and decide more yourself.`,
    };
  }
  if (counts.left === 0) {
    const count = counts.total;
    return {
      screen: "self-decide",
      tone: "ready",
      detail: gt`Ready for the checks`,
      headline: gt`You decided all ${{ items: mergeItemCount(count, gt) }}.`,
      need: gt`The checks come next. Your choices are locked from then on.`,
    };
  }
  const nothingDecided = counts.you === 0 && counts.ai === 0 && counts.forAi === 0;
  const detail =
    counts.undecided > 0
      ? gt`Ready: ${{ count: counts.undecided }} undecided`
      : gt`Ready: ${{ count: counts.forAi }} for AI`;
  let headline: string;
  let need: string;
  if (nothingDecided) {
    const count = counts.total;
    headline = gt`The rules are done. ${{ items: mergeItemCount(count, gt) }} ${plural(
      { count },
      { one: "needs", other: "need" },
    )} a decision.`;
    need = gt`Decide the ones you care about. AI can take the rest.`;
  } else if (counts.undecided > 0) {
    const count = counts.undecided;
    headline = gt`You decided ${{ you: counts.you }} of ${{ total: counts.total }} items.`;
    need = gt`${{ items: mergeItemCount(count, gt) }} ${plural(
      { count },
      { one: "is", other: "are" },
    )} undecided.`;
  } else if (counts.you === 0) {
    const count = counts.left;
    headline = gt`You left ${{ items: mergeItemCount(count, gt) }} for AI.`;
    need = gt`Hand them over next.`;
  } else {
    headline = gt`You decided ${{ you: counts.you }} of ${{ total: counts.total }} items and left ${{ forAi: counts.forAi }} for AI.`;
    need = gt`Hand them over next.`;
  }
  return { screen: "decide", tone: "ready", detail, headline, need };
}

function requestMapping(run: Run, gt: Translate): RunMapping | null {
  const request = run.ai?.requests.find((candidate) => candidate.answer === undefined);
  if (request === undefined) return null;
  if (request.kind === "question") {
    return {
      screen: "ai-question",
      tone: "waiting",
      detail: gt`Waiting for you: 1 question`,
      headline: gt`AI has a question.`,
      need: request.text,
    };
  }
  return {
    screen: "ai-reopen",
    tone: "waiting",
    detail: gt`Waiting for you: 1 choice`,
    headline: gt`AI asks to reopen one of your choices.`,
    need: gt`${{ path: request.path }}: ${{ reason: request.text }}`,
  };
}

function aiMapping(input: RunMappingInput, gt: Translate): RunMapping {
  const { run, counts } = input;
  const asked = requestMapping(run, gt);
  if (asked !== null) return asked;
  const item = run.items.find(
    (candidate) =>
      !candidate.locked &&
      (candidate.decision?.by === "you" ||
        (candidate.decision === undefined && candidate.assigned === "you")),
  );
  const finishing = run.items.filter(
    (candidate) => !candidate.locked && candidate.decision?.by === "you",
  ).length;
  const waiting = counts.waiting + finishing;
  if (item !== undefined) {
    const path = item.path;
    const aiLeft = counts.left - counts.waiting;
    return {
      screen: "yours-to-decide",
      tone: "waiting",
      detail: gt`Waiting for you: ${{ items: mergeItemCount(waiting, gt) }}`,
      headline:
        aiLeft > 0
          ? gt`AI works on. One item is yours to decide.`
          : gt`One item is yours to decide.`,
      need:
        aiLeft === 0 && waiting === 1 && item.decision !== undefined
          ? gt`Press Done when ${{ path }} is right.`
          : gt`Decide ${{ path }}.`,
    };
  }
  const count = counts.left - counts.waiting;
  return {
    screen: "ai-working",
    tone: "working",
    detail: gt`${{ count }} left for AI`,
    headline: gt`AI is working. ${{ items: mergeItemCount(count, gt) }} left for AI.`,
    need: null,
  };
}

/** Whether a failed check names a file that can be edited here. */
function failedChecksNeed(run: Run, gt: Translate): string {
  const findings = run.checks.results
    .filter((check) => check.state === "failed")
    .flatMap((check) => check.findings);
  if (findings.length > 0 && findings.every((finding) => finding.userOnly === true)) {
    return gt`Only you can do these steps. Then run the checks again.`;
  }
  const namesMergedItem = findings.some(
    (finding) => finding.userOnly !== true && run.items.some((item) => item.path === finding.path),
  );
  return namesMergedItem
    ? gt`Fix them here or let AI do it.`
    : gt`Let AI fix them, or fix them in the merge folder and run the checks again.`;
}

function checksMapping(input: RunMappingInput, gt: Translate): RunMapping {
  const { run, counts } = input;
  const failed = failedCheckCount(run);
  if ((run.ai?.purpose === "checks" || run.ai?.purpose === "ci") && run.ai.state === "working") {
    const count = run.ai.purpose === "ci" ? failedCiCheckCount(run) : failed;
    const checks = mergeCheckCount(count, gt);
    return {
      screen: "ai-fixing-checks",
      tone: "working",
      detail: gt`AI is fixing ${{ checks }}`,
      headline: gt`AI is fixing ${{ checks }}`,
      need: null,
    };
  }
  if (run.checks.state === "running") {
    return {
      screen: "checks-running",
      tone: "working",
      detail: gt`Checks are running`,
      headline: gt`Checks are running`,
      need: null,
    };
  }
  if (run.checks.state === "failed") {
    const detail = mergeChecksFailed(failed, gt);
    return {
      screen: userDecidedEverything(counts) ? "self-checks" : "checks-failed",
      tone: "failed",
      detail,
      headline: mergeChecksFailedSentence(failed, gt),
      need: failedChecksNeed(run, gt),
    };
  }
  if (run.checks.state === "passed") {
    return {
      screen: "checks-pass",
      tone: "ready",
      detail: gt`Checks pass`,
      headline: gt`All checks pass.`,
      need: gt`Finish the merge on this machine.`,
    };
  }
  return {
    screen: "checks",
    tone: "ready",
    detail: gt`Ready for the checks`,
    headline: gt`Every item is decided.`,
    need: gt`Run the checks next.`,
  };
}

function shipMapping(input: RunMappingInput, gt: Translate): RunMapping {
  const { run, counts } = input;
  if (run.ai?.purpose === "ci" && run.ai.state === "working") {
    const checks = mergeCheckCount(failedCiCheckCount(run), gt);
    return {
      screen: "ai-fixing-checks",
      tone: "working",
      detail: gt`AI is fixing ${{ checks }}`,
      headline: gt`AI is fixing ${{ checks }}`,
      need: null,
    };
  }
  if (run.checks.state === "running") return checksMapping(input, gt);
  const stage = run.ship?.stage ?? "push";
  if (stage === "open-pr") {
    return {
      screen: "ship-pr",
      tone: "ready",
      detail: gt`Ready for a PR`,
      headline: gt`The branch is pushed.`,
      need: gt`Open the pull request.`,
    };
  }
  if (stage === "ci") {
    return {
      screen: "ship-ci",
      tone: "working",
      detail: gt`CI is running`,
      headline: gt`PR #${{ pr: run.ship?.prNumber ?? 0 }} is open and CI is running.`,
      need: null,
    };
  }
  if (stage === "ci-failed") {
    const detail = mergeChecksFailedOnPr(failedCiCheckCount(run), gt);
    return { screen: "ci-failed", tone: "failed", detail, headline: detail, need: null };
  }
  if (stage === "pr-closed") {
    return {
      screen: "pr-closed",
      tone: "failed",
      detail: gt`PR closed`,
      headline: gt`PR #${{ pr: run.ship?.prNumber ?? 0 }} was closed.`,
      need: null,
    };
  }
  if (stage === "main-moved") {
    return {
      screen: "main-moved",
      tone: "failed",
      detail: gt`Stopped: ${{ step: mergeStepName(currentRunStep(run), gt) }}`,
      headline: mainMovedReason(run, gt),
      need: null,
    };
  }
  if (stage === "ready" && run.ship?.mergedAt !== undefined) {
    return {
      screen: "ship-merge",
      tone: "working",
      detail: gt`Reading origin/main`,
      headline: gt`PR #${{ pr: run.ship.prNumber ?? 0 }} is merged. Reading origin/main.`,
      need: null,
    };
  }
  if (stage === "ready") {
    return {
      screen: "ship-merge",
      tone: "ready",
      detail: gt`Ready to merge`,
      headline: gt`CI is green.`,
      need: gt`Merge PR #${{ pr: run.ship?.prNumber ?? 0 }} into main.`,
    };
  }
  return {
    screen: userDecidedEverything(counts) ? "self-ship" : "ship-push",
    tone: "ready",
    detail: gt`Ready to push`,
    headline: gt`The merge commit is ready.`,
    need: gt`Push the merge branch to GitHub.`,
  };
}

function doneMapping(input: RunMappingInput, gt: Translate): RunMapping {
  const { run, counts } = input;
  if (run.outside === true) {
    return {
      screen: "outside",
      tone: "done",
      detail: gt`Merged into main`,
      headline: gt`${{ tag: run.tag }} was merged into main outside the app.`,
      need: null,
    };
  }
  const selfMerged = userDecidedEverything(counts) && run.ai === undefined;
  return {
    screen: selfMerged ? "self-merged" : "merged",
    tone: "done",
    detail: gt`Merged into main`,
    headline: gt`${{ tag: run.tag }} is merged into main.`,
    need: null,
  };
}

function restartHeadline(run: Run, gt: Translate): string {
  if (run.removal?.reason === "close") return gt`The app restarted while closing the merge.`;
  if (run.removal !== undefined) return gt`The app restarted during the removal.`;
  if (run.step === "ai") {
    return gt`The app restarted while AI was working. Everything decided so far is saved.`;
  }
  return gt`The app restarted during ${{ step: mergeStepName(run.step, gt) }}.`;
}

function runMapping(input: RunMappingInput, gt: Translate): RunMapping {
  const { run, counts, review } = input;
  if (review === "discard" && canDiscardRun(run)) {
    return {
      screen: "discard",
      tone: "waiting",
      detail: gt`Discard?`,
      headline: gt`Discard this merge? Nothing is removed until you confirm.`,
      need: null,
    };
  }
  if (run.status === "removing") {
    if (run.removal?.error !== undefined) {
      return {
        screen: "removal-failed",
        tone: "failed",
        detail: run.removal.reason === "close" ? gt`Stopped: Closing` : gt`Stopped: Removal`,
        headline: gt`The folder could not be removed.`,
        need: run.removal.error,
      };
    }
    // Later stages report the progress of the rules, which has its own place.
    const waitsForFolder = run.removal?.stage === "folder" ? run.progress?.label : undefined;
    if (run.removal?.reason === "rebuild") {
      return {
        screen: "rules",
        tone: "working",
        detail: gt`Rebuilding the merge`,
        headline: gt`The merge is being rebuilt. Your choices are kept.`,
        need: waitsForFolder ?? null,
      };
    }
    return {
      screen: "discard-removing",
      tone: "working",
      detail: gt`Removing the folder`,
      headline: gt`The merge folder is being removed.`,
      need: waitsForFolder ?? null,
    };
  }
  if (run.status === "discarded") {
    return {
      screen: "discard-gone",
      tone: "done",
      detail: gt`Discarded`,
      headline: gt`The merge is discarded. Main was never changed.`,
      need: null,
    };
  }
  if (run.status === "interrupted") {
    const aiWork = run.step === "ai" && run.removal === undefined;
    return {
      screen: "resume",
      tone: "ready",
      detail: gt`Stopped, ready to continue`,
      headline: restartHeadline(run, gt),
      need: aiWork ? gt`Continue where it stopped.` : null,
    };
  }
  if (run.status === "stopped") return stoppedMapping(input, gt);
  if (run.status === "done") return doneMapping(input, gt);
  if (run.step === "rules") {
    return {
      screen: "rules",
      tone: "working",
      detail: gt`Rules are running`,
      headline: rulesHeadline(run.progress?.total, gt),
      need: null,
    };
  }
  if (run.step === "decide") return decideMapping(input, gt);
  // A check or CI fix asks from the step it is fixing, not from the AI step.
  const fixing = run.ai?.purpose === "checks" || run.ai?.purpose === "ci";
  const asked = fixing ? requestMapping(run, gt) : null;
  if (asked !== null) return asked;
  if (run.step === "ai") {
    return currentRunStep(run) === "checks" ? checksMapping(input, gt) : aiMapping(input, gt);
  }
  if (run.step === "checks") return checksMapping(input, gt);
  if (run.step === "commit") {
    if (run.status === "running") {
      return {
        screen: "checks-pass",
        tone: "working",
        detail: gt`Finishing the merge locally`,
        headline: gt`Finishing the merge locally`,
        need: null,
      };
    }
    return {
      screen: userDecidedEverything(counts) ? "self-complete" : "complete",
      tone: "ready",
      detail: gt`Merged locally`,
      headline: gt`${{ tag: run.tag }} is merged on this machine. Main has not changed yet.`,
      need: gt`Push the merge and open a pull request.`,
    };
  }
  return shipMapping(input, gt);
}

function countsLine(run: Run, counts: MergeCounts, gt: Translate): string | null {
  if (
    run.step === "rules" ||
    (run.status === "removing" && run.removal?.reason === "rebuild") ||
    run.status === "discarded" ||
    run.status === "closed"
  )
    return null;
  const beforeHandoff = run.step === "decide";
  if (beforeHandoff) {
    return gt`${{ you: counts.you }} by you · ${{ ai: counts.ai }} by AI · ${{ forAi: counts.forAi }} for AI · ${{ undecided: counts.undecided }} undecided`;
  }
  const base = gt`${{ you: counts.you }} by you · ${{ ai: counts.ai }} by AI · ${{ forAi: counts.forAi }} left for AI`;
  const waiting = counts.waiting > 0 ? gt` · ${{ waiting: counts.waiting }} waiting for you` : "";
  const undecided = counts.undecided - counts.waiting;
  const remainder = undecided > 0 ? gt` · ${{ undecided }} undecided` : "";
  return `${base}${waiting}${remainder}`;
}

function stepDetail(
  input: {
    readonly run: Run;
    readonly counts: MergeCounts;
    readonly step: Step;
    readonly state: StepRow["state"];
  },
  gt: Translate,
): string | null {
  const { run, counts, step, state } = input;
  if (state === "waiting") return null;
  if (step === "ai" && state === "skipped") return gt`Not needed, you decided everything`;
  if (step === "rules") {
    const halted = run.status === "stopped" || run.status === "interrupted";
    if (halted && state === "current") return null;
    if (state === "current" || run.files === undefined)
      return run.outside === true ? null : gt`Checking files`;
    const count = run.files;
    const detail = gt`${plural(
      { count },
      { one: part`${{ count }} file checked`, other: part`${{ count }} files checked` },
    )}`;
    return groupCount(detail, count);
  }
  if (step === "decide") {
    if (run.outside === true && counts.you === 0) return null;
    return gt`${{ you: counts.you }} by you`;
  }
  if (step === "ai") {
    if (run.ai !== undefined && run.ai.purpose !== "items" && userDecidedEverything(counts)) {
      const fixed = aiFixedDetail(run, gt);
      if (fixed !== null) return fixed;
    }
    if (run.outside === true && run.ai === undefined && counts.ai === 0) return null;
    return gt`${{ ai: counts.ai }} by AI, ${{ forAi: counts.left - counts.waiting }} left for AI`;
  }
  if (step === "checks") {
    if (run.outside === true && run.checks.state === "not-run" && run.checks.results.length === 0) {
      return null;
    }
    const activity = checksActivity(run, gt);
    if (activity !== null) return activity;
    if (run.checks.state === "passed") return gt`All pass`;
    if (run.checks.state === "failed") {
      const count = failedCheckCount(run);
      return gt`${plural(
        { count },
        { one: part`${{ count }} failed`, other: part`${{ count }} failed` },
      )}`;
    }
    return gt`Ready to run`;
  }
  if (step === "commit") {
    return run.commit === undefined ? null : gt`Commit ${{ sha: run.commit.sha.slice(0, 10) }}`;
  }
  if (step === "ship") {
    const stage = run.ship?.stage ?? "push";
    const pr = run.ship?.prNumber;
    if (run.outside === true && pr === undefined && run.ship?.pushedSha === undefined) return null;
    if (stage === "ci" && pr !== undefined) return gt`PR #${{ pr }}, CI is running`;
    if (stage === "ready" && pr !== undefined) return gt`PR #${{ pr }}, CI is green`;
    if (pr !== undefined) return gt`PR #${{ pr }}`;
    if (run.ship?.pushedSha !== undefined) return gt`Branch pushed`;
    return gt`Ready to push`;
  }
  if (run.status === "done" || run.removal?.reason === "close") {
    return gt`${{ tag: run.tag }} is in main`;
  }
  return state === "current" && canStillMerge(run) ? gt`Ready to merge` : null;
}

/** A stopped or interrupted run keeps its last states, but nothing is working on them. */
function checksActivity(run: Run, gt: Translate): string | null {
  if (run.status !== "running" && run.status !== "waiting") return null;
  if (run.ai?.purpose === "checks" && run.ai.state === "working") return gt`AI is fixing them`;
  return run.checks.state === "running" ? gt`Running` : null;
}

/** False once the merge was refused, main moved or the pull request is merged. */
function canStillMerge(run: Run): boolean {
  return run.status !== "stopped" && run.ship?.stage === "ready" && run.ship.mergedAt === undefined;
}

function mergeStepState(input: {
  readonly run: Run;
  readonly counts: MergeCounts;
  readonly step: Step;
  readonly index: number;
}): StepRow["state"] {
  const current = STEPS.indexOf(currentRunStep(input.run));
  if (
    input.step === "ai" &&
    input.index < current &&
    input.run.ai === undefined &&
    userDecidedEverything(input.counts) &&
    (input.run.outside !== true || input.counts.total > 0)
  ) {
    return "skipped";
  }
  if (
    input.run.status === "done" ||
    (input.run.status === "removing" && input.run.removal?.reason === "close") ||
    input.index < current
  )
    return "done";
  if (input.index === current) return "current";
  return "waiting";
}

function mergeSteps(run: Run, counts: MergeCounts, gt: Translate): StepRow[] {
  return STEPS.map((step, index) => {
    const state = mergeStepState({ run, counts, step, index });
    return {
      step,
      number: index + 1,
      name: mergeStepName(step, gt),
      state,
      detail: stepDetail({ run, counts, step, state }, gt),
    };
  });
}

function tagParts(tag: string): readonly [number, number, number] | null {
  const match = TAG_PATTERN.exec(tag);
  if (match === null) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isNewerTag(candidate: string, current: string): boolean {
  const left = tagParts(candidate);
  const right = tagParts(current);
  if (left === null || right === null) return false;
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return (left[index] ?? 0) > (right[index] ?? 0);
  }
  return false;
}

function offeredRelease(release: Release): Release | null {
  if (release.state === "none" || release.tag === undefined) return null;
  return release.skipped.includes(release.tag) ? null : release;
}

function newerRelease(run: Run, release: Release): Release | null {
  const offered = offeredRelease(release);
  if (offered?.tag === undefined || !isNewerTag(offered.tag, run.tag)) return null;
  return offered;
}

function makeRunView(context: ReadyContext, run: Run, gt: Translate): MergeView {
  const { snapshot } = context;
  const counts = mergeCounts(run);
  const mapping = runMapping({ run, counts, review: context.review }, gt);
  const hideDoneButton = run.status === "done" && run.seenAt !== undefined;
  const hasSteps = mapping.screen !== "discard-gone";
  return {
    screen: mapping.screen,
    tone: mapping.tone,
    headline: mapping.headline,
    button: hideDoneButton
      ? null
      : { label: gt`Merge ${{ tag: run.tag }}`, detail: mapping.detail, badge: false },
    need: mapping.need,
    countsLine: countsLine(run, counts, gt),
    steps: hasSteps ? mergeSteps(run, counts, gt) : [],
    currentStep: hasSteps
      ? {
          number: STEPS.indexOf(currentRunStep(run)) + 1,
          name: mergeStepName(currentRunStep(run), gt),
        }
      : null,
    offer: null,
    newerTag: newerRelease(run, snapshot.release)?.tag ?? null,
    canDiscard: canDiscardRun(run),
    reconnecting: context.reconnecting,
    accessUnknown: snapshot.access === "unknown",
    unreadable: snapshot.unreadable ?? [],
  };
}

export function mergeRunView(source: MergeSource, review: Review, gt: Translate): MergeView | null {
  if (source.state !== "ready" || source.snapshot.access === "denied") return null;
  const run = source.snapshot.run;
  if (run === null || run.status === "closed") return null;
  return makeRunView(
    { snapshot: source.snapshot, review, reconnecting: source.reconnecting },
    run,
    gt,
  );
}

function releaseButton(release: Release, gt: Translate): MergeView["button"] {
  if (release.tag === undefined) return null;
  if (release.attention === "quiet") {
    return { label: gt`Upstream`, detail: gt`${{ tag: release.tag }} available`, badge: false };
  }
  return {
    label: gt`${{ tag: release.tag }} is out`,
    detail: release.state === "blocked" ? gt`Cannot start yet` : gt`New release`,
    badge: release.state === "ready" || release.state === "checking" || release.state === "blocked",
  };
}

function releaseTone(release: Release): Tone {
  if (release.attention === "quiet") return "idle";
  if (release.state === "failed") return "failed";
  return "new";
}

function releaseMapping(release: Release, gt: Translate): ReleaseMapping {
  const button = releaseButton(release, gt);
  const tag = release.tag ?? "";
  if (release.state === "checking") {
    return {
      screen: "release-checking",
      tone: releaseTone(release),
      headline: gt`Checking if ${{ tag }} can merge.`,
      need: null,
      button,
      offer: { tag, startable: false },
    };
  }
  if (release.state === "failed") {
    return {
      screen: "release-check-failed",
      tone: releaseTone(release),
      headline: gt`Could not check ${{ tag }}.`,
      need: release.error ?? null,
      button,
      offer: { tag, startable: false },
    };
  }
  if (release.state === "blocked") {
    const kind = release.blocker?.kind ?? "tools";
    return {
      screen: `blocked-${kind}`,
      tone: releaseTone(release),
      headline: gt`${{ tag }} is out, but it cannot start yet.`,
      need: release.blocker?.error ?? release.blocker?.message ?? null,
      button,
      offer: { tag, startable: false },
    };
  }
  if (release.attention === "quiet") {
    return {
      screen: "later",
      tone: "idle",
      headline: gt`${{ tag }} is here when you want it.`,
      need: null,
      button,
      offer: { tag, startable: true },
    };
  }
  return {
    screen: "found",
    tone: "new",
    headline: gt`${{ tag }} is out.`,
    need: null,
    button,
    offer: { tag, startable: true },
  };
}

function makeReleaseView(context: ReadyContext, rest: boolean, gt: Translate): MergeView {
  const { snapshot } = context;
  const release = snapshot.release;
  const flags = {
    reconnecting: context.reconnecting,
    unreadable: snapshot.unreadable ?? [],
  };
  if (release.state === "none" || release.tag === undefined) {
    return staticView({ screen: rest ? "rest" : "idle", tone: "idle", headline: "", ...flags });
  }
  if (release.skipped.includes(release.tag)) {
    return staticView({
      screen: "skipped",
      tone: "idle",
      headline: gt`You skipped ${{ tag: release.tag }}. It stays quiet until a newer release comes out.`,
      ...flags,
    });
  }
  const mapping = releaseMapping(release, gt);
  return {
    ...staticView({ ...mapping, ...flags }),
    button: mapping.button,
    offer:
      mapping.offer === null
        ? null
        : {
            ...mapping.offer,
            startable: mapping.offer.startable && !context.reconnecting,
          },
  };
}

function readyView(context: ReadyContext, gt: Translate): MergeView {
  const { snapshot } = context;
  const unreadable = snapshot.unreadable ?? [];
  if (snapshot.access === "denied") {
    return staticView({
      screen: "no-access",
      tone: "idle",
      headline: gt`Upstream merge is not available for this checkout.`,
      reconnecting: context.reconnecting,
    });
  }
  const activeRun = snapshot.run?.status === "closed" ? null : snapshot.run;
  if (activeRun === null && unreadable.some((file) => UNREADABLE_RUN_PATH.test(file.path))) {
    return staticView({
      screen: "load-failed",
      tone: "failed",
      headline: unreadable.find((file) => UNREADABLE_RUN_PATH.test(file.path))?.error ?? "",
      button: { label: gt`Upstream`, detail: gt`Try again`, badge: false },
      reconnecting: context.reconnecting,
      unreadable,
    });
  }
  if (activeRun === null && snapshot.access === "unknown") {
    return staticView({
      screen: "access-unknown",
      tone: "failed",
      headline: gt`Could not check your GitHub access.`,
      reconnecting: context.reconnecting,
      accessUnknown: true,
      unreadable,
    });
  }
  if (activeRun !== null) {
    const newer =
      activeRun.status === "done" &&
      activeRun.seenAt !== undefined &&
      snapshot.access !== "unknown" &&
      !unreadable.some((file) => UNREADABLE_RUN_PATH.test(file.path))
        ? newerRelease(activeRun, snapshot.release)
        : null;
    if (newer === null) return makeRunView(context, activeRun, gt);
  }
  const closed = snapshot.run?.status === "closed";
  const finishedWithoutOffer =
    snapshot.run === null &&
    snapshot.release.mergedTag !== undefined &&
    offeredRelease(snapshot.release) === null;
  return makeReleaseView(context, closed || finishedWithoutOffer, gt);
}

export function mergeView(source: MergeSource, review: Review, gt: Translate): MergeView {
  if (source.state === "unavailable") {
    return staticView({ screen: "unavailable", tone: "idle", headline: "" });
  }
  if (source.state === "loading") {
    return staticView({ screen: "loading", tone: "idle", headline: gt`Loading the merge…` });
  }
  if (source.state === "failed") {
    return staticView({
      screen: "load-failed",
      tone: "failed",
      headline: source.error,
      button: { label: gt`Upstream`, detail: gt`Try again`, badge: false },
    });
  }
  if (source.state === "ready") {
    return readyView({ snapshot: source.snapshot, review, reconnecting: source.reconnecting }, gt);
  }
  return staticView({ screen: "unavailable", tone: "idle", headline: "" });
}

export interface StageProps {
  readonly run: Run;
  readonly view: MergeView;
}

export interface ConflictSelection {
  readonly selectedPath: string | null;
  readonly onSelectPath: (path: string | null) => void;
}
