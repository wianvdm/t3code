// oxlint-disable t3code/no-mock-soup-in-tests -- only the socket driver is replaced; merge commands cross the real RPC boundary.
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent, type Locator } from "vite-plus/test/browser";

import "~/index.css";
import { UPSTREAM_MERGE_WS_METHODS, type Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { answerRpc, installFakeEnvironment, type FakeDriver } from "../../../test/fakeEnvironment";
import { act, render } from "../../../test/render";
import { ConflictList } from "./ConflictList";
import { SkippedList } from "./SkippedList";
import { decideItems, decideSnapshot, makeDecideRun, manyItems } from "./resolver/resolverFixtures";
import { ALL_ITEMS, filterItems, visibleItems } from "./resolver/resolver.logic";
import { UpstreamMergePage } from "./UpstreamMergePage";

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

function forkProject(id: Run["projectId"]) {
  return {
    id,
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
}

function ListSubject({ run }: { readonly run: Run }) {
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  return (
    <>
      <ConflictList run={run} selectedPath={selectedPath} onSelectPath={setSelectedPath} />
      <SkippedList run={run} />
    </>
  );
}

async function setup(run: Run, surface: "list" | "page" = "list") {
  const stack = new AsyncDisposableStack();
  await page.viewport(1000, 900);
  localStorage.setItem("t3code:upstream-merge-preview", "1");
  stack.defer(() => localStorage.removeItem("t3code:upstream-merge-preview"));
  stack.use(
    installFakeEnvironment([], {
      extraProjects: [forkProject(run.projectId)],
    }),
  );
  stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.subscribe, () =>
      Stream.concat(Stream.succeed(decideSnapshot(run)), Stream.never),
    ),
  );
  const bulkInputs: unknown[] = [];
  stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.decideMany, (input: unknown) => {
      bulkInputs.push(input);
      return Effect.succeed({ runId: run.runId, revision: run.revision + 1 });
    }),
  );
  const screen = stack.use(
    await render(
      <AppAtomRegistryProvider>
        {surface === "page" ? <UpstreamMergePage /> : <ListSubject run={run} />}
      </AppAtomRegistryProvider>,
    ),
  );
  return { screen, bulkInputs, [Symbol.asyncDispose]: () => stack.disposeAsync() };
}

function rowName(item: Run["items"][number], title = item.title): string {
  return `${title}, ${item.path}, ${item.area}`;
}

async function clickWithoutFocus(locator: Locator): Promise<void> {
  const element = locator.element();
  if (!(element instanceof HTMLElement)) throw new Error("Expected an HTML element");
  await act(() => element.click());
}

it("filters 500 rows and preserves a row's DOM node and focus", async () => {
  const run = makeDecideRun({ runId: "run-large", items: manyItems(500) });
  await using app = await setup(run);
  const { screen } = app;
  const first = visibleItems(run)[0];
  if (first === undefined) throw new Error("large fixture needs an item");

  await expect.element(screen.getByText("500 of 500 items")).toBeVisible();
  for (const [index, badge] of [
    [1, "For AI"],
    [2, "You"],
    [3, "AI"],
    [4, "Waiting for you"],
  ] as const) {
    const item = run.items[index];
    if (item === undefined) throw new Error(`large fixture needs item ${index}`);
    await expect
      .element(
        screen.getByRole("button", { name: rowName(item) }).getByText(badge, { exact: true }),
      )
      .toBeVisible();
  }
  const row = screen.getByRole("button", { name: rowName(first) });
  await userEvent.click(row);
  await expect.element(row).toHaveAttribute("aria-current", "true");
  await expect.element(row).toHaveFocus();
  const originalElement = row.element();

  const updated = {
    ...run,
    revision: run.revision + 1,
    items: run.items.map((item) =>
      item.path === first.path ? { ...item, title: `${item.title} updated` } : item,
    ),
  };
  await screen.rerender(
    <AppAtomRegistryProvider>
      <ListSubject run={updated} />
    </AppAtomRegistryProvider>,
  );
  const updatedRow = screen.getByRole("button", {
    name: rowName(first, `${first.title} updated`),
  });
  expect(updatedRow.element()).toBe(originalElement);
  await expect.element(updatedRow).toHaveFocus();

  await clickWithoutFocus(screen.getByRole("button", { name: "Undecided", exact: true }));
  const undecided = filterItems(
    visibleItems(updated),
    { ...ALL_ITEMS, status: "undecided" },
    {},
  ).length;
  await expect.element(screen.getByText(`${undecided} of 500 items`)).toBeVisible();
  await expect.element(updatedRow).toHaveFocus();

  await clickWithoutFocus(screen.getByRole("button", { name: "More filters" }));
  await clickWithoutFocus(screen.getByRole("button", { name: "Both sides changed" }));
  const bothChanged = filterItems(
    visibleItems(updated),
    { ...ALL_ITEMS, status: "undecided", kind: "both-changed" },
    {},
  ).length;
  await expect.element(screen.getByText(`${bothChanged} of 500 items`)).toBeVisible();
  await expect.element(updatedRow).toHaveFocus();
  await clickWithoutFocus(screen.getByRole("button", { name: first.area, exact: true }));
  const narrowed = filterItems(
    visibleItems(updated),
    { ...ALL_ITEMS, status: "undecided", kind: "both-changed", area: first.area },
    {},
  ).length;
  await expect.element(screen.getByText(`${narrowed} of 500 items`)).toBeVisible();
  await expect.element(updatedRow).toHaveFocus();
});

it("shows an empty state and sends one scoped decideMany for Leave all for AI", async () => {
  const source = manyItems(7);
  const run = makeDecideRun({ runId: "run-bulk", items: source });
  await using app = await setup(run);
  const { screen } = app;

  const leaveAll = screen.getByRole("button", { name: "Leave all for AI" });
  await expect.element(leaveAll).toBeEnabled();
  await userEvent.click(leaveAll);
  const expected = source.filter((_, index) => index === 0 || index === 6).map((item) => item.path);
  await vi.waitFor(() =>
    expect(app.bulkInputs).toEqual([{ runId: run.runId, paths: expected, choice: "ai" }]),
  );

  const one = makeDecideRun({ runId: "run-empty", items: [source[0]!] });
  await app[Symbol.asyncDispose]();
  await using empty = await setup(one);
  await userEvent.click(empty.screen.getByRole("button", { name: "More filters" }));
  await userEvent.click(
    empty.screen.getByRole("button", { name: "Your change needs a new place" }),
  );
  await expect.element(empty.screen.getByText("Nothing matches these filters.")).toBeVisible();
});

it("toggles peeks after deciding and expands whole and partial skipped rows", async () => {
  const items = decideItems.map((item, index) => {
    if (index === 0) {
      return {
        ...item,
        locked: true as const,
        decision: {
          by: "ai" as const,
          choice: "custom" as const,
          result: "result:feature",
          at: "2026-12-27T08:00:00.000Z",
          skipped: { whole: false, labels: ["First omitted change", "Second omitted change"] },
        },
      };
    }
    return item;
  });
  const run = makeDecideRun({ runId: "run-peek", step: "checks", items });
  await using app = await setup(run);
  const { screen } = app;
  const feature = items[0]!;

  await userEvent.click(screen.getByRole("button", { name: rowName(feature) }));
  await expect.element(screen.getByText(feature.summary, { exact: true })).toBeVisible();
  await expect.element(screen.getByText("AI decided this item. Locked.")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Close", exact: true }));
  await expect.element(screen.getByText(feature.summary, { exact: true })).not.toBeInTheDocument();

  const skipped = screen.getByRole("region", { name: "Skipped upstream changes" });
  await expect.element(skipped.getByText("2 files", { exact: true })).toBeVisible();
  await expect
    .element(skipped.getByText("First omitted change", { exact: false }))
    .not.toBeInTheDocument();
  await userEvent.click(skipped.getByRole("button", { name: /Skipped upstream changes/ }));
  await expect.element(skipped.getByText("1 whole file, 1 partly")).toBeVisible();
  await expect.element(skipped.getByText(/First omitted change/)).toBeVisible();
  await expect.element(skipped.getByText(/Second omitted change/)).toBeVisible();
  expect(skipped.getByText("AI", { exact: true }).all()).toHaveLength(2);
});

it("shows the skipped empty text and swaps the page list at 800 px", async () => {
  const run = makeDecideRun({ runId: "run-narrow", items: manyItems(10) });
  await using app = await setup(run, "page");
  await page.viewport(800, 900);

  await expect.element(page.getByRole("button", { name: "Conflicts", exact: true })).toBeVisible();
  const stage = page.elementLocator(app.screen.container.querySelector("[data-merge-stage]")!);
  await expect.element(page.getByRole("complementary", { name: "Conflicts" })).not.toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Conflicts", exact: true }));
  await expect.element(page.getByRole("complementary", { name: "Conflicts" })).toBeVisible();
  await expect.element(stage).not.toBeVisible();
  const skipped = page.getByRole("region", { name: "Skipped upstream changes" });
  await userEvent.click(skipped.getByRole("button", { name: /Skipped upstream changes/ }));
  await expect.element(skipped.getByText("No upstream changes have been skipped.")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Back to stage" }));
  await expect.element(stage).toBeVisible();
});
