import { MergeSettings } from "../upstreamMerge/MergeSettings";

export { runManualUpstreamCheck } from "../state/upstreamRelease";

export function AboutUpstreamSlot() {
  return <MergeSettings />;
}
