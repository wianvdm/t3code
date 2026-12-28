// oxlint-disable t3code/no-mock-soup-in-tests -- only the socket driver is replaced; all merge state crosses the real RPC boundary.
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import {
  UPSTREAM_MERGE_WS_METHODS,
  type Run,
  type Snapshot,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import {
  answerRpc,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  PROJECT_ID,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";
import { useProjects, useQuietThreadShell } from "../facade";
import { mergeFixtures } from "./mergeFixtures";
import { ThreadStatusBox } from "./ThreadStatusBox";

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

const TIME = "2026-12-27T08:00:00.000Z";
const mergeThread = ThreadId.make("thread-1");
const otherThread = ThreadId.make("thread-2");

const threads = [mergeThread, otherThread].map((id) => ({
  id,
  title: `Thread ${id}`,
  runs: [],
  items: [],
}));

const forkIdentity = {
  canonicalKey: "github.com/wianvdm/t3code",
  locator: { source: "git-remote", remoteName: "origin", remoteUrl: "https://example.invalid" },
};

function forkProject(id: ProjectId) {
  return {
    id,
    title: "fork",
    repositoryIdentity: forkIdentity,
    scripts: [],
    createdAt: TIME,
    updatedAt: TIME,
  };
}

let latestSnapshot: Snapshot;
const subscribers = new Set<Queue.Queue<Snapshot>>();
const mergeSubscription = () =>
  Stream.unwrap(
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<Snapshot>();
      yield* Queue.offer(queue, latestSnapshot);
      subscribers.add(queue);
      yield* Effect.addFinalizer(() => Effect.sync(() => subscribers.delete(queue)));
      return Stream.fromQueue(queue);
    }),
  );

function publish(name: keyof typeof mergeFixtures, edit: Partial<Run> = {}) {
  const { snapshot } = mergeFixtures[name];
  latestSnapshot = { ...snapshot, run: { ...snapshot.run!, projectId: PROJECT_ID, ...edit } };
  for (const queue of subscribers) Queue.offerUnsafe(queue, latestSnapshot);
}

/** Says when the app knows the thread and its project, so "nothing shown" is a real answer. */
function Loaded({ threadId }: { readonly threadId: ThreadId }) {
  const projects = useProjects();
  const thread = useQuietThreadShell({ environmentId: ENVIRONMENT_ID, threadId });
  const forkKnown = projects.some(
    (project) => project.repositoryIdentity?.canonicalKey === forkIdentity.canonicalKey,
  );
  return thread === null || !forkKnown ? null : <p>Loaded</p>;
}

interface Setup {
  readonly preview: boolean;
  readonly forkProjectId: ProjectId;
  readonly environmentId?: EnvironmentId;
  readonly threadId?: ThreadId;
}

async function setup({
  preview,
  forkProjectId,
  environmentId = ENVIRONMENT_ID,
  threadId = mergeThread,
}: Setup) {
  const stack = new AsyncDisposableStack();
  await page.viewport(400, 900);
  if (preview) localStorage.setItem("t3code:upstream-merge-preview", "1");
  stack.defer(() => localStorage.removeItem("t3code:upstream-merge-preview"));
  stack.use(installFakeEnvironment(threads, { extraProjects: [forkProject(forkProjectId)] }));
  const calls: string[] = [];
  for (const [name, method] of Object.entries(UPSTREAM_MERGE_WS_METHODS)) {
    stack.use(
      answerRpc(method, () => {
        calls.push(name);
        return name === "subscribe" ? mergeSubscription() : Effect.never;
      }),
    );
  }
  const screen = stack.use(
    await render(
      <AppAtomRegistryProvider>
        <Loaded threadId={threadId} />
        <ThreadStatusBox environmentId={environmentId} threadId={threadId} />
      </AppAtomRegistryProvider>,
    ),
  );
  await expect.element(page.getByText("Loaded")).toBeVisible();
  return { screen, calls, [Symbol.asyncDispose]: () => stack.disposeAsync() };
}

const shownText = (screen: { readonly container: HTMLElement }) => screen.container.textContent;

// The merge subscription outlives a test, so the cases that must not open one come first.
it("asks nothing with the preview off", async () => {
  publish("ai-working");
  await using app = await setup({ preview: false, forkProjectId: PROJECT_ID });
  expect(app.calls).toStrictEqual([]);
  expect(shownText(app.screen)).toBe("Loaded");
});

it("asks nothing for a thread of another project", async () => {
  publish("ai-working");
  await using app = await setup({
    preview: true,
    forkProjectId: ProjectId.make("project-elsewhere"),
  });
  expect(app.calls).toStrictEqual([]);
  expect(shownText(app.screen)).toBe("Loaded");
});

it("asks nothing for a thread on another environment", async () => {
  publish("ai-working");
  await using app = await setup({
    preview: true,
    forkProjectId: PROJECT_ID,
    environmentId: EnvironmentId.make("environment-other"),
  });
  expect(app.calls).toStrictEqual([]);
  expect(shownText(app.screen)).toBe("Loaded");
});

it("shows the merge thread where the merge stands and nothing on another thread", async () => {
  publish("ai-working");
  {
    await using app = await setup({
      preview: true,
      forkProjectId: PROJECT_ID,
      threadId: otherThread,
    });
    await expect.poll(() => app.calls).toStrictEqual(["subscribe"]);
    expect(shownText(app.screen)).toBe("Loaded");
  }

  await using app = await setup({ preview: true, forkProjectId: PROJECT_ID });
  await expect
    .element(page.getByText("AI is working. 2 items left for AI.", { exact: false }))
    .toBeVisible();
  await expect.element(page.getByText("2 by you · 1 by AI · 2 left for AI")).toBeVisible();
  await expect
    .element(page.getByText("Questions are answered in the panel, on the page or here."))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Open it on the page" }))
    .not.toBeInTheDocument();

  publish("yours-to-decide", { revision: 2 });
  await expect.element(page.getByText("Decide src/file-4.ts.", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "Open it on the page" }).click();
  await vi.waitFor(() =>
    expect(app.screen.router?.state.location.pathname).toBe("/upstream-merge"),
  );

  publish("checks", { revision: 3, ai: mergeFixtures["ai-working"].snapshot.run!.ai! });
  await expect.element(page.getByText("Every item is decided.", { exact: false })).toBeVisible();
  await expect
    .element(page.getByText("Questions are answered in the panel, on the page or here."))
    .not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Open merge page" })).toBeVisible();
  // The box only reads: the subscription the app already holds is all it ever asks for.
  expect(app.calls).toStrictEqual([]);
});
