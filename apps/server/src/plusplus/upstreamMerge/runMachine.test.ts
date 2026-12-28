import { ProjectId, ThreadId } from "@t3tools/contracts";
import type {
  Item,
  Release,
  Request,
  Run,
  Status,
  Step,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import { describe, expect, it } from "@effect/vitest";

import {
  acceptCommand,
  applyOutcome,
  applyRestart,
  checkAccess,
  checkProjectCommand,
  checkRunCommand,
  createRun,
  type ProjectCommand,
  type RunCommand,
} from "./runMachine.ts";

const NOW = "2026-01-02T00:00:00.000Z";
const BEFORE = "2026-01-01T00:00:00.000Z";
const projectId = ProjectId.make("project");
const runId = "run-1";
const path = "a.ts";

const STEPS: ReadonlyArray<Step> = ["rules", "decide", "ai", "checks", "commit", "ship", "land"];
const STATUSES: ReadonlyArray<Status> = [
  "running",
  "waiting",
  "stopped",
  "interrupted",
  "done",
  "removing",
  "discarded",
  "closed",
];

const release: Release = {
  state: "ready",
  tag: "v1.2.3",
  previousTag: "v1.2.2",
  attention: "new",
  skipped: [],
  trial: {
    baseSha: "base",
    upstreamSha: "up",
    commits: 1,
    filesChanged: 1,
    filesBoth: 1,
    estimate: 7,
    durationMs: 1,
  },
};

const newRun = createRun({
  runId,
  projectId,
  forkCheckoutPath: "/repos/fork",
  tag: "v1.2.3",
  release,
  pins: { baseSha: "base", upstreamSha: "up", mergeBaseSha: "mb" },
  now: BEFORE,
});

const undecided: Item = {
  path,
  kind: "both-changed",
  area: "web",
  title: "t",
  summary: "s",
  inputs: { base: "b", ours: "o", theirs: "t" },
  changes: [],
  revision: 3,
};
const decided: Item = {
  ...undecided,
  decision: { by: "you", choice: "ours", result: "r", at: BEFORE },
};
const locked: Item = { ...decided, locked: true };

const question: Request = {
  id: "q",
  kind: "question",
  path,
  text: "?",
  options: ["Yes"],
  askedAt: BEFORE,
};
const reopen: Request = { ...question, id: "r", kind: "reopen", options: [] };
const ai = (...requests: Array<Request>): NonNullable<Run["ai"]> => ({
  threadId: ThreadId.make("thread"),
  purpose: "items",
  state: "working",
  requests,
});

const stop: NonNullable<Run["stop"]> = {
  step: "rules",
  code: "git",
  lines: ["fatal: x"],
  action: "retry",
  hasOutput: true,
};
const removal: NonNullable<Run["removal"]> = {
  reason: "discard",
  stage: "folder",
  from: { step: "decide", status: "waiting" },
  error: "locked",
};
const commit: NonNullable<Run["commit"]> = { sha: "c1", parents: ["base", "up"], tree: "tree" };
const passed: Run["checks"] = { state: "passed", results: [] };
const failed: Run["checks"] = { state: "failed", results: [] };
const green = {
  id: "Check",
  label: "Check",
  state: "passed",
  findings: [],
} as const;
const ship = (
  stage: NonNullable<Run["ship"]>["stage"],
  extra: Partial<NonNullable<Run["ship"]>> = {},
): NonNullable<Run["ship"]> => ({ stage, requiredChecks: [], ...extra });

const command = <Name extends RunCommand["name"]>(name: Name, extra: object = {}): RunCommand =>
  ({ name, input: { runId, ...extra } }) as RunCommand;

type Allowed = Partial<Record<Status, ReadonlyArray<Step>>>;
interface Row {
  readonly title: string;
  readonly command: RunCommand;
  readonly run: Partial<Run>;
  readonly allowed: Allowed;
}

const all = STEPS;
const fromDecide: ReadonlyArray<Step> = ["decide", "ai", "checks", "commit", "ship", "land"];
const notAi: ReadonlyArray<Step> = ["rules", "decide", "checks", "commit", "ship", "land"];
const beforePush: Allowed = { running: all, waiting: all, stopped: all, interrupted: all };
const decide = { path, revision: 3, decision: { choice: "ours" } };

const row = (title: string, rowCommand: RunCommand, run: Partial<Run>, allowed: Allowed): Row => ({
  title,
  command: rowCommand,
  run,
  allowed,
});

const rows: ReadonlyArray<Row> = [
  row(
    "itemContent",
    command("itemContent", { path }),
    { items: [locked] },
    {
      running: fromDecide,
      waiting: fromDecide,
      stopped: fromDecide,
      interrupted: fromDecide,
      done: fromDecide,
    },
  ),
  row(
    "decide",
    command("decide", decide),
    { items: [undecided] },
    {
      waiting: ["decide", "ai"],
      running: ["ai"],
    },
  ),
  row(
    "decideMany",
    command("decideMany", { paths: [path], choice: "ai" }),
    { items: [undecided] },
    {
      waiting: ["decide"],
    },
  ),
  row(
    "finishItem",
    command("finishItem", { path }),
    { items: [decided] },
    {
      running: ["ai"],
      waiting: ["ai"],
    },
  ),
  row("handToAi", command("handToAi"), { items: [undecided] }, { waiting: ["decide"] }),
  row(
    "answerRequest",
    command("answerRequest", { requestId: "q", answer: "Yes" }),
    { ai: ai(question) },
    { running: all, waiting: all },
  ),
  row("takeBack", command("takeBack"), {}, { stopped: ["ai"] }),
  row(
    "continueToChecks",
    command("continueToChecks"),
    { items: [decided] },
    {
      waiting: ["decide"],
    },
  ),
  row("runChecks", command("runChecks"), { items: [decided] }, { waiting: ["ai", "checks"] }),
  row(
    "saveFix after checks",
    command("saveFix", { files: [] }),
    { checks: failed },
    {
      waiting: ["checks"],
    },
  ),
  row(
    "saveFix after CI",
    command("saveFix", { files: [] }),
    { checks: passed, ship: ship("ci-failed") },
    { waiting: ["ship"] },
  ),
  row(
    "askAiToFix after checks",
    command("askAiToFix"),
    { checks: failed },
    {
      waiting: ["checks"],
    },
  ),
  row(
    "askAiToFix after CI",
    command("askAiToFix"),
    { ship: ship("ci-failed") },
    {
      waiting: ["ship"],
    },
  ),
  row("commit", command("commit"), { checks: passed }, { waiting: ["checks"] }),
  row("continueToShip", command("continueToShip"), { commit }, { waiting: ["commit"] }),
  row(
    "push",
    command("push", { sha: "c1" }),
    { checks: passed, commit, ship: ship("push") },
    {
      waiting: ["ship"],
    },
  ),
  row(
    "push of a fix",
    command("push", { sha: "c1" }),
    { checks: passed, commit, ship: ship("push-fix", { pushedSha: "c0" }) },
    { waiting: ["ship"] },
  ),
  row(
    "openPullRequest",
    command("openPullRequest"),
    { ship: ship("open-pr") },
    {
      waiting: ["ship"],
    },
  ),
  row(
    "openPullRequest after a closed one",
    command("openPullRequest"),
    { ship: ship("pr-closed") },
    { waiting: ["ship"] },
  ),
  row(
    "mergeIntoMain",
    command("mergeIntoMain", { sha: "c1" }),
    { ship: ship("ready", { pushedSha: "c1", requiredChecks: [green] }) },
    { waiting: ["ship"] },
  ),
  row("cancel", command("cancel"), {}, { running: notAi }),
  row(
    "continueRun",
    command("continueRun"),
    { stop, removal },
    {
      interrupted: all,
      stopped: all,
      removing: all,
    },
  ),
  row("rebuild", command("rebuild"), {}, { stopped: all }),
  row(
    "rebuild after main moved",
    command("rebuild"),
    { ship: ship("main-moved") },
    {
      stopped: all,
      waiting: ["ship"],
    },
  ),
  row("discard", command("discard"), {}, beforePush),
  row("discard after push", command("discard"), { ship: ship("ci", { pushedSha: "c1" }) }, {}),
  row(
    "discard after a closed pull request",
    command("discard"),
    { ship: ship("pr-closed", { pushedSha: "c1" }) },
    beforePush,
  ),
  row("close", command("close"), {}, { done: all, discarded: all }),
  row("markSeen", command("markSeen"), {}, { done: all }),
  row(
    "stopOutput",
    command("stopOutput"),
    { stop },
    {
      running: all,
      waiting: all,
      stopped: all,
      interrupted: all,
      done: all,
      removing: all,
      discarded: all,
    },
  ),
];

const at = (step: Step, status: Status, extra: Partial<Run> = {}): Run => ({
  ...newRun,
  ...extra,
  step,
  status,
});

describe("checkRunCommand", () => {
  it.each(rows)("$title is allowed exactly where the table says", (entry) => {
    for (const status of STATUSES) {
      for (const step of STEPS) {
        const failure = checkRunCommand(entry.command, at(step, status, entry.run));
        const expected = entry.allowed[status]?.includes(step) === true;
        expect({ step, status, code: failure?.code }).toEqual({
          step,
          status,
          code: expected ? undefined : "invalid_state",
        });
      }
    }
  });

  const code = (rowCommand: RunCommand, run: Run) => checkRunCommand(rowCommand, run)?.code;

  it("refuses moved items and heads as stale, and locked items as locked", () => {
    const deciding = at("decide", "waiting", { items: [undecided] });
    expect(code(command("decide", { ...decide, revision: 2 }), deciding)).toBe("stale");
    for (const step of ["decide", "ai"] as const) {
      const run = at(step, "waiting", { items: [locked] });
      expect(code(command("decide", decide), run)).toBe("locked");
    }
    expect(code(command("finishItem", { path }), at("ai", "waiting", { items: [locked] }))).toBe(
      "locked",
    );
    const pushing = at("ship", "waiting", { checks: passed, commit, ship: ship("push") });
    expect(code(command("push", { sha: "old" }), pushing)).toBe("stale");
    const ready = ship("ready", { pushedSha: "c1", requiredChecks: [green] });
    expect(
      code(command("mergeIntoMain", { sha: "old" }), at("ship", "waiting", { ship: ready })),
    ).toBe("stale");
  });

  it.each<[string, RunCommand, Run]>([
    [
      "finishItem without a decision",
      command("finishItem", { path }),
      at("ai", "waiting", { items: [undecided] }),
    ],
    [
      "handToAi with nothing left",
      command("handToAi"),
      at("decide", "waiting", { items: [decided] }),
    ],
    [
      "continueToChecks with items left",
      command("continueToChecks"),
      at("decide", "waiting", { items: [undecided] }),
    ],
    [
      "runChecks with items left",
      command("runChecks"),
      at("ai", "waiting", { items: [undecided] }),
    ],
    [
      "runChecks with an open request",
      command("runChecks"),
      at("ai", "waiting", { ai: ai(reopen) }),
    ],
    [
      "commit before the checks pass",
      command("commit"),
      at("checks", "waiting", { checks: failed }),
    ],
    [
      "push before the checks pass",
      command("push", { sha: "c1" }),
      at("ship", "waiting", { checks: failed, commit, ship: ship("push") }),
    ],
    [
      "merge before CI is green",
      command("mergeIntoMain", { sha: "c1" }),
      at("ship", "waiting", { ship: ship("ci", { pushedSha: "c1" }) }),
    ],
    [
      "merge without required checks",
      command("mergeIntoMain", { sha: "c1" }),
      at("ship", "waiting", { ship: ship("ready", { pushedSha: "c1" }) }),
    ],
    [
      "continueRun when a rebuild is needed",
      command("continueRun"),
      at("rules", "stopped", { stop: { ...stop, action: "rebuild" } }),
    ],
    ["continueRun during a removal", command("continueRun"), at("rules", "removing")],
    [
      "discard of a branch pushed elsewhere",
      command("discard"),
      at("commit", "waiting", { facts: { ...newRun.facts, "branch-pushed": { state: "yes" } } }),
    ],
    [
      "an unknown request",
      command("answerRequest", { requestId: "x", answer: "Yes" }),
      at("ai", "waiting", { ai: ai(question) }),
    ],
    [
      "an answer that is no option",
      command("answerRequest", { requestId: "q", answer: "No" }),
      at("ai", "waiting", { ai: ai(question) }),
    ],
    [
      "an answered request",
      command("answerRequest", { requestId: "q", answer: "Yes" }),
      at("ai", "waiting", { ai: ai({ ...question, answer: { value: "Yes", at: BEFORE } }) }),
    ],
  ])("refuses %s", (_title, rowCommand, run) => {
    expect(code(rowCommand, run)).toBe("invalid_state");
  });

  it.each([
    ["q", "leave-to-me", undefined],
    ["r", "ai", undefined],
    ["r", "keep", undefined],
    ["r", "me", undefined],
    ["r", "leave-to-me", "invalid_state"],
  ])("answers request %s with %s", (requestId, answer, expected) => {
    const run = at("ai", "waiting", { ai: ai(question, reopen) });
    expect(code(command("answerRequest", { requestId, answer }), run)).toBe(expected);
  });
});

describe("checkProjectCommand", () => {
  const check = (projectCommand: ProjectCommand, state: Partial<Release>, run: Run | null = null) =>
    checkProjectCommand(projectCommand, { release: { ...release, ...state }, run })?.code;
  const start: ProjectCommand = { name: "start", input: { projectId, tag: "v1.2.3" } };
  const fix = (kind: "history" | "folder" | "tools"): ProjectCommand => ({
    name: "fixBlocker",
    input: { projectId, kind },
  });
  const blocker = (
    kind: "history" | "tools",
    state: "idle" | "running" | "failed",
  ): Partial<Release> => ({ state: "blocked", blocker: { kind, message: "m", fix: state } });

  it("starts over a finished run only", () => {
    // The store never offers a closed run as the current one.
    const expected: Record<Exclude<Status, "closed">, string | undefined> = {
      running: "run_active",
      waiting: "run_active",
      stopped: "run_active",
      interrupted: "run_active",
      removing: "run_active",
      done: undefined,
      discarded: undefined,
    };
    for (const [status, code] of Object.entries(expected)) {
      expect({ status, code: check(start, {}, at("land", status as Status)) }).toEqual({
        status,
        code,
      });
    }
  });

  it.each<[string, ProjectCommand, Partial<Release>, string | undefined]>([
    [
      "check in any state",
      { name: "checkRelease", input: { projectId } },
      { state: "none" },
      undefined,
    ],
    ["start a ready release", start, {}, undefined],
    ["start a blocked release", start, blocker("history", "idle"), "blocked"],
    ["start during the trial", start, { state: "checking" }, "invalid_state"],
    ["start another tag", start, { tag: "v1.3.0" }, "invalid_tag"],
    [
      "start an offered tag that is no release tag",
      { name: "start", input: { projectId, tag: "v1.2.3/../x" } },
      { tag: "v1.2.3/../x" },
      "invalid_tag",
    ],
    [
      "offer the release",
      { name: "setOffer", input: { projectId, tag: "v1.2.3", to: "skip" } },
      {},
      undefined,
    ],
    [
      "offer another tag",
      { name: "setOffer", input: { projectId, tag: "v9.0.0", to: "show" } },
      {},
      "invalid_tag",
    ],
    ["fix a blocker", fix("history"), blocker("history", "failed"), undefined],
    ["fix twice", fix("history"), blocker("history", "running"), "invalid_state"],
    ["fix another kind", fix("folder"), blocker("history", "idle"), "invalid_state"],
    ["fix what has no fix", fix("tools"), blocker("tools", "idle"), "invalid_state"],
    [
      "cancel a running fix",
      { name: "cancelFix", input: { projectId } },
      blocker("history", "running"),
      undefined,
    ],
    [
      "cancel no fix",
      { name: "cancelFix", input: { projectId } },
      blocker("history", "idle"),
      "invalid_state",
    ],
  ])("%s", (_title, projectCommand, state, expected) => {
    expect(check(projectCommand, state)).toBe(expected);
  });
});

describe("checkAccess", () => {
  const push = command("push", { sha: "c1" });
  const fix = (kind: "history" | "folder"): ProjectCommand => ({
    name: "fixBlocker",
    input: { projectId, kind },
  });

  it.each<[ProjectCommand | RunCommand, string | undefined]>([
    [{ name: "checkRelease", input: { projectId } }, "access_unknown"],
    [fix("history"), "access_unknown"],
    [fix("folder"), undefined],
    [push, "access_unknown"],
    [command("openPullRequest"), "access_unknown"],
    [command("mergeIntoMain", { sha: "c1" }), "access_unknown"],
    [command("discard"), undefined],
  ])("handles $name per access", (entry, unknown) => {
    expect(checkAccess(entry, "allowed")).toBeNull();
    expect(checkAccess(entry, "denied")?.code).toBe("access_denied");
    expect(checkAccess(entry, "unknown")?.code).toBe(unknown);
  });
});

describe("state changes", () => {
  it("copies the trial estimate into a new run", () => {
    expect(newRun).toMatchObject({
      estimate: 7,
      previousTag: "v1.2.2",
      branch: "sync/upstream-v1.2.3",
      worktreePath: "/repos/fork-upstream-sync-v1.2.3",
      step: "rules",
      status: "running",
    });
  });

  it.each<[RunCommand, Run, Partial<Run>]>([
    [command("continueToChecks"), at("decide", "waiting"), { step: "checks", status: "waiting" }],
    [command("runChecks"), at("ai", "waiting"), { step: "checks", status: "running" }],
    [command("commit"), at("checks", "waiting"), { step: "commit", status: "running" }],
    [command("continueToShip"), at("commit", "waiting"), { step: "ship", ship: ship("push") }],
    [command("cancel"), at("rules", "running"), { status: "stopped" }],
    [command("continueRun"), at("rules", "interrupted"), { status: "running" }],
    [command("continueRun"), at("decide", "interrupted"), { status: "waiting" }],
    [command("rebuild"), at("rules", "stopped"), { status: "removing" }],
    [command("discard"), at("decide", "waiting"), { status: "removing" }],
    [command("close"), at("land", "done"), { status: "removing" }],
    [command("close"), at("land", "discarded"), { status: "closed" }],
    [command("markSeen"), at("land", "done"), { seenAt: NOW }],
  ])("accepting $name saves its state", (rowCommand, run, expected) => {
    expect(acceptCommand(rowCommand, run, NOW)).toMatchObject(expected);
  });

  it("remembers why and from where a removal started, and retries without the error", () => {
    const removing = acceptCommand(command("discard"), at("decide", "waiting"), NOW);
    expect(removing.removal).toEqual({
      reason: "discard",
      stage: "stop-work",
      from: { step: "decide", status: "waiting" },
    });
    const retried = acceptCommand(
      command("continueRun"),
      at("decide", "removing", { removal }),
      NOW,
    );
    expect(retried.removal).not.toHaveProperty("error");
  });

  it("leaves thread work and module changes to their module", () => {
    const run = at("ai", "interrupted", { ai: ai() });
    for (const name of ["continueRun", "handToAi", "answerRequest", "takeBack", "push"] as const) {
      expect(acceptCommand(command(name), run, NOW)).toBe(run);
    }
  });

  it.each(["discard", "close"] as const)("keeps a failed %s in its slot", (reason) => {
    const run = at("decide", "removing", { removal: { ...removal, reason } });
    const next = applyOutcome(run, { stopped: stop }, NOW);
    expect(next.status).toBe("removing");
    expect(next.removal?.error).toBe("fatal: x");
  });

  it.each<[string, Partial<Run>, string | undefined]>([
    ["before the push", {}, undefined],
    ["after the push", { ship: ship("push-fix", { pushedSha: "c1" }) }, "invalid_state"],
  ])("a rebuild that failed %s can be repeated", (_title, extra, discard) => {
    const rebuilding = at("checks", "removing", {
      removal: { ...removal, reason: "rebuild" },
      ...extra,
    });
    const next = applyOutcome(rebuilding, { stopped: { ...stop, step: "checks" } }, NOW);
    expect(next).toMatchObject({
      step: "rules",
      status: "stopped",
      stop: { step: "rules", action: "rebuild", lines: stop.lines },
    });
    expect(next).not.toHaveProperty("removal");
    expect(checkRunCommand(command("rebuild"), next)).toBeNull();
    expect(checkRunCommand(command("discard"), next)?.code).toBe(discard);
  });

  it.each<[string, NonNullable<Run["ship"]>, Run["ship"]]>([
    ["an unpushed branch", ship("push"), undefined],
    [
      "a pushed branch",
      ship("main-moved", {
        pushedSha: "c1",
        prNumber: 7,
        prUrl: "url",
        openedAt: BEFORE,
        requiredChecks: [green],
      }),
      ship("push-fix", { pushedSha: "c1", prNumber: 7, prUrl: "url", openedAt: BEFORE }),
    ],
  ])("rebuilds %s without forgetting what is on the remote", (_title, before, after) => {
    const run = at("ship", "stopped", { stop, commit, checks: passed, ship: before });
    const rebuilding = acceptCommand(command("rebuild"), run, NOW);
    expect(rebuilding.ship).toEqual(after);
    expect(rebuilding.commit).toEqual(commit);
    expect(rebuilding.checks.state).toBe("not-run");
    if (after === undefined) return;

    const committed = { ...rebuilding, step: "commit", status: "waiting", commit } as const;
    expect(acceptCommand(command("continueToShip"), committed, NOW).ship).toEqual(after);
    expect(checkRunCommand(command("discard"), committed)?.code).toBe("invalid_state");
  });

  it("forgets the old commit when a rebuild finds the release landed elsewhere", () => {
    const rebuilding = at("ship", "removing", {
      commit,
      removal: { ...removal, reason: "rebuild" },
    });
    const landed = applyOutcome(
      rebuilding,
      { next: "land", status: "done", patch: { outside: true } },
      NOW,
    );
    expect(landed).not.toHaveProperty("commit");
    expect(landed.outside).toBe(true);
  });

  it("applies outcomes, dropping what stopped the run", () => {
    const stopped = applyOutcome(at("rules", "running"), { stopped: stop }, NOW);
    expect(stopped).toMatchObject({ status: "stopped", stop });
    const moved = applyOutcome(stopped, { next: "decide", status: "waiting" }, NOW);
    expect(moved).toMatchObject({ step: "decide", status: "waiting", stepStartedAt: NOW });
    expect(moved).not.toHaveProperty("stop");
    const gone = applyOutcome(
      at("decide", "removing", { removal }),
      { next: "decide", status: "discarded" },
      NOW,
    );
    expect(gone.facts["merge-commit"].state).toBe("no");
    expect(gone).not.toHaveProperty("removal");
  });

  it.each(STATUSES)("restarts a %s run", (status) => {
    const run = at("decide", status, { items: [decided] });
    const restarted = applyRestart(run, NOW);
    if (status !== "running") return expect(restarted).toBe(run);
    expect(restarted).toEqual({ ...run, status: "interrupted" });
  });
});
