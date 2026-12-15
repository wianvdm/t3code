// oxlint-disable t3code/no-mock-soup-in-tests -- ++ test predates upstream's mock ban; migrate to fakes separately.
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

vi.mock(import("./ThreadProcessesPanel"), () => ({
  ThreadProcessesPanel: ({ threadId }: { readonly threadId: string }) => (
    <div data-testid="thread-processes">{threadId}</div>
  ),
}));

import { ThreadDetailsProcessesSlot } from "./ThreadDetailsProcessesSlot";

const environmentId = EnvironmentId.make("environment-1");
const threadId = ThreadId.make("thread-1");

function subject(
  density: ComponentProps<typeof ThreadDetailsProcessesSlot>["density"],
  draftId: string | undefined,
) {
  return (
    <ThreadDetailsProcessesSlot
      density={density}
      draftId={draftId}
      environmentId={environmentId}
      threadId={threadId}
      isStoppingBackgroundWork={false}
      onStopBackgroundWork={() => {}}
    />
  );
}

it("shows processes only for full details on an existing thread", async () => {
  await using screen = await render(subject("full", undefined));
  await expect.element(screen.getByTestId("thread-processes")).toBeVisible();

  await screen.rerender(subject("compact", undefined));
  expect(screen.container.querySelector("[data-testid='thread-processes']")).toBeNull();

  await screen.rerender(subject("full", "draft-1"));
  expect(screen.container.querySelector("[data-testid='thread-processes']")).toBeNull();

  await screen.rerender(subject("full", undefined));
  await expect.element(screen.getByTestId("thread-processes")).toBeVisible();
});
