/* oxlint-disable t3code/no-untranslated-copy -- Fake server-authored run content stays English. */
import { ProjectId, ThreadId } from "@t3tools/contracts";
import type {
  Access,
  AiPurpose,
  AiWork,
  Check,
  Checks,
  Item,
  Release,
  Request,
  Run,
  Ship,
  Snapshot,
  Step,
  Stop,
  UnreadableFile,
} from "@t3tools/contracts/plusplus/upstreamMerge";

import { activityText } from "@t3tools/plusplus-extensions/upstreamMergeActivity";

import type { MergeCommandName } from "./mergeState";
import type { Review, ScreenName } from "./mergeView.logic";

const TAG = "v9.9.0";
const PREVIOUS_TAG = "v9.8.0";
const TIME = "2026-12-27T08:00:00.000Z";
const CHECK_STARTED = "2026-12-27T08:01:00.000Z";
const CHECK_ENDED = "2026-12-27T08:03:30.000Z";
const PR_OPENED = "2026-12-27T08:05:00.000Z";
const PR_MERGED = "2026-12-27T09:08:00.000Z";
const FOLDER = "/work/app-sync-v9.9.0";
const LONG_PATH =
  "packages/example-client/src/components/merge-review/very-long-folder-name/UpstreamSynchronizationConflictResolutionDetails.tsx";
const ITEM_KINDS = [
  "both-changed",
  "needs-place",
  "upstream-deleted",
  "fork-test",
  "generated",
] as const;

type ItemState = "you" | "you-finishing" | "ai" | "rule" | "for-ai" | "you-waiting" | "undecided";

const DECIDED_BY: Partial<Record<ItemState, "you" | "ai" | "rule">> = {
  you: "you",
  "you-finishing": "you",
  ai: "ai",
  rule: "rule",
};

export interface MergeFixture {
  readonly snapshot: Snapshot;
  readonly review: Review;
}

export type FixtureName =
  | Exclude<ScreenName, "unavailable" | "loading" | "load-failed">
  | "unreadable"
  | "newer"
  | "ai-two-requests"
  | "ai-answered"
  | "ai-working-resumed"
  | "ai-yours-only"
  | "checks-findings"
  | "checks-pass-warning"
  | "checks-pass-fixed"
  | "ci-findings"
  | "push-fix"
  | "ship-push-warnings"
  | "ship-ci-warnings"
  | "ship-budget-label"
  | "ship-merge-missing-check"
  | "ship-merge-other-sha"
  | "merged-newer"
  | "outside-no-pr"
  | "discard-with-commit"
  | "discard-pr-closed"
  | "removing-stop-work"
  | "removing-folder"
  | "removing-branch"
  | "removing-verify"
  | "removal-locked"
  | "resume-rules"
  | "resume-checks"
  | "resume-ship";

function makeItems(
  states: ReadonlyArray<ItemState> = ["undecided", "undecided", "for-ai", "you", "ai"],
  lockDecisions = true,
): Item[] {
  return states.map((state, index) => {
    const decidedBy = DECIDED_BY[state];
    const assigned = state === "for-ai" ? "ai" : state === "you-waiting" ? "you" : null;
    return {
      path: `src/file-${index + 1}.ts`,
      kind: ITEM_KINDS[index] ?? "both-changed",
      area: "Application",
      title: `Example change ${index + 1}`,
      summary: "A fake upstream change for interface tests.",
      inputs: { base: "sha-base", ours: "sha-ours", theirs: "sha-theirs" },
      changes: [{ id: "change-1", label: "Example change", line: 1 }],
      revision: 1,
      ...(decidedBy === undefined
        ? {}
        : {
            decision: {
              by: decidedBy,
              choice: decidedBy === "you" ? "ours" : "upstream",
              result: "sha-result",
              at: TIME,
            },
          }),
      ...(decidedBy !== undefined && state !== "you-finishing" && lockDecisions
        ? { locked: true as const }
        : {}),
      ...(assigned === null ? {} : { assigned }),
    };
  });
}

function allByYou(lockDecisions = true): Item[] {
  return makeItems(["you", "you", "you", "you", "you"], lockDecisions);
}

function makeRequest(kind: Request["kind"], id: string = kind): Request {
  return {
    id: `request-${id}`,
    kind,
    path: "src/file-3.ts",
    text: kind === "question" ? "Which result should I keep?" : "May I reconsider this choice?",
    options: kind === "question" ? ["Yes, use upstream's", "No, fit my change in"] : [],
    askedAt: TIME,
  };
}

function makeAi(
  purpose: AiPurpose = "items",
  state: AiWork["state"] = "working",
  requests: Request[] = [],
): AiWork {
  return { threadId: ThreadId.make("thread-1"), purpose, state, requests };
}

const LOCAL_CHECK_LABELS: Readonly<Record<string, string>> = {
  check: "Check",
  types: "Types and lint",
  tests: "Tests",
  generated: "Lockfile and generated files",
};

const CI_CHECK_LABELS: Readonly<Record<string, string>> = {
  check: "Check",
  context: "Agent context budget",
  "fork-boundaries": "Fork Boundaries",
};

function makeCheck(
  id: string,
  state: Check["state"],
  labels: Readonly<Record<string, string>> = LOCAL_CHECK_LABELS,
): Check {
  const ended = state === "passed" || state === "failed" || state === "skipped";
  return {
    id,
    label: labels[id] ?? id,
    state,
    ...(state === "queued" ? {} : { startedAt: CHECK_STARTED }),
    ...(ended ? { endedAt: CHECK_ENDED } : {}),
    findings: state === "failed" ? [{ message: "Example failure" }] : [],
    ...(state === "failed" ? { url: `https://example.test/${id}` } : {}),
  };
}

function withFindings(check: Check, findings: Check["findings"]): Check {
  return { ...check, findings };
}

function makeChecks(state: Checks["state"]): Checks {
  if (state === "not-run") return { state, results: [] };
  const states: Check["state"][] =
    state === "failed" ? ["failed", "failed", "passed", "passed"] : [state, state, state, state];
  return {
    state,
    results: ["check", "types", "tests", "generated"].map((id, index) =>
      makeCheck(id, states[index] ?? "queued"),
    ),
  };
}

function makeFacts(merged = false): Run["facts"] {
  const state = merged ? "yes" : "no";
  return {
    "no-conflicts": { state },
    "checks-pass": { state },
    "merge-commit": { state },
    "branch-pushed": { state },
    "pr-open": { state },
    "ci-green": { state },
    "tag-in-main": { state },
  };
}

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    version: 2,
    revision: 1,
    runId: "run-1",
    projectId: ProjectId.make("project-1"),
    tag: TAG,
    previousTag: PREVIOUS_TAG,
    forkCheckoutPath: "/work/app",
    worktreePath: FOLDER,
    branch: `sync/upstream-${TAG}`,
    pins: { baseSha: "sha-base", upstreamSha: "sha-upstream", mergeBaseSha: "sha-merge-base" },
    step: "decide",
    status: "waiting",
    startedAt: TIME,
    stepStartedAt: TIME,
    updatedAt: TIME,
    ...(overrides.step === "rules" ? {} : { files: 12 }),
    estimate: 5,
    items: makeItems(undefined, overrides.step !== undefined && overrides.step !== "decide"),
    checks: makeChecks("not-run"),
    facts: makeFacts(),
    activity: [],
    ...overrides,
  };
}

function makeRelease(overrides: Partial<Release> = {}): Release {
  return {
    state: "ready",
    tag: TAG,
    previousTag: PREVIOUS_TAG,
    publishedAt: TIME,
    notesUrl: "https://example.test/releases/v9.9.0",
    attention: "new",
    checkedAt: TIME,
    trial: {
      baseSha: "sha-base",
      upstreamSha: "sha-upstream",
      commits: 2562,
      filesChanged: 1240,
      filesBoth: 168,
      estimate: 63,
      durationMs: 2000,
    },
    skipped: [],
    ...overrides,
  };
}

function blockedRelease(kind: "history" | "folder" | "tools" | "app-outdated"): Release {
  const messages = {
    history:
      "Part of the history you share with upstream is missing here, so git refuses the merge.",
    folder: "An older merge left its folder or branch here. It has to go first.",
    tools: "Install the missing merge tools.",
    "app-outdated": "Update the app before starting this merge.",
  };
  return makeRelease({
    state: "blocked",
    blocker: { kind, message: messages[kind], fix: "idle" },
  });
}

function makeShip(stage: Ship["stage"]): Ship {
  const pushed = stage !== "push";
  const hasPr = stage !== "push" && stage !== "open-pr";
  const failed = stage === "ci-failed" || stage === "push-fix";
  const passed = stage === "ready" || stage === "pr-closed" || stage === "main-moved";
  const states: Check["state"][] = failed
    ? ["failed", "failed", "passed"]
    : passed
      ? ["passed", "passed", "passed"]
      : ["running", "running", "running"];
  return {
    stage,
    requiredChecks: hasPr
      ? ["check", "context", "fork-boundaries"].map((id, index) =>
          makeCheck(id, states[index] ?? "queued", CI_CHECK_LABELS),
        )
      : [],
    ...(pushed ? { pushedSha: "sha-merge" } : {}),
    ...(hasPr
      ? {
          prNumber: 42,
          prUrl: "https://example.test/pull/42",
          openedAt: PR_OPENED,
        }
      : {}),
  };
}

function fixture(input: {
  readonly run?: Run | null;
  readonly release?: Release;
  readonly access?: Access;
  readonly unreadable?: UnreadableFile[];
  readonly review?: Review;
}): MergeFixture {
  return {
    snapshot: {
      _tag: "snapshot",
      access: input.access ?? "allowed",
      release: input.release ?? makeRelease(),
      run: input.run === undefined ? null : input.run,
      unreadable: input.unreadable ?? [],
    },
    review: input.review ?? null,
  };
}

function runFixture(overrides: Partial<Run>, review: Review = null): MergeFixture {
  return fixture({ run: makeRun(overrides), review });
}

const noRelease = makeRelease({ state: "none", attention: "quiet" });
const mergedItems = makeItems(["you", "ai", "you", "ai", "you"]);
const mergeCommit = {
  sha: "sha-merge",
  parents: ["sha-fork", "sha-upstream"],
  tree: "sha-tree",
} as const;

const workflowWarning: Check["findings"][number] = {
  message:
    "The upstream sync workflow must be disabled in this fork before another push can run it.",
  userOnly: true,
  commands: ["gh workflow disable upstream-sync.yml"],
};

const budgetWarning: Check["findings"][number] = {
  message:
    "The context budget grew. Review the added context, then apply the deliberate override label.",
  userOnly: true,
  commands: ["gh pr edit 42 --add-label agent-context-increase"],
};

const findingChecks: Check[] = [
  withFindings(makeCheck("check", "failed"), [
    {
      path: "src/file-1.ts",
      line: 14,
      message:
        "The merged retry guard still contains conflict markers. Choose the intended retry policy and remove every marker before saving.",
    },
  ]),
  withFindings(makeCheck("types", "failed"), [
    {
      path: LONG_PATH,
      line: 128,
      message:
        "The upstream prop type and the fork's added accessible description disagree. Update the component signature and its callers together.",
    },
    {
      message:
        "The full type check found one more project-wide error that is not attached to a source file.",
    },
  ]),
  makeCheck("tests", "passed"),
  withFindings(makeCheck("generated", "passed"), [workflowWarning]),
];

const ciFindingChecks: Check[] = [
  withFindings(makeCheck("check", "failed", CI_CHECK_LABELS), [
    {
      path: "src/file-2.ts",
      line: 42,
      message:
        "The pull request check rejected the resolved item because its saved result does not match the merge commit.",
    },
  ]),
  withFindings(makeCheck("context", "failed", CI_CHECK_LABELS), [
    {
      path: LONG_PATH,
      message:
        "The context comparison includes this generated report and exceeds the allowed budget by 240 lines.",
    },
    { message: "The budget summary could not be attached to one file." },
  ]),
  withFindings(makeCheck("fork-boundaries", "passed", CI_CHECK_LABELS), [workflowWarning]),
];

const removalFrom = { step: "decide", status: "waiting" } as const;

export const mergeFixtures: Readonly<Record<FixtureName, MergeFixture>> = {
  "no-access": fixture({ access: "denied" }),
  "access-unknown": fixture({ access: "unknown" }),
  idle: fixture({ release: noRelease }),
  rest: fixture({ run: makeRun({ status: "closed" }), release: noRelease }),
  found: fixture({}),
  later: fixture({ release: makeRelease({ attention: "quiet" }) }),
  skipped: fixture({ release: makeRelease({ skipped: [TAG] }) }),
  "release-checking": fixture({ release: makeRelease({ state: "checking" }) }),
  "release-check-failed": fixture({
    release: makeRelease({ state: "failed", error: "Could not reach GitHub." }),
  }),
  "blocked-history": fixture({ release: blockedRelease("history") }),
  "blocked-folder": fixture({ release: blockedRelease("folder") }),
  "blocked-tools": fixture({ release: blockedRelease("tools") }),
  "blocked-app-outdated": fixture({ release: blockedRelease("app-outdated") }),
  rules: runFixture({
    step: "rules",
    status: "running",
    progress: { label: "Checking files", done: 12_400, total: 34_198 },
  }),
  decide: runFixture({}),
  "self-decide": runFixture({ items: allByYou(false) }),
  handoff: runFixture({}, "handoff"),
  "ai-question": runFixture({
    step: "ai",
    items: makeItems(["you", "ai", "for-ai", "for-ai", "you"]),
    ai: makeAi("items", "waiting", [makeRequest("question")]),
  }),
  "ai-working": runFixture({
    step: "ai",
    status: "running",
    items: makeItems(["you", "ai", "for-ai", "for-ai", "you"]),
    ai: makeAi(),
  }),
  "ai-reopen": runFixture({
    step: "ai",
    items: makeItems(["you", "ai", "for-ai", "for-ai", "you"]),
    ai: makeAi("items", "waiting", [makeRequest("reopen")]),
  }),
  "yours-to-decide": runFixture({
    step: "ai",
    items: makeItems(["you", "ai", "for-ai", "you-finishing", "you"]),
    ai: makeAi(),
  }),
  "ai-stopped": runFixture({
    step: "ai",
    status: "stopped",
    items: makeItems(["you", "ai", "for-ai", "for-ai", "you"]),
    ai: makeAi("items", "stopped"),
    stop: {
      step: "ai",
      code: "ai",
      lines: ["error: AI ended early"],
      action: "retry",
      hasOutput: true,
    },
  }),
  "ai-two-requests": runFixture({
    step: "ai",
    items: makeItems(["you", "ai", "for-ai", "for-ai", "you"]),
    ai: makeAi("items", "waiting", [
      makeRequest("question", "first"),
      {
        ...makeRequest("question", "second"),
        path: "src/file-4.ts",
        text: "Should the generated client keep the fork's retry policy?",
        options: ["Keep the fork retry policy", "Use the upstream retry policy"],
      },
    ]),
  }),
  "ai-answered": runFixture({
    step: "ai",
    items: mergedItems,
    ai: makeAi("items", "finished", [
      {
        ...makeRequest("question"),
        answer: { value: "Yes, use upstream's", at: TIME },
      },
      {
        ...makeRequest("reopen"),
        answer: { value: "keep", at: TIME },
      },
    ]),
  }),
  "ai-working-resumed": runFixture({
    step: "ai",
    status: "running",
    items: makeItems(["you", "ai", "for-ai", "for-ai", "you"]),
    ai: makeAi(),
    activity: [{ at: TIME, by: "app", text: "AI work resumed from the saved merge state." }],
  }),
  "ai-yours-only": runFixture({
    step: "ai",
    items: makeItems(["you", "ai", "you", "you-finishing", "you"]),
    ai: makeAi("items", "waiting"),
  }),
  checks: runFixture({ step: "checks", items: mergedItems }),
  "checks-running": runFixture({
    step: "checks",
    status: "running",
    items: mergedItems,
    checks: makeChecks("running"),
  }),
  "checks-failed": runFixture({
    step: "checks",
    items: mergedItems,
    checks: makeChecks("failed"),
    ai: makeAi("items", "finished"),
  }),
  "self-checks": runFixture({ step: "checks", items: allByYou(), checks: makeChecks("failed") }),
  "ai-fixing-checks": runFixture({
    step: "checks",
    status: "running",
    items: allByYou(),
    checks: { ...makeChecks("failed"), state: "running", fixed: { you: 0, ai: 0 } },
    ai: makeAi("checks"),
  }),
  "checks-pass": runFixture({ step: "checks", items: mergedItems, checks: makeChecks("passed") }),
  "checks-findings": runFixture({
    step: "checks",
    items: mergedItems,
    checks: { state: "failed", results: findingChecks },
    ai: makeAi("items", "finished"),
  }),
  "checks-pass-warning": runFixture({
    step: "checks",
    items: mergedItems,
    checks: {
      state: "passed",
      results: [
        makeCheck("check", "passed"),
        makeCheck("types", "passed"),
        makeCheck("tests", "passed"),
        withFindings(makeCheck("generated", "passed"), [workflowWarning]),
      ],
    },
  }),
  "checks-pass-fixed": runFixture({
    step: "checks",
    items: mergedItems,
    checks: { ...makeChecks("passed"), fixed: { you: 1, ai: 2 } },
    ai: makeAi("checks", "finished"),
  }),
  complete: runFixture({
    step: "commit",
    items: mergedItems,
    checks: makeChecks("passed"),
    commit: mergeCommit,
  }),
  "self-complete": runFixture({
    step: "commit",
    items: allByYou(),
    checks: makeChecks("passed"),
    commit: mergeCommit,
  }),
  "ship-push": runFixture({
    step: "ship",
    items: mergedItems,
    checks: makeChecks("passed"),
    commit: mergeCommit,
    ship: makeShip("push"),
  }),
  "self-ship": runFixture({
    step: "ship",
    items: allByYou(),
    checks: makeChecks("passed"),
    commit: mergeCommit,
    ship: makeShip("push"),
  }),
  "push-refused": runFixture({
    step: "ship",
    status: "stopped",
    items: mergedItems,
    commit: mergeCommit,
    ship: makeShip("push"),
    stop: {
      step: "ship",
      code: "github",
      lines: ["error: push refused"],
      action: "retry",
      hasOutput: true,
    },
  }),
  "ship-pr": runFixture({
    step: "ship",
    items: mergedItems,
    commit: mergeCommit,
    ship: makeShip("open-pr"),
  }),
  "pr-refused": runFixture({
    step: "ship",
    status: "stopped",
    items: mergedItems,
    commit: mergeCommit,
    ship: makeShip("open-pr"),
    stop: {
      step: "ship",
      code: "github",
      lines: ["error: pull request refused"],
      action: "retry",
      hasOutput: false,
    },
  }),
  "pr-closed": runFixture({
    step: "ship",
    items: mergedItems,
    commit: mergeCommit,
    ship: makeShip("pr-closed"),
  }),
  "ship-ci": runFixture({
    step: "ship",
    status: "running",
    items: mergedItems,
    commit: mergeCommit,
    ship: makeShip("ci"),
  }),
  "ci-failed": runFixture({
    step: "ship",
    items: mergedItems,
    commit: mergeCommit,
    ship: makeShip("ci-failed"),
  }),
  "ci-findings": runFixture({
    step: "ship",
    items: mergedItems,
    checks: makeChecks("passed"),
    commit: mergeCommit,
    ship: { ...makeShip("ci-failed"), requiredChecks: ciFindingChecks },
    ai: makeAi("ci", "finished"),
  }),
  "push-fix": runFixture({
    step: "ship",
    items: mergedItems,
    checks: { ...makeChecks("passed"), fixed: { you: 0, ai: 2 } },
    commit: { ...mergeCommit, sha: "sha-merge-fix" },
    ship: { ...makeShip("push-fix"), pushedSha: "sha-merge" },
    ai: makeAi("ci", "finished"),
  }),
  "ship-push-warnings": runFixture({
    step: "ship",
    items: mergedItems,
    checks: makeChecks("passed"),
    commit: mergeCommit,
    ship: {
      ...makeShip("open-pr"),
      requiredChecks: [
        withFindings(makeCheck("check", "passed", CI_CHECK_LABELS), [workflowWarning]),
        makeCheck("context", "queued", CI_CHECK_LABELS),
        makeCheck("fork-boundaries", "queued", CI_CHECK_LABELS),
      ],
    },
  }),
  "ship-ci-warnings": runFixture({
    step: "ship",
    status: "running",
    items: mergedItems,
    checks: makeChecks("passed"),
    commit: mergeCommit,
    ship: {
      ...makeShip("ci"),
      requiredChecks: [
        withFindings(makeCheck("check", "running", CI_CHECK_LABELS), [workflowWarning]),
        makeCheck("context", "queued", CI_CHECK_LABELS),
        makeCheck("fork-boundaries", "queued", CI_CHECK_LABELS),
      ],
    },
  }),
  "ship-budget-label": runFixture({
    step: "ship",
    items: mergedItems,
    checks: makeChecks("passed"),
    commit: mergeCommit,
    ship: {
      ...makeShip("ci-failed"),
      requiredChecks: [
        makeCheck("check", "passed", CI_CHECK_LABELS),
        withFindings(makeCheck("context", "failed", CI_CHECK_LABELS), [budgetWarning]),
        makeCheck("fork-boundaries", "passed", CI_CHECK_LABELS),
      ],
    },
  }),
  "ship-merge-missing-check": runFixture({
    step: "ship",
    items: mergedItems,
    checks: makeChecks("passed"),
    commit: mergeCommit,
    ship: {
      ...makeShip("ready"),
      requiredChecks: [
        makeCheck("check", "passed", CI_CHECK_LABELS),
        makeCheck("context", "passed", CI_CHECK_LABELS),
      ],
    },
  }),
  "ship-merge-other-sha": runFixture({
    step: "ship",
    items: mergedItems,
    checks: makeChecks("passed"),
    commit: { ...mergeCommit, sha: "sha-merge-newer" },
    ship: { ...makeShip("ready"), pushedSha: "sha-merge" },
  }),
  "ship-merge": runFixture({
    step: "ship",
    items: mergedItems,
    commit: mergeCommit,
    ship: makeShip("ready"),
  }),
  "merge-refused": runFixture({
    step: "ship",
    status: "stopped",
    items: mergedItems,
    commit: mergeCommit,
    ship: makeShip("ready"),
    stop: {
      step: "ship",
      code: "github",
      lines: ["error: merge refused"],
      action: "retry",
      hasOutput: false,
    },
  }),
  "main-moved": runFixture({
    step: "ship",
    status: "stopped",
    items: mergedItems,
    commit: mergeCommit,
    ship: makeShip("main-moved"),
    stop: {
      step: "ship",
      code: "github",
      lines: ["error: main moved"],
      action: "rebuild",
      hasOutput: false,
    },
  }),
  merged: runFixture({
    step: "land",
    status: "done",
    items: mergedItems,
    commit: mergeCommit,
    ship: { ...makeShip("ready"), mergedAt: PR_MERGED },
    facts: makeFacts(true),
    ai: makeAi("items", "finished"),
  }),
  "merged-newer": fixture({
    run: makeRun({
      step: "land",
      status: "done",
      items: mergedItems,
      commit: mergeCommit,
      ship: { ...makeShip("ready"), mergedAt: PR_MERGED },
      facts: makeFacts(true),
      ai: makeAi("items", "finished"),
    }),
    release: makeRelease({ tag: "v9.10.0", previousTag: TAG }),
  }),
  "self-merged": runFixture({
    step: "land",
    status: "done",
    items: allByYou(),
    commit: mergeCommit,
    ship: makeShip("ready"),
    facts: makeFacts(true),
  }),
  outside: runFixture({
    step: "land",
    status: "done",
    items: mergedItems,
    commit: mergeCommit,
    facts: makeFacts(true),
    outside: true,
  }),
  "outside-no-pr": runFixture({
    step: "land",
    status: "done",
    items: mergedItems,
    checks: makeChecks("passed"),
    commit: mergeCommit,
    facts: {
      ...makeFacts(true),
      "branch-pushed": { state: "no", evidence: "No merge branch was found on origin." },
      "pr-open": { state: "no", evidence: "No pull request was found for this merge." },
      "ci-green": { state: "unknown", evidence: "No pull request checks were available." },
    },
    outside: true,
  }),
  stopped: runFixture({
    step: "rules",
    status: "stopped",
    stop: {
      step: "rules",
      code: "git",
      lines: ["fatal: example failure"],
      action: "retry",
      hasOutput: true,
    },
  }),
  resume: runFixture({ step: "checks", status: "interrupted", items: mergedItems }),
  "resume-rules": runFixture({
    step: "rules",
    status: "interrupted",
    progress: { label: "Checking files", done: 12_400, total: 34_198 },
  }),
  "resume-checks": runFixture({
    step: "checks",
    status: "interrupted",
    items: mergedItems,
    checks: makeChecks("running"),
    ai: makeAi("items", "finished"),
  }),
  "resume-ship": runFixture({
    step: "ship",
    status: "interrupted",
    items: mergedItems,
    checks: makeChecks("passed"),
    commit: mergeCommit,
    ship: makeShip("ci"),
    facts: {
      ...makeFacts(),
      "no-conflicts": { state: "yes" },
      "checks-pass": { state: "yes" },
      "merge-commit": { state: "yes" },
      "branch-pushed": { state: "yes" },
      "pr-open": { state: "yes" },
    },
  }),
  discard: runFixture({}, "discard"),
  "discard-with-commit": runFixture(
    {
      step: "commit",
      items: mergedItems,
      checks: makeChecks("passed"),
      commit: mergeCommit,
      ai: makeAi("items", "finished"),
    },
    "discard",
  ),
  "discard-pr-closed": runFixture(
    {
      step: "ship",
      items: mergedItems,
      checks: makeChecks("passed"),
      commit: mergeCommit,
      ship: makeShip("pr-closed"),
      facts: { ...makeFacts(), "branch-pushed": { state: "yes" } },
      ai: makeAi("items", "finished"),
    },
    "discard",
  ),
  "discard-removing": runFixture({
    status: "removing",
    removal: { reason: "discard", stage: "folder", from: { step: "decide", status: "waiting" } },
  }),
  "discard-gone": runFixture({ status: "discarded" }),
  "removing-stop-work": runFixture({
    status: "removing",
    removal: { reason: "discard", stage: "stop-work", from: removalFrom },
  }),
  "removing-folder": runFixture({
    status: "removing",
    removal: { reason: "discard", stage: "folder", from: removalFrom },
  }),
  "removing-branch": runFixture({
    status: "removing",
    removal: { reason: "discard", stage: "branch", from: removalFrom },
  }),
  "removing-verify": runFixture({
    status: "removing",
    removal: { reason: "discard", stage: "verify", from: removalFrom },
  }),
  "removal-locked": runFixture({
    status: "removing",
    removal: {
      reason: "discard",
      stage: "folder",
      from: removalFrom,
      error: "Example process (PID 4242) is holding the generated module open.",
      lockedPath: `${FOLDER}/node_modules/example-generated/locked-module.dll`,
    },
  }),
  "removal-failed": runFixture({
    status: "removing",
    removal: {
      reason: "discard",
      stage: "folder",
      from: { step: "decide", status: "waiting" },
      error: "The folder is locked.",
      lockedPath: FOLDER,
    },
  }),
  unreadable: fixture({
    release: noRelease,
    unreadable: [
      { path: "/work/state/upstream-merge/runs/run-1/run.json", error: "Invalid run file." },
    ],
  }),
  newer: fixture({
    run: makeRun({
      step: "ship",
      items: mergedItems,
      commit: mergeCommit,
      ship: makeShip("open-pr"),
    }),
    release: makeRelease({ tag: "v9.10.0", previousTag: TAG }),
  }),
};

export const keptBranch = "keep-08bd351";

/** What a Rebuild and the work after it write, oldest first. */
export const rebuiltActivity: Run["activity"] = [
  "The merge folder is ready.",
  activityText.folderSaved(keptBranch, "/work/app"),
  activityText.carriedOver(keptBranch, 1, "src/file-7.ts"),
  activityText.unfinishedWork(keptBranch, `src/file-1.ts, ${LONG_PATH}`),
  activityText.unclearFiles(keptBranch, LONG_PATH),
  "Your decision for src/file-4.ts was restored, because AI changed it.",
  "AI updated src/file-5.ts.",
  `AI updated ${LONG_PATH}.`,
  "src/file-2.ts is open again, because its inputs changed.",
  "The results were written again after a cut-off save.",
  "AI updated src/file-3.ts.",
  "origin/main moved on from sha-base, where this merge starts.",
  activityText.labelMissing("sync", "gh pr edit 7 -R example/app --add-label sync"),
  "AI updated src/file-6.ts.",
].map((text, index) => ({
  at: `2026-12-27T08:${String(index * 4).padStart(2, "0")}:00.000Z`,
  by: "app" as const,
  text,
}));

export const folderCommit = "0123456789abcdef0123456789abcdef01234567";
export const folderConfirmationSnapshot: Snapshot = (() => {
  const original = mergeFixtures["blocked-folder"].snapshot;
  const blocker = original.release.blocker;
  if (blocker === undefined) throw new Error("folder fixture needs a blocker");
  return {
    ...original,
    release: {
      ...original.release,
      blocker: {
        ...blocker,
        files: ["package.json", "src/local.ts"],
        fileCount: 2,
        commits: [folderCommit],
      },
    },
  };
})();

/** A state only a command can end, with the commands the server accepts there. */
interface StopState {
  readonly name: string;
  readonly run: Run;
  readonly accepts: ReadonlyArray<MergeCommandName>;
}

const STOP_ACTIONS: ReadonlyArray<Stop["action"]> = ["retry", "rebuild", "none"];
const WORK_STEPS: ReadonlyArray<Step> = ["rules", "decide", "ai", "checks", "commit"];
const SHIP_STAGES: ReadonlyArray<Ship["stage"]> = [
  "push",
  "push-fix",
  "open-pr",
  "ci",
  "ci-failed",
  "pr-closed",
  "ready",
  "main-moved",
];
const REMOVAL_STAGES = ["stop-work", "folder", "branch", "verify"] as const;

/** What a run holds once it has reached a step before shipping. */
function reached(step: Step): Partial<Run> {
  if (step === "rules" || step === "decide") return { step };
  if (step === "ai") {
    return {
      step,
      items: makeItems(["you", "ai", "for-ai", "for-ai", "you"]),
      ai: makeAi("items", "stopped"),
    };
  }
  if (step === "checks") return { step, items: mergedItems, checks: makeChecks("failed") };
  return { step, items: mergedItems, checks: makeChecks("passed"), commit: mergeCommit };
}

function shipped(stage: Ship["stage"]): Partial<Run> {
  return { ...reached("commit"), step: "ship", ship: makeShip(stage) };
}

/** A rebuild after a push keeps the branch on origin. */
function rebuiltAfterPush(step: Step): Partial<Run> {
  return { ...reached(step), ship: { ...makeShip("push-fix"), requiredChecks: [] } };
}

function withDiscard(run: Run, accepts: ReadonlyArray<MergeCommandName>): MergeCommandName[] {
  const onOrigin = run.ship?.pushedSha !== undefined && run.ship.stage !== "pr-closed";
  return onOrigin ? [...accepts] : [...accepts, "discard"];
}

function stoppedState(name: string, overrides: Partial<Run>, action: Stop["action"]): StopState {
  const step = overrides.step ?? "rules";
  const stop: Stop = {
    step,
    code: "tool",
    lines: ["error: example failure"],
    action,
    hasOutput: false,
  };
  const run = makeRun({ ...overrides, status: "stopped", stop });
  const accepts: MergeCommandName[] = [
    "rebuild",
    ...(action === "retry" ? (["continueRun"] as const) : []),
    ...(step === "ai" ? (["takeBack"] as const) : []),
  ];
  return { name: `stopped-${name}-${action}`, run, accepts: withDiscard(run, accepts) };
}

function interruptedState(name: string, overrides: Partial<Run>): StopState {
  const run = makeRun({ ...overrides, status: "interrupted" });
  return { name: `interrupted-${name}`, run, accepts: withDiscard(run, ["continueRun"]) };
}

function failedRemovalStates(stage: (typeof REMOVAL_STAGES)[number]): StopState[] {
  return (["discard", "close"] as const).map((reason) => ({
    name: `removal-failed-${reason}-${stage}`,
    run: makeRun({
      status: "removing",
      removal: { reason, stage, from: removalFrom, error: "The folder is locked." },
    }),
    accepts: ["continueRun"],
  }));
}

const checksFix: Partial<Run> = { ...reached("checks"), ai: makeAi("checks", "stopped") };
const ciFix: Partial<Run> = { ...shipped("ci-failed"), ai: makeAi("ci", "stopped") };
/** The folder can turn out broken while the thread still works. */
const aiStillWorking: Partial<Run> = { ...reached("ai"), ai: makeAi() };

/** A commit made outside the app changed a locked choice, with the lines the server writes. */
function lockedChangeState(): StopState {
  const run = makeRun({ ...reached("ai"), status: "stopped" });
  const commit = mergeCommit.sha;
  const stop: Stop = {
    step: "ai",
    code: "git",
    lines: [
      `The commit ${commit} changes files you decided or kept:`,
      "apps/server/src/ws.ts",
      "Try again accepts the commit as it is.",
      `Keep it on another branch: \`git -C "${run.worktreePath}" branch <name> ${commit}\`.`,
      `Then point the branch back: \`git -C "${run.worktreePath}" reset --keep ${run.pins.baseSha}\`.`,
      "Or discard the merge if you do not need the commit.",
    ],
    action: "retry",
    hasOutput: false,
  };
  return {
    name: "stopped-ai-git-retry",
    run: { ...run, stop },
    accepts: withDiscard(run, ["continueRun", "rebuild", "takeBack"]),
  };
}

export const STOP_STATES: ReadonlyArray<StopState> = [
  lockedChangeState(),
  ...STOP_ACTIONS.flatMap((action) => [
    ...WORK_STEPS.map((step) => stoppedState(step, reached(step), action)),
    ...SHIP_STAGES.map((stage) => stoppedState(`ship-${stage}`, shipped(stage), action)),
    stoppedState("rules-after-push", rebuiltAfterPush("rules"), action),
    stoppedState("checks-after-push", rebuiltAfterPush("checks"), action),
    stoppedState("checks-fix", checksFix, action),
    stoppedState("ci-fix", ciFix, action),
    stoppedState("ai-working", aiStillWorking, action),
  ]),
  ...WORK_STEPS.map((step) => interruptedState(step, reached(step))),
  ...SHIP_STAGES.map((stage) => interruptedState(`ship-${stage}`, shipped(stage))),
  interruptedState("checks-fix", checksFix),
  interruptedState("ci-fix", ciFix),
  ...REMOVAL_STAGES.flatMap(failedRemovalStates),
  { name: "waiting-main-moved", run: makeRun(shipped("main-moved")), accepts: ["rebuild"] },
];
