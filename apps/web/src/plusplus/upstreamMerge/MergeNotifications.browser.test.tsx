// oxlint-disable t3code/no-mock-soup-in-tests -- the socket driver is the one fake installFakeEnvironment needs, and it has no other way in.
import { RegistryContext } from "@effect/atom-react";
import { ProjectId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  UPSTREAM_MERGE_WS_METHODS,
  type Snapshot,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { ToastProvider, toastManager } from "~/components/ui/toast";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { answerRpc, installFakeEnvironment, type FakeDriver } from "../../../test/fakeEnvironment";
import { render, stubGlobal } from "../../../test/render";
import { mergeFixtures } from "./mergeFixtures";
import { useMerge } from "./mergeState";
import { UpstreamMergeMount } from "./UpstreamMergeMount";

/** Ends the live session, as a dropped socket does; the app then connects again. */
const socket = vi.hoisted(() => ({ drop: (): void => {} }));

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Deferred, Effect, Layer, model] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Deferred"),
      import("effect/Effect"),
      import("effect/Layer"),
      import("../../../../../packages/client-runtime/src/connection/model.ts"),
    ]);
    const connect: FakeDriver["connect"] = (entry) =>
      Effect.gen(function* () {
        const lease = yield* fakeDriver.connect(entry);
        const closed = yield* Deferred.make<
          never,
          InstanceType<typeof model.ConnectionTransientError>
        >();
        const dropped = new model.ConnectionTransientError({
          reason: "transport",
          detail: "The test dropped the connection.",
        });
        socket.drop = () => void Deferred.doneUnsafe(closed, Effect.fail(dropped));
        return { ...lease, session: { ...lease.session, closed: Deferred.await(closed) } };
      });
    return {
      ...actual,
      layer: Layer.succeed(actual.ConnectionDriver, { ...fakeDriver, connect }),
    };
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

const otherForkProject = { ...forkProject, id: ProjectId.make("project-2"), title: "other fork" };

type FixtureName = keyof typeof mergeFixtures;

function snapshotAt(name: FixtureName, revision: number): Snapshot {
  const { snapshot } = mergeFixtures[name];
  if (snapshot.run === null) return snapshot;
  return { ...snapshot, run: { ...snapshot.run, revision } };
}

class TestNotification extends EventTarget {
  static permission = "granted";
  static sent: TestNotification[] = [];
  close = vi.fn();
  constructor(
    readonly title: string,
    readonly options: NotificationOptions,
  ) {
    super();
    TestNotification.sent.push(this);
  }
}

/** The merge subscription of a server whose state the test moves. */
function mergeServer(first: Snapshot) {
  let current = first;
  let subscriptions = 0;
  const queues = new Set<Queue.Queue<Snapshot>>();
  const rpc = answerRpc(UPSTREAM_MERGE_WS_METHODS.subscribe, () => {
    subscriptions += 1;
    return Stream.unwrap(
      Effect.gen(function* () {
        const queue = yield* Queue.unbounded<Snapshot>();
        yield* Queue.offer(queue, current);
        queues.add(queue);
        yield* Effect.addFinalizer(() => Effect.sync(() => queues.delete(queue)));
        return Stream.fromQueue(queue);
      }),
    );
  });
  return {
    push: (next: Snapshot) => {
      current = next;
      for (const queue of queues) Queue.offerUnsafe(queue, next);
    },
    /** Changes what only the next subscription hears. */
    changeUnheard: (next: Snapshot) => {
      current = next;
    },
    subscriptions: () => subscriptions,
    [Symbol.dispose]: () => rpc[Symbol.dispose](),
  };
}

/** Shows which snapshot the app holds, so a test can tell that "nothing fired" means processed. */
function HeldRevision() {
  const { source } = useMerge();
  const revision = source.state === "ready" ? source.snapshot.run?.revision : undefined;
  return <output aria-label="revision">{revision ?? "none"}</output>;
}

interface Setup {
  readonly focused: boolean;
  readonly preview: boolean;
  readonly onMergePage?: boolean;
  readonly inAppNotifications?: boolean;
}

async function setup(
  first: Snapshot,
  { focused, preview, onMergePage = false, inAppNotifications = true }: Setup,
) {
  const stack = new AsyncDisposableStack();
  await page.viewport(375, 812);
  if (preview) localStorage.setItem("t3code:upstream-merge-preview", "1");
  else localStorage.removeItem("t3code:upstream-merge-preview");
  stack.defer(() => localStorage.removeItem("t3code:upstream-merge-preview"));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    notificationMode: "notifications",
    inAppNotificationsEnabled: inAppNotifications,
  });
  stack.use(installFakeEnvironment([], { extraProjects: [forkProject] }));
  const server = stack.use(mergeServer(first));
  TestNotification.permission = "granted";
  TestNotification.sent = [];
  stack.use(stubGlobal("Notification", TestNotification));
  stack.use(vi.spyOn(window, "focus").mockImplementation(() => undefined));
  stack.use(vi.spyOn(document, "hasFocus").mockImplementation(() => focused));
  const toasts = stack.use(vi.spyOn(toastManager, "add"));
  // Its own registry, so one test's snapshot and connection never reach the next.
  const registry = AtomRegistry.make();
  stack.defer(() => registry.dispose());
  const screen = stack.use(
    await render(
      <RegistryContext.Provider value={registry}>
        <ToastProvider>
          <UpstreamMergeMount />
          <HeldRevision />
        </ToastProvider>
      </RegistryContext.Provider>,
      { router: onMergePage ? "/upstream-merge" : "/" },
    ),
  );
  const holds = (revision: number) =>
    expect.element(page.getByLabelText("revision")).toHaveTextContent(String(revision));
  return {
    server,
    screen,
    toasts,
    holds,
    changeProject: (project: typeof forkProject) => {
      stack.use(installFakeEnvironment([], { extraProjects: [project] }));
    },
    /** Drops the connection and waits for the replay of what the server then holds. */
    reconnectTo: async (name: FixtureName, revision: number) => {
      server.changeUnheard(snapshotAt(name, revision));
      socket.drop();
      await holds(revision);
      expect(server.subscriptions()).toBe(2);
    },
    /** Moves the server and waits for the app to hold that state. */
    moveTo: async (name: FixtureName, revision: number) => {
      server.push(snapshotAt(name, revision));
      await holds(revision);
    },
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

function settledAiSnapshot(revision: number, involvement: "thread" | "items" | "none"): Snapshot {
  const base = snapshotAt("checks", revision);
  const run = base.run;
  if (run === null) throw new Error("Checks fixture needs a run");
  const items =
    involvement === "none" ? mergeFixtures["self-checks"].snapshot.run!.items : run.items;
  const ai = involvement === "thread" ? mergeFixtures["ai-working"].snapshot.run!.ai : undefined;
  return {
    ...base,
    run: {
      ...run,
      step: "ai",
      status: "waiting",
      items,
      ...(ai === undefined ? {} : { ai }),
    },
  };
}

const triggers: ReadonlyArray<FixtureName> = [
  "decide",
  "ai-question",
  "ai-reopen",
  "yours-to-decide",
  "ai-stopped",
  "stopped",
  "resume",
  "removal-failed",
  "checks-failed",
  "self-checks",
  "checks-pass",
  "push-refused",
  "pr-refused",
  "pr-closed",
  "ci-failed",
  "ship-merge",
  "merge-refused",
  "main-moved",
  "merged",
];

it("toasts once for each change that needs the user, without the sidebar", async () => {
  await using app = await setup(snapshotAt("rules", 1), { focused: true, preview: true });
  await app.holds(1);
  expect(app.toasts).not.toHaveBeenCalled();

  let revision = 1;
  for (const [index, name] of triggers.entries()) {
    await app.moveTo(name, (revision += 1));
    expect(app.toasts).toHaveBeenCalledTimes(index + 1);
    // The same state saved again, as a progress or activity update does.
    await app.moveTo(name, (revision += 1));
    expect(app.toasts).toHaveBeenCalledTimes(index + 1);
  }
  expect(TestNotification.sent).toHaveLength(0);
});

it("stays quiet about a state that already needs the user at first load", async () => {
  await using app = await setup(snapshotAt("decide", 1), { focused: true, preview: true });
  await app.holds(1);
  await app.moveTo("decide", 2);
  expect(app.toasts).not.toHaveBeenCalled();

  await app.moveTo("stopped", 3);
  expect(app.toasts).toHaveBeenCalledTimes(1);
});

it("stays quiet on progress", async () => {
  await using app = await setup(snapshotAt("rules", 1), { focused: true, preview: true });
  await app.holds(1);
  await app.moveTo("rules", 2);
  await app.moveTo("decide", 3);
  expect(app.toasts).toHaveBeenCalledTimes(1);
});

it("does not repeat itself when a reconnect replays the same state", async () => {
  await using app = await setup(snapshotAt("rules", 1), { focused: true, preview: true });
  await app.holds(1);
  await app.moveTo("decide", 2);

  await app.reconnectTo("decide", 3);

  await app.moveTo("decide", 4);
  expect(app.toasts).toHaveBeenCalledTimes(1);
});

it("tells once about a change made while the connection was down", async () => {
  await using app = await setup(snapshotAt("rules", 1), { focused: true, preview: true });
  await app.holds(1);

  await app.reconnectTo("decide", 2);

  await app.moveTo("decide", 3);
  expect(app.toasts).toHaveBeenCalledTimes(1);
});

it("treats nothing left to decide as the same call as decisions needed", async () => {
  await using app = await setup(snapshotAt("rules", 1), { focused: true, preview: true });
  await app.holds(1);

  await app.moveTo("self-decide", 2);
  expect(app.toasts).toHaveBeenCalledTimes(1);
  // The user undoes their last choice, then makes it again.
  await app.moveTo("decide", 3);
  await app.moveTo("self-decide", 4);
  expect(app.toasts).toHaveBeenCalledTimes(1);
});

it("opens the merge page from the toast", async () => {
  await using app = await setup(snapshotAt("rules", 1), { focused: true, preview: true });
  await app.holds(1);
  await app.moveTo("decide", 2);

  await page.getByRole("button", { name: "Open merge page" }).click();

  await vi.waitFor(() =>
    expect(app.screen.router?.state.location.pathname).toBe("/upstream-merge"),
  );
});

it("does not toast while the focused merge page is already open", async () => {
  await using app = await setup(snapshotAt("rules", 1), {
    focused: true,
    preview: true,
    onMergePage: true,
  });
  await app.holds(1);
  await app.moveTo("decide", 2);

  expect(app.toasts).not.toHaveBeenCalled();
  expect(TestNotification.sent).toHaveLength(0);
});

it("clears the last attention key when access is denied", async () => {
  await using app = await setup(snapshotAt("decide", 1), { focused: true, preview: true });
  await app.holds(1);
  app.server.push({ ...snapshotAt("decide", 2), access: "denied" });
  await app.holds(2);

  await app.moveTo("stopped", 3);

  expect(app.toasts).not.toHaveBeenCalled();
  expect(TestNotification.sent).toHaveLength(0);
});

it("sends a toast and a system notification when the window is not focused", async () => {
  await using app = await setup(snapshotAt("rules", 1), { focused: false, preview: true });
  await app.holds(1);
  await app.moveTo("decide", 2);
  await app.moveTo("decide", 3);

  expect(app.toasts).toHaveBeenCalledTimes(1);
  expect(TestNotification.sent).toHaveLength(1);
  expect(TestNotification.sent[0]?.title).toBe("Merge v9.9.0");
  TestNotification.sent[0]?.dispatchEvent(new Event("click"));
  await vi.waitFor(() =>
    expect(app.screen.router?.state.location.pathname).toBe("/upstream-merge"),
  );
});

it("still toasts when system notification permission is default or denied", async () => {
  for (const permission of ["default", "denied"]) {
    await using app = await setup(snapshotAt("rules", 1), { focused: false, preview: true });
    TestNotification.permission = permission;
    await app.holds(1);
    await app.moveTo("decide", 2);

    expect(app.toasts).toHaveBeenCalledTimes(1);
    expect(TestNotification.sent).toHaveLength(0);
  }
});

it("does not toast with in-app notifications off", async () => {
  await using app = await setup(snapshotAt("rules", 1), {
    focused: true,
    preview: true,
    inAppNotifications: false,
  });
  await app.holds(1);
  await app.moveTo("decide", 2);

  expect(app.toasts).not.toHaveBeenCalled();
});

it("resets the last attention key when the project changes", async () => {
  await using app = await setup(snapshotAt("rules", 1), { focused: true, preview: true });
  await app.holds(1);
  await app.moveTo("decide", 2);
  expect(app.toasts).toHaveBeenCalledTimes(1);

  app.server.changeUnheard(snapshotAt("stopped", 3));
  app.changeProject(otherForkProject);
  await app.holds(3);
  expect(app.toasts).toHaveBeenCalledTimes(1);

  await app.moveTo("decide", 4);
  expect(app.toasts).toHaveBeenCalledTimes(2);
});

it("calls once when AI finishes every item and the checks wait", async () => {
  for (const involvement of ["thread", "items"] as const) {
    await using app = await setup(snapshotAt("rules", 1), { focused: true, preview: true });
    await app.holds(1);

    app.server.push(settledAiSnapshot(2, involvement));
    await app.holds(2);
    expect(app.toasts).toHaveBeenCalledTimes(1);
    expect(app.toasts.mock.lastCall?.[0]).toMatchObject({
      description: "Every item is decided.",
    });

    app.server.push(settledAiSnapshot(3, involvement));
    await app.holds(3);
    expect(app.toasts).toHaveBeenCalledTimes(1);
  }
});

it("does not call the checks ready when AI took no part", async () => {
  await using app = await setup(snapshotAt("rules", 1), { focused: true, preview: true });
  await app.holds(1);

  app.server.push(settledAiSnapshot(2, "none"));
  await app.holds(2);
  expect(app.toasts).not.toHaveBeenCalled();
});

it("does not ask for the merge state with the preview off", async () => {
  await using app = await setup(snapshotAt("decide", 1), { focused: true, preview: false });
  await expect.element(page.getByLabelText("revision")).toHaveTextContent("none");
  expect(app.server.subscriptions()).toBe(0);
  expect(app.toasts).not.toHaveBeenCalled();
});
