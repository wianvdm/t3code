import { ProviderDriverKind } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { LimitWindowVendorIconSlot } from "./LimitWindowVendorIconSlot";

it("shows a model vendor icon for multi-vendor drivers", async () => {
  await using screen = await render(
    <LimitWindowVendorIconSlot driver={ProviderDriverKind.make("pi")} name="Claude Sonnet 4.5" />,
  );
  const icon = screen.container.querySelector("svg");
  expect(icon).not.toBeNull();
  expect(icon?.classList.contains("size-3.5")).toBe(true);
});

it("leaves single-vendor driver windows unchanged", async () => {
  await using screen = await render(
    <LimitWindowVendorIconSlot driver={ProviderDriverKind.make("codex")} name="GPT-5 Codex" />,
  );
  expect(screen.container.querySelector("svg")).toBeNull();
  expect(screen.container.textContent).toBe("");
});
