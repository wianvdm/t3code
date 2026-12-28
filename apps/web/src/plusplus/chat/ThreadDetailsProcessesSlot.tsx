import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

import { ThreadStatusBox } from "../upstreamMerge/ThreadStatusBox";
import { ThreadProcessesPanel } from "./ThreadProcessesPanel";

export function threadDetailsScrollableContentSelector(upstreamSelector: string): string {
  return `${upstreamSelector}, [data-thread-processes-panel]`;
}

export function ThreadDetailsProcessesSlot(props: {
  readonly density: "full" | "compact" | "essential";
  readonly draftId: string | undefined;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly isStoppingBackgroundWork: boolean | undefined;
  readonly onStopBackgroundWork: (() => void) | undefined;
}) {
  if (props.density !== "full" || props.draftId !== undefined) return null;
  return (
    <>
      <ThreadStatusBox environmentId={props.environmentId} threadId={props.threadId} />
      <ThreadProcessesPanel
        environmentId={props.environmentId}
        threadId={props.threadId}
        isStoppingBackgroundWork={props.isStoppingBackgroundWork}
        onStopBackgroundWork={props.onStopBackgroundWork}
      />
    </>
  );
}
