// oxlint-disable t3code/no-mock-soup-in-tests -- ++ test predates upstream's mock ban; migrate to fakes separately.
import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

vi.mock(import("./ContextBridgeSettings"), () => ({
  ContextBridgeSettingsSection: ({ readOnly }: { readonly readOnly?: boolean }) => (
    <div data-testid="environment-context-bridge" data-read-only={String(readOnly)} />
  ),
  ProviderContextBridgeSection: ({ driver }: { readonly driver: string }) => (
    <div data-testid="provider-context-bridge">{driver}</div>
  ),
}));

import { ContextBridgeSettingsSlot, ProviderContextBridgeSlot } from "./ProviderContextBridgeSlot";

const environmentId = EnvironmentId.make("environment-1");

function providerSubject(input: {
  readonly environmentId?: EnvironmentId | undefined;
  readonly driverOption?: unknown;
}) {
  return (
    <ProviderContextBridgeSlot
      environmentId={input.environmentId}
      driverOption={input.driverOption}
      driver="claudeAgent"
      readOnly={false}
    />
  );
}

it("renders the provider bridge only when its environment and driver are available", async () => {
  await using screen = await render(providerSubject({ driverOption: {} }));
  expect(screen.container.querySelector("[data-testid='provider-context-bridge']")).toBeNull();

  await screen.rerender(providerSubject({ environmentId, driverOption: undefined }));
  expect(screen.container.querySelector("[data-testid='provider-context-bridge']")).toBeNull();

  await screen.rerender(providerSubject({ environmentId, driverOption: {} }));
  await expect.element(screen.getByTestId("provider-context-bridge")).toBeVisible();
  expect(screen.getByTestId("provider-context-bridge").element().textContent).toBe("claudeAgent");
});

it("disables environment bridge writes for read-only settings or insufficient permission", async () => {
  const subject = (readOnly: boolean, canWriteSettings: boolean) => (
    <ContextBridgeSettingsSlot
      environmentId={environmentId}
      readOnly={readOnly}
      canWriteSettings={canWriteSettings}
    />
  );
  await using screen = await render(subject(false, false));
  expect(
    screen.getByTestId("environment-context-bridge").element().getAttribute("data-read-only"),
  ).toBe("true");

  await screen.rerender(subject(false, true));
  expect(
    screen.getByTestId("environment-context-bridge").element().getAttribute("data-read-only"),
  ).toBe("false");

  await screen.rerender(subject(true, true));
  expect(
    screen.getByTestId("environment-context-bridge").element().getAttribute("data-read-only"),
  ).toBe("true");
});
