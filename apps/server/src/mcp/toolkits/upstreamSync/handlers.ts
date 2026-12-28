import { MergeFailure, type RunId } from "@t3tools/contracts/plusplus/upstreamMerge";
import * as Effect from "effect/Effect";

import { McpInvocationContext, McpToolAccess } from "../../../plusplus/facade.ts";
import { UpstreamMergeService } from "../../../plusplus/upstreamMerge/UpstreamMergeService.ts";
import { UpstreamSyncToolkit } from "./tools.ts";

const requireMergeThread = Effect.fn("UpstreamSyncHandlers.requireMergeThread")(function* (
  runId: RunId,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const caller = yield* McpInvocationContext.requireThreadScope(scope, "This tool");
  const service = yield* UpstreamMergeService;
  const status = yield* service.agent.status({ runId });
  if (status.threadId !== caller.thread.threadId) {
    return yield* new MergeFailure({
      code: "access_denied",
      message: "Only the thread that works on this merge may do this.",
    });
  }
  return service;
});

export const layer = McpToolAccess.toLayer(UpstreamSyncToolkit, {
  t3_upstream_sync_start: McpToolAccess.writesEnvironment((input) =>
    UpstreamMergeService.use((service) => service.agent.start(input)),
  ),
  t3_upstream_sync_current: McpToolAccess.reads(({ projectId }) =>
    UpstreamMergeService.use((service) => service.agent.current(projectId)),
  ),
  t3_upstream_sync_status: McpToolAccess.reads(({ runId }) =>
    UpstreamMergeService.use((service) => service.agent.status({ runId })),
  ),
  t3_upstream_sync_item: McpToolAccess.reads((input) =>
    UpstreamMergeService.use((service) => service.agent.item(input)),
  ),
  t3_upstream_sync_resolved: McpToolAccess.readsAsCaller(({ runId, path }) =>
    Effect.flatMap(requireMergeThread(runId), (service) => service.agent.resolved({ runId, path })),
  ),
  t3_upstream_sync_ask: McpToolAccess.readsAsCaller(({ runId, kind, path, text, options }) =>
    Effect.flatMap(requireMergeThread(runId), (service) =>
      service.agent.ask({ runId, kind, path, text, options }),
    ),
  ),
});
