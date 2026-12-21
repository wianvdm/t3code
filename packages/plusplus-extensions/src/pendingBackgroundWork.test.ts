import { describe, expect, it } from "vite-plus/test";
import * as DateTime from "effect/DateTime";

import {
  deriveOngoingThreadBackgroundWork,
  pendingBackgroundTurnItemsByTaskId,
} from "./pendingBackgroundWork.ts";

describe("deriveOngoingThreadBackgroundWork", () => {
  type RunStatus =
    | "preparing"
    | "queued"
    | "starting"
    | "running"
    | "waiting"
    | "completed"
    | "interrupted"
    | "failed"
    | "cancelled"
    | "rolled_back";
  const run = (id: string, ordinal: number, status: RunStatus) => ({
    id: id as never,
    ordinal,
    status,
  });
  const commandItem = (input: {
    readonly id: string;
    readonly title: string;
    readonly nativeId: string;
    readonly runId?: string | null;
  }) => ({
    id: input.id as never,
    type: "command_execution" as const,
    status: "running" as const,
    title: input.title,
    ...(input.runId === undefined ? {} : { runId: input.runId }),
    nativeItemRef: { nativeId: input.nativeId },
    input: input.title,
  });

  it("keeps the provider roster while a run is active", () => {
    const tasks = deriveOngoingThreadBackgroundWork({
      providerThreads: [
        {
          id: "pt-1" as never,
          pendingBackgroundTasks: [{ taskId: "bg-1", description: "sleep 20", kind: "command" }],
        },
      ],
      turnItems: [],
      activeProviderThreadId: "pt-1",
      runs: [run("run-1", 1, "running")],
    });
    expect(tasks).toEqual([{ taskId: "bg-1", description: "sleep 20", kind: "command" }]);
  });

  it("excludes a current-run command the roster does not claim", () => {
    const tasks = deriveOngoingThreadBackgroundWork({
      providerThreads: [{ id: "pt-1" as never }],
      turnItems: [
        commandItem({ id: "item-1", title: "vp test", nativeId: "cmd-1", runId: "run-1" }),
      ],
      runs: [run("run-1", 1, "running")],
    });
    expect(tasks).toEqual([]);
  });

  it("keeps a current-run command the roster claims, as a single roster row", () => {
    const tasks = deriveOngoingThreadBackgroundWork({
      providerThreads: [
        {
          id: "pt-1" as never,
          pendingBackgroundTasks: [{ taskId: "bg-1", description: "dev server", kind: "command" }],
        },
      ],
      turnItems: [
        commandItem({ id: "item-1", title: "dev server", nativeId: "bg-1", runId: "run-1" }),
      ],
      runs: [run("run-1", 1, "running")],
    });
    expect(tasks).toEqual([{ taskId: "bg-1", description: "dev server", kind: "command" }]);
  });

  it("keeps an inferred command's item start while a run is active", () => {
    const tasks = deriveOngoingThreadBackgroundWork({
      providerThreads: [{ id: "pt-1" as never }],
      turnItems: [
        {
          ...commandItem({
            id: "item-old",
            title: "old watcher",
            nativeId: "cmd-old",
            runId: "run-1",
          }),
          startedAt: DateTime.makeUnsafe("2026-04-20T00:00:03.000Z"),
        },
      ],
      runs: [run("run-1", 1, "completed"), run("run-2", 2, "running")],
    });
    expect(tasks).toEqual([
      {
        taskId: "cmd-old",
        description: "old watcher",
        kind: "command",
        runId: "run-1",
        startedAt: "2026-04-20T00:00:03.000Z",
        plusplus: { startedAt: "2026-04-20T00:00:03.000Z" },
      },
    ]);
  });

  it("keeps background work from an earlier settled run while a new run is active", () => {
    const tasks = deriveOngoingThreadBackgroundWork({
      providerThreads: [{ id: "pt-1" as never }],
      turnItems: [
        commandItem({ id: "item-old", title: "old watcher", nativeId: "cmd-old", runId: "run-1" }),
        commandItem({ id: "item-fg", title: "foreground", nativeId: "cmd-fg", runId: "run-2" }),
      ],
      runs: [run("run-1", 1, "completed"), run("run-2", 2, "running")],
    });
    expect(tasks).toEqual([
      { taskId: "cmd-old", description: "old watcher", kind: "command", runId: "run-1" },
    ]);
  });

  it("excludes items owned by a rolled-back run even when no run is active", () => {
    const tasks = deriveOngoingThreadBackgroundWork({
      providerThreads: [{ id: "pt-1" as never }],
      turnItems: [
        commandItem({ id: "item-1", title: "abandoned", nativeId: "cmd-1", runId: "run-1" }),
      ],
      runs: [run("run-1", 1, "rolled_back")],
    });
    expect(tasks).toEqual([]);
  });

  it("fails the whole provider-work gate when the latest unheld run is rolled_back", () => {
    const tasks = deriveOngoingThreadBackgroundWork({
      providerThreads: [
        {
          id: "pt-1" as never,
          pendingBackgroundTasks: [{ taskId: "bg-1", description: "sleep 20", kind: "command" }],
        },
      ],
      turnItems: [
        commandItem({ id: "item-1", title: "abandoned", nativeId: "cmd-1", runId: "run-1" }),
      ],
      runs: [run("run-1", 1, "rolled_back")],
    });
    expect(tasks).toEqual([]);
  });

  it("keeps pull request watch monitors when the latest unheld run is rolled_back", () => {
    const watch = {
      startedAt: "2026-10-05T00:00:00.000Z",
      headSha: null,
      failedChecks: [],
      passed: false,
      passedChecks: [],
      remarksThrough: "2026-10-05T00:00:00.000Z",
      remarkIds: [],
      conflicting: false,
      wakes: 0,
    };
    const tasks = deriveOngoingThreadBackgroundWork({
      providerThreads: [
        {
          id: "pt-1" as never,
          pendingBackgroundTasks: [{ taskId: "bg-1", description: "sleep 20", kind: "command" }],
        },
      ],
      turnItems: [
        commandItem({ id: "item-1", title: "abandoned", nativeId: "cmd-1", runId: "run-1" }),
      ],
      runs: [run("run-1", 1, "rolled_back")],
      pullRequests: [
        {
          host: "github.com",
          repository: "acme/app",
          number: 1,
          url: "https://github.com/acme/app/pull/1",
          source: "agent",
          snapshot: null,
          watch,
        },
      ],
    });
    expect(tasks).toEqual([
      {
        taskId: "pull-request-watch:github.com/acme/app#1",
        description: "Watching pull request #1",
        kind: "monitor",
        startedAt: "2026-10-05T00:00:00.000Z",
        plusplus: { startedAt: "2026-10-05T00:00:00.000Z" },
        awaited: true,
      },
    ]);
  });

  it("still gates on a rolled_back run when a newer run is only queue-held", () => {
    const tasks = deriveOngoingThreadBackgroundWork({
      providerThreads: [
        {
          id: "pt-1" as never,
          pendingBackgroundTasks: [{ taskId: "bg-1", description: "sleep 20", kind: "command" }],
        },
      ],
      turnItems: [],
      runs: [run("run-1", 1, "rolled_back"), { ...run("run-2", 2, "queued"), queueHeld: true }],
    });
    expect(tasks).toEqual([]);
  });

  it("keeps items with no run id while a run is active", () => {
    const tasks = deriveOngoingThreadBackgroundWork({
      providerThreads: [{ id: "pt-1" as never }],
      turnItems: [commandItem({ id: "item-1", title: "orphan", nativeId: "cmd-1", runId: null })],
      runs: [run("run-1", 1, "running")],
    });
    expect(tasks).toEqual([{ taskId: "cmd-1", description: "orphan", kind: "command" }]);
  });

  it("excludes runless item-only work while the runless owner is active", () => {
    const tasks = deriveOngoingThreadBackgroundWork({
      providerThreads: [{ id: "pt-1" as never }],
      turnItems: [commandItem({ id: "item-1", title: "ls -la", nativeId: "cmd-1", runId: null })],
      runlessOwnerActive: true,
    });
    expect(tasks).toEqual([]);
  });

  it("keeps a runless roster-backed task while the runless owner is active", () => {
    const tasks = deriveOngoingThreadBackgroundWork({
      providerThreads: [
        {
          id: "pt-1" as never,
          pendingBackgroundTasks: [{ taskId: "bg-1", description: "dev server", kind: "command" }],
        },
      ],
      turnItems: [
        commandItem({ id: "item-1", title: "dev server", nativeId: "bg-1", runId: null }),
      ],
      runlessOwnerActive: true,
    });
    expect(tasks).toEqual([{ taskId: "bg-1", description: "dev server", kind: "command" }]);
  });

  it("keeps runless item-only background work once the runless owner is settled", () => {
    const tasks = deriveOngoingThreadBackgroundWork({
      providerThreads: [{ id: "pt-1" as never }],
      turnItems: [
        commandItem({ id: "item-1", title: "tail -f log", nativeId: "cmd-1", runId: null }),
      ],
      runlessOwnerActive: false,
    });
    expect(tasks).toEqual([{ taskId: "cmd-1", description: "tail -f log", kind: "command" }]);
  });

  it("keeps pull request watch monitors while a run is active", () => {
    const watch = {
      startedAt: "2026-10-05T00:00:00.000Z",
      headSha: null,
      failedChecks: [],
      passed: false,
      passedChecks: [],
      remarksThrough: "2026-10-05T00:00:00.000Z",
      remarkIds: [],
      conflicting: false,
      wakes: 0,
    };
    const tasks = deriveOngoingThreadBackgroundWork({
      providerThreads: [],
      turnItems: [],
      runs: [run("run-1", 1, "running")],
      pullRequests: [
        {
          host: "github.com",
          repository: "acme/app",
          number: 1,
          url: "https://github.com/acme/app/pull/1",
          source: "agent",
          snapshot: null,
          watch,
        },
      ],
    });
    expect(tasks).toEqual([
      {
        taskId: "pull-request-watch:github.com/acme/app#1",
        description: "Watching pull request #1",
        kind: "monitor",
        startedAt: "2026-10-05T00:00:00.000Z",
        plusplus: { startedAt: "2026-10-05T00:00:00.000Z" },
        awaited: true,
      },
    ]);
  });
});

describe("pendingBackgroundTurnItemsByTaskId", () => {
  it("keys items by the provider's native id, which differs from the turn item id", () => {
    const items = [
      {
        id: "item-1",
        type: "command_execution",
        status: "running",
        title: null,
        nativeItemRef: { nativeId: "cmd-9" },
      },
      {
        id: "item-2",
        type: "dynamic_tool",
        status: "waiting",
        title: null,
        nativeItemRef: { nativeId: "tool-7" },
      },
    ] as const;
    const byTaskId = pendingBackgroundTurnItemsByTaskId({ turnItems: items });
    expect(byTaskId.get("cmd-9")).toBe(items[0]);
    expect(byTaskId.get("tool-7")).toBe(items[1]);
    expect(byTaskId.has("item-1")).toBe(false);
    expect(byTaskId.has("item-2")).toBe(false);
  });

  it("falls back to the item id when the provider reported no usable native id", () => {
    const items = [
      { id: "item-1", type: "dynamic_tool", status: "running", title: null, nativeItemRef: null },
      {
        id: "item-2",
        type: "command_execution",
        status: "running",
        title: null,
        nativeItemRef: { nativeId: "" },
      },
    ] as const;
    const byTaskId = pendingBackgroundTurnItemsByTaskId({ turnItems: items });
    expect(byTaskId.get("item-1")).toBe(items[0]);
    expect(byTaskId.get("item-2")).toBe(items[1]);
  });

  it("omits settled items, items from rolled-back runs, and persistent tools", () => {
    const completed = {
      id: "done",
      type: "command_execution",
      status: "completed",
      title: null,
      nativeItemRef: { nativeId: "cmd-done" },
    } as const;
    const rolledBack = {
      id: "rolled-back",
      type: "command_execution",
      status: "running",
      title: null,
      runId: "run-1",
      nativeItemRef: { nativeId: "cmd-rolled-back" },
    } as const;
    const persistent = {
      id: "persistent",
      type: "dynamic_tool",
      status: "running",
      title: null,
      input: { persistent: true },
      nativeItemRef: { nativeId: "tool-persistent" },
    } as const;
    const active = {
      id: "active",
      type: "subagent",
      status: "running",
      title: null,
      nativeItemRef: { nativeId: "agent-1" },
    } as const;
    const byTaskId = pendingBackgroundTurnItemsByTaskId({
      turnItems: [completed, rolledBack, persistent, active],
      runs: [{ id: "run-1" as never, ordinal: 1, status: "rolled_back" }],
    });
    expect([...byTaskId.keys()]).toEqual(["agent-1"]);
  });

  it("ignores items that cannot hold background work", () => {
    const byTaskId = pendingBackgroundTurnItemsByTaskId({
      turnItems: [
        { id: "note", type: "notification", status: "running", title: null },
        { id: "file", type: "file_change", status: "running", title: null },
      ],
    });
    expect(byTaskId.size).toBe(0);
  });
});
