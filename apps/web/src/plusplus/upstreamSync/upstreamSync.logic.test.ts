import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import type {
  UpstreamSyncEvent,
  UpstreamSyncRun,
  UpstreamSyncStreamItem,
} from "@t3tools/contracts/plusplus/upstreamSync";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  activeUpstreamSyncRun,
  applyUpstreamSyncStreamItem,
  buildHandoffTurnInput,
  deriveUpstreamSyncView,
  handoffFormKey,
  handoffThreadChoices,
  offersAgentHandoff,
  stopNumeral,
  upstreamSyncActions,
} from "./upstreamSync.logic";

const NOW = DateTime.makeUnsafe("2026-12-02T10:00:00.000Z");

function makeRun(overrides: Partial<UpstreamSyncRun> = {}): UpstreamSyncRun {
  return {
    runId: "run-1",
    projectId: ProjectId.make("project-1"),
    tag: "v0.1.13",
    forkCheckoutPath: "/work/fork",
    worktreePath: "/work/fork-sync",
    branch: "sync/upstream-v0.1.13",
    phase: "preflight",
    status: "running",
    stops: [],
    events: [],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

const phaseCompleted = (
  phase: "preflight" | "setup" | "prepare" | "resolve" | "verify" | "finish",
): UpstreamSyncEvent => ({ _tag: "phaseChanged", phase, status: "completed" });

const eventItem = (
  event: UpstreamSyncEvent,
  status: UpstreamSyncRun["status"] = "running",
  haltReason?: string,
): UpstreamSyncStreamItem => ({
  _tag: "event",
  event,
  phase: "prepare",
  status,
  ...(haltReason === undefined ? {} : { haltReason }),
});

describe("applyUpstreamSyncStreamItem", () => {
  it("replaces the run with a snapshot", () => {
    const run = makeRun({ status: "halted" });
    expect(applyUpstreamSyncStreamItem(makeRun(), { _tag: "snapshot", run })).toBe(run);
  });

  it("ignores an event that arrives before any snapshot", () => {
    expect(applyUpstreamSyncStreamItem(null, eventItem(phaseCompleted("setup")))).toBeNull();
  });

  it("appends the event and takes the status and phase it carries", () => {
    const next = applyUpstreamSyncStreamItem(makeRun(), eventItem(phaseCompleted("prepare")));
    expect(next?.events).toEqual([phaseCompleted("prepare")]);
    expect(next?.phase).toBe("prepare");
    expect(next?.status).toBe("running");
  });

  it("takes the stops of a syncHalted event and the halt reason", () => {
    const stops = [{ stop: 3, path: "apps/web/a.ts", reason: "Merge conflict" }];
    const next = applyUpstreamSyncStreamItem(
      makeRun(),
      eventItem({ _tag: "syncHalted", stops }, "halted", "stopped"),
    );
    expect(next?.stops).toEqual(stops);
    expect(next?.status).toBe("halted");
    expect(next?.haltReason).toBe("stopped");
  });

  it("clears the stops once the run leaves halted and drops a stale halt reason", () => {
    const halted = makeRun({
      status: "halted",
      haltReason: "old",
      stops: [{ stop: 3, path: "a.ts", reason: "Merge conflict" }],
    });
    const next = applyUpstreamSyncStreamItem(halted, eventItem({ _tag: "syncReady" }, "ready"));
    expect(next?.stops).toEqual([]);
    expect(next?.haltReason).toBeUndefined();
  });
});

describe("activeUpstreamSyncRun", () => {
  it("hides a discarded run", () => {
    expect(activeUpstreamSyncRun(makeRun({ status: "discarded" }))).toBeNull();
    expect(activeUpstreamSyncRun(null)).toBeNull();
  });

  it("keeps any other run", () => {
    const run = makeRun({ status: "finished" });
    expect(activeUpstreamSyncRun(run)).toBe(run);
  });
});

describe("deriveUpstreamSyncView", () => {
  it("marks phases by their latest event, stopped when the run is no longer running", () => {
    const events: UpstreamSyncEvent[] = [
      phaseCompleted("preflight"),
      { _tag: "phaseChanged", phase: "setup", status: "started" },
    ];
    const running = deriveUpstreamSyncView(makeRun({ events })).phases;
    expect(running.map((row) => row.state)).toEqual([
      "completed",
      "active",
      "pending",
      "pending",
      "pending",
      "pending",
    ]);
    const cancelled = deriveUpstreamSyncView(makeRun({ events, status: "cancelled" })).phases;
    expect(cancelled[1]?.state).toBe("stopped");
  });

  it("includes resolve between prepare and verify", () => {
    const phases = deriveUpstreamSyncView(makeRun()).phases.map((row) => row.phase);
    expect(phases).toEqual(["preflight", "setup", "prepare", "resolve", "verify", "finish"]);
  });

  it("keeps the latest result per gate after a re-run", () => {
    const events: UpstreamSyncEvent[] = [
      { _tag: "gateResult", gate: "verify", status: "failed", detail: "boom" },
      { _tag: "gateResult", gate: "verify", status: "passed" },
    ];
    expect(deriveUpstreamSyncView(makeRun({ events })).gates).toEqual([
      { gate: "verify", status: "passed", detail: undefined },
    ]);
  });

  it("groups halting stops by number with the seam id of their path", () => {
    const run = makeRun({
      status: "halted",
      events: [
        { _tag: "seamOutcome", path: "a.ts", seamId: "feature.seam-a", outcome: "anchor-lost" },
      ],
      stops: [
        { stop: 3, path: "z.ts", reason: "Merge conflict" },
        { stop: 1, path: "a.ts", reason: "Anchor lost" },
        { stop: 3, path: "b.ts", reason: "Merge conflict" },
      ],
    });
    const { stopGroups } = deriveUpstreamSyncView(run);
    expect(stopGroups.map((group) => [group.numeral, group.rows.map((row) => row.path)])).toEqual([
      ["①", ["a.ts"]],
      ["③", ["z.ts", "b.ts"]],
    ]);
    expect(stopGroups[0]?.rows[0]?.seamId).toBe("feature.seam-a");
    expect(stopGroups[1]?.rows[0]?.seamId).toBeUndefined();
  });

  it("gives repeated rows distinct keys without using their position", () => {
    const repeated = { stop: 3, path: "a.ts", reason: "Merge conflict" };
    const run = makeRun({
      status: "halted",
      stops: [repeated, repeated, { stop: 5, reason: "x" }],
    });
    const view = deriveUpstreamSyncView(run);
    const keys = [...view.stopGroups.flatMap((group) => group.rows), ...view.flags].map(
      (row) => row.key,
    );
    expect(new Set(keys).size).toBe(3);
  });

  it("lists stops 5 and 6 and flagged ops as flags, not stops", () => {
    const run = makeRun({
      status: "halted",
      events: [
        {
          _tag: "seamOutcome",
          path: "c.ts",
          seamId: "feature.seam-c",
          outcome: "flagged",
          reason: "Placement flagged",
        },
        { _tag: "seamOutcome", path: "d.ts", seamId: "feature.seam-d", outcome: "applied" },
      ],
      stops: [
        { stop: 2, path: "a.ts", reason: "Overlap" },
        { stop: 5, path: "b.ts", reason: "Convergence" },
        { stop: 6, reason: "Sibling drift" },
      ],
    });
    const view = deriveUpstreamSyncView(run);
    expect(view.stopGroups.map((group) => group.stop)).toEqual([2]);
    expect(view.flags.map((row) => row.reason)).toEqual([
      "Convergence",
      "Sibling drift",
      "Placement flagged",
    ]);
  });

  it("counts conflicted paths and treats the rest of the changed paths as merged clean", () => {
    const run = makeRun({
      status: "halted",
      events: [{ _tag: "syncStarted", tag: "v0.1.13", upstreamRef: "refs/x", pathCount: 10 }],
      stops: [
        { stop: 3, path: "a.ts", reason: "Merge conflict" },
        { stop: 2, path: "a.ts", reason: "Overlap" },
        { stop: 3, path: "b.ts", reason: "Merge conflict" },
        { stop: 4, reason: "gate" },
      ],
    });
    expect(deriveUpstreamSyncView(run).lanes).toEqual({
      mergedClean: 8,
      conflicted: 2,
      byClass: [],
    });
  });

  it("counts each path once in its latest class and flag when a rerun re-emits resolved paths", () => {
    const started = {
      _tag: "syncStarted",
      tag: "v0.1.13",
      upstreamRef: "refs/x",
      pathCount: 4,
    } as const;
    const resolved = (path: string, pathClass: string): UpstreamSyncEvent => ({
      _tag: "pathResolved",
      path,
      class: pathClass,
      rule: "keep ours",
      flags: [6],
    });
    const run = makeRun({
      status: "halted",
      events: [
        started,
        resolved("a.ts", "seamed"),
        resolved("b.ts", "add-add"),
        { ...started, pathCount: 2 },
        resolved("a.ts", "seamed"),
        resolved("b.ts", "conflicted"),
      ],
      stops: [{ stop: 3, path: "b.ts", reason: "Merge conflict" }],
    });
    const view = deriveUpstreamSyncView(run);
    expect(view.lanes).toEqual({
      mergedClean: 3,
      conflicted: 1,
      byClass: [
        { pathClass: "seamed", pathCount: 1 },
        { pathClass: "conflicted", pathCount: 1 },
      ],
    });
    expect(view.flags.map((row) => `${row.path}:${row.stop}`)).toEqual(["a.ts:6", "b.ts:6"]);
  });

  it("has no lanes before the sync reports its path count", () => {
    expect(deriveUpstreamSyncView(makeRun()).lanes).toBeNull();
  });

  it("shows a halt reason once when a failed gate already carries it", () => {
    const reason = "prepare failed: no origin remote";
    const run = makeRun({
      status: "halted",
      haltReason: reason,
      events: [{ _tag: "gateResult", gate: "prepare", status: "failed", detail: reason }],
    });
    const view = deriveUpstreamSyncView(run);
    expect(view.gates.map((gate) => gate.detail)).toEqual([reason]);
    expect(view.haltReason).toBeUndefined();
    expect(
      deriveUpstreamSyncView(makeRun({ status: "halted", haltReason: reason })).haltReason,
    ).toBe(reason);
  });

  it("builds the pull request commands for a finished sync without running them", () => {
    const run = makeRun({
      status: "finished",
      events: [
        {
          _tag: "syncFinished",
          branch: "sync/upstream-v0.1.13",
          pushCommands: ["git push origin sync/upstream-v0.1.13"],
        },
      ],
    });
    const { pullRequestCommands } = deriveUpstreamSyncView(run);
    expect(pullRequestCommands[0]).toContain("gh pr create");
    expect(pullRequestCommands[0]).toContain("--head sync/upstream-v0.1.13");
    expect(pullRequestCommands[0]).toContain("--label upstream-sync");
    expect(pullRequestCommands[1]).toContain("gh pr merge sync/upstream-v0.1.13");
    expect(pullRequestCommands[1]).toContain("--merge");
    expect(deriveUpstreamSyncView(makeRun({ status: "ready" })).pullRequestCommands).toEqual([]);
  });

  it("exposes the push commands of a finished sync", () => {
    const run = makeRun({
      status: "finished",
      events: [
        {
          _tag: "syncFinished",
          branch: "sync/upstream-v0.1.13",
          pushCommands: ["git push origin sync/upstream-v0.1.13"],
        },
      ],
    });
    expect(deriveUpstreamSyncView(run).pushCommands).toEqual([
      "git push origin sync/upstream-v0.1.13",
    ]);
  });
});

describe("upstreamSyncActions", () => {
  const prepared = [phaseCompleted("prepare")];

  it("offers cancel while running", () => {
    expect(upstreamSyncActions(makeRun())).toMatchObject({ cancel: true, discard: false });
  });

  it("offers re-run and discard when halted after prepare", () => {
    expect(upstreamSyncActions(makeRun({ status: "halted", events: prepared }))).toEqual({
      cancel: false,
      retry: "rerun",
      discard: true,
      finish: false,
    });
  });

  it("resumes a halted run whose merge was never prepared", () => {
    expect(upstreamSyncActions(makeRun({ status: "halted" })).retry).toBe("resume");
  });

  it("offers resume and discard for interrupted, cancelled and failed runs", () => {
    for (const status of ["interrupted", "cancelled", "failed"] as const) {
      expect(upstreamSyncActions(makeRun({ status }))).toMatchObject({
        retry: "resume",
        discard: true,
        finish: false,
      });
    }
  });

  it("offers finish when ready", () => {
    expect(upstreamSyncActions(makeRun({ status: "ready" }))).toMatchObject({
      finish: true,
      discard: true,
    });
  });

  it("offers only discard once finished and nothing for a missing or discarded run", () => {
    expect(upstreamSyncActions(makeRun({ status: "finished" }))).toMatchObject({
      discard: true,
      finish: false,
      retry: null,
    });
    expect(upstreamSyncActions(null).discard).toBe(false);
    expect(upstreamSyncActions(makeRun({ status: "discarded" })).discard).toBe(false);
  });
});

describe("stopNumeral", () => {
  it("uses circled numerals for stops 1 to 6", () => {
    expect([1, 2, 3, 4, 5, 6].map(stopNumeral)).toEqual(["①", "②", "③", "④", "⑤", "⑥"]);
  });
});

describe("offersAgentHandoff", () => {
  const stops = [{ stop: 3, path: "a.ts", reason: "Merge conflict" }];

  it("needs a halted run that still has stops", () => {
    expect(offersAgentHandoff(makeRun({ status: "halted", stops }))).toBe(true);
    expect(offersAgentHandoff(makeRun({ status: "halted" }))).toBe(false);
    expect(offersAgentHandoff(makeRun({ status: "running", stops }))).toBe(false);
  });
});

describe("handoffThreadChoices", () => {
  const environmentId = EnvironmentId.make("environment-1");
  const projectId = ProjectId.make("project-1");
  const listed = { parentThreadId: null, relationshipToParent: null };
  const shell = (overrides: Record<string, unknown>) =>
    ({
      environmentId,
      projectId,
      archivedAt: null,
      lineage: listed,
      updatedAt: "2026-12-02T09:00:00.000Z",
      ...overrides,
    }) as unknown as EnvironmentThreadShell;

  it("keeps live listed threads of the fork project, newest first", () => {
    const choices = handoffThreadChoices(
      [
        shell({ id: "older", updatedAt: "2026-12-01T09:00:00.000Z" }),
        shell({ id: "newer" }),
        shell({ id: "archived", archivedAt: "2026-12-01T09:00:00.000Z" }),
        shell({ id: "subagent", lineage: { ...listed, relationshipToParent: "subagent" } }),
        shell({ id: "other-project", projectId: ProjectId.make("project-2") }),
        shell({ id: "other-environment", environmentId: EnvironmentId.make("environment-2") }),
      ],
      { environmentId, projectId },
    );

    expect(choices.map((thread) => thread.id)).toEqual(["newer", "older"]);
  });

  it("caps the choices to the newest 20", () => {
    const shells = Array.from({ length: 25 }, (_, index) =>
      shell({
        id: `thread-${index}`,
        updatedAt: `2026-11-${String(index + 1).padStart(2, "0")}T09:00:00.000Z`,
      }),
    );

    const choices = handoffThreadChoices(shells, { environmentId, projectId });

    expect(choices).toHaveLength(20);
    expect(choices[0]?.id).toBe("thread-24");
    expect(choices.at(-1)?.id).toBe("thread-5");
  });
});

describe("handoffFormKey", () => {
  const stops = [{ stop: 3, path: "apps/web/a.ts", reason: "Merge conflict" }];

  it("is stable across refetches and changes with a new halt or recorded handoff", () => {
    const key = handoffFormKey(makeRun({ stops }));

    expect(
      handoffFormKey(
        makeRun({ stops: [...stops], updatedAt: DateTime.makeUnsafe("2026-12-03T10:00:00.000Z") }),
      ),
    ).toBe(key);
    expect(handoffFormKey(makeRun({ stops: [{ ...stops[0]!, path: "apps/web/b.ts" }] }))).not.toBe(
      key,
    );
    expect(handoffFormKey(makeRun({ runId: "run-2", stops }))).not.toBe(key);
    expect(handoffFormKey(makeRun({ stops, handoffThreadId: ThreadId.make("thread-1") }))).not.toBe(
      key,
    );
  });
});

describe("buildHandoffTurnInput", () => {
  it("sends the default interaction mode to an existing thread", () => {
    const input = buildHandoffTurnInput({
      run: makeRun(),
      existingThread: {
        id: ThreadId.make("thread-1"),
        runtimeMode: "approval-required",
        interactionMode: "plan",
      } as unknown as EnvironmentThreadShell,
      newThreadId: ThreadId.make("thread-new"),
      messageId: MessageId.make("message-1"),
      prompt: "Fix the stops.",
      modelSelection: { instanceId: "codex", model: "first-model" } as never,
      newThreadRuntimeMode: "full-access",
      createdAt: "2026-12-02T10:00:00.000Z",
    });

    expect(input).toMatchObject({
      threadId: "thread-1",
      runtimeMode: "approval-required",
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    });
  });
});
