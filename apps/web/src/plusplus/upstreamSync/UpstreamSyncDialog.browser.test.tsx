import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import type { UpstreamSyncEvent, UpstreamSyncRun } from "@t3tools/contracts/plusplus/upstreamSync";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import { useSyncExternalStore } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { act, render } from "../../../test/render";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const PROJECT_ID = ProjectId.make("project-1");
const TAG = "v0.1.13";
const BRANCH = "sync/upstream-v0.1.13";
const PUSH_COMMAND = `git push origin ${BRANCH}`;
const NOW = DateTime.makeUnsafe("2026-12-02T10:00:00.000Z");

const server = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    run: null as unknown,
    listeners,
    startUpstreamMerge: vi.fn(),
    emit() {
      for (const listener of listeners) listener();
    },
  };
});

const setRun = (run: UpstreamSyncRun | null) => {
  server.run = run;
  server.emit();
};
const currentRun = () => server.run as UpstreamSyncRun;

vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: ((command: { readonly execute: () => unknown }) => async () =>
    command.execute()) as never,
}));
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => []) as never,
}));
vi.mock(import("~/state/desktopUpdate"), () => ({ useDesktopUpdateState: () => null }));
vi.mock(import("../state/upstreamRelease"), () => ({
  useUpstreamMergeEligible: () => true,
  useUpstreamRelease: () => ({ kind: "unmerged", tag: TAG }),
  startUpstreamMerge: server.startUpstreamMerge,
}));
vi.mock(import("../upstreamRelease.logic"), async (original) => ({
  ...(await original()),
  pickForkProject: () => ({ environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID }),
}));
vi.mock(import("./upstreamSyncState"), async (original) => {
  const real = await original();
  const fakeCommand = (execute: () => unknown) => ({
    execute,
    permissionAtom: () => Atom.make(true),
  });
  const succeed = (next: () => UpstreamSyncRun | null) =>
    fakeCommand(() => {
      setRun(next());
      return { _tag: "Success" };
    });
  return {
    ...real,
    useUpstreamSyncPolling: () => {},
    useUpstreamSyncRun: () =>
      useSyncExternalStore(
        (listener) => {
          server.listeners.add(listener);
          return () => server.listeners.delete(listener);
        },
        () => server.run as UpstreamSyncRun | null,
      ),
    upstreamSyncCommands: {
      start: fakeCommand(() => ({ _tag: "Success" })),
      cancel: succeed(() => ({ ...currentRun(), status: "cancelled" })),
      resume: succeed(() => ({ ...currentRun(), status: "running" })),
      rerun: succeed(() => ({ ...currentRun(), status: "running", stops: [] })),
      finish: succeed(() => ({ ...currentRun(), status: "running" })),
      discard: succeed(() => null),
    } as never,
  };
});

import { UpstreamSyncDialog } from "./UpstreamSyncDialog";
import { upstreamSyncDialogOpenAtom } from "./upstreamSyncState";

const startedEvent: UpstreamSyncEvent = {
  _tag: "syncStarted",
  tag: TAG,
  upstreamRef: "refs/upstream-sync/v0.1.13",
  pathCount: 12,
};
const prepareCompleted: UpstreamSyncEvent = {
  _tag: "phaseChanged",
  phase: "prepare",
  status: "completed",
};

function makeRun(overrides: Partial<UpstreamSyncRun>): UpstreamSyncRun {
  return {
    runId: "run-1",
    projectId: PROJECT_ID,
    tag: TAG,
    forkCheckoutPath: "/work/fork",
    worktreePath: "/work/fork-sync",
    branch: BRANCH,
    phase: "prepare",
    status: "running",
    stops: [],
    events: [startedEvent],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

const haltedRun = makeRun({
  status: "halted",
  events: [
    startedEvent,
    prepareCompleted,
    { _tag: "seamOutcome", path: "apps/web/src/a.ts", seamId: "feature.seam-a", outcome: "x" },
  ],
  stops: [
    { stop: 3, path: "apps/web/src/a.ts", reason: "Merge conflict" },
    { stop: 5, path: "apps/web/src/b.ts", reason: "Upstream now ships this" },
  ],
});

const openDialog = () => act(async () => appAtomRegistry.set(upstreamSyncDialogOpenAtom, true));
const closeDialog = () => act(async () => appAtomRegistry.set(upstreamSyncDialogOpenAtom, false));
const click = async (name: string) => {
  const button = page.getByRole("button", { name, exact: true });
  await act(async () => (button.element() as HTMLElement).click());
};

function renderDialog() {
  return render(
    <AppAtomRegistryProvider>
      <UpstreamSyncDialog />
    </AppAtomRegistryProvider>,
  );
}

it("walks a sync from running through a halt and a re-run to a confirmed finish", async () => {
  setRun(makeRun({}));
  await using _screen = await renderDialog();
  await openDialog();

  await expect.element(page.getByText("Merge upstream v0.1.13")).toBeVisible();
  await expect.element(page.getByText("Running")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Cancel sync" })).toBeVisible();

  await act(async () => setRun(haltedRun));
  await expect.element(page.getByText("Stopped for review")).toBeVisible();
  await expect.element(page.getByText("③ Stop 3")).toBeVisible();
  await expect.element(page.getByText("feature.seam-a")).toBeVisible();
  await expect.element(page.getByText("Flags")).toBeVisible();
  await expect.element(page.getByText("1 conflicted")).toBeVisible();
  await expect.element(page.getByText("11 merged clean")).toBeVisible();

  await click("Re-run");
  await expect.element(page.getByText("Running")).toBeVisible();
  await expect.element(page.getByText("③ Stop 3")).not.toBeInTheDocument();

  await act(async () =>
    setRun(
      makeRun({ status: "ready", events: [startedEvent, prepareCompleted, { _tag: "syncReady" }] }),
    ),
  );
  await expect.element(page.getByText("Ready to finish")).toBeVisible();
  await click("Finish merge");
  await expect.element(page.getByText(/Finish commits the verified merge on/)).toBeVisible();
  await click("Confirm finish");

  await act(async () =>
    setRun(
      makeRun({
        status: "finished",
        events: [
          startedEvent,
          { _tag: "syncFinished", branch: BRANCH, pushCommands: [PUSH_COMMAND] },
        ],
      }),
    ),
  );
  await expect.element(page.getByText("Finished", { exact: true })).toBeVisible();
  await expect.element(page.getByText(PUSH_COMMAND)).toBeVisible();
});

it("shows the same stops when a halted run is reopened", async () => {
  setRun(haltedRun);
  await using _screen = await renderDialog();

  await openDialog();
  await expect.element(page.getByText("③ Stop 3")).toBeVisible();
  await closeDialog();
  await expect.element(page.getByText("③ Stop 3")).not.toBeInTheDocument();

  await openDialog();
  await expect.element(page.getByText("③ Stop 3")).toBeVisible();
  await expect.element(page.getByText("apps/web/src/a.ts")).toBeVisible();
  await expect.element(page.getByText("Merge conflict")).toBeVisible();
});

it("discards a halted run and then creates the merge draft", async () => {
  server.startUpstreamMerge.mockReset();
  setRun(haltedRun);
  await using _screen = await renderDialog();
  await openDialog();

  await click("Discard and create merge draft");
  expect(server.startUpstreamMerge).toHaveBeenCalledWith(TAG);
  expect(server.run).toBeNull();
});

it("offers to start a merge when no run exists", async () => {
  setRun(null);
  await using _screen = await renderDialog();
  await openDialog();

  await expect.element(page.getByRole("button", { name: "Start merge" })).toBeVisible();
});
