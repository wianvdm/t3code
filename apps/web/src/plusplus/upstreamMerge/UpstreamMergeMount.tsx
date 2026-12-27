import { UpstreamSyncDialog } from "../upstreamSync/UpstreamSyncDialog";
import { MergeNotifications } from "./MergeNotifications";
import { useUpstreamMergePreview } from "./mergeState";

export function UpstreamMergeMount() {
  const preview = useUpstreamMergePreview();
  return (
    <>
      <UpstreamSyncDialog />
      {preview ? <MergeNotifications /> : null}
    </>
  );
}
