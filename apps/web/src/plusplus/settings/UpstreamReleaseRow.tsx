import { T, useGT } from "gt-react";
import { useState } from "react";

import { APP_VERSION } from "../../branding";
import { useDesktopUpdateState } from "../../state/desktopUpdate";
import {
  runManualUpstreamCheck,
  useUpstreamMergeEligible,
  useUpstreamRelease,
} from "../state/upstreamRelease";
import { Button } from "~/components/ui/button";
import {
  isUpstreamReleaseNotificationBuild,
  shouldDeferUpstreamMerge,
  upstreamBaseTagForVersion,
} from "../upstreamRelease.logic";
import { SettingsRow } from "~/components/settings/settingsLayout";
import { statusLabel } from "../upstreamSync/UpstreamSyncDialog";
import { openUpstreamSyncDialog, useForkUpstreamSync } from "../upstreamSync/upstreamSyncState";

function UpstreamReleaseRowContent() {
  const gt = useGT();
  const eligible = useUpstreamMergeEligible();
  const updateState = useDesktopUpdateState();
  const result = useUpstreamRelease();
  const { run } = useForkUpstreamSync(eligible);
  const [isChecking, setIsChecking] = useState(false);

  if (!eligible) {
    return null;
  }

  if (run !== null) {
    return (
      <SettingsRow
        title={gt("Upstream release")}
        description={gt("{tag} merge: {status}", {
          tag: run.tag,
          status: statusLabel(run.status, gt),
        })}
        status={gt("The merge runs in its own worktree. Nothing is pushed.")}
        control={
          <Button size="sm" variant="outline" onClick={openUpstreamSyncDialog}>
            <T>View merge progress</T>
          </Button>
        }
      />
    );
  }

  if (!result || result.kind === "merged") {
    return null;
  }

  if (result.kind === "unknown") {
    const handleRetry = () => {
      setIsChecking(true);
      void runManualUpstreamCheck().finally(() => setIsChecking(false));
    };
    return (
      <SettingsRow
        title={gt("Upstream release")}
        description={gt("Upstream release status is unavailable.")}
        status={gt("The release check failed. Retry to check again.")}
        control={
          <Button size="sm" variant="outline" disabled={isChecking} onClick={handleRetry}>
            {isChecking ? gt("Checking…") : gt("Check again")}
          </Button>
        }
      />
    );
  }

  const deferMerge = shouldDeferUpstreamMerge(updateState);
  return (
    <SettingsRow
      title={gt("Upstream release")}
      description={gt("{tag} is ready to merge", { tag: result.tag })}
      status={
        deferMerge
          ? gt("Update the fork app first, then start the merge.")
          : gt("Merges the release in its own worktree. Nothing is pushed.")
      }
      control={
        <Button size="sm" variant="outline" disabled={deferMerge} onClick={openUpstreamSyncDialog}>
          <T>Merge upstream</T>
        </Button>
      }
    />
  );
}

export function UpstreamReleaseRow() {
  const gt = useGT();
  if (!isUpstreamReleaseNotificationBuild) {
    return null;
  }

  const upstreamBaseTag = upstreamBaseTagForVersion(APP_VERSION);

  return (
    <>
      <SettingsRow title={gt("Upstream base")} description={upstreamBaseTag} />
      <UpstreamReleaseRowContent />
    </>
  );
}
