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
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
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
    showPath: (path: string) => screen.rerender(draw(view, path)),
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

async function setupRefetch(item: Item, runId: string, view: ViewMode) {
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
  let run = makeDecideRun({ runId, projectId: project.id, items: [item] });
  const initialRun = run;
  const queues = new Set<Queue.Queue<ReturnType<typeof decideSnapshot>>>();
  const refetch = Deferred.makeUnsafe<Awaited<ReturnType<typeof contentFor>>>();
  let attempts = 0;
  const stack = new AsyncDisposableStack();
  localStorage.setItem("t3code:upstream-merge-preview", "1");
  stack.defer(() => localStorage.removeItem("t3code:upstream-merge-preview"));
  stack.use(installFakeEnvironment([], { extraProjects: [project] }));
  stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.subscribe, () =>
      Stream.unwrap(
        Effect.gen(function* () {
          const queue = yield* Queue.unbounded<ReturnType<typeof decideSnapshot>>();
          yield* Queue.offer(queue, decideSnapshot(run));
          queues.add(queue);
          yield* Effect.addFinalizer(() => Effect.sync(() => queues.delete(queue)));
          return Stream.fromQueue(queue);
        }),
      ),
    ),
  );
  stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.itemContent, () => {
      attempts += 1;
      return attempts === 1 ? Effect.succeed(contentFor(item.path)) : Deferred.await(refetch);
    }),
  );
  stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.decide, () =>
      Effect.sync(() => {
        run = {
          ...run,
          revision: run.revision + 1,
          items: run.items.map((current) => ({ ...current, revision: current.revision + 1 })),
        };
        for (const queue of queues) Queue.offerUnsafe(queue, decideSnapshot(run));
        return { runId, revision: run.revision };
      }),
    ),
  );
  const onSelectPath = vi.fn<(path: string | null) => void>();
  stack.use(
    await render(
      <AppAtomRegistryProvider>
        <Resolver
          run={initialRun}
          path={item.path}
          view={view}
          filter={ALL_ITEMS}
          onSelectPath={onSelectPath}
        />
      </AppAtomRegistryProvider>,
    ),
  );
  return {
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
    onSelectPath,
    attempts: () => attempts,
    finishRefetch: (content: ReturnType<typeof contentFor>) =>
      Deferred.doneUnsafe(refetch, Effect.succeed(content)),
  };
}

it("keeps the same focused textarea while saved content refetches", async () => {
  await using app = await setupRefetch(byHand, "run-refetch-text", "side-by-side");
  await button("Place my change by hand").click();
  const editor = page.getByRole("textbox", { name: "Your change: Place the retry guard" });
  const original = editor.element();
  await button("Use these lines").click();
  await vi.waitFor(() => expect(app.attempts()).toBe(2));
  await editor.click();
  await editor.fill("const typed = true;");
  const content = contentFor(byHand.path);
  app.finishRefetch({
    ...content,
    changes: content.changes.map((change) => ({
      ...change,
      label: "Saved retry guard",
      text: "const saved = true;",
    })),
  });
  await expect.element(page.getByRole("heading", { name: /Saved retry guard/ })).toBeVisible();
  await expect.element(editor).toHaveValue("const typed = true;");
  await expect.element(editor).toHaveFocus();
  expect(editor.element()).toBe(original);
});

it("keeps the same focused line checkbox while picked content refetches", async () => {
  await using app = await setupRefetch(twoSided, "run-refetch-tick", "side-by-side");
  const line = page.getByRole("checkbox", {
    name: "Choose Upstream line 1 of Change the retry default",
    exact: true,
  });
  const original = line.element();
  await line.click();
  await vi.waitFor(() => expect(app.attempts()).toBe(2));
  await expect.element(line).toHaveFocus();
  const content = contentFor(twoSided.path);
  app.finishRefetch({
    ...content,
    changes: content.changes.map((change, index) =>
      index === 0
        ? { ...change, label: "Saved retry default", upstreamLines: [1], oursLines: [] }
        : change,
    ),
  });
  await expect.element(page.getByRole("heading", { name: /Saved retry default/ })).toBeVisible();
  await expect.element(line).toBeChecked();
  await expect.element(line).toHaveFocus();
  expect(line.element()).toBe(original);
});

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
  readonly sent: string;
}> = [
  { path: "src/feature.ts", choice: "Take upstream", hand: false, sent: "upstream" },
  { path: "src/rewritten.ts", choice: "Place my change by hand", hand: true, sent: "custom" },
  { path: "src/removed.ts", choice: "Keep my file", hand: false, sent: "ours" },
  { path: "test/feature.test.ts", choice: "Re-apply my edit", hand: false, sent: "reapply" },
  { path: "test/removed.test.ts", choice: "Keep my file", hand: false, sent: "ours" },
  { path: "src/generated/schema.ts", choice: "Rebuild it", hand: false, sent: "rebuild" },
  { path: "src/generated/manual.ts", choice: "Merge it by hand", hand: true, sent: "custom" },
  { path: "src/no-excerpt.ts", choice: "Place my change by hand", hand: true, sent: "custom" },
  { path: "assets/logo.png", choice: "Take upstream", hand: false, sent: "upstream" },
  { path: "assets/large.txt", choice: "Take upstream", hand: false, sent: "upstream" },
  { path: "src/generated/large.ts", choice: "Take upstream", hand: false, sent: "upstream" },
  { path: "src/many-changes.ts", choice: "Take upstream", hand: false, sent: "upstream" },
];

const VIEW_DECISION_CASES = [
  ...DECISION_CASES.map((entry) => ({ ...entry, view: "side-by-side" as const })),
  { ...DECISION_CASES[0]!, view: "in-place" as const },
  { ...DECISION_CASES[0]!, view: "one-at-a-time" as const },
];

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
    await vi.waitFor(() => expect(_app.decisions).toHaveLength(1));
    expect(_app.decisions[0]?.decision).toEqual({ choice: entry.sent });
  }
});

it.each(views)("keeps keyboard focus after a choice in %s", async (view) => {
  await using app = await setupRefetch(twoSided, `run-keyboard-${view}`, view);
  const choice = button("Take upstream");
  await expect.element(choice).toBeVisible();
  await userEvent.tab();
  await expect.element(choice).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(choice).toHaveAttribute("aria-pressed", "true");
  await vi.waitFor(() => expect(app.attempts()).toBe(2));
  const content = contentFor(twoSided.path);
  app.finishRefetch({
    ...content,
    changes: content.changes.map((change, index) =>
      index === 0 ? { ...change, label: "Reviewed retry default" } : change,
    ),
  });
  await expect.element(page.getByRole("heading", { name: /Reviewed retry default/ })).toBeVisible();
  await expect.element(choice).toHaveFocus();
});

it("advances after a keyed choice and stops at the queue ends", async () => {
  const second = fixtureItem("test/feature.test.ts");
  await using app = await setup([twoSided, second], "run-queue", "one-at-a-time");
  await expect.element(button("Previous item")).toBeDisabled();
  await expect.element(button("Next item")).toBeEnabled();
  await expect.element(page.getByRole("heading", { name: twoSided.title })).not.toHaveFocus();
  await userEvent.keyboard("o");
  await vi.waitFor(() => expect(app.onSelectPath).toHaveBeenCalledWith(second.path));
  await vi.waitFor(() => expect(app.decisions).toHaveLength(1));
  expect(app.decisions[0]?.decision).toEqual({ choice: "ours" });
  app.showPath(second.path);
  await expect.element(page.getByRole("heading", { name: second.title })).toHaveFocus();
  await expect.element(button("Previous item")).toBeEnabled();
  await expect.element(button("Next item")).toBeDisabled();
  await userEvent.keyboard("{ArrowLeft}");
  await vi.waitFor(() => expect(app.onSelectPath).toHaveBeenCalledWith(twoSided.path));
  app.showPath(twoSided.path);
  await expect.element(page.getByRole("heading", { name: twoSided.title })).toHaveFocus();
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
  await expect
    .element(page.getByText(/^Keys: O place my change by hand, U drop my change/))
    .toBeVisible();
  await button("Place my change by hand").click();
  expect(app.onSelectPath).not.toHaveBeenCalled();
  const editor = page.getByRole("textbox", { name: "Your change: Place the retry guard" });
  await editor.click();
  await userEvent.keyboard("a");
  expect(app.onSelectPath).not.toHaveBeenCalled();
  await expect
    .element(editor)
    .toHaveValue("  if (!canRequest()) return null;\n  return request();a");
});

it("stays on the current item when no undecided item remains", async () => {
  await using app = await setup([twoSided], "run-no-next", "one-at-a-time");
  await button("Take upstream").click();
  expect(app.onSelectPath).not.toHaveBeenCalled();
  await expect.element(button("Take upstream")).toHaveAttribute("aria-pressed", "true");
});

it("disables Clear decision when one change is locked", async () => {
  const partlyLocked = {
    ...twoSided,
    changes: twoSided.changes.map((change, index) =>
      index === 0 ? { ...change, locked: true as const } : change,
    ),
  };
  await using _app = await setup([partlyLocked], "run-change-locked", "in-place");
  await expect.element(button("Clear decision")).toBeDisabled();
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
