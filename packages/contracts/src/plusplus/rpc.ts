import { TokenEfficiencyRpcs } from "./tokenEfficiency.ts";
import { UpstreamMergeRpcs } from "./upstreamMerge.ts";

export const PLUSPLUS_WS_METHODS = {} as const;

export const PlusplusRpcs = [...TokenEfficiencyRpcs, ...UpstreamMergeRpcs] as const;
