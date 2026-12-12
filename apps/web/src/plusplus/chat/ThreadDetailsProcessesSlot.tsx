import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

import { ThreadProcessesPanel } from "./ThreadProcessesPanel";

const SCROLLABLE_CONTENT_SELECTOR =
  "[data-thread-relationships-panel], [data-thread-side-chats-panel], [data-thread-details-pr-list], [data-thread-automations-panel], [data-thread-details-server-overflow], [data-thread-processes-panel]";

export function threadDetailsScrollableContentSelector(additional?: string): string {
  return additional === undefined
    ? SCROLLABLE_CONTENT_SELECTOR
    : `${SCROLLABLE_CONTENT_SELECTOR}, ${additional}`;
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
    <ThreadProcessesPanel
      environmentId={props.environmentId}
      threadId={props.threadId}
      isStoppingBackgroundWork={props.isStoppingBackgroundWork}
      onStopBackgroundWork={props.onStopBackgroundWork}
    />
  );
}
