import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./facade.ts";
import { TokenEfficiencyRpcs } from "./tokenEfficiency.ts";
import { UpstreamMergeRpcs } from "./upstreamMerge.ts";
import { UpstreamSyncRpcs } from "./upstreamSync.ts";

export const PLUSPLUS_WS_METHODS = {
  plusplusUpstreamMergeAccess: "plusplus.upstreamMergeAccess",
} as const;

const WsPlusplusUpstreamMergeAccessRpc = Rpc.make(PLUSPLUS_WS_METHODS.plusplusUpstreamMergeAccess, {
  payload: Schema.Struct({}),
  success: Schema.Boolean,
  error: EnvironmentAuthorizationError,
});

export const PlusplusRpcs = [
  ...TokenEfficiencyRpcs,
  ...UpstreamSyncRpcs,
  ...UpstreamMergeRpcs,
  WsPlusplusUpstreamMergeAccessRpc,
] as const;
