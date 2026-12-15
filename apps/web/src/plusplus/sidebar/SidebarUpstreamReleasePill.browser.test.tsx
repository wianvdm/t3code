// oxlint-disable t3code/no-mock-soup-in-tests -- ++ test predates upstream's mock ban; migrate to fakes separately.
import type { DesktopUpdateState } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import type { UpstreamSyncRun } from "@t3tools/contracts/plusplus/upstreamSync";
import type { UpstreamReleaseResult } from "../upstreamRelease.logic";

const state = vi.hoisted(() => ({
  update: null as DesktopUpdateState | null,
  release: null as UpstreamReleaseResult | null,
  eligible: true,
  openUpstreamSyncDialog: vi.fn(),
  run: null as UpstreamSyncRun | null,
}));

vi.mock(import("../../state/desktopUpdate"), () => ({
  useDesktopUpdateState: () => state.update,
}));
vi.mock(import("../state/upstreamRelease"), () => ({
  useUpstreamRelease: () => state.release,
  useUpstreamMergeEligible: () => state.eligible,
  // Polling would hit the live atom registry and the network; the pill only needs the result.
  useUpstreamReleasePolling: () => {},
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
  state.run = null;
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
