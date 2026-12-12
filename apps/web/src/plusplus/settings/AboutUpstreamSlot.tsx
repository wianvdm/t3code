import { UpstreamReleaseRow } from "./UpstreamReleaseRow";

export { runManualUpstreamCheck } from "../state/upstreamRelease";

export function AboutUpstreamSlot() {
  return <UpstreamReleaseRow />;
}
