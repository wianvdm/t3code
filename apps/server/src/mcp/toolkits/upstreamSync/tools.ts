import { OrchestratorMcpFailure, ProjectId } from "@t3tools/contracts";
import {
  UpstreamSyncFailure,
  UpstreamSyncRun,
  UpstreamSyncRunId,
} from "@t3tools/contracts/plusplus/upstreamSync";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as UpstreamSyncService from "../../../plusplus/upstreamSync/UpstreamSyncService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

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
    "Start the fork's merge of an upstream release tag in a project, in its own worktree. Use when the user asks to sync or merge upstream. Runs in the background: follow it with `t3_upstream_sync_status`. Fork maintainers only. Never finishes the sync.",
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
  description:
    "Find the project's active upstream sync run, or null when there is none. Use to get a `runId` before checking status.",
  parameters: Schema.Struct({ projectId: ProjectId }),
  success: Schema.NullOr(UpstreamSyncRun),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const UpstreamSyncStatusTool = Tool.make("t3_upstream_sync_status", {
  ...shared,
  description:
    "Report an upstream sync run: phase, status, numbered stops needing a decision, and events so far.",
  parameters: runIdParameters,
  success: UpstreamSyncRun,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const UpstreamSyncResumeTool = Tool.make("t3_upstream_sync_resume", {
  ...shared,
  description:
    "Continue an interrupted, cancelled, failed or halted run from the phase after its last completed one. Use after the cause is fixed.",
  parameters: runIdParameters,
  success: UpstreamSyncRun,
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false);

const UpstreamSyncRerunTool = Tool.make("t3_upstream_sync_rerun", {
  ...shared,
  description:
    "Rerun the verify gates of a halted or ready run whose merge is prepared. Use after resolving its stops in the run's worktree.",
  parameters: runIdParameters,
  success: UpstreamSyncRun,
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false);

const UpstreamSyncHandoffPromptTool = Tool.make("t3_upstream_sync_handoff_prompt", {
  ...shared,
  description:
    "Return the prompt that hands a halted run's stops to an agent. Use to resolve conflicted paths in the run's worktree. Fails unless the run is halted with stops.",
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
