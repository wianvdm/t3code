// oxlint-disable t3code/no-mock-soup-in-tests -- ++ test predates upstream's mock ban; migrate to fakes separately.
import { ProjectId, type DesktopUpdateState } from "@t3tools/contracts";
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
import { act, render } from "../../../test/render";
import type { UpstreamSyncRun } from "@t3tools/contracts/plusplus/upstreamSync";
import type { UpstreamReleaseResult } from "../upstreamRelease.logic";

const state = vi.hoisted(() => ({
  update: null as DesktopUpdateState | null,
  release: null as UpstreamReleaseResult | null,
  eligible: true,
  openUpstreamSyncDialog: vi.fn(),
  useUpstreamReleasePolling: vi.fn(),
  run: null as UpstreamSyncRun | null,
}));

vi.mock(import("../../state/desktopUpdate"), () => ({
  useDesktopUpdateState: () => state.update,
}));
vi.mock(import("../state/upstreamRelease"), () => ({
  useUpstreamRelease: () => state.release,
  useUpstreamMergeEligible: () => state.eligible,
  // Polling would hit the live atom registry and the network; the tests only see that it ran.
  useUpstreamReleasePolling: state.useUpstreamReleasePolling,
}));
vi.mock(import("../upstreamSync/upstreamSyncState"), () => ({
  useForkUpstreamSync: () => ({ projectRef: null, run: state.run }),
  openUpstreamSyncDialog: state.openUpstreamSyncDialog,
}));
// Keep the real shouldDeferUpstreamMerge (the gate under test); pin only the
// build-variant flag so the pill renders in this environment.
vi.mock(import("../upstreamRelease.logic"), async (original) => ({
  ...(await original()),
  isUpstreamReleaseNotificationBuild: true,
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
import { useUpstreamMergePaletteActions } from "../upstreamMerge/openUpstreamMerge";
import { SidebarUpstreamReleasePill } from "./SidebarUpstreamReleasePill";

const TAG = "v2026.2.1";

const forkUpToDate: DesktopUpdateState = {
  enabled: true,
  status: "up-to-date",
  channel: "latest",
  currentVersion: "1.1.0",
  hostArch: "arm64",
  appArch: "arm64",
  runningUnderArm64Translation: false,
  availableVersion: null,
  downloadedVersion: null,
  releaseNotes: [],
  omittedReleaseCount: 0,
  downloadPercent: null,
  checkedAt: null,
  message: null,
  errorContext: null,
  canRetry: false,
};

const forkUpdateAvailable: DesktopUpdateState = {
  ...forkUpToDate,
  status: "available",
  currentVersion: "1.0.0",
  availableVersion: "1.1.0",
};

function setup() {
  state.update = null;
  state.release = { kind: "unmerged", tag: TAG };
  state.eligible = true;
  state.openUpstreamSyncDialog.mockReset();
  state.useUpstreamReleasePolling.mockReset();
  state.run = null;
}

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

/** The command palette lists these entries as they are. */
function PaletteEntries() {
  return useUpstreamMergePaletteActions().map((entry) => (
    <button key={entry.value} type="button" onClick={() => void entry.run()}>
      {entry.title}
    </button>
  ));
}

function pillButton(container: HTMLElement): HTMLButtonElement {
  const found = container.querySelector<HTMLButtonElement>("[data-provider-update-main]");
  expect(found, "upstream release pill button").not.toBeNull();
  return found!;
}

it("renders nothing when no local fork checkout matches", async () => {
  setup();
  state.eligible = false;
  state.update = forkUpToDate;
  await using screen = await render(<SidebarUpstreamReleasePill />);
  expect(screen.container.querySelector("[data-sidebar-pill='upstream-release']")).toBeNull();
  expect(screen.container.textContent).not.toContain("ready to merge");
  expect(state.openUpstreamSyncDialog).not.toHaveBeenCalled();
});

it("shows the unmerged pill but does not start the merge while a fork update is available", async () => {
  setup();
  state.update = forkUpdateAvailable;
  await using screen = await render(<SidebarUpstreamReleasePill />);
  const button = pillButton(screen.container);
  expect(button.textContent).toContain(`Upstream ${TAG} ready, install fork update first`);
  expect(button.getAttribute("aria-disabled")).toBe("true");
  await act(async () => button.click());
  expect(state.openUpstreamSyncDialog).not.toHaveBeenCalled();
});

it("opens the merge dialog when the fork is up to date", async () => {
  setup();
  state.update = forkUpToDate;
  await using screen = await render(<SidebarUpstreamReleasePill />);
  const button = pillButton(screen.container);
  expect(button.textContent).toContain(`Upstream ${TAG} ready to merge`);
  expect(button.getAttribute("aria-label")).toContain("merge it in its own worktree");
  expect(button.getAttribute("aria-label")).toContain("Nothing is pushed");
  expect(button.getAttribute("aria-disabled")).toBeNull();
  await act(async () => button.click());
  expect(state.openUpstreamSyncDialog).toHaveBeenCalledTimes(1);
});

it("shows the active run and opens it even after the release reads as merged or a fork update is pending", async () => {
  setup();
  state.update = forkUpdateAvailable;
  state.release = { kind: "merged", tag: TAG };
  state.run = { tag: TAG, status: "halted" } as UpstreamSyncRun;
  await using screen = await render(<SidebarUpstreamReleasePill />);
  const button = pillButton(screen.container);
  expect(button.textContent).toContain(`Upstream ${TAG} merge: Stopped for review`);
  expect(button.getAttribute("aria-disabled")).toBeNull();
  await act(async () => button.click());
  expect(state.openUpstreamSyncDialog).toHaveBeenCalledTimes(1);
});

it("keeps the old pill, its polling and no palette entry with the preview off", async () => {
  setup();
  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarUpstreamReleasePill />
      <PaletteEntries />
    </AppAtomRegistryProvider>,
  );
  expect(pillButton(screen.container).textContent).toContain(`Upstream ${TAG} ready to merge`);
  expect(state.useUpstreamReleasePolling).toHaveBeenCalled();
  expect(screen.container.querySelectorAll("button")).toHaveLength(1);
});

it("swaps the pill for the merge button and lists the palette entry with the preview on", async () => {
  setup();
  using _preview = turnPreviewOn(mergeFixtures.decide.snapshot);
  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarUpstreamReleasePill />
      <PaletteEntries />
    </AppAtomRegistryProvider>,
  );
  await expect
    .element(page.getByRole("button", { name: /^Open upstream merge: Merge v9\.9\.0/ }))
    .toBeVisible();
  expect(screen.container.querySelector("[data-sidebar-pill='upstream-release']")).toBeNull();
  expect(state.useUpstreamReleasePolling).not.toHaveBeenCalled();

  await page.getByRole("button", { name: "Open upstream merge", exact: true }).click();

  await expect.poll(() => screen.router?.state.location.pathname).toBe("/upstream-merge");
});
