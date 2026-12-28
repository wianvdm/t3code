// oxlint-disable t3code/no-mock-soup-in-tests -- the socket driver is the one fake installFakeEnvironment needs, and it has no other way in.
import { RegistryContext } from "@effect/atom-react";
import { ProjectId } from "@t3tools/contracts";
import { UPSTREAM_MERGE_WS_METHODS } from "@t3tools/contracts/plusplus/upstreamMerge";
import type * as Context from "effect/Context";
import * as Stream from "effect/Stream";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { answerRpc, installFakeEnvironment, type FakeDriver } from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";
import { useProjects } from "../facade";
import { mergeFixtures } from "../upstreamMerge/mergeFixtures";
import { useUpstreamMergePaletteActions } from "../upstreamMerge/openUpstreamMerge";
import { SidebarUpstreamReleasePill } from "./SidebarUpstreamReleasePill";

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

const forkProject = {
  id: ProjectId.make("project-1"),
  title: "fork",
  repositoryIdentity: {
    canonicalKey: "github.com/wianvdm/t3code",
    locator: { source: "git-remote", remoteName: "origin", remoteUrl: "https://example.invalid" },
  },
};

function PaletteEntries() {
  return useUpstreamMergePaletteActions().map((entry) => (
    <button key={entry.value} type="button" onClick={() => void entry.run()}>
      {entry.title}
    </button>
  ));
}

function ProjectCount() {
  return <output aria-label="project count">{useProjects().length}</output>;
}

async function setup(options: { readonly fork?: boolean; readonly previewKey?: string } = {}) {
  const stack = new AsyncDisposableStack();
  if (options.previewKey === undefined) localStorage.removeItem("t3code:upstream-merge-preview");
  else localStorage.setItem("t3code:upstream-merge-preview", options.previewKey);
  stack.defer(() => localStorage.removeItem("t3code:upstream-merge-preview"));
  stack.use(
    installFakeEnvironment([], {
      extraProjects: options.fork === false ? [] : [forkProject],
    }),
  );
  let subscriptions = 0;
  stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.subscribe, () => {
      subscriptions += 1;
      return Stream.concat(Stream.succeed(mergeFixtures.decide.snapshot), Stream.never);
    }),
  );
  const registry = AtomRegistry.make();
  stack.defer(() => registry.dispose());
  const screen = stack.use(
    await render(
      <RegistryContext.Provider value={registry}>
        <ProjectCount />
        <SidebarUpstreamReleasePill />
        <PaletteEntries />
      </RegistryContext.Provider>,
    ),
  );
  await expect
    .element(page.getByLabelText("project count"))
    .toHaveTextContent(options.fork === false ? "1" : "2");
  return {
    screen,
    subscriptions: () => subscriptions,
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

const mergeButton = () =>
  page.getByRole("button", { name: /^Open upstream merge: Merge v9\.9\.0/ });
const paletteButton = () => page.getByRole("button", { name: "Open upstream merge", exact: true });

// A late reconnect from an earlier test would otherwise count against this RPC assertion.
it("renders no button or palette entry and sends no RPC without a fork project", async () => {
  await using app = await setup({ fork: false });

  await expect.element(mergeButton()).not.toBeInTheDocument();
  await expect.element(paletteButton()).not.toBeInTheDocument();
  expect(app.subscriptions()).toBe(0);
});

it("renders the merge button and palette entry without the preview key", async () => {
  await using app = await setup();

  await expect.element(mergeButton()).toBeVisible();
  await expect.element(paletteButton()).toBeVisible();
  await paletteButton().click();
  await vi.waitFor(() =>
    expect(app.screen.router?.state.location.pathname).toBe("/upstream-merge"),
  );
});

it.each(["0", "1"])("ignores a leftover preview key of %s", async (previewKey) => {
  await using _app = await setup({ previewKey });

  await expect.element(mergeButton()).toBeVisible();
  await expect.element(paletteButton()).toBeVisible();
  expect(document.querySelector("[data-sidebar-pill='upstream-release']")).toBeNull();
});
