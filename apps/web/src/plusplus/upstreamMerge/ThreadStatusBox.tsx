import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ScopedProjectRef, ThreadId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";

import { Button, useProjects, useQuietThreadShell } from "../facade";
import { ThreadDetailsSection } from "../facade.chat";
import { pickForkProject } from "../upstreamRelease.logic";
import { useMerge, useUpstreamMergePreview } from "./mergeState";
import type { MergeView, ScreenName } from "./mergeView.logic";
import { useOpenUpstreamMerge } from "./openUpstreamMerge";

/** The states in which AI may still ask something. */
const ASKING_SCREENS: ReadonlySet<ScreenName> = new Set([
  "ai-question",
  "ai-working",
  "ai-reopen",
  "yours-to-decide",
]);

interface ThreadStatusBoxProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

function StatusSection({ view }: { readonly view: MergeView }) {
  const gt = useGT();
  const openPage = useOpenUpstreamMerge();
  return (
    <ThreadDetailsSection headingId="upstream-merge-status" title={gt`Upstream merge`}>
      <div className="min-w-0 space-y-2 px-2.5 text-xs">
        <p className="wrap-anywhere">
          <strong className="font-medium">
            <T>Now:</T>
          </strong>{" "}
          {view.headline}
        </p>
        {view.countsLine === null ? null : (
          <p className="text-muted-foreground wrap-anywhere">{view.countsLine}</p>
        )}
        {view.screen === "yours-to-decide" ? (
          <div className="space-y-2">
            <p className="wrap-anywhere">{view.need}</p>
            <Button size="xs" variant="outline" onClick={openPage}>
              <T>Open it on the page</T>
            </Button>
          </div>
        ) : null}
        {ASKING_SCREENS.has(view.screen) ? (
          <p className="text-muted-foreground">
            <T>Questions are answered in the panel, on the page or here.</T>
          </p>
        ) : null}
        <Button size="xs" variant="outline" onClick={openPage}>
          <T>Open merge page</T>
        </Button>
      </div>
    </ThreadDetailsSection>
  );
}

/** Subscribes to the merge, so only a thread of the merge's project mounts it. */
function MergeThreadStatus({ threadId }: { readonly threadId: ThreadId }) {
  const { source, runView } = useMerge();
  const run = source.state === "ready" ? source.snapshot.run : null;
  if (run?.ai?.threadId !== threadId || runView === null) return null;
  return <StatusSection view={runView} />;
}

function ProjectThreadStatus({ environmentId, threadId }: ThreadStatusBoxProps) {
  const projects = useProjects();
  const thread = useQuietThreadShell(scopeThreadRef(environmentId, threadId));
  const fork: ScopedProjectRef | null = pickForkProject(projects);
  if (fork?.environmentId !== environmentId || thread?.projectId !== fork.projectId) return null;
  return <MergeThreadStatus threadId={threadId} />;
}

export function ThreadStatusBox(props: ThreadStatusBoxProps) {
  if (!useUpstreamMergePreview()) return null;
  return <ProjectThreadStatus {...props} />;
}
