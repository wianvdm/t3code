// oxlint-disable t3code/no-mock-soup-in-tests -- ++ test predates upstream's mock ban; migrate to fakes separately.
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => {
  const tag = "v1.2.3";
  const projectRef = { environmentId: "environment-1", projectId: "project-1" };
  const project = { workspaceRoot: "/fork/checkout" };
  const registrySet = vi.fn();
  const appAtomRegistry = { set: registrySet };

  return {
    tag,
    toastId: "toast-1",
    projectRef,
    project,
    appAtomRegistry,
    registrySet,
    readDesktopUpdateState: vi.fn(),
    shouldDeferUpstreamMerge: vi.fn(),
    pickForkProject: vi.fn(),
    readProjects: vi.fn(),
    useProjects: vi.fn(),
    useAtomValue: vi.fn(),
    useEffect: vi.fn(),
    useLiveRefresh: vi.fn(),
    stackedThreadToast: vi.fn(),
    toastAdd: vi.fn(),
    toastClose: vi.fn(),
    openUpstreamSyncDialog: vi.fn(),
    refreshUpstreamReleaseNow: vi.fn(),
    refreshUpstreamReleaseIfStale: vi.fn(),
    readCachedUpstreamRelease: vi.fn(),
    isUpstreamCacheEntryFresh: vi.fn(),
    // isUpstreamReleaseNotificationBuild is read as a boolean constant, not called.
    notificationBuild: { value: true },
    noAccessAtom: { key: "no-upstream-merge-access" },
    accessResult: true as unknown,
    upstreamMergeAccess: vi.fn(),
    readUpstreamMergeAccess: vi.fn(),
  };
});

vi.mock("@effect/atom-react", () => ({ useAtomValue: state.useAtomValue }));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useEffect: state.useEffect,
}));
vi.mock("../upstreamRelease.logic", () => ({
  get isUpstreamReleaseNotificationBuild() {
    return state.notificationBuild.value;
  },
  isUpstreamCacheEntryFresh: state.isUpstreamCacheEntryFresh,
  pickForkProject: state.pickForkProject,
  readCachedUpstreamRelease: state.readCachedUpstreamRelease,
  refreshUpstreamReleaseIfStale: state.refreshUpstreamReleaseIfStale,
  refreshUpstreamReleaseNow: state.refreshUpstreamReleaseNow,
  shouldDeferUpstreamMerge: state.shouldDeferUpstreamMerge,
  UPSTREAM_POLL_INTERVAL_MS: 1_000,
}));
vi.mock("../upstreamSync/upstreamSyncState", () => ({
  openUpstreamSyncDialog: state.openUpstreamSyncDialog,
}));
vi.mock("./upstreamMergeAccess", () => ({
  noUpstreamMergeAccessAtom: state.noAccessAtom,
  upstreamMergeAccess: state.upstreamMergeAccess,
  readUpstreamMergeAccess: state.readUpstreamMergeAccess,
}));
vi.mock("../../components/ui/toast", () => ({
  stackedThreadToast: state.stackedThreadToast,
  toastManager: { add: state.toastAdd, close: state.toastClose },
}));
vi.mock("../../hooks/useLiveRefresh", () => ({ useLiveRefresh: state.useLiveRefresh }));
vi.mock("../../rpc/atomRegistry", () => ({ appAtomRegistry: state.appAtomRegistry }));
vi.mock("../../state/desktopUpdate", () => ({
  readDesktopUpdateState: state.readDesktopUpdateState,
}));
vi.mock("../../state/entities", () => ({
  readProjects: state.readProjects,
  useProjects: state.useProjects,
}));

import {
  runManualUpstreamCheck,
  useUpstreamMergeEligible,
  useUpstreamReleasePolling,
  upstreamReleaseStateAtom,
} from "./upstreamRelease";

function setup() {
  state.openUpstreamSyncDialog.mockReset();
  state.readDesktopUpdateState.mockReset().mockReturnValue(null);
  state.shouldDeferUpstreamMerge.mockReset().mockReturnValue(false);
  state.pickForkProject.mockReset().mockReturnValue(state.projectRef);
  state.readProjects.mockReset().mockReturnValue([state.project]);
  state.useProjects.mockReset().mockReturnValue([state.project]);
  state.accessResult = AsyncResult.success(true);
  state.noAccessAtom = { key: "no-upstream-merge-access" };
  state.useAtomValue
    .mockReset()
    .mockImplementation((atom) =>
      atom === state.noAccessAtom ? AsyncResult.success(false) : atom,
    );
  state.upstreamMergeAccess.mockReset().mockImplementation(() => state.accessResult);
  state.readUpstreamMergeAccess.mockReset().mockResolvedValue(true);
  state.useEffect.mockReset();
  state.useLiveRefresh.mockReset();
  state.stackedThreadToast.mockReset().mockImplementation((options) => options);
  state.toastAdd.mockReset().mockReturnValue(state.toastId);
  state.toastClose.mockReset();
  state.refreshUpstreamReleaseNow.mockReset().mockResolvedValue({
    kind: "unmerged",
    tag: state.tag,
  });
  state.refreshUpstreamReleaseIfStale.mockReset();
  state.readCachedUpstreamRelease.mockReset().mockReturnValue(null);
  state.isUpstreamCacheEntryFresh.mockReset().mockReturnValue(false);
  state.notificationBuild.value = true;
  state.registrySet.mockReset();
}

describe("useUpstreamMergeEligible", () => {
  it("is false when no project matches the fork", () => {
    setup();
    state.useProjects.mockReturnValue([]);
    state.pickForkProject.mockReturnValue(null);

    expect(useUpstreamMergeEligible()).toBe(false);
    expect(state.upstreamMergeAccess).not.toHaveBeenCalled();
  });

  it("is false when the fork environment denies push access", () => {
    setup();
    state.accessResult = AsyncResult.success(false);

    expect(useUpstreamMergeEligible()).toBe(false);
  });

  it("is false when the access query fails", () => {
    setup();
    state.accessResult = AsyncResult.failure(Cause.fail(new Error("RPC unavailable")));

    expect(useUpstreamMergeEligible()).toBe(false);
  });

  it("is true when a project matches the fork and its environment grants push access", () => {
    setup();

    expect(useUpstreamMergeEligible()).toBe(true);
  });

  it("is false on a non-notification build even with a matching fork checkout", () => {
    setup();
    state.notificationBuild.value = false;

    expect(useUpstreamMergeEligible()).toBe(false);
    expect(state.pickForkProject).not.toHaveBeenCalled();
    expect(state.upstreamMergeAccess).not.toHaveBeenCalled();
  });
});

describe("useUpstreamReleasePolling", () => {
  it("disables live refresh when no project matches the fork", () => {
    setup();
    state.useProjects.mockReturnValue([]);
    state.pickForkProject.mockReturnValue(null);

    useUpstreamReleasePolling();

    expect(state.useLiveRefresh).toHaveBeenCalledWith(null, {
      enabled: false,
      key: "upstream-release",
      intervalMs: 1_000,
    });
    const effect = state.useEffect.mock.calls[0]?.[0] as () => void;
    effect();
    expect(state.refreshUpstreamReleaseIfStale).not.toHaveBeenCalled();
  });

  it("disables release fetching when the fork environment denies push access", () => {
    setup();
    state.accessResult = AsyncResult.success(false);

    useUpstreamReleasePolling();

    const effect = state.useEffect.mock.calls[0]?.[0] as () => void;
    effect();
    expect(state.refreshUpstreamReleaseIfStale).not.toHaveBeenCalled();
    expect(state.useLiveRefresh).toHaveBeenCalledWith(null, {
      enabled: false,
      key: "upstream-release",
      intervalMs: 1_000,
    });
  });

  it("enables live refresh for a matching fork checkout with push access", async () => {
    setup();
    state.refreshUpstreamReleaseIfStale.mockResolvedValue({ kind: "unmerged", tag: state.tag });

    useUpstreamReleasePolling();

    const effect = state.useEffect.mock.calls[0]?.[0] as () => void;
    effect();
    await Promise.resolve();
    expect(state.refreshUpstreamReleaseIfStale).toHaveBeenCalledTimes(1);
    expect(state.registrySet).toHaveBeenCalledWith(upstreamReleaseStateAtom, {
      kind: "unmerged",
      tag: state.tag,
    });
    expect(state.useLiveRefresh).toHaveBeenCalledTimes(1);
    const [refresh, options] = state.useLiveRefresh.mock.calls[0]!;
    expect(refresh).toBeTypeOf("function");
    expect(options).toEqual({
      enabled: true,
      key: "upstream-release",
      intervalMs: 1_000,
    });
  });
});

describe("runManualUpstreamCheck", () => {
  it("skips the check entirely when no project matches the fork", async () => {
    setup();
    state.readProjects.mockReturnValue([]);
    state.pickForkProject.mockReturnValue(null);

    await runManualUpstreamCheck();

    expect(state.readUpstreamMergeAccess).not.toHaveBeenCalled();
    expect(state.refreshUpstreamReleaseNow).not.toHaveBeenCalled();
    expect(state.registrySet).not.toHaveBeenCalled();
    expect(state.toastAdd).not.toHaveBeenCalled();
  });

  it("does not fetch releases when the fork environment denies push access", async () => {
    setup();
    state.readUpstreamMergeAccess.mockResolvedValue(false);

    await runManualUpstreamCheck();

    expect(state.readUpstreamMergeAccess).toHaveBeenCalledWith(state.projectRef.environmentId);
    expect(state.refreshUpstreamReleaseNow).not.toHaveBeenCalled();
    expect(state.registrySet).not.toHaveBeenCalled();
    expect(state.toastAdd).not.toHaveBeenCalled();
  });

  it("keeps the release notification without a merge action when the merge is deferred", async () => {
    setup();
    const result = { kind: "unmerged", tag: state.tag } as const;
    state.refreshUpstreamReleaseNow.mockResolvedValue(result);
    state.shouldDeferUpstreamMerge.mockReturnValue(true);

    await runManualUpstreamCheck();

    expect(state.refreshUpstreamReleaseNow).toHaveBeenCalledTimes(1);
    expect(state.registrySet).toHaveBeenCalledWith(upstreamReleaseStateAtom, result);
    expect(state.toastAdd).toHaveBeenCalledTimes(1);
    const notification = state.toastAdd.mock.calls[0]![0];
    expect(notification).toMatchObject({
      type: "info",
      title: `Upstream ${state.tag} is ready to merge`,
      description: "Update the fork first, then merge upstream.",
    });
    expect(notification).not.toHaveProperty("actionProps");
  });

  it("opens the merge dialog from the non-deferred toast action", async () => {
    setup();
    state.refreshUpstreamReleaseNow.mockResolvedValue({ kind: "unmerged", tag: state.tag });

    await runManualUpstreamCheck();

    expect(state.toastAdd).toHaveBeenCalledTimes(1);
    const notification = state.toastAdd.mock.calls[0]![0];
    expect(notification).toMatchObject({
      type: "info",
      title: `Upstream ${state.tag} is ready to merge`,
    });
    expect(notification.actionProps?.children).toBe("Merge upstream");
    const onClick = notification.actionProps?.onClick;
    expect(onClick).toBeTypeOf("function");

    onClick!();
    expect(state.toastClose).toHaveBeenCalledWith(state.toastId);
    expect(state.openUpstreamSyncDialog).toHaveBeenCalledTimes(1);
  });
});
