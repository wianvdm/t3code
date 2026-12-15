// oxlint-disable t3code/no-mock-soup-in-tests -- ++ test predates upstream's mock ban; migrate to fakes separately.
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import type { UpstreamSyncEvent, UpstreamSyncRun } from "@t3tools/contracts/plusplus/upstreamSync";
import * as DateTime from "effect/DateTime";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { useSyncExternalStore } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { act, fakeTimers, render } from "../../../test/render";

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
    release: { kind: "unmerged", tag: "v0.1.13" } as unknown,
    update: null as unknown,
    discardFails: false,
    calls: [] as string[],
    reads: { current: 0, stream: 0 },
    queryOptions: [] as unknown[],
    realUseForkUpstreamSync: null as null | ((eligible: boolean) => unknown),
    listeners,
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
vi.mock(import("~/state/desktopUpdate"), () => ({
  useDesktopUpdateState: () => server.update as never,
}));
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => []) as never,
}));
vi.mock(import("../state/upstreamRelease"), () => ({
  useUpstreamMergeEligible: () => true,
  useUpstreamRelease: () => server.release as never,
}));
vi.mock(import("./UpstreamSyncHandoffPanel"), async () => {
  const { offersAgentHandoff } = await import("./upstreamSync.logic");
  return {
    UpstreamSyncHandoffPanel: ({ run }: { readonly run: UpstreamSyncRun }) =>
      offersAgentHandoff(run) ? <section aria-label="Agent handoff">agent panel</section> : null,
  };
});
vi.mock(import("../upstreamRelease.logic"), async (original) => ({
  ...(await original()),
  pickForkProject: () => ({ environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID }),
}));
// The real state module runs on fake query and stream atoms that count their reads, so a test
// can see whether anything re-reads `current` over time.
vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => {
  const countingFamily = (counter: "current" | "stream") => (options: unknown) => {
    server.queryOptions.push(options);
    const atoms = Atom.family((key: string) =>
      Atom.make(() => {
        server.reads[counter] += 1;
        return AsyncResult.success(server.run) as never;
      }).pipe(Atom.withLabel(key)),
    );
    return (target: unknown) => atoms(JSON.stringify(target));
  };
  return {
    ...(await original()),
    createEnvironmentRpcQueryAtomFamily: countingFamily("current") as never,
    createEnvironmentRpcSubscriptionAtomFamily: countingFamily("stream") as never,
    createEnvironmentRpcCommand: (() => ({ permissionAtom: () => Atom.make(true) })) as never,
  };
});
vi.mock(import("./upstreamSyncState"), async (original) => {
  const real = await original();
  server.realUseForkUpstreamSync = real.useForkUpstreamSync;
  const fakeCommand = (name: string, execute: () => unknown) => ({
    execute: () => {
      server.calls.push(name);
      return execute();
    },
    permissionAtom: () => Atom.make(true),
  });
  const succeed = (name: string, next: () => UpstreamSyncRun | null) =>
    fakeCommand(name, () => {
      setRun(next());
      return { _tag: "Success" };
    });
  const restarted = (): UpstreamSyncRun => {
    const { haltReason: _haltReason, ...rest } = currentRun();
    return {
      ...rest,
      status: "running",
      stops: [],
      events: [...rest.events, { _tag: "phaseChanged", phase: "preflight", status: "started" }],
    };
  };
  const failDiscard = () => {
    const stored = server.run;
    setRun(null);
    setRun(stored as UpstreamSyncRun);
    return AsyncResult.failure(Cause.fail(new Error("Could not remove the worktree.")));
  };
  return {
    ...real,
    useForkUpstreamSync: () => ({
      projectRef: { environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID },
      run: useSyncExternalStore(
        (listener) => {
          server.listeners.add(listener);
          return () => server.listeners.delete(listener);
        },
        () => server.run as UpstreamSyncRun | null,
      ),
    }),
    upstreamSyncCommands: {
      start: fakeCommand("start", () => ({ _tag: "Success" })),
      cancel: succeed("cancel", () => ({ ...currentRun(), status: "cancelled" })),
      resume: succeed("resume", restarted),
      rerun: succeed("rerun", restarted),
      finish: succeed("finish", () => ({ ...currentRun(), status: "running" })),
      discard: fakeCommand("discard", () =>
        server.discardFails ? failDiscard() : (setRun(null), { _tag: "Success" }),
      ),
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

const resolverFixtureRun = makeRun({
  status: "halted",
  events: [
    { ...startedEvent, pathCount: 2 },
    {
      _tag: "pathResolved",
      path: "src/a.ts",
      class: "seamed",
      rule: "replay",
      flags: [5],
    },
    {
      _tag: "seamOutcome",
      path: "src/a.ts",
      seamId: "demo.a",
      outcome: "halted",
      stop: 1,
      reason: "anchor lost",
    },
    {
      _tag: "pathResolved",
      path: "src/b.ts",
      class: "add-add",
      rule: "keep ours",
      flags: [6],
    },
    {
      _tag: "gateResult",
      gate: "lockfile-scope",
      status: "failed",
      detail: "lockfile gate failed",
    },
  ],
  stops: [
    { stop: 1, path: "src/a.ts", reason: "anchor lost" },
    { stop: 2, path: "src/a.ts", reason: "genuine overlap" },
    { stop: 3, path: "src/b.ts", reason: "no ops to replay" },
    { stop: 4, reason: "lockfile gate failed" },
  ],
});

const openDialog = () => act(async () => appAtomRegistry.set(upstreamSyncDialogOpenAtom, true));
const closeDialog = () => act(async () => appAtomRegistry.set(upstreamSyncDialogOpenAtom, false));
const click = async (name: string) => {
  const button = page.getByRole("button", { name, exact: true });
  await act(async () => (button.element() as HTMLElement).click());
};

function setup() {
  server.release = { kind: "unmerged", tag: TAG };
  server.update = null;
  server.discardFails = false;
  server.calls.length = 0;
}

function renderDialog() {
  return render(
    <AppAtomRegistryProvider>
      <UpstreamSyncDialog />
    </AppAtomRegistryProvider>,
  );
}

const finishedRun = () =>
  makeRun({
    status: "finished",
    events: [startedEvent, { _tag: "syncFinished", branch: BRANCH, pushCommands: [PUSH_COMMAND] }],
  });

it("walks a sync from running through a halt and a re-run to a confirmed finish", async () => {
  setup();
  setRun(makeRun({}));
  await using _screen = await renderDialog();
  await openDialog();

  await expect.element(page.getByText("Merge upstream v0.1.13")).toBeVisible();
  await expect.element(page.getByText("Running")).toBeVisible();
  await expect.element(page.getByText("Resolve", { exact: true })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Cancel sync" })).toBeVisible();

  await act(async () => setRun(haltedRun));
  await expect.element(page.getByText("Stopped for review")).toBeVisible();
  await expect.element(page.getByText("③ Stop 3")).toBeVisible();
  await expect.element(page.getByText("feature.seam-a")).toBeVisible();
  await expect.element(page.getByText("Flags", { exact: true })).toBeVisible();
  await expect.element(page.getByText("⑤", { exact: true })).toBeVisible();
  await expect.element(page.getByText("1 conflicted")).toBeVisible();
  await expect.element(page.getByText("11 merged clean")).toBeVisible();

  await click("Re-run");
  expect(server.calls).toEqual(["rerun"]);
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
  expect(server.calls).not.toContain("finish");
  await click("Confirm finish");
  expect(server.calls).toEqual(["rerun", "finish"]);

  await act(async () => setRun(finishedRun()));
  await expect.element(page.getByText("Finished", { exact: true })).toBeVisible();
  await expect.element(page.getByText(/git push origin/)).toBeVisible();
  await expect.element(page.getByText(/gh pr create .*--label upstream-sync/)).toBeVisible();
  await expect.element(page.getByText(/gh pr merge sync\/upstream-v0.1.13/)).toBeVisible();
});

it("shows resolver path class lanes and stop groups 1 through 6", async () => {
  setup();
  setRun(resolverFixtureRun);
  await using _screen = await renderDialog();
  await openDialog();

  await expect.element(page.getByText("seamed: 1", { exact: true })).toBeVisible();
  await expect.element(page.getByText("add-add: 1", { exact: true })).toBeVisible();
  for (const [index, numeral] of ["①", "②", "③", "④", "⑤", "⑥"].entries()) {
    const stop = index + 1;
    const text = stop <= 4 ? `${numeral} Stop ${stop}` : numeral;
    await expect.element(page.getByText(text, { exact: true })).toBeVisible();
  }
});

it("shows the same stops when a halted run is reopened from the stored run", async () => {
  setup();
  setRun(haltedRun);
  await using _screen = await renderDialog();

  await openDialog();
  await expect.element(page.getByText("③ Stop 3")).toBeVisible();
  await closeDialog();
  setRun(null);
  await openDialog();
  await expect.element(page.getByText("③ Stop 3")).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Start merge" })).toBeVisible();

  await act(async () => setRun(haltedRun));
  await expect.element(page.getByText("③ Stop 3")).toBeVisible();
  await expect.element(page.getByText("apps/web/src/a.ts", { exact: true }).first()).toBeVisible();
  await expect.element(page.getByText("Merge conflict")).toBeVisible();
});

it("offers to start a merge when no run exists", async () => {
  setup();
  setRun(null);
  await using _screen = await renderDialog();
  await openDialog();

  await expect.element(page.getByRole("button", { name: "Start merge" })).toBeVisible();
});

it("offers the newer release next to a finished run", async () => {
  setup();
  server.release = { kind: "unmerged", tag: "v0.1.14" };
  setRun(finishedRun());
  await using _screen = await renderDialog();
  await openDialog();

  await expect.element(page.getByText(/git push origin/)).toBeVisible();
  await expect.element(page.getByText(/Upstream v0.1.14 is not yet merged/)).toBeVisible();
  await click("Start merge");
  expect(server.calls).toEqual(["start"]);
});

it("does not offer a start for the tag a finished run already merged", async () => {
  setup();
  setRun(finishedRun());
  await using _screen = await renderDialog();
  await openDialog();

  await expect.element(page.getByRole("button", { name: "Start merge" })).not.toBeInTheDocument();
});

it("does not ask to push an already integrated finished run before discarding it", async () => {
  setup();
  server.release = { kind: "merged", tag: TAG };
  setRun(finishedRun());
  await using _screen = await renderDialog();
  await openDialog();

  await click("Discard");
  await expect.element(page.getByText(/Discard removes sync\/upstream-v0.1.13/)).toBeVisible();
  expect(document.body.textContent).not.toContain("Push it first");

  server.release = { kind: "unmerged", tag: TAG };
  await closeDialog();
  await openDialog();
  await click("Back");
  await click("Discard");
  expect(document.body.textContent).toContain("Push it first");
});

it("keeps a failed discard visible while the run snapshot flips", async () => {
  setup();
  server.discardFails = true;
  setRun(haltedRun);
  await using _screen = await renderDialog();
  await openDialog();

  await click("Discard");
  expect(server.calls).toEqual(["discard"]);
  await expect.element(page.getByText("Could not remove the worktree.")).toBeVisible();
  await expect.element(page.getByText("③ Stop 3")).toBeVisible();
});

it("shows a halt reason once when a failed gate already carries it", async () => {
  setup();
  const reason = "prepare failed: no origin remote";
  setRun(
    makeRun({
      status: "halted",
      haltReason: reason,
      events: [{ _tag: "gateResult", gate: "prepare", status: "failed", detail: reason }],
    }),
  );
  await using _screen = await renderDialog();
  await openDialog();

  await expect.element(page.getByText("prepare failed", { exact: false }).first()).toBeVisible();
  expect(document.body.textContent?.split(reason).length).toBe(2);
});

it("reads the current run once and keeps no polling timer", async () => {
  setup();
  setRun(makeRun({}));
  server.reads.current = 0;
  server.reads.stream = 0;
  using _timers = fakeTimers();
  const intervals = vi.spyOn(globalThis, "setInterval");
  function Probe() {
    (server.realUseForkUpstreamSync as (eligible: boolean) => unknown)(true);
    return null;
  }
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <Probe />
      <UpstreamSyncDialog />
    </AppAtomRegistryProvider>,
  );
  await openDialog();
  const readsAfterMount = { ...server.reads };
  expect(readsAfterMount.current).toBeGreaterThan(0);

  await act(async () => {
    vi.advanceTimersByTime(10 * 60_000);
  });

  expect(server.reads).toEqual(readsAfterMount);
  expect(intervals).not.toHaveBeenCalled();
  expect(
    server.queryOptions.every((options) => !("refreshIntervalMs" in (options as object))),
  ).toBe(true);
  intervals.mockRestore();
});

const SERVER_CWD = "/work/fork-sync";
const DISABLE_COMMAND = "gh workflow disable ci.yml -R WianVDM/t3code";
const writeText = vi.fn(async (_text: string) => undefined);

const userAction = (
  next: "resume" | "rerun" | "discard",
  extra: { readonly commands?: ReadonlyArray<string>; readonly cwd?: string } = {},
) => ({ kind: "user" as const, next, commands: extra.commands ?? [], ...extra });

const preflightHalt = (reason: string, next: "resume" | "rerun" | "discard") =>
  makeRun({
    status: "halted",
    phase: "preflight",
    haltReason: reason,
    events: [
      { _tag: "phaseChanged", phase: "preflight", status: "started" },
      {
        _tag: "gateResult",
        gate: "preflight",
        status: "failed",
        detail: reason,
        action: userAction(next),
      },
      { _tag: "phaseChanged", phase: "preflight", status: "failed" },
    ],
  });

const userStop = {
  stop: 4,
  reason: "workflows listed in workflows.disabled are active",
  action: userAction("rerun", { commands: [DISABLE_COMMAND], cwd: SERVER_CWD }),
};

const userStopRun = () =>
  makeRun({
    status: "halted",
    events: [startedEvent, prepareCompleted],
    stops: [userStop],
  });

it("shows a user-only halt with a copyable server-host command and the next action", async () => {
  setup();
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  writeText.mockClear();
  setRun(userStopRun());
  await using _screen = await renderDialog();
  await openDialog();

  await expect.element(page.getByText("Needs your action")).toBeVisible();
  await expect.element(page.getByText(userStop.reason)).toBeVisible();
  await expect.element(page.getByText("Run on the server host")).toBeVisible();
  await expect.element(page.getByText(SERVER_CWD)).toBeVisible();
  await expect.element(page.getByText("Needs inference")).not.toBeInTheDocument();
  await expect.element(page.getByRole("region", { name: "Agent handoff" })).not.toBeInTheDocument();

  await click(`Copy ${DISABLE_COMMAND}`);
  expect(writeText).toHaveBeenCalledExactlyOnceWith(DISABLE_COMMAND);

  await click("Re-run");
  expect(server.calls).toEqual(["rerun"]);
});

it("offers only Discard for a tag that was not found upstream", async () => {
  setup();
  setRun(preflightHalt("Upstream tag v0.1.13 was not found. Discard this run.", "discard"));
  await using _screen = await renderDialog();
  await openDialog();

  await expect.element(page.getByText(/was not found\. Discard this run/)).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Re-run" })).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Resume" })).not.toBeInTheDocument();
  await click("Discard");
  expect(server.calls).toEqual(["discard"]);
});

it("offers Discard for a partial prepare and fails the prepare lane", async () => {
  setup();
  const reason = "The earlier prepare stopped before it finished. Discard this run.";
  setRun(
    makeRun({
      status: "halted",
      phase: "prepare",
      haltReason: reason,
      events: [
        startedEvent,
        { _tag: "phaseChanged", phase: "prepare", status: "completed" },
        { _tag: "phaseChanged", phase: "resolve", status: "started" },
        {
          _tag: "gateResult",
          gate: "prepare",
          status: "failed",
          detail: reason,
          action: userAction("discard"),
        },
        { _tag: "phaseChanged", phase: "resolve", status: "failed" },
      ],
    }),
  );
  await using _screen = await renderDialog();
  await openDialog();

  await expect.element(page.getByText(reason)).toBeVisible();
  const lane = (name: string) => page.getByRole("listitem").filter({ hasText: name }).first();
  await expect.element(lane("Prepare")).toHaveTextContent("Prepare Failed");
  await expect.element(lane("Resolve")).toHaveTextContent("Resolve Waiting");
  await expect.element(page.getByRole("button", { name: "Re-run" })).not.toBeInTheDocument();
  await click("Discard");
  expect(server.calls).toEqual(["discard"]);
});

it("resumes after a tag lookup failure and clears the halt once the run restarts", async () => {
  setup();
  const reason = "Could not check upstream tag v0.1.13. Check the network, then resume.";
  setRun(preflightHalt(reason, "resume"));
  await using _screen = await renderDialog();
  await openDialog();

  await expect.element(page.getByText(reason)).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Re-run" })).not.toBeInTheDocument();
  await click("Resume");
  expect(server.calls).toEqual(["resume"]);
  await expect.element(page.getByText("Running")).toBeVisible();
  await expect.element(page.getByText(reason)).not.toBeInTheDocument();
  await expect.element(page.getByText("Needs your action")).not.toBeInTheDocument();
});

it("re-runs after finish-state drift", async () => {
  setup();
  const reason = "The pending merge no longer matches the verified resolution.";
  setRun(
    makeRun({
      status: "halted",
      events: [
        startedEvent,
        prepareCompleted,
        {
          _tag: "gateResult",
          gate: "finish-state",
          status: "failed",
          detail: reason,
          action: userAction("rerun"),
        },
      ],
      stops: [{ stop: 4, reason, action: userAction("rerun") }],
    }),
  );
  await using _screen = await renderDialog();
  await openDialog();

  await expect.element(page.getByText(reason)).toBeVisible();
  expect(document.body.textContent?.split(reason).length).toBe(2);
  await click("Re-run");
  expect(server.calls).toEqual(["rerun"]);
});

it("shows what the service fixed on its own", async () => {
  setup();
  setRun(
    makeRun({
      status: "ready",
      events: [
        startedEvent,
        prepareCompleted,
        {
          _tag: "gateResult",
          gate: "i18n-overlay",
          status: "passed",
          detail: "Regenerated the ++ overlay catalogs and staged them.",
          action: { kind: "auto", commands: [] },
        },
        { _tag: "syncReady" },
      ],
    }),
  );
  await using _screen = await renderDialog();
  await openDialog();

  await expect.element(page.getByText("Fixed automatically")).toBeVisible();
  await expect.element(page.getByText(/Regenerated the \+\+ overlay catalogs/)).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Finish merge" })).toBeVisible();
});

it("lists user actions and offers a handoff for the agent stops of a mixed halt", async () => {
  setup();
  setRun(
    makeRun({
      status: "halted",
      events: [startedEvent, prepareCompleted],
      stops: [userStop, { stop: 2, path: "apps/web/src/a.ts", reason: "genuine overlap" }],
    }),
  );
  await using _screen = await renderDialog();
  await openDialog();

  await expect.element(page.getByText(userStop.reason)).toBeVisible();
  await expect.element(page.getByText("② Stop 2")).toBeVisible();
  await expect.element(page.getByText("④ Stop 4")).not.toBeInTheDocument();
  await expect.element(page.getByRole("region", { name: "Agent handoff" })).toBeVisible();
});
