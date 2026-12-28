// oxlint-disable t3code/no-mock-soup-in-tests -- the socket driver is the one fake installFakeEnvironment needs, and it has no other way in.
import { ProjectId } from "@t3tools/contracts";
import { UPSTREAM_MERGE_WS_METHODS } from "@t3tools/contracts/plusplus/upstreamMerge";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { answerRpc, installFakeEnvironment, type FakeDriver } from "../../../test/fakeEnvironment";
import { render, stubGlobal } from "../../../test/render";
import { useProjects } from "../facade";
import { mergeFixtures } from "../upstreamMerge/mergeFixtures";
import { AboutSettingsPanel } from "../../components/settings/SettingsPanels";
import { AboutUpstreamSlot, runManualUpstreamCheck } from "./AboutUpstreamSlot";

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

function ProjectCount() {
  return <output aria-label="project count">{useProjects().length}</output>;
}

async function setup(fork = true, panel = false) {
  appAtomRegistry.reset();
  const stack = new AsyncDisposableStack();
  stack.defer(() => appAtomRegistry.reset());
  localStorage.removeItem("t3code:upstream-merge-preview");
  stack.defer(() => localStorage.removeItem("t3code:upstream-merge-preview"));
  stack.use(installFakeEnvironment([], { extraProjects: fork ? [forkProject] : [] }));
  const checkInputs: unknown[] = [];
  stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.checkRelease, (input: unknown) => {
      checkInputs.push(input);
      return Effect.succeed({});
    }),
  );
  stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.subscribe, () =>
      Stream.concat(Stream.succeed(mergeFixtures.idle.snapshot), Stream.never),
    ),
  );
  const environmentFetch = globalThis.fetch;
  const githubRequests: string[] = [];
  stack.use(
    stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        input instanceof Request ? input.url : String(input),
        window.location.href,
      );
      if (url.hostname === "api.github.com") githubRequests.push(url.href);
      return environmentFetch(input, init);
    }),
  );
  stack.use(
    await render(
      <AppAtomRegistryProvider>
        <ProjectCount />
        {panel ? <AboutSettingsPanel /> : <AboutUpstreamSlot />}
      </AppAtomRegistryProvider>,
    ),
  );
  await expect.element(page.getByLabelText("project count")).toHaveTextContent(fork ? "2" : "1");
  return { checkInputs, githubRequests, [Symbol.asyncDispose]: () => stack.disposeAsync() };
}

it("renders the merge settings without the preview key", async () => {
  await using _app = await setup();

  await expect.element(page.getByText("Your fork is up to date with v9.8.0.")).toBeVisible();
});

it("shows the upstream release block in the plain browser About panel", async () => {
  await using _app = await setup(true, true);

  await expect.element(page.getByText("Your fork is up to date with v9.8.0.")).toBeVisible();
});

it("checks the release through the fork project's merge command", async () => {
  await using app = await setup();

  await runManualUpstreamCheck();

  expect(app.checkInputs).toEqual([{ projectId: "project-1" }]);
  expect(app.githubRequests).toEqual([]);
});

it("sends nothing without a fork project", async () => {
  await using app = await setup(false);

  await runManualUpstreamCheck();

  expect(app.checkInputs).toEqual([]);
  expect(app.githubRequests).toEqual([]);
});
