import { WS_METHODS } from "@t3tools/contracts";

import { RPC_AGGREGATES as TOKEN_EFFICIENCY_RPC_AGGREGATES } from "./tokenEfficiency/rpcHandlers.ts";
import { RPC_AGGREGATES as UPSTREAM_MERGE_RPC_AGGREGATES } from "./upstreamMerge/rpcHandlers.ts";
import { RPC_AGGREGATES as UPSTREAM_SYNC_RPC_AGGREGATES } from "./upstreamSync/rpcHandlers.ts";

export const PLUSPLUS_RPC_AGGREGATES = {
  ...TOKEN_EFFICIENCY_RPC_AGGREGATES,
  ...UPSTREAM_SYNC_RPC_AGGREGATES,
  ...UPSTREAM_MERGE_RPC_AGGREGATES,
  [WS_METHODS.plusplusUpstreamMergeAccess]: "plusplus",
} as const;
