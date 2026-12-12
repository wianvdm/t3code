import * as Layer from "effect/Layer";

import * as UpstreamSyncHandlers from "../../mcp/toolkits/upstreamSync/handlers.ts";
import { UpstreamSyncToolkit } from "../../mcp/toolkits/upstreamSync/tools.ts";
import type { ToolkitRegistration } from "../facade.mcp.ts";
import * as ThreadHandoverHandlers from "./threadHandover/handlers.ts";
import { ThreadHandoverToolkit } from "./threadHandover/tools.ts";

export const threadHandoverToolkitRegistration = (toolkitRegistration: ToolkitRegistration) =>
  toolkitRegistration(ThreadHandoverToolkit, ThreadHandoverHandlers.layer);

export const plusPlusToolkits = (toolkitRegistration: ToolkitRegistration) =>
  Layer.mergeAll(
    toolkitRegistration(UpstreamSyncToolkit, UpstreamSyncHandlers.layer),
    threadHandoverToolkitRegistration(toolkitRegistration),
  );
