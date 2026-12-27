// oxlint-disable t3code/no-mock-soup-in-tests -- ++ test predates upstream's mock ban; migrate to fakes separately.
import { ProjectId } from "@t3tools/contracts";
import {
  UPSTREAM_MERGE_WS_METHODS,
  type Snapshot,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import type * as Context from "effect/Context";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { answerRpc, installFakeEnvironment, type FakeDriver } from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";

vi.mock(import("./UpstreamReleaseRow"), () => ({
  UpstreamReleaseRow: () => <div>Upstream release settings</div>,
}));
vi.mock(import("../state/upstreamRelease"), () => ({
  runManualUpstreamCheck: vi.fn(),
}));
vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

import { mergeFixtures } from "../upstreamMerge/mergeFixtures";
import { AboutUpstreamSlot } from "./AboutUpstreamSlot";

const forkProject = {
  id: ProjectId.make("project-1"),
  title: "fork",
  repositoryIdentity: {
    canonicalKey: "github.com/wianvdm/t3code",
    locator: { source: "git-remote", remoteName: "origin", remoteUrl: "https://example.invalid" },
  },
};

function turnPreviewOn(snapshot: Snapshot) {
  const stack = new DisposableStack();
  localStorage.setItem("t3code:upstream-merge-preview", "1");
  stack.defer(() => localStorage.removeItem("t3code:upstream-merge-preview"));
  stack.use(installFakeEnvironment([], { extraProjects: [forkProject] }));
  stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.subscribe, () =>
      Stream.concat(Stream.succeed(snapshot), Stream.never),
    ),
  );
  return stack;
}

it("mounts the upstream release settings in the about section with the preview off", async () => {
  await using screen = await render(<AboutUpstreamSlot />);
  await expect.element(screen.getByText("Upstream release settings")).toBeVisible();
});

it("mounts the merge settings instead with the preview on", async () => {
  using _preview = turnPreviewOn(mergeFixtures.idle.snapshot);
  await using screen = await render(
    <AppAtomRegistryProvider>
      <AboutUpstreamSlot />
    </AppAtomRegistryProvider>,
  );
  await expect.element(page.getByText("Your fork is up to date with v9.8.0.")).toBeVisible();
  expect(screen.container.textContent).not.toContain("Upstream release settings");
});
