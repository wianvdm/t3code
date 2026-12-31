// oxlint-disable t3code/no-mock-soup-in-tests -- the socket driver is the one fake installFakeEnvironment needs, and it has no other way in.
import { RegistryContext } from "@effect/atom-react";
import { ProjectId } from "@t3tools/contracts";
import {
  MergeFailure,
  UPSTREAM_MERGE_WS_METHODS,
  type Snapshot,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import type * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { answerRpc, installFakeEnvironment, type FakeDriver } from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";
import { mergeFixtures } from "./mergeFixtures";
import { MergeSettings } from "./MergeSettings";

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

async function setup(snapshot: Snapshot) {
  const stack = new AsyncDisposableStack();
  await page.viewport(375, 812);
  stack.use(installFakeEnvironment([], { extraProjects: [forkProject] }));
  stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.subscribe, () =>
      Stream.concat(Stream.succeed(snapshot), Stream.never),
    ),
  );
  // Its own registry, so one test's snapshot and pending command never reach the next.
  const registry = AtomRegistry.make();
  stack.defer(() => registry.dispose());
  const screen = stack.use(
    await render(
      <RegistryContext.Provider value={registry}>
        <MergeSettings />
      </RegistryContext.Provider>,
    ),
  );
  return { stack, screen, [Symbol.asyncDispose]: () => stack.disposeAsync() };
}

/** Records each call and leaves it unanswered until the test fails it. */
function heldCommand(method: string) {
  const inputs: unknown[] = [];
  const failure = Deferred.makeUnsafe<never, MergeFailure>();
  const rpc = answerRpc(method, (input: unknown) => {
    inputs.push(input);
    return Deferred.await(failure);
  });
  return {
    inputs,
    fail: (message: string) =>
      Deferred.doneUnsafe(
        failure,
        Effect.fail(new MergeFailure({ code: "operation_failed", message })),
      ),
    [Symbol.dispose]: () => rpc[Symbol.dispose](),
  };
}

const button = (name: string) => page.getByRole("button", { name, exact: true });

it("checks for a release, shows the pending state and offers to try again", async () => {
  await using app = await setup(mergeFixtures.idle.snapshot);
  const check = app.stack.use(heldCommand(UPSTREAM_MERGE_WS_METHODS.checkRelease));
  await expect.element(page.getByText("Your fork is up to date with v9.8.0.")).toBeVisible();

  await button("Check now").click();

  await expect.element(button("Checking…")).toBeDisabled();
  expect(check.inputs).toEqual([{ projectId: "project-1" }]);
  check.fail("The network is down.");
  await expect
    .element(page.getByText("Could not reach GitHub. The network is down."))
    .toBeVisible();
  await expect.element(button("Try again")).toBeEnabled();
});

it("shows a skipped release again", async () => {
  await using app = await setup(mergeFixtures.skipped.snapshot);
  const offer = app.stack.use(heldCommand(UPSTREAM_MERGE_WS_METHODS.setOffer));
  await expect
    .element(page.getByText("You skipped v9.9.0. It stays quiet until a newer release comes out."))
    .toBeVisible();
  await expect.element(page.getByText("Skipped releases")).toBeVisible();

  await button("Show it again").click();

  await expect.element(button("Showing…")).toBeDisabled();
  expect(offer.inputs).toEqual([{ projectId: "project-1", tag: "v9.9.0", to: "show" }]);
});

it.each([
  { name: "decide", title: "Merge v9.9.0" },
  { name: "merged", title: "v9.9.0 is merged" },
] as const)("links to the merge page while the $name run is not closed", async (run) => {
  await using app = await setup(mergeFixtures[run.name].snapshot);
  await expect.element(page.getByText(run.title, { exact: true })).toBeVisible();

  await button("Open merge page").click();

  await vi.waitFor(() =>
    expect(app.screen.router?.state.location.pathname).toBe("/upstream-merge"),
  );
});

it("lists older skipped tags without offering to show them again", async () => {
  const original = mergeFixtures.skipped.snapshot;
  const snapshot: Snapshot = {
    ...original,
    release: { ...original.release, skipped: ["v9.8.0", "v9.9.0"] },
  };
  await using _app = await setup(snapshot);

  await expect.element(page.getByText("v9.8.0", { exact: true })).toBeVisible();
  await expect.element(page.getByText("v9.9.0", { exact: true })).toBeVisible();
  expect(button("Show it again").elements()).toHaveLength(1);
});

it("lists an unreadable run file and never offers a fresh check", async () => {
  const [file] = mergeFixtures.unreadable.snapshot.unreadable ?? [];
  await using _app = await setup(mergeFixtures.unreadable.snapshot);

  await expect.element(page.getByText(file!.path)).toBeVisible();
  await expect.element(page.getByText(file!.error)).toBeVisible();
  await expect.element(button("Try again")).toBeVisible();
  await expect.element(button("Check now")).not.toBeInTheDocument();
});

it("breaks the long path of a folder that could not be deleted", async () => {
  const path = `C:\\work\\${"old_merge_folder_".repeat(6)}`;
  await using _app = await setup({
    ...mergeFixtures.decide.snapshot,
    unreadable: [{ path, error: `An old merge folder could not be deleted. '${path}' is open.` }],
  });

  for (const text of [
    page.getByText(path, { exact: true }),
    page.getByText(/could not be deleted/),
  ]) {
    await expect.element(text).toBeVisible();
    // The text itself: the box around it fits also when the text runs out of it.
    const range = document.createRange();
    range.selectNodeContents(text.element());
    expect(range.getBoundingClientRect().right).toBeLessThanOrEqual(window.innerWidth);
  }
});

it("shows a tools blocker without a tag and lets the user try again", async () => {
  const original = mergeFixtures["blocked-tools"].snapshot;
  const { tag: _tag, ...release } = original.release;
  await using _app = await setup({ ...original, release });

  await expect.element(page.getByText("Install the missing merge tools.")).toBeVisible();
  await expect.element(button("Try again")).toBeEnabled();
});
