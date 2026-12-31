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
import { closeReview } from "./mergeState";
import { SkippedList } from "./SkippedList";
import { decideItems, decideSnapshot, makeDecideRun, manyItems } from "./resolver/resolverFixtures";
import {
  ALL_ITEMS,
  EMPTY_DRAFT,
  filterItems,
  openPath,
  resolveItem,
  visibleItems,
  type ResolvedItem,
} from "./resolver/resolver.logic";
import { useResolver } from "./resolver/useResolver";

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

function ListSubject({
  run,
  onSelection,
}: {
  readonly run: Run;
  readonly onSelection?: ((path: string | null) => void) | undefined;
}) {
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const select = (path: string | null) => {
    setSelectedPath(path);
    onSelection?.(path);
  };
  return (
    <div className="w-58">
      <ConflictList run={run} selectedPath={selectedPath} onSelectPath={select} />
      <SkippedList run={run} />
    </div>
  );
}

function ChooseUpstream({ run }: { readonly run: Run }) {
  const resolver = useResolver(run);
  const item = run.items[0];
  if (item === undefined) return null;
  return (
    <button
      type="button"
      disabled={!resolver.allowed}
      onClick={() =>
        resolver.choose(item, {
          slot: "upstream",
          choice: "upstream",
          label: "Take upstream",
          help: "",
          warning: null,
        })
      }
    >
      Choose upstream in test
    </button>
  );
}

async function setup(
  run: Run,
  {
    surface = "list",
    onSelection,
  }: {
    readonly surface?: "list" | "pin";
    readonly onSelection?: ((path: string | null) => void) | undefined;
  } = {},
) {
  const stack = new AsyncDisposableStack();
  closeReview();
  await page.viewport(1000, 900);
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
  stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.decide, () =>
      Effect.succeed({ runId: run.runId, revision: run.revision + 1 }),
    ),
  );
  const screen = stack.use(
    await render(
      <AppAtomRegistryProvider>
        {surface === "pin" ? (
          <>
            <ListSubject run={run} onSelection={onSelection} />
            <ChooseUpstream run={run} />
          </>
        ) : (
          <ListSubject run={run} />
        )}
      </AppAtomRegistryProvider>,
    ),
  );
  return { screen, bulkInputs, [Symbol.asyncDispose]: () => stack.disposeAsync() };
}

function badgeText(resolved: ResolvedItem): string {
  switch (resolved.status) {
    case "waiting":
      return "Waiting for you";
    case "started":
      return "Started, not finished";
    case "for-ai":
      return "For AI";
    case "partial":
      return `${resolved.decidedChanges} of ${resolved.totalChanges} decided`;
    case "you":
      return "You";
    case "ai":
      return "AI";
    case "rule":
      return "Rule";
    case "undecided":
      return "Undecided";
  }
}

function rowName(item: Run["items"][number], title = item.title): string {
  const resolved = resolveItem({ item, content: null, draft: EMPTY_DRAFT });
  return `${title} ${item.path} ${item.area} ${badgeText(resolved)}`;
}

async function clickWithoutFocus(locator: Locator): Promise<void> {
  const element = locator.element();
  if (!(element instanceof HTMLElement)) throw new Error("Expected an HTML element");
  await act(() => element.click());
}

it("mutes the text of unselected filter chips", async () => {
  await using app = await setup(makeDecideRun({ runId: "run-chips" }));
  const color = (name: string) =>
    getComputedStyle(app.screen.getByRole("button", { name, exact: true }).element()).color;
  const muted = getComputedStyle(app.screen.getByText(/ of \d+ items$/).element()).color;

  expect(color("Undecided")).toBe(muted);
  expect(color("All")).not.toBe(muted);
});

it("keeps the user's choices in sight on an item AI got partly decided", async () => {
  const [feature] = decideItems;
  const [first, second] = feature!.changes;
  const item = {
    ...feature!,
    assigned: "ai" as const,
    changes: [{ ...first!, choice: "custom" as const, locked: true as const }, second!],
  };
  await using app = await setup(makeDecideRun({ runId: "run-partly", step: "ai", items: [item] }));

  const row = app.screen.getByRole("button", { name: /Choose the feature defaults/ });
  await expect.element(row).toMatchTextContent("For AI1 of 2 decided by you");
  await userEvent.click(row);
  await expect.element(app.screen.getByText("1 of 2 decided by you").nth(1)).toBeVisible();
  await expect.element(app.screen.getByText(/No choice yet/)).not.toBeInTheDocument();
});

it("shows a short path whole in the narrow list", async () => {
  const path = "packages/provider-core/result.ts";
  const item = { ...decideItems[0]!, path };
  await using app = await setup(makeDecideRun({ runId: "run-short-path", items: [item] }));

  const shown = app.screen.getByText(path, { exact: true }).element() as HTMLElement;
  expect(shown.clientWidth).toBeGreaterThan(1);
  expect(shown.scrollWidth).toBeLessThanOrEqual(shown.clientWidth);
});

it("filters 500 rows and preserves a row's DOM node and focus", async () => {
  const run = makeDecideRun({ runId: "run-large", items: manyItems(500) });
  await using app = await setup(run);
  const { screen } = app;
  const first = visibleItems(run)[0];
  if (first === undefined) throw new Error("large fixture needs an item");

  const visible = visibleItems(run).length;
  await expect.element(screen.getByText(`${visible} of ${visible} items`)).toBeVisible();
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
  await expect.element(screen.getByText(`${undecided} of ${visible} items`)).toBeVisible();
  await expect.element(updatedRow).toHaveFocus();

  await clickWithoutFocus(screen.getByRole("button", { name: "More filters" }));
  await clickWithoutFocus(screen.getByRole("button", { name: "Both sides changed" }));
  const bothChanged = filterItems(
    visibleItems(updated),
    { ...ALL_ITEMS, status: "undecided", kind: "both-changed" },
    {},
  ).length;
  await expect.element(screen.getByText(`${bothChanged} of ${visible} items`)).toBeVisible();
  await expect.element(updatedRow).toHaveFocus();
  await clickWithoutFocus(screen.getByRole("button", { name: first.area, exact: true }));
  const narrowed = filterItems(
    visibleItems(updated),
    { ...ALL_ITEMS, status: "undecided", kind: "both-changed", area: first.area },
    {},
  ).length;
  await expect.element(screen.getByText(`${narrowed} of ${visible} items`)).toBeVisible();
  await expect.element(updatedRow).toHaveFocus();
});

it("closes the open row for user filters but keeps it when deciding", async () => {
  const run = makeDecideRun({ runId: "run-pin", items: manyItems(7) });
  const onSelection = vi.fn();
  await using app = await setup(run, { surface: "pin", onSelection });
  const first = run.items[0]!;
  const row = app.screen.getByRole("button", { name: rowName(first) });
  const opened = openPath({
    items: visibleItems(run),
    filter: ALL_ITEMS,
    drafts: {},
    view: "side-by-side",
    selectedPath: null,
  });
  const openedItem = run.items.find((item) => item.path === opened)!;
  await expect
    .element(app.screen.getByRole("button", { name: rowName(openedItem) }))
    .toHaveAttribute("aria-current", "true");

  await userEvent.click(row);
  await userEvent.click(app.screen.getByRole("button", { name: "You", exact: true }));
  expect(onSelection).toHaveBeenNthCalledWith(2, null);
  await expect.element(row).not.toBeInTheDocument();

  await userEvent.click(app.screen.getByRole("button", { name: "All", exact: true }));
  await userEvent.click(row);
  await userEvent.click(app.screen.getByRole("button", { name: "Undecided", exact: true }));
  const choose = app.screen.getByRole("button", { name: "Choose upstream in test" });
  await expect.element(choose).toBeEnabled();
  const rowElement = row.element();
  await userEvent.click(choose);
  await expect.element(page.elementLocator(rowElement)).toHaveAttribute("aria-current", "true");

  await userEvent.click(app.screen.getByRole("button", { name: "More filters" }));
  await userEvent.click(app.screen.getByRole("button", { name: "Your change needs a new place" }));
  expect(onSelection).toHaveBeenLastCalledWith(null);
  expect(rowElement.isConnected).toBe(false);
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

  const longPath = "packages/provider-core/src/generated/very-long-directory-name/result.ts";
  const one = makeDecideRun({
    runId: "run-empty",
    items: [{ ...source[0]!, path: longPath }],
  });
  await app[Symbol.asyncDispose]();
  await using empty = await setup(one);
  const tail = empty.screen.getByText("…/result.ts", { exact: true });
  await expect.element(tail).toBeVisible();
  await userEvent.hover(tail);
  await expect.element(page.getByText(longPath, { exact: true }).last()).toBeVisible();
  await userEvent.click(empty.screen.getByRole("button", { name: "More filters" }));
  await userEvent.click(
    empty.screen.getByRole("button", { name: "Your change needs a new place" }),
  );
  await expect.element(empty.screen.getByText("Nothing matches these filters.")).toBeVisible();
});

it("offers rebuild for a generated kind even when its first item has no rebuild step", async () => {
  const source = manyItems(7);
  const manual = {
    ...source[0]!,
    path: "src/generated/manual.ts",
    kind: "generated" as const,
    canRebuild: false,
  };
  const rebuild = {
    ...source[6]!,
    path: "src/generated/schema.ts",
    kind: "generated" as const,
    canRebuild: true,
  };
  const run = makeDecideRun({ runId: "run-generated-bulk", items: [manual, rebuild] });
  await using app = await setup(run);

  await userEvent.click(app.screen.getByRole("button", { name: "More filters" }));
  await userEvent.click(app.screen.getByRole("button", { name: "Generated file" }));
  const button = app.screen.getByRole("button", { name: "Rebuild it (1)" });
  await expect.element(button).toBeEnabled();
  await userEvent.click(button);
  await vi.waitFor(() =>
    expect(app.bulkInputs).toEqual([
      { runId: run.runId, paths: [rebuild.path], choice: "rebuild" },
    ]),
  );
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
    if (index === 1) {
      return {
        ...item,
        decision: {
          by: "you" as const,
          choice: "custom" as const,
          result: "result:rewritten",
          at: "2026-12-27T08:00:00.000Z",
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
  await userEvent.click(screen.getByRole("button", { name: rowName(items[1]!) }));
  await expect.element(screen.getByText("Choice: Place my change by hand")).toBeVisible();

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

it("says when no upstream changes have been skipped", async () => {
  const run = makeDecideRun({ runId: "run-none-skipped", items: manyItems(10) });
  await using app = await setup(run);
  const skipped = app.screen.getByRole("region", { name: "Skipped upstream changes" });
  await userEvent.click(skipped.getByRole("button", { name: /Skipped upstream changes/ }));
  await expect.element(skipped.getByText("No upstream changes have been skipped.")).toBeVisible();
});

it.each([
  { name: "running", removal: undefined },
  { name: "being removed", removal: undefined },
  { name: "refused removal", removal: "The folder is in use." },
] as const)("offers no bulk choice while the merge is $name", async ({ name, removal }) => {
  const run = makeDecideRun({
    runId: "run-busy",
    items: manyItems(10),
    status: name === "running" ? "running" : "removing",
    ...(name === "running"
      ? {}
      : {
          removal: {
            reason: "discard",
            stage: "folder",
            from: { step: "decide", status: "waiting" },
            ...(removal === undefined ? {} : { error: removal }),
          },
        }),
  });
  await using app = await setup(run);

  await expect.element(app.screen.getByRole("button", { name: "More filters" })).toBeVisible();
  await expect
    .element(app.screen.getByRole("button", { name: "Leave all for AI" }))
    .not.toBeInTheDocument();
});
