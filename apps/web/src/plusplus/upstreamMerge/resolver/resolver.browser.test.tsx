// oxlint-disable t3code/no-mock-soup-in-tests -- only the socket driver is replaced; merge state crosses the real RPC boundary.
import {
  MergeFailure,
  UPSTREAM_MERGE_WS_METHODS,
  type DecideInput,
  type DecideManyInput,
  type Item,
  type ItemInput,
  type Run,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { newProjectId } from "~/lib/utils";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import {
  answerRpc,
  installFakeEnvironment,
  type FakeDriver,
} from "../../../../test/fakeEnvironment";
import { render } from "../../../../test/render";
import { ALL_ITEMS, type ViewMode } from "./resolver.logic";
import { contentFor, decideItems, decideSnapshot, makeDecideRun } from "./resolverFixtures";
import { Resolver } from "./Resolver";

vi.mock(
  "../../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

function fixtureItem(path: string): Item {
  const item = decideItems.find((candidate) => candidate.path === path);
  if (item === undefined) throw new Error(`No fixture item ${path}`);
  return item;
}

const button = (name: string) => page.getByRole("button", { name, exact: true }).first();
const twoSided = fixtureItem("src/feature.ts");
const byHand = fixtureItem("src/rewritten.ts");
const views: ReadonlyArray<ViewMode> = ["side-by-side", "in-place", "one-at-a-time"];

async function setup(
  items: ReadonlyArray<Item>,
  runId: string,
  view: ViewMode = "side-by-side",
  overrides: Partial<Run> = {},
) {
  const project = {
    id: newProjectId(),
    title: "fork",
    repositoryIdentity: {
      canonicalKey: "github.com/wianvdm/t3code",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://example.invalid",
      },
    },
  };
  const run = makeDecideRun({ runId, projectId: project.id, items: [...items], ...overrides });
  const stack = new AsyncDisposableStack();
  await page.viewport(1200, 900);
  localStorage.setItem("t3code:upstream-merge-preview", "1");
  stack.defer(() => localStorage.removeItem("t3code:upstream-merge-preview"));
  stack.use(installFakeEnvironment([], { extraProjects: [project] }));
  stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.subscribe, () =>
      Stream.concat(Stream.succeed(decideSnapshot(run)), Stream.never),
    ),
  );
  stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.itemContent, ({ path }: ItemInput) =>
      Effect.succeed(contentFor(path)),
    ),
  );
  const decisions: DecideInput[] = [];
  stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.decide, (input: DecideInput) => {
      decisions.push(input);
      return Effect.succeed({ runId, revision: run.revision + 1 });
    }),
  );
  const bulkDecisions: DecideManyInput[] = [];
  stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.decideMany, (input: DecideManyInput) => {
      bulkDecisions.push(input);
      return Effect.succeed({ runId, revision: run.revision + 1 });
    }),
  );
  const onSelectPath = vi.fn<(path: string | null) => void>();
  const draw = (mode: ViewMode, path = items[0]?.path ?? "", width?: number) => (
    <div className="@container/merge" style={width === undefined ? undefined : { width }}>
      <AppAtomRegistryProvider>
        <Resolver
          run={run}
          path={path}
          view={mode}
          filter={ALL_ITEMS}
          onSelectPath={onSelectPath}
        />
      </AppAtomRegistryProvider>
    </div>
  );
  const screen = stack.use(await render(draw(view)));
  return {
    run,
    screen,
    decisions,
    bulkDecisions,
    onSelectPath,
    setView: (mode: ViewMode) => screen.rerender(draw(mode)),
    resize: (width: number) => screen.rerender(draw("side-by-side", twoSided.path, width)),
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

it("preserves choices, ticks and typed text when switching views", async () => {
  await using app = await setup([twoSided], "run-view-switching");
  const choice = button("Take upstream");
  await expect.element(choice).toBeVisible();
  await choice.click();
  await expect.element(choice).toHaveAttribute("aria-pressed", "true");

  await app.setView("in-place");
  await expect.element(button("Take upstream")).toHaveAttribute("aria-pressed", "true");
  await app.setView("one-at-a-time");
  await expect.element(button("Take upstream")).toHaveAttribute("aria-pressed", "true");

  await app.setView("side-by-side");
  const side = page.getByRole("checkbox", {
    name: "Choose the whole Your fork side for Change the retry default",
    exact: true,
  });
  await side.click();
  await expect.element(side).toBeChecked();

  await app.setView("in-place");
  await expect
    .element(page.getByRole("checkbox", { name: "Choose this change: Your fork" }).first())
    .toBeChecked();
  await page.getByRole("textbox", { name: "Lines that will be saved" }).first().fill("retries: 4;");
  await app.setView("one-at-a-time");
  await expect
    .element(page.getByRole("textbox", { name: "Lines that will be saved" }).first())
    .toHaveValue("retries: 4;");
});

it.each(views)("supports whole and line decisions in %s", async (view) => {
  await using _app = await setup([twoSided], `run-lines-${view}`, view);
  if (view === "side-by-side") {
    const line = page.getByRole("checkbox", {
      name: "Choose Upstream line 1 of Change the retry default",
      exact: true,
    });
    await line.click();
    await expect.element(line).toBeChecked();
    await expect
      .element(page.getByRole("textbox", { name: "Lines that will be saved" }).first())
      .toHaveValue("  retries: 3;");
  } else if (view === "in-place") {
    const upstream = page
      .getByRole("checkbox", { name: "Choose this change: Upstream", exact: true })
      .first();
    const ours = page.getByRole("checkbox", { name: "Choose this change: Your fork" }).first();
    await upstream.click();
    await ours.click();
    await expect.element(upstream).toBeChecked();
    await expect.element(ours).toBeChecked();
    await button("Clear decision").click();
    await expect.element(upstream).not.toBeChecked();
    await expect.element(ours).not.toBeChecked();
  } else {
    await expect
      .element(page.getByText("One conflict per screen, with keys. It moves on after each choice."))
      .toBeVisible();
  }
});

const DECISION_CASES: ReadonlyArray<{
  readonly path: string;
  readonly choice: string;
  readonly hand: boolean;
}> = [
  { path: "src/feature.ts", choice: "Take upstream", hand: false },
  { path: "src/rewritten.ts", choice: "Place my change by hand", hand: true },
  { path: "src/removed.ts", choice: "Keep my file", hand: false },
  { path: "test/feature.test.ts", choice: "Re-apply my edit", hand: false },
  { path: "test/removed.test.ts", choice: "Keep my file", hand: false },
  { path: "src/generated/schema.ts", choice: "Rebuild it", hand: false },
  { path: "src/generated/manual.ts", choice: "Merge it by hand", hand: true },
  { path: "src/no-excerpt.ts", choice: "Place my change by hand", hand: true },
  { path: "assets/logo.png", choice: "Take upstream", hand: false },
  { path: "assets/large.txt", choice: "Take upstream", hand: false },
  { path: "src/generated/large.ts", choice: "Take upstream", hand: false },
  { path: "src/many-changes.ts", choice: "Take upstream", hand: false },
];

const VIEW_DECISION_CASES = views.flatMap((view) =>
  DECISION_CASES.map((entry) => ({ ...entry, view })),
);

it.each(VIEW_DECISION_CASES)("decides $path in $view", async (entry) => {
  const { view } = entry;
  await using _app = await setup(
    [fixtureItem(entry.path)],
    `run-${view}-${entry.path.replaceAll(/[^a-z0-9]/gi, "-")}`,
    view,
  );
  await expect.element(page.getByText(entry.path, { exact: true })).toBeVisible();
  await button(entry.choice).click();
  if (entry.hand) {
    if (fixtureItem(entry.path).changes.length > 0) {
      await button("Use these lines").click();
    } else {
      await page.getByRole("textbox").first().fill("const merged = true;");
      await button("Use these lines").click();
    }
    await vi.waitFor(() => expect(_app.decisions).toHaveLength(1));
    expect(_app.decisions[0]?.path).toBe(entry.path);
  } else {
    await expect
      .element(page.getByRole("heading", { name: /Will be saved/ }).first())
      .toBeVisible();
  }
});

it.each(views)("keeps keyboard focus after a choice in %s", async (view) => {
  await using _app = await setup([twoSided], `run-keyboard-${view}`, view);
  const choice = button("Take upstream");
  await expect.element(choice).toBeVisible();
  await userEvent.tab();
  await expect.element(choice).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(choice).toHaveAttribute("aria-pressed", "true");
  await expect.element(choice).toHaveFocus();
});

it("advances after a keyed choice and stops at the queue ends", async () => {
  const second = fixtureItem("test/feature.test.ts");
  await using app = await setup([twoSided, second], "run-queue", "one-at-a-time");
  await expect.element(button("Previous item")).toBeDisabled();
  await expect.element(button("Next item")).toBeEnabled();
  await userEvent.keyboard("o");
  await vi.waitFor(() => expect(app.onSelectPath).toHaveBeenCalledWith(second.path));

  await app.screen.rerender(
    <AppAtomRegistryProvider>
      <Resolver
        run={app.run}
        path={second.path}
        view="one-at-a-time"
        filter={ALL_ITEMS}
        onSelectPath={app.onSelectPath}
      />
    </AppAtomRegistryProvider>,
  );
  await expect.element(button("Previous item")).toBeEnabled();
  await expect.element(button("Next item")).toBeDisabled();
  await userEvent.keyboard("{ArrowLeft}");
  await vi.waitFor(() => expect(app.onSelectPath).toHaveBeenCalledWith(twoSided.path));
});

it.each(views)("does not offer two-sided pickers for one-sided kinds in %s", async (view) => {
  await using _app = await setup([byHand], `run-one-sided-${view}`, view);
  await expect.element(button("Place my change by hand")).toBeVisible();
  await expect.element(page.getByRole("checkbox")).not.toBeInTheDocument();
});

it("settles only similar undecided items from the bulk block", async () => {
  const other = { ...twoSided, path: "src/other.ts", title: "Choose the other defaults" };
  await using app = await setup([twoSided, other], "run-bulk", "one-at-a-time");
  const bulk = page.getByRole("region", { name: "Settle similar undecided items" });
  await expect
    .element(
      page.getByText(
        "Both sides changed: 2 undecided items can change. Decided items stay untouched.",
        { exact: true },
      ),
    )
    .toBeVisible();
  await bulk.getByRole("button", { name: "Take upstream", exact: true }).click();
  await vi.waitFor(() => expect(app.bulkDecisions).toHaveLength(1));
  expect(app.bulkDecisions[0]).toEqual({
    runId: app.run.runId,
    paths: [twoSided.path, other.path],
    choice: "upstream",
  });
});

it("offers only applicable keys and ignores keys while typing or modified", async () => {
  await using app = await setup([byHand], "run-key-guards", "one-at-a-time");
  await userEvent.keyboard("b");
  expect(app.onSelectPath).not.toHaveBeenCalled();
  await userEvent.keyboard("{Control>}a{/Control}");
  expect(app.onSelectPath).not.toHaveBeenCalled();
  await button("Place my change by hand").click();
  app.onSelectPath.mockClear();
  const editor = page.getByRole("textbox", { name: "Your change: Place the retry guard" });
  await editor.click();
  await userEvent.keyboard("a");
  expect(app.onSelectPath).not.toHaveBeenCalled();
  await expect
    .element(editor)
    .toHaveValue("  if (!canRequest()) return null;\n  return request();a");
});

it("keeps locked results visible and decision controls disabled", async () => {
  const locked: Item = {
    ...twoSided,
    locked: true,
    decision: {
      by: "you",
      choice: "upstream",
      result: "sha-result",
      at: "2026-12-27T08:00:00.000Z",
    },
  };
  await using _app = await setup([locked], "run-locked");
  await expect.element(page.getByRole("heading", { name: /Will be saved/ }).first()).toBeVisible();
  await expect.element(button("Take upstream")).toBeDisabled();
  await expect
    .element(page.getByRole("textbox", { name: "Lines that will be saved" }).first())
    .toBeDisabled();
  await expect
    .element(page.getByRole("checkbox", { name: /Choose the whole/ }).first())
    .toBeDisabled();
});

it("stacks side-by-side columns at a 640 pixel container", async () => {
  await using app = await setup([twoSided], "run-narrow");
  await expect.element(button("Take upstream")).toBeVisible();
  await app.resize(640);
  const columns = () => document.querySelector("[data-merge-side-columns]");
  expect(getComputedStyle(columns()!).gridTemplateColumns.split(" ")).toHaveLength(1);
  await app.resize(641);
  expect(getComputedStyle(columns()!).gridTemplateColumns.split(" ")).toHaveLength(2);
});

it("retries a failed item content load", async () => {
  const project = {
    id: newProjectId(),
    title: "fork",
    repositoryIdentity: {
      canonicalKey: "github.com/wianvdm/t3code",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://example.invalid",
      },
    },
  };
  const run = makeDecideRun({
    runId: "run-content-retry",
    projectId: project.id,
    items: [twoSided],
  });
  await using stack = new AsyncDisposableStack();
  stack.use(installFakeEnvironment([], { extraProjects: [project] }));
  stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.subscribe, () => Stream.succeed(decideSnapshot(run))),
  );
  let attempts = 0;
  let healthy = false;
  stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.itemContent, () => {
      attempts += 1;
      return healthy
        ? Effect.succeed(contentFor(twoSided.path))
        : Effect.fail(
            new MergeFailure({ code: "operation_failed", message: "Could not read it." }),
          );
    }),
  );
  localStorage.setItem("t3code:upstream-merge-preview", "1");
  stack.defer(() => localStorage.removeItem("t3code:upstream-merge-preview"));
  stack.use(
    await render(
      <AppAtomRegistryProvider>
        <Resolver
          run={run}
          path={twoSided.path}
          view="side-by-side"
          filter={ALL_ITEMS}
          onSelectPath={() => {}}
        />
      </AppAtomRegistryProvider>,
    ),
  );
  await expect.element(page.getByText("Could not load this item.")).toBeVisible();
  const beforeRetry = attempts;
  healthy = true;
  await button("Try again").click();
  await expect.element(button("Take upstream")).toBeVisible();
  expect(attempts).toBeGreaterThan(beforeRetry);
});
