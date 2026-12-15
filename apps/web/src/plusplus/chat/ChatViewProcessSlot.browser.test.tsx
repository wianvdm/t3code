// oxlint-disable t3code/no-mock-soup-in-tests -- ++ test predates upstream's mock ban; migrate to fakes separately.
import {
  EnvironmentId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts";
import { memo } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useThreadVisibleTurnItems: () => [],
}));
vi.mock(import("~/components/chat/V2ItemInspector"), () => ({
  V2ItemInspector: memo(() => <div>Projected process output</div>),
}));

import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { retainThreadOverlaysForThread } from "~/components/chat/threadOverlayRetention";
import { act, render } from "../../../test/render";
import { ChatViewProcessSlot } from "./ChatViewProcessSlot";
import { openProcessDetailsDialog } from "./ProcessDetailsDialogHost";

const environmentId = EnvironmentId.make("environment-1");
const threadId = ThreadId.make("thread-1");
const threadKey = `${environmentId}:${threadId}`;

function subject() {
  return (
    <AppAtomRegistryProvider>
      <ChatViewProcessSlot
        threadKey={threadKey}
        threadRef={{ environmentId, threadId }}
        cwd={undefined}
        workspaceRoot={undefined}
        onOpenToolDiff={() => {}}
      />
    </AppAtomRegistryProvider>
  );
}

it("hosts the requested process details for the active thread", async () => {
  retainThreadOverlaysForThread(null);
  await using _screen = await render(subject());
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();

  const projectedItem = {
    sourceThreadId: threadId,
    sourceItemId: TurnItemId.make("item-1"),
  } as unknown as OrchestrationV2ProjectedTurnItem;
  await act(async () => {
    openProcessDetailsDialog(threadKey, { title: "Build process", projectedItem });
  });

  await expect.element(page.getByRole("dialog", { name: "Build process" })).toBeVisible();
  await expect.element(page.getByText("Projected process output")).toBeVisible();
});
