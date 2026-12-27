import { AuthOrchestrationReadScope, WS_METHODS } from "@t3tools/contracts";
import { TOKEN_EFFICIENCY_SERVER_RPC_SCOPES } from "@t3tools/contracts/plusplus/tokenEfficiency";
import { UPSTREAM_MERGE_SERVER_RPC_SCOPES } from "@t3tools/contracts/plusplus/upstreamMerge";
import { UPSTREAM_SYNC_SERVER_RPC_SCOPES } from "@t3tools/contracts/plusplus/upstreamSync";

export const PLUSPLUS_RPC_REQUIRED_SCOPES = {
  ...TOKEN_EFFICIENCY_SERVER_RPC_SCOPES,
  ...UPSTREAM_SYNC_SERVER_RPC_SCOPES,
  ...UPSTREAM_MERGE_SERVER_RPC_SCOPES,
  [WS_METHODS.plusplusUpstreamMergeAccess]: AuthOrchestrationReadScope,
} as const;
