import { OrchestratorMcpFailure, ProjectId } from "@t3tools/contracts";
import { Item, ItemContent, MergeFailure, RunId } from "@t3tools/contracts/plusplus/upstreamMerge";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import { McpInvocationContext, ThreadManagementService } from "../../../plusplus/facade.ts";
import { AgentStatus } from "../../../plusplus/upstreamMerge/modules.ts";
import * as UpstreamMergeService from "../../../plusplus/upstreamMerge/UpstreamMergeService.ts";

const shared = {
  failure: Schema.Union([MergeFailure, OrchestratorMcpFailure]),
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    UpstreamMergeService.UpstreamMergeService,
  ],
};

const AgentItemSchema = Schema.Struct({
  item: Item,
  content: ItemContent,
});

const UpstreamSyncStartTool = Tool.make("t3_upstream_sync_start", {
  ...shared,
  description:
    "Start a project's upstream merge on the page for a release tag; never finishes it. Follow with t3_upstream_sync_status.",
  parameters: Schema.Struct({
    projectId: ProjectId,
    tag: Schema.String,
  }),
  success: AgentStatus,
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false);

const UpstreamSyncCurrentTool = Tool.make("t3_upstream_sync_current", {
  ...shared,
  description:
    "Get the project's active merge run status, or null when none exists. Use to find runId.",
  parameters: Schema.Struct({ projectId: ProjectId }),
  success: Schema.NullOr(AgentStatus),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const UpstreamSyncStatusTool = Tool.make("t3_upstream_sync_status", {
  ...shared,
  description: "Small run summary: counts, unresolved items, and unanswered requests.",
  parameters: Schema.Struct({ runId: RunId }),
  success: AgentStatus,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const UpstreamSyncItemTool = Tool.make("t3_upstream_sync_item", {
  ...shared,
  description: "Read one item's merge state, conflict hunks, and current result.",
  parameters: Schema.Struct({ runId: RunId, path: Schema.String }),
  success: AgentItemSchema,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const UpstreamSyncResolvedTool = Tool.make("t3_upstream_sync_resolved", {
  ...shared,
  description:
    "Record a worktree file as resolved when you could not stage or accept it unedited. The app reads the file from the folder itself; your word is not taken.",
  parameters: Schema.Struct({ runId: RunId, path: Schema.String }),
  success: AgentStatus,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const UpstreamSyncAskTool = Tool.make("t3_upstream_sync_ask", {
  ...shared,
  description:
    "Record a question or a reopen request and return at once. Go on with other items or end the turn; the answer arrives as a message. Use reopen only for a locked item.",
  parameters: Schema.Struct({
    runId: RunId,
    kind: Schema.Literals(["question", "reopen"]),
    path: Schema.String,
    text: Schema.String,
    options: Schema.Array(Schema.String)
      .check(Schema.isMaxLength(4))
      .pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  }),
  success: AgentStatus,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const UpstreamSyncToolkit = Toolkit.make(
  UpstreamSyncStartTool,
  UpstreamSyncCurrentTool,
  UpstreamSyncStatusTool,
  UpstreamSyncItemTool,
  UpstreamSyncResolvedTool,
  UpstreamSyncAskTool,
);
