import { describe, expect, it } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import {
  backgroundWorkHoldsCompletion,
  derivePendingBackgroundWork,
  monitorHoldsWakeCompletion,
} from "./orchestrationV2PendingBackgroundWork.ts";

describe("derivePendingBackgroundWork", () => {
  it("stamps an inferred task with its item's genuine start, and stamps nothing when unknown", () => {
    // Callers pass full turn items, which carry startedAt; upstream's narrowed type does not name it.
    const turnItems = [
      {
        id: "timed-item",
        type: "command_execution" as const,
        status: "running" as const,
        title: "npm test",
        startedAt: DateTime.makeUnsafe("2026-04-20T00:00:01.000Z"),
      },
      {
        id: "untimed-item",
        type: "command_execution" as const,
        status: "running" as const,
        title: "npm build",
      },
    ];
    const tasks = derivePendingBackgroundWork({
      latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
      providerThreads: [],
      turnItems,
    });
    expect(tasks).toEqual([
      {
        taskId: "timed-item",
        kind: "command",
        description: "npm test",
        startedAt: "2026-04-20T00:00:01.000Z",
        plusplus: { startedAt: "2026-04-20T00:00:01.000Z" },
      },
      { taskId: "untimed-item", kind: "command", description: "npm build" },
    ]);
  });

  it("preserves a roster task's startedAt and never fabricates one", () => {
    const tasks = derivePendingBackgroundWork({
      latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
      providerThreads: [
        {
          id: "pt-1" as never,
          pendingBackgroundTasks: [
            { taskId: "timed", kind: "command", startedAt: "2026-04-20T00:00:02.000Z" },
            { taskId: "untimed", kind: "background_task" },
          ],
        },
      ],
      turnItems: [],
    });
    expect(tasks).toEqual([
      { taskId: "timed", kind: "command", startedAt: "2026-04-20T00:00:02.000Z" },
      { taskId: "untimed", kind: "background_task" },
    ]);
  });
});

describe("derivePendingBackgroundWork kinds", () => {
  describe("pull request watches", () => {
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
    const link = (
      number: number,
      extra: {
        source?: "agent" | "stack-dismissed";
        watched?: boolean;
        state?: "open" | "closed" | "merged";
      },
    ) => ({
      host: "github.com",
      repository: "acme/app",
      number,
      url: `https://github.com/acme/app/pull/${number}`,
      source: extra.source ?? "agent",
      snapshot: extra.state === undefined ? null : { state: extra.state },
      ...(extra.watched === false ? {} : { watch }),
    });
    const pullRequests = [
      link(1, {}),
      link(2, { watched: false }),
      link(3, { source: "stack-dismissed" }),
      link(4, { state: "merged" }),
      link(5, { state: "closed" }),
    ];

    it("keeps a settled run waiting on each visible watch, as an awaited monitor", () => {
      const tasks = derivePendingBackgroundWork({
        latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
        providerThreads: [],
        turnItems: [],
        pullRequests,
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
        {
          taskId: "pull-request-watch:github.com/acme/app#4",
          description: "Watching pull request #4",
          kind: "monitor",
          startedAt: "2026-10-05T00:00:00.000Z",
          plusplus: { startedAt: "2026-10-05T00:00:00.000Z" },
          awaited: true,
        },
        {
          taskId: "pull-request-watch:github.com/acme/app#5",
          description: "Watching pull request #5",
          kind: "monitor",
          startedAt: "2026-10-05T00:00:00.000Z",
          plusplus: { startedAt: "2026-10-05T00:00:00.000Z" },
          awaited: true,
        },
      ]);
      expect(backgroundWorkHoldsCompletion(tasks)).toBe(true);
    });

    it("stops a watch whose checks all finished from holding the thread, while still listing it", () => {
      const tasks = derivePendingBackgroundWork({
        latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
        providerThreads: [],
        turnItems: [],
        pullRequests: [{ ...link(1, {}), watch: { ...watch, passed: true, checksPending: false } }],
      });
      expect(tasks).toEqual([
        {
          taskId: "pull-request-watch:github.com/acme/app#1",
          description: "Watching pull request #1",
          kind: "monitor",
          startedAt: "2026-10-05T00:00:00.000Z",
          plusplus: { startedAt: "2026-10-05T00:00:00.000Z" },
        },
      ]);
      expect(backgroundWorkHoldsCompletion(tasks)).toBe(false);
      // Unlike a monitor that wakes per line, it lets a comment wake's run complete too.
      expect(
        monitorHoldsWakeCompletion({
          latestRunBackgroundWake: true,
          pendingBackgroundTasks: tasks,
        }),
      ).toBe(false);
      expect(
        monitorHoldsWakeCompletion({
          latestRunBackgroundWake: true,
          pendingBackgroundTasks: [...tasks, { taskId: "tail", kind: "monitor" }],
        }),
      ).toBe(true);

      const running = derivePendingBackgroundWork({
        latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
        providerThreads: [],
        turnItems: [],
        pullRequests: [{ ...link(1, {}), watch: { ...watch, checksPending: true } }],
      });
      expect(backgroundWorkHoldsCompletion(running)).toBe(true);

      // Its watch has yet to wake the agent with the merge, so settling on merge waits for it.
      const merged = derivePendingBackgroundWork({
        latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
        providerThreads: [],
        turnItems: [],
        pullRequests: [
          {
            ...link(1, { state: "merged" }),
            watch: { ...watch, passed: true, checksPending: false },
          },
        ],
      });
      expect(backgroundWorkHoldsCompletion(merged)).toBe(true);

      const untilMerged = derivePendingBackgroundWork({
        latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
        providerThreads: [],
        turnItems: [],
        pullRequests: [
          {
            ...link(1, { state: "open" }),
            watch: { ...watch, passed: true, checksPending: false, until: "merged" as const },
          },
        ],
      });
      expect(backgroundWorkHoldsCompletion(untilMerged)).toBe(true);
    });
  });
});
