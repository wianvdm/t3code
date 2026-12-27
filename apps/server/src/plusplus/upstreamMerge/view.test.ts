import { describe, expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import {
  applyChanged,
  type Changed,
  type Item,
  type Release,
  type Run,
  type Snapshot,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import * as Schema from "effect/Schema";

import { AgentStatus } from "./modules.ts";
import { agentStatus, runDelta, savedRunEvent, snapshotOf, unsavedEvent } from "./view.ts";

const encodeAgentStatus = Schema.encodeSync(Schema.fromJsonString(AgentStatus));
const isAgentStatus = Schema.is(AgentStatus);

const at = "2026-01-01T00:00:00.000Z";
const later = "2026-01-01T00:01:00.000Z";

const item = (path: string, overrides: Partial<Item> = {}): Item => ({
  path,
  kind: "both-changed",
  area: "server",
  title: "Title",
  summary: "Summary",
  inputs: { base: "a", ours: "b", theirs: "c" },
  changes: [],
  revision: 0,
  ...overrides,
});

const decidedBy = (by: "you" | "ai" | "rule"): NonNullable<Item["decision"]> => ({
  by,
  choice: "ours",
  result: "d",
  at,
});

const fact = { state: "unknown" } as const;

const run = (overrides: Partial<Run> = {}): Run => ({
  version: 2,
  revision: 1,
  runId: "run-1",
  projectId: ProjectId.make("project-1"),
  tag: "v1.2.3",
  forkCheckoutPath: "/fork",
  worktreePath: "/worktree",
  branch: "sync/upstream-v1.2.3",
  pins: { baseSha: "a", upstreamSha: "b", mergeBaseSha: "c" },
  step: "decide",
  status: "waiting",
  startedAt: at,
  stepStartedAt: at,
  updatedAt: at,
  items: [item("a.ts"), item("b.ts")],
  checks: { state: "not-run", results: [] },
  facts: {
    "no-conflicts": fact,
    "checks-pass": fact,
    "merge-commit": fact,
    "branch-pushed": fact,
    "pr-open": fact,
    "ci-green": fact,
    "tag-in-main": fact,
  },
  activity: [],
  ...overrides,
});

const saved = (before: Run, overrides: Partial<Run>): Run => ({
  ...before,
  revision: before.revision + 1,
  updatedAt: later,
  ...overrides,
});

const release: Release = { state: "ready", attention: "quiet", skipped: [] };

const snapshot = (overrides: Partial<Parameters<typeof snapshotOf>[0]> = {}): Snapshot =>
  snapshotOf({ access: "allowed", release, run: run(), unreadable: [], ...overrides });

const applied = (held: Snapshot, event: Changed) => applyChanged(held, event)?.run;

describe("run events", () => {
  it("holds only the changed top-level fields and changed or new items", () => {
    const before = run({ progress: { label: "Reading" }, noted: 1 });
    const { progress: _, ...rest } = before;
    const after = saved(rest, {
      items: [item("a.ts"), item("b.ts", { revision: 1 }), item("c.ts")],
    });

    expect(runDelta(before, after)).toEqual({
      progress: null,
      items: [item("b.ts", { revision: 1 }), item("c.ts")],
      updatedAt: later,
    });
    expect(applied(snapshot({ run: before }), savedRunEvent(before, after))).toEqual(after);
  });

  it("applies a saved change that changed nothing but the time", () => {
    const before = run();
    const after = saved(before, { updatedAt: at });

    expect(runDelta(before, after)).toEqual({ progress: null, updatedAt: at });
    expect(applied(snapshot({ run: before }), savedRunEvent(before, after))).toEqual(after);
  });

  it("sends the full run when it is new, replaced or has lost an item", () => {
    const before = run();
    const other = run({ runId: "run-2" });
    const shrunk = saved(before, { items: [item("a.ts")] });

    expect(savedRunEvent(null, before).run).toEqual(before);
    expect(applied(snapshot({ run: null }), savedRunEvent(null, before))).toEqual(before);
    expect(savedRunEvent(before, other).run).toEqual(other);
    expect(applied(snapshot({ run: before }), savedRunEvent(before, shrunk))).toEqual(shrunk);
  });

  it("removes a run that closed, even when it also lost items", () => {
    const before = run();
    const closed = saved(before, { status: "closed", items: [] });

    expect(applied(snapshot({ run: before }), savedRunEvent(before, closed))).toBeNull();
  });

  it("keeps a discarded run and leaves a closed one out of the snapshot", () => {
    expect(snapshot({ run: run({ status: "discarded" }) }).run?.status).toBe("discarded");
    expect(snapshot({ run: run({ status: "closed" }) }).run).toBeNull();
  });

  it("never gaps on events that saved nothing", () => {
    const open = run({ revision: 4 });
    const progress = { label: "Checking", done: 1, total: 2 };
    const reported = unsavedEvent(open, { run: { progress } });

    expect(applied(snapshot({ run: open }), reported)).toEqual({ ...open, progress });
    expect(applied(snapshot({ run: open }), unsavedEvent(open, { release }))).toEqual(open);
    for (const none of [null, run({ status: "closed" })]) {
      const event = unsavedEvent(none, { access: "unknown", run: { progress } });
      expect(applyChanged(snapshot({ run: none }), event)).toMatchObject({
        access: "unknown",
        run: null,
      });
    }
  });

  it("clears reported progress on every saved delta when the saved run has none", () => {
    const before = run();
    const progress = { label: "Running", done: 1 };
    const reported = applyChanged(
      snapshot({ run: before }),
      unsavedEvent(before, { run: { progress } }),
    )!;
    for (const after of [saved(before, { step: "ai" }), saved(before, { status: "running" })]) {
      expect(applyChanged(reported, savedRunEvent(before, after))?.run?.progress).toBeUndefined();
    }
    const noted = saved(before, { noted: 1 });
    expect(applyChanged(reported, savedRunEvent(before, noted))?.run?.progress).toBeUndefined();
  });

  it("sends a full run for an insertion or reorder, but a delta for an append", () => {
    const before = run();
    const inserted = item("inserted.ts");
    for (const items of [
      [inserted, ...before.items],
      [before.items[0]!, inserted, before.items[1]!],
      [...before.items].reverse(),
    ]) {
      const after = saved(before, { items });
      expect(savedRunEvent(before, after).run).toEqual(after);
    }
    const appended = saved(before, { items: [...before.items, inserted] });
    expect(savedRunEvent(before, appended).run).toEqual({
      progress: null,
      items: [inserted],
      updatedAt: later,
    });
  });

  it("gaps when a saved change was missed", () => {
    const first = run();
    const second = saved(first, { step: "ai" });
    const third = saved(second, { step: "checks" });

    expect(applyChanged(snapshot({ run: first }), savedRunEvent(second, third))).toBeNull();
  });
});

describe("snapshot", () => {
  it("keeps access, loading and bad data distinct", () => {
    const unreadable = [{ path: "/runs/x/run.json", error: "bad" }];

    expect(snapshot({ run: null })).toEqual({
      _tag: "snapshot",
      access: "allowed",
      release,
      run: null,
    });
    expect(snapshot({ access: "unknown", run: null }).access).toBe("unknown");
    expect(snapshot({ access: "denied", run: null }).access).toBe("denied");
    const loading: Release = { ...release, state: "checking" };
    expect(snapshot({ release: loading, run: null }).release.state).toBe("checking");
    expect(snapshot({ run: null, unreadable }).unreadable).toEqual(unreadable);
  });
});

describe("agent status", () => {
  it("lists unresolved items and open requests without results or activity", () => {
    const request = {
      id: "q1",
      kind: "question",
      path: "a.ts",
      text: "Which?",
      options: ["one"],
      askedAt: at,
    } as const;
    const status = agentStatus(
      run({
        items: [
          item("rule.ts", { decision: decidedBy("rule") }),
          item("you.ts", { decision: decidedBy("you") }),
          item("ai.ts", { decision: decidedBy("ai"), assigned: "ai" }),
          item("for-ai.ts", { assigned: "ai" }),
          item("waiting.ts", { assigned: "you" }),
          item("undecided.ts"),
        ],
        activity: [{ at, by: "you", text: "Chose ours for you.ts" }],
        stop: { step: "ai", code: "ai", lines: [], action: "retry", hasOutput: false },
        ai: {
          threadId: ThreadId.make("thread-1"),
          purpose: "items",
          state: "waiting",
          requests: [request, { ...request, id: "q2", answer: { value: "one", at } }],
        },
      }),
    );

    expect(status.counts).toEqual({ total: 5, you: 1, ai: 1, forAi: 1, undecided: 2, waiting: 1 });
    expect(status.items).toEqual(
      ["for-ai.ts", "waiting.ts", "undecided.ts"].map((path) => ({
        path,
        kind: "both-changed",
        title: "Title",
      })),
    );
    expect(status.threadId).toBe("thread-1");
    expect(status.requests).toEqual([request]);
    expect(status.stop?.code).toBe("ai");
    expect(Object.keys(status).sort()).toEqual([
      "branch",
      "counts",
      "items",
      "requests",
      "runId",
      "status",
      "step",
      "stop",
      "tag",
      "threadId",
      "worktreePath",
    ]);
    expect(isAgentStatus(status)).toBe(true);
  });

  it("stays under 32 KiB with 125 open items at the title limit", () => {
    const items = Array.from({ length: 125 }, (_, index) =>
      item(`apps/server/src/orchestration-v2/legacy/LegacyThreadImporter${index}.test.ts`, {
        kind: "upstream-deleted",
        title: "t".repeat(120),
      }),
    );
    const status = encodeAgentStatus(agentStatus(run({ items })));

    expect(new TextEncoder().encode(status).byteLength).toBeLessThan(32 * 1024);
  });
});
