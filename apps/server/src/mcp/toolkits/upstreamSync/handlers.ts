import * as Effect from "effect/Effect";

import * as UpstreamSyncService from "../../../plusplus/upstreamSync/UpstreamSyncService.ts";
import { McpToolAccess } from "../../../plusplus/facade.ts";
import { UpstreamSyncToolkit } from "./tools.ts";

// Agents get no finish, discard or cancel. The service still checks UpstreamMergeAccess on
// every call; the caller rules here only decide who may change the environment at all.
export const layer = McpToolAccess.toLayer(UpstreamSyncToolkit, {
  t3_upstream_sync_start: McpToolAccess.writesEnvironment((input) =>
    UpstreamSyncService.UpstreamSyncService.use((service) => service.start(input)),
  ),
  t3_upstream_sync_current: McpToolAccess.reads((input) =>
    UpstreamSyncService.UpstreamSyncService.use((service) => service.current(input)),
  ),
  t3_upstream_sync_status: McpToolAccess.reads(({ runId }) =>
    UpstreamSyncService.UpstreamSyncService.use((service) => service.status(runId)),
  ),
  t3_upstream_sync_resume: McpToolAccess.writesEnvironment(({ runId }) =>
    UpstreamSyncService.UpstreamSyncService.use((service) => service.resume(runId)),
  ),
  t3_upstream_sync_rerun: McpToolAccess.writesEnvironment(({ runId }) =>
    UpstreamSyncService.UpstreamSyncService.use((service) => service.rerun(runId)),
  ),
  t3_upstream_sync_handoff_prompt: McpToolAccess.reads(({ runId }) =>
    UpstreamSyncService.UpstreamSyncService.use((service) =>
      Effect.map(service.handoffPrompt(runId), (prompt) => ({ prompt })),
    ),
  ),
});
