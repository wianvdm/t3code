import { MergeSettings } from "../upstreamMerge/MergeSettings";
import { useUpstreamMergePreview } from "../upstreamMerge/mergeState";
import { UpstreamReleaseRow } from "./UpstreamReleaseRow";

export { runManualUpstreamCheck } from "../state/upstreamRelease";

export function AboutUpstreamSlot() {
  const preview = useUpstreamMergePreview();
  return preview ? <MergeSettings /> : <UpstreamReleaseRow />;
}
