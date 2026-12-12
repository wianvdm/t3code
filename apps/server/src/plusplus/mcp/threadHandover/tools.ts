import {
  ModelSelection,
  OrchestrationV2DispatchCommandResult,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as ThreadHandoverService from "../../../orchestration-v2/ThreadHandoverService.ts";
import { McpInvocationContext, ThreadManagementService } from "../../facade.ts";

// Copy of the unexported upstream helper in mcp/toolkits/thread/tools.ts; keep in step.
const commandTool = {
  success: OrchestrationV2DispatchCommandResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    SecureRandom.SecureRandom,
  ],
};

const ThreadHandoverTool = Tool.make("t3_thread_handover", {
  ...commandTool,
  description:
    "Hand this thread off to a deterministic new top-level continuation: a fresh thread in the same workspace and project, not a fork or clone. `message` is the next user request in the successor; `title` names it; `modelSelection` overrides its setup. The source thread settles only after the handover artifact is written and the successor is launched. Rejected while delegated work is active. Omit `threadId` for this thread.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    message: Schema.String.check(Schema.isMaxLength(100000)),
    title: Schema.optional(TrimmedNonEmptyString),
    modelSelection: Schema.optional(ModelSelection),
    clientRequestId: Schema.optional(Schema.String),
  }),
  success: Schema.Struct({
    threadId: ThreadId,
    handoverId: Schema.String,
    manifestPath: Schema.String,
    link: Schema.optional(Schema.String),
    settlesWhenTurnEnds: Schema.Boolean,
  }),
  dependencies: [
    ...commandTool.dependencies,
    ThreadHandoverService.ThreadHandoverService,
    Digest.Digest,
  ],
})
  .annotate(Tool.Title, "Hand thread to a new top-level continuation")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

export const ThreadHandoverToolkit = Toolkit.make(ThreadHandoverTool);
