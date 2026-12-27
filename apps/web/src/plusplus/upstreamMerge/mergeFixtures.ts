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
  UnreadableFile,
} from "@t3tools/contracts/plusplus/upstreamMerge";

import type { Review, ScreenName } from "./mergeView.logic";

const TAG = "v9.9.0";
const PREVIOUS_TAG = "v9.8.0";
const TIME = "2026-12-27T08:00:00.000Z";
const FOLDER = "/work/app-sync-v9.9.0";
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
  | "newer";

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

function makeRequest(kind: Request["kind"]): Request {
  return {
    id: `request-${kind}`,
    kind,
    path: "src/file-3.ts",
    text: kind === "question" ? "Which result should I keep?" : "May I reconsider this choice?",
    options: kind === "question" ? ["Keep mine", "Use upstream"] : [],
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

function makeCheck(id: string, state: Check["state"]): Check {
  return {
    id,
    label: id === "check-1" ? "Check" : "Types",
    state,
    findings: state === "failed" ? [{ message: "Example failure" }] : [],
    ...(state === "failed" ? { url: `https://example.test/${id}` } : {}),
  };
}

function makeChecks(state: Checks["state"]): Checks {
  if (state === "not-run") return { state, results: [] };
  const resultState = state === "running" ? "running" : state === "passed" ? "passed" : "failed";
  return { state, results: [makeCheck("check-1", resultState), makeCheck("check-2", resultState)] };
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
    folder: "The folder of a discarded merge is still here and has to go first.",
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
  const checkState = stage === "ci-failed" ? "failed" : stage === "ready" ? "passed" : "running";
  return {
    stage,
    requiredChecks: hasPr
      ? [makeCheck("check-1", checkState), makeCheck("check-2", checkState)]
      : [],
    ...(pushed ? { pushedSha: "sha-merge" } : {}),
    ...(hasPr ? { prNumber: 42, prUrl: "https://example.test/pull/42" } : {}),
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
    ship: makeShip("ready"),
    facts: makeFacts(true),
    ai: makeAi("items", "finished"),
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
  discard: runFixture({}, "discard"),
  "discard-removing": runFixture({
    status: "removing",
    removal: { reason: "discard", stage: "folder", from: { step: "decide", status: "waiting" } },
  }),
  "discard-gone": runFixture({ status: "discarded" }),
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
