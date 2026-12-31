import { RPC_AGGREGATES as TOKEN_EFFICIENCY_RPC_AGGREGATES } from "./tokenEfficiency/rpcHandlers.ts";
import { RPC_AGGREGATES as UPSTREAM_MERGE_RPC_AGGREGATES } from "./upstreamMerge/rpcHandlers.ts";

export const PLUSPLUS_RPC_AGGREGATES = {
  ...TOKEN_EFFICIENCY_RPC_AGGREGATES,
  ...UPSTREAM_MERGE_RPC_AGGREGATES,
} as const;
