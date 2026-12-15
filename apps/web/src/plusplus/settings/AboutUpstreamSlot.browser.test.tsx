// oxlint-disable t3code/no-mock-soup-in-tests -- ++ test predates upstream's mock ban; migrate to fakes separately.
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

vi.mock(import("./UpstreamReleaseRow"), () => ({
  UpstreamReleaseRow: () => <div>Upstream release settings</div>,
}));
vi.mock(import("../state/upstreamRelease"), () => ({
  runManualUpstreamCheck: vi.fn(),
}));

import { AboutUpstreamSlot } from "./AboutUpstreamSlot";

it("mounts the upstream release settings in the about section", async () => {
  await using screen = await render(<AboutUpstreamSlot />);
  await expect.element(screen.getByText("Upstream release settings")).toBeVisible();
});
