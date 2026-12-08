import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { OrchestrationV2ProviderThreadJson } from "./orchestrationV2.ts";

const decodeOrchestrationV2ProviderThreadJson = Schema.decodeUnknownSync(
  OrchestrationV2ProviderThreadJson,
);
const encodeOrchestrationV2ProviderThreadJson = Schema.encodeSync(
  OrchestrationV2ProviderThreadJson,
);

describe("background work kinds from older or newer servers", () => {
  it("keeps startedAt on roster tasks, including kinds from a newer server", () => {
    const providerThread = decodeOrchestrationV2ProviderThreadJson({
      id: "provider-thread-1",
      driver: "claude",
      providerInstanceId: "claudeAgent",
      providerSessionId: null,
      appThreadId: "thread-1",
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: "2026-04-20T00:00:00.000Z",
      updatedAt: "2026-04-20T00:00:00.000Z",
      pendingBackgroundTasks: [
        { taskId: "bg-1", kind: "command", startedAt: "2026-04-20T00:00:01.000Z" },
        { taskId: "bg-2", kind: "workflow", startedAt: "2026-04-20T00:00:02.000Z" },
        { taskId: "bg-3", kind: "command" },
        {
          taskId: "bg-4",
          kind: "command",
          startedAt: "2026-04-20T00:00:03.000Z",
          plusplus: { startedAt: "2026-04-20T00:00:03.000Z" },
        },
      ],
    });
    expect(providerThread.pendingBackgroundTasks).toEqual([
      { taskId: "bg-1", kind: "command", startedAt: "2026-04-20T00:00:01.000Z" },
      { taskId: "bg-2", kind: "background_task", startedAt: "2026-04-20T00:00:02.000Z" },
      { taskId: "bg-3", kind: "command" },
      {
        taskId: "bg-4",
        kind: "command",
        startedAt: "2026-04-20T00:00:03.000Z",
        plusplus: { startedAt: "2026-04-20T00:00:03.000Z" },
      },
    ]);
    // Round-trips unchanged, so a persisted roster never loses a stamped start.
    expect(encodeOrchestrationV2ProviderThreadJson(providerThread).pendingBackgroundTasks).toEqual(
      providerThread.pendingBackgroundTasks,
    );
  });
});
