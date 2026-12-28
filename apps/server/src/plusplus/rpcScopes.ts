import { TOKEN_EFFICIENCY_SERVER_RPC_SCOPES } from "@t3tools/contracts/plusplus/tokenEfficiency";
import { UPSTREAM_MERGE_SERVER_RPC_SCOPES } from "@t3tools/contracts/plusplus/upstreamMerge";

export const PLUSPLUS_RPC_REQUIRED_SCOPES = {
  ...TOKEN_EFFICIENCY_SERVER_RPC_SCOPES,
  ...UPSTREAM_MERGE_SERVER_RPC_SCOPES,
} as const;
