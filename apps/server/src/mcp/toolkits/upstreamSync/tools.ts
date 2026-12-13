import { OrchestratorMcpFailure, ProjectId } from "@t3tools/contracts";
import {
  UpstreamSyncFailure,
  UpstreamSyncRun,
  UpstreamSyncRunId,
} from "@t3tools/contracts/plusplus/upstreamSync";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import { McpInvocationContext, ThreadManagementService } from "../../../plusplus/facade.ts";
import * as UpstreamSyncService from "../../../plusplus/upstreamSync/UpstreamSyncService.ts";

const shared = {
  failure: Schema.Union([UpstreamSyncFailure, OrchestratorMcpFailure]),
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    UpstreamSyncService.UpstreamSyncService,
  ],
};

const runIdParameters = Schema.Struct({
  runId: UpstreamSyncRunId.annotate({
    description: "The run's `runId` from `t3_upstream_sync_current` or `t3_upstream_sync_start`.",
  }),
});

const UpstreamSyncStartTool = Tool.make("t3_upstream_sync_start", {
  ...shared,
  description:
    "Start the fork's upstream release merge in its own worktree when asked to sync. Runs in background: follow with `t3_upstream_sync_status`. Fork maintainers only; never finishes the sync.",
  parameters: Schema.Struct({
    projectId: ProjectId.annotate({ description: "The project that is the fork checkout." }),
    tag: Schema.String.annotate({ description: "Upstream release tag, such as `v0.1.13`." }),
  }),
  success: UpstreamSyncRun,
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false);

const UpstreamSyncCurrentTool = Tool.make("t3_upstream_sync_current", {
  ...shared,
  description: "Find the project's active upstream sync run, or null.",
  parameters: Schema.Struct({ projectId: ProjectId }),
  success: Schema.NullOr(UpstreamSyncRun),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const UpstreamSyncStatusTool = Tool.make("t3_upstream_sync_status", {
  ...shared,
  description:
    "Report phase, status, events, current numbered stops and gate results with their current `action`. User actions: the user runs commands on the server host in the given cwd, then `next` (resume, rerun or discard). Agent actions: hand off.",
  parameters: runIdParameters,
  success: UpstreamSyncRun,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const UpstreamSyncResumeTool = Tool.make("t3_upstream_sync_resume", {
  ...shared,
  description:
    "Continue an interrupted, cancelled, failed or halted run once the cause is fixed. After prepare it runs resolve, followed by verify.",
  parameters: runIdParameters,
  success: UpstreamSyncRun,
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false);

const UpstreamSyncRerunTool = Tool.make("t3_upstream_sync_rerun", {
  ...shared,
  description:
    "Rerun resolve, then verify, on a halted or ready run with a prepared merge, after its stops are fixed in the run's worktree.",
  parameters: runIdParameters,
  success: UpstreamSyncRun,
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false);

const UpstreamSyncHandoffPromptTool = Tool.make("t3_upstream_sync_handoff_prompt", {
  ...shared,
  description:
    "Return an agent prompt to resolve a halted run's agent-action stops in its worktree. Fails when none remain: never hand off a user-only halt.",
  parameters: runIdParameters,
  success: Schema.Struct({ prompt: Schema.String }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

export const UpstreamSyncToolkit = Toolkit.make(
  UpstreamSyncStartTool,
  UpstreamSyncCurrentTool,
  UpstreamSyncStatusTool,
  UpstreamSyncResumeTool,
  UpstreamSyncRerunTool,
  UpstreamSyncHandoffPromptTool,
);
