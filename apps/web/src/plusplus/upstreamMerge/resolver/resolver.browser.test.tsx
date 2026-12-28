// oxlint-disable t3code/no-mock-soup-in-tests -- only the socket driver is replaced; merge state crosses the real RPC boundary.
import {
  MergeFailure,
  UPSTREAM_MERGE_WS_METHODS,
  type ChangeDecision,
  type DecideInput,
  type DecideManyInput,
  type Decision,
  type Item,
  type ItemContent,
  type ItemInput,
  type Run,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import type * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { useState, type ReactNode } from "react";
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
import { useMerge } from "../mergeState";
import { ALL_ITEMS, changeResult, openPath, visibleItems, type ViewMode } from "./resolver.logic";
import {
  contentFor,
  decideItems,
  decideSnapshot,
  makeDecideRun,
  WHOLE_CHOICE_CASES,
} from "./resolverFixtures";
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

function fakeProject() {
  return {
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
}

/** Like the page, renders only once the run has arrived, and then follows it. */
function Live({ children }: { readonly children: (run: Run) => ReactNode }) {
  const { source } = useMerge();
  if (source.state !== "ready" || source.snapshot.run === null) return null;
  return children(source.snapshot.run);
}

async function setup(
  items: ReadonlyArray<Item>,
  runId: string,
  view: ViewMode = "side-by-side",
  overrides: Partial<Run> = {},
) {
  const project = fakeProject();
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
        <Live>
          {(live) => (
            <Resolver
              run={live}
              path={path}
              view={mode}
              filter={ALL_ITEMS}
              onSelectPath={onSelectPath}
            />
          )}
        </Live>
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

/** The item as the server holds it once the decision is saved. */
function saved(item: Item, decision: Decision): Item {
  const revision = item.revision + 1;
  const decisionOf = (choice: NonNullable<Item["decision"]>["choice"]) => ({
    by: "you" as const,
    choice,
    result: "sha-saved",
    at: "2026-12-27T08:00:00.000Z",
  });
  if ("choice" in decision) return { ...item, revision, decision: decisionOf(decision.choice) };
  if (!("changes" in decision)) return { ...item, revision };
  const sent = new Map(decision.changes.map((change) => [change.id, change.choice]));
  const changes = item.changes.map((change) => {
    const choice = sent.get(change.id);
    return choice === undefined ? change : { ...change, choice };
  });
  const complete = changes.every((change) => change.choice !== undefined);
  return { ...item, revision, changes, ...(complete ? { decision: decisionOf("custom") } : {}) };
}

function HeldSelection({ view }: { readonly view: ViewMode }) {
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  return (
    <Live>
      {(run) => {
        const items = visibleItems(run);
        const path = openPath({ items, filter: ALL_ITEMS, drafts: {}, view, selectedPath });
        return path === null ? null : (
          <Resolver
            run={run}
            path={path}
            view={view}
            filter={ALL_ITEMS}
            onSelectPath={setSelectedPath}
          />
        );
      }}
    </Live>
  );
}

async function setupRefetch(items: ReadonlyArray<Item>, runId: string, view: ViewMode) {
  const project = fakeProject();
  let run = makeDecideRun({ runId, projectId: project.id, items: [...items] });
  const queues = new Set<Queue.Queue<ReturnType<typeof decideSnapshot>>>();
  const refetch = Deferred.makeUnsafe<ReturnType<typeof contentFor>, MergeFailure>();
  const decisions: DecideInput[] = [];
  let reloads = 0;
  let healthy = false;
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
    answerRpc(UPSTREAM_MERGE_WS_METHODS.itemContent, ({ path }: ItemInput) => {
      if (decisions.length === 0) return Effect.succeed(contentFor(path));
      reloads += 1;
      return healthy ? Effect.succeed(contentFor(path)) : Deferred.await(refetch);
    }),
  );
  stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.decide, (input: DecideInput) =>
      Effect.sync(() => {
        decisions.push(input);
        run = {
          ...run,
          revision: run.revision + 1,
          items: run.items.map((item) =>
            item.path === input.path ? saved(item, input.decision) : item,
          ),
        };
        for (const queue of queues) Queue.offerUnsafe(queue, decideSnapshot(run));
        return { runId, revision: run.revision };
      }),
    ),
  );
  stack.use(
    await render(
      <AppAtomRegistryProvider>
        <HeldSelection view={view} />
      </AppAtomRegistryProvider>,
    ),
  );
  return {
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
    reloads: () => reloads,
    finishRefetch: (content: ReturnType<typeof contentFor>) =>
      Deferred.doneUnsafe(refetch, Effect.succeed(content)),
    failRefetch: () =>
      Deferred.doneUnsafe(
        refetch,
        Effect.fail(new MergeFailure({ code: "operation_failed", message: "Could not read it." })),
      ),
    recover: () => {
      healthy = true;
    },
  };
}

it("keeps the same focused textarea while saved content refetches", async () => {
  await using app = await setupRefetch([byHand], "run-refetch-text", "side-by-side");
  await button("Place my change by hand").click();
  const editor = page.getByRole("textbox", { name: "Your change: Place the retry guard" });
  const original = editor.element();
  await button("Use these lines").click();
  await vi.waitFor(() => expect(app.reloads()).toBe(1));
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
  await expect.element(original).toHaveValue("const typed = true;");
  await expect.element(original).toHaveFocus();
});

it("keeps the same focused line checkbox while picked content refetches", async () => {
  await using app = await setupRefetch([twoSided], "run-refetch-tick", "side-by-side");
  const line = page.getByRole("checkbox", {
    name: "Choose Upstream line 1 of Change the retry default",
    exact: true,
  });
  await line.click();
  await vi.waitFor(() => expect(app.reloads()).toBe(1));
  await expect.element(line).toHaveFocus();
  // Only now: the first highlighted rows replace the plain ones.
  const original = line.element();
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
  await expect.element(original).toBeChecked();
  await expect.element(original).toHaveFocus();
});

it("keeps the content and offers a retry when a refetch fails", async () => {
  await using app = await setupRefetch([twoSided], "run-refetch-failed", "side-by-side");
  const line = page.getByRole("checkbox", {
    name: "Choose Upstream line 1 of Change the retry default",
    exact: true,
  });
  await line.click();
  await vi.waitFor(() => expect(app.reloads()).toBe(1));
  app.failRefetch();
  await expect.element(page.getByText("Could not load this item.")).toBeVisible();
  await expect.element(line).toBeChecked();
  app.recover();
  await button("Try again").click();
  await expect.element(page.getByText("Could not load this item.")).not.toBeInTheDocument();
  await expect.element(line).toBeVisible();
});

it("keeps the automatically opened item when a key decides the last one", async () => {
  const done: Item = {
    ...twoSided,
    path: "src/done.ts",
    title: "Already decided",
    decision: {
      by: "you",
      choice: "upstream",
      result: "sha-done",
      at: "2026-12-27T08:00:00.000Z",
    },
  };
  await using app = await setupRefetch([done, twoSided], "run-last-key", "one-at-a-time");
  await expect.element(page.getByRole("heading", { name: twoSided.title })).toBeVisible();
  await userEvent.keyboard("u");
  await vi.waitFor(() => expect(app.reloads()).toBe(1));
  const content = contentFor(twoSided.path);
  app.finishRefetch({
    ...content,
    changes: content.changes.map((change, index) =>
      index === 0 ? { ...change, label: "Reviewed retry default" } : change,
    ),
  });
  await expect.element(page.getByRole("heading", { name: /Reviewed retry default/ })).toBeVisible();
  await expect.element(page.getByRole("heading", { name: twoSided.title })).toBeVisible();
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
    name: "Choose this whole side Your fork Change the retry default",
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

it.each(["side-by-side", "in-place"] as const)("decides by line or change in %s", async (view) => {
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
  } else {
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
  }
});

const WHOLE_FILE_CASES = [
  { path: "src/generated/manual.ts", choice: "Merge it by hand", sent: "custom" },
  { path: "src/no-excerpt.ts", choice: "Place my change by hand", sent: "custom" },
  { path: "assets/logo.png", choice: "Take upstream", sent: "upstream" },
] as const;

it.each(WHOLE_FILE_CASES)("decides the whole file of $path", async ({ path, choice, sent }) => {
  await using app = await setup(
    [fixtureItem(path)],
    `run-file-${path.replaceAll(/[^a-z0-9]/gi, "-")}`,
  );
  await expect.element(page.getByText(path, { exact: true })).toBeVisible();
  await button(choice).click();
  if (sent === "custom") {
    await page.getByRole("textbox").first().fill("const merged = true;");
    await button("Use these lines").click();
    await vi.waitFor(() => expect(app.decisions).toHaveLength(1));
    // Leaving the editor saves the draft first; completing it waits for that save's revision.
    expect(app.decisions[0]?.decision).toMatchObject({ text: "const merged = true;" });
    return;
  }
  await expect.element(page.getByRole("heading", { name: /Will be saved/ }).first()).toBeVisible();
  await vi.waitFor(() => expect(app.decisions).toHaveLength(1));
  expect(app.decisions[0]?.decision).toEqual({ choice: sent });
});

type ChangeContent = ItemContent["changes"][number];
type AppliedChange = ChangeContent & Pick<Item["changes"][number], "choice" | "locked">;

function changeContent(
  id: string,
  label: string,
  sides: Pick<ChangeContent, "upstream" | "ours">,
): ChangeContent {
  return { id, label, line: 3, before: [], base: [`base of ${id}`], after: [], ...sides };
}

const TWO_CHANGES = [
  changeContent("change-1", "First change", { upstream: ["up one"], ours: ["fork one"] }),
  changeContent("change-2", "Second change", {
    upstream: ["up two", "up three"],
    ours: ["fork two"],
  }),
];
const DELETING = [
  changeContent("change-1", "Deleting change", { upstream: [], ours: ["fork line"] }),
];

/** What the contract applies to each change for a whole choice. */
const PER_CHANGE = {
  upstream: "upstream",
  ours: "ours",
  both: "both",
  rebuild: "upstream",
  custom: "custom",
} as const;

/** Re-applying keeps the fork's lines only where the fork changed them. */
function reappliedChoice({ ours, base }: ChangeContent) {
  return ours.join("\n") === base.join("\n") ? ("upstream" as const) : ("ours" as const);
}

function decisionsAfter(
  saved: ReadonlyMap<string, ChangeDecision>,
  changes: ReadonlyArray<ChangeContent>,
  decision: Decision,
): Map<string, ChangeDecision> {
  if ("choice" in decision) {
    const { choice } = decision;
    return new Map(
      changes.map((change) => {
        const applied = choice === "reapply" ? reappliedChoice(change) : PER_CHANGE[choice];
        return [change.id, { id: change.id, choice: applied }];
      }),
    );
  }
  if (!("changes" in decision)) return new Map();
  const next = new Map(saved);
  for (const sent of decision.changes) {
    const undecided =
      sent.choice === "custom" && sent.text === undefined && sent.upstreamLines === undefined;
    if (undecided) next.delete(sent.id);
    else next.set(sent.id, sent.text?.trim() === "" ? { ...sent, text: "" } : sent);
  }
  return next;
}

type AppliedItem = {
  readonly item: Partial<Item> & Pick<Item, "kind">;
  readonly changes: ReadonlyArray<AppliedChange>;
  /** Content the server does not serve line by line. */
  readonly limits?: Partial<Pick<ItemContent, "binary" | "tooLarge">>;
  /** An earlier whole-file text the server kept on the item. */
  readonly kept?: string;
  readonly step?: Run["step"];
};

// Each applying server needs a run of its own: the resolver keeps drafts per run.
let appliedRuns = 0;

/** A server that applies what was sent, pushes the new revision and serves the saved picks. */
async function setupApplying(
  { item: kind, changes, limits, kept, step = "decide" }: AppliedItem,
  view: ViewMode,
) {
  const project = fakeProject();
  const path = `src/applied/${kind.kind}-${changes.length}.ts`;
  const title = "Applied item";
  let item: Item = {
    ...twoSided,
    ...kind,
    path,
    title,
    changes: changes.map(({ id, label, line, choice, locked }) => ({
      id,
      label,
      line,
      ...(choice === undefined ? {} : { choice }),
      ...(locked === undefined ? {} : { locked }),
    })),
    ...(kept === undefined ? {} : { draft: "sha-kept" }),
  };
  let text = kept ?? null;
  let refusal: MergeFailure | null = null;
  let saved = new Map<string, ChangeDecision>();
  appliedRuns += 1;
  const runId = `run-applied-${appliedRuns}`;
  let run = makeDecideRun({ runId, projectId: project.id, items: [item], step });
  const queues = new Set<Queue.Queue<ReturnType<typeof decideSnapshot>>>();
  const decisions: Decision[] = [];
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
  const content = (): ItemContent => ({
    path,
    result: text,
    binary: false,
    tooLarge: false,
    ...limits,
    changes: changes.map((change) => {
      const picks = saved.get(change.id);
      if (picks?.choice !== "custom") return change;
      const { id: _id, choice: _choice, ...lines } = picks;
      return { ...change, ...lines };
    }),
  });
  stack.use(answerRpc(UPSTREAM_MERGE_WS_METHODS.itemContent, () => Effect.sync(() => content())));
  const apply = (decision: Decision) => {
    saved = decisionsAfter(saved, changes, decision);
    const { decision: _old, assigned: _assigned, draft: _draft, ...rest } = item;
    // The server saves a confirmed blank text empty.
    const emptied = "text" in decision && decision.complete && decision.text.trim() === "";
    text = emptied ? "" : "text" in decision ? decision.text : null;
    const chosen =
      "choice" in decision
        ? decision.choice
        : ("text" in decision ? decision.complete : saved.size === changes.length)
          ? ("custom" as const)
          : null;
    item = {
      ...rest,
      revision: item.revision + 1,
      title: `${title} (saved ${item.revision + 1})`,
      changes: item.changes.map(({ id, label, line }) => {
        // The server records no change's choice for a whole choice: the page works it out.
        const choice = "choice" in decision ? undefined : saved.get(id)?.choice;
        return { id, label, line, ...(choice === undefined ? {} : { choice }) };
      }),
      ...("leaveForAi" in decision ? { assigned: "ai" as const } : {}),
      ...("text" in decision && !decision.complete ? { draft: "sha-kept" } : {}),
      ...(chosen === null
        ? {}
        : {
            decision: {
              by: "you" as const,
              choice: chosen,
              result: "sha-applied",
              at: "2026-12-27T08:00:00.000Z",
            },
          }),
    };
    run = { ...run, revision: run.revision + 1, items: [item] };
    for (const queue of queues) Queue.offerUnsafe(queue, decideSnapshot(run));
  };
  stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.decide, (input: DecideInput) =>
      Effect.suspend(() => {
        decisions.push(input.decision);
        if (refusal !== null) return Effect.fail(refusal);
        apply(input.decision);
        return Effect.succeed({ runId, revision: run.revision });
      }),
    ),
  );
  stack.use(
    await render(
      <AppAtomRegistryProvider>
        <HeldSelection view={view} />
      </AppAtomRegistryProvider>,
    ),
  );
  return {
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
    decisions,
    refuseFrom: (failure: MergeFailure) => {
      refusal = failure;
    },
    title: () => item.title,
    /** The lines the contract saves for each change, from what was sent; null while undecided. */
    expected: () =>
      changes.map((change) => {
        const decision = saved.get(change.id);
        return decision === undefined ? null : changeResult(change, decision);
      }),
    shown: () => changes.map((change) => shownLines(change.label)),
  };
}

/** The lines the screen says will be saved for one change, in whichever form it shows them. */
function shownLines(label: string): string[] | null {
  const hand = page.getByRole("textbox", { name: `Your change: ${label}`, exact: true }).query();
  const section = page.getByRole("region", { name: label, exact: true }).query();
  const editor = hand ?? section?.querySelector("textarea");
  if (editor instanceof HTMLTextAreaElement) {
    return editor.value === "" ? [] : editor.value.split("\n");
  }
  const saved = section?.querySelector("[role='group'][aria-label='Lines that will be saved']");
  if (saved) return Array.from(saved.querySelectorAll("code"), (line) => line.textContent);
  return section?.textContent?.includes("Will be saved") ? [] : null;
}

type Applying = Awaited<ReturnType<typeof setupApplying>>;
type Step = (app: Applying, view: ViewMode) => Promise<void>;

async function sent(app: Applying, count: number) {
  await vi.waitFor(() => expect(app.decisions).toHaveLength(count));
}

/** Waits until the pushed revision is on screen, then compares every change. */
async function showsWhatWasSaved(app: Applying) {
  await expect.element(page.getByRole("heading", { name: app.title() })).toBeVisible();
  await expect.poll(() => app.shown()).toEqual(app.expected());
}

const choose =
  (label: string): Step =>
  async (app) => {
    const count = app.decisions.length;
    await button(label).click();
    await sent(app, count + 1);
    await showsWhatWasSaved(app);
  };

/** Hand placing is saved per change, once its lines are used. */
const byHandChoice =
  (label: string): Step =>
  async (app) => {
    await button(label).click();
    for (const _change of app.expected()) {
      const count = app.decisions.length;
      await button("Use these lines").click();
      await sent(app, count + 1);
    }
    await showsWhatWasSaved(app);
  };

const editFirstChange: Step = async (app) => {
  const count = app.decisions.length;
  const editor = page
    .getByRole("region", { name: "First change", exact: true })
    .getByRole("textbox", { name: "Lines that will be saved" });
  await editor.fill("edited one");
  await userEvent.tab();
  await sent(app, count + 1);
  await showsWhatWasSaved(app);
};

/** Ticks a line of each side, or both sides of a change, where the view offers it. */
const tickBothSides: Step = async (app, view) => {
  if (view === "one-at-a-time") return;
  const section = page.getByRole("region", { name: "Second change", exact: true });
  const names =
    view === "side-by-side"
      ? ["Choose Upstream line 1 of Second change", "Choose Your fork line 1 of Second change"]
      : ["Choose this change: Upstream", "Choose this change: Your fork"];
  for (const name of names) {
    const count = app.decisions.length;
    await section.getByRole("checkbox", { name, exact: true }).click();
    await sent(app, count + 1);
  }
  await showsWhatWasSaved(app);
};

/** The rebuild happens later, so no view has lines to show for it. */
const chooseRebuild: Step = async (app) => {
  const count = app.decisions.length;
  await button("Rebuild it").click();
  await sent(app, count + 1);
  await expect.element(page.getByRole("heading", { name: app.title() })).toBeVisible();
  await expect.poll(() => app.shown()).toEqual([null, []]);
  const result = page.getByRole("region", { name: "Second change", exact: true });
  await expect
    .element(
      result.getByText("Rebuild this generated file from the settled sources.", { exact: true }),
    )
    .toBeVisible();
  await expect.element(button("Use these lines")).not.toBeInTheDocument();
};

/** A choice for a file with no lines to show: the pressed button and what was sent must agree. */
const chooseWholeFile =
  (label: string, decision: Decision): Step =>
  async (app) => {
    const count = app.decisions.length;
    await button(label).click();
    await sent(app, count + 1);
    expect(app.decisions.at(-1)).toEqual(decision);
    await expect.element(page.getByRole("heading", { name: app.title() })).toBeVisible();
    await expect.element(button(label)).toHaveAttribute("aria-pressed", "true");
  };

const offersNoReapply: Step = async (_app, view) => {
  await expect.element(button("Keep my file")).toBeVisible();
  await expect.element(button("Re-apply my edit")).not.toBeInTheDocument();
  if (view !== "one-at-a-time") return;
  const bulk = page.getByRole("region", { name: "Settle similar undecided items" });
  await expect.element(bulk.getByText(/: 1 undecided items can change\./)).toBeVisible();
  await expect.element(bulk.getByRole("button", { name: "Keep my file" })).not.toBeInTheDocument();
};

type Row = AppliedItem & {
  readonly name: string;
  readonly steps: ReadonlyArray<Step>;
};

const APPLIED_ROWS: ReadonlyArray<Row> = [
  {
    name: "both sides changed",
    item: { kind: "both-changed" },
    changes: TWO_CHANGES,
    steps: [
      tickBothSides,
      choose("Take upstream"),
      choose("Keep ours"),
      choose("Keep both"),
      choose("Leave for AI"),
    ],
  },
  {
    name: "a side without lines",
    item: { kind: "both-changed" },
    changes: DELETING,
    steps: [choose("Take upstream"), choose("Keep ours"), choose("Keep both")],
  },
  {
    name: "a file upstream deleted",
    item: { kind: "upstream-deleted" },
    changes: DELETING,
    steps: [
      choose("Keep my file"),
      choose("Delete it too, drop my changes"),
      choose("Let AI move my changes to the new code"),
    ],
  },
  {
    name: "a fork test",
    item: { kind: "fork-test" },
    changes: TWO_CHANGES,
    steps: [
      choose("Re-apply my edit"),
      choose("Use upstream's file, drop my edit"),
      choose("Leave for AI"),
    ],
  },
  {
    name: "a fork test too large to re-apply",
    item: { kind: "fork-test" },
    changes: [],
    limits: { tooLarge: true },
    steps: [
      offersNoReapply,
      chooseWholeFile("Keep my file", { choice: "ours" }),
      chooseWholeFile("Use upstream's file, drop my edit", { choice: "upstream" }),
      chooseWholeFile("Leave for AI", { leaveForAi: true }),
    ],
  },
  {
    name: "a change that needs a new place",
    item: { kind: "needs-place" },
    changes: TWO_CHANGES,
    steps: [
      byHandChoice("Place my change by hand"),
      choose("Drop my change, use upstream's code"),
      editFirstChange,
      choose("Let AI place my change"),
    ],
  },
  {
    name: "a rebuildable file",
    item: { kind: "generated", canRebuild: true },
    changes: TWO_CHANGES,
    steps: [chooseRebuild, choose("Keep my file as it is"), choose("Leave for AI")],
  },
  {
    name: "a file with no rebuild step",
    item: { kind: "generated", canRebuild: false },
    changes: TWO_CHANGES,
    steps: [byHandChoice("Merge it by hand"), choose("Let AI merge it")],
  },
];

const APPLIED = views.flatMap((view) => APPLIED_ROWS.map((row) => ({ ...row, view })));

it.each(APPLIED)("shows what each choice saves for $name in $view", async (row) => {
  await using app = await setupApplying(row, row.view);
  for (const step of row.steps) await step(app, row.view);
});

it("warns over deleted lines while partly ticked or typed fork lines stay", async () => {
  const changes = [
    changeContent("change-1", "Deleting change", { upstream: [], ours: ["one", "two"] }),
  ];
  await using app = await setupApplying(
    { item: { kind: "both-changed" }, changes },
    "side-by-side",
  );
  const warning = page.getByText(
    "Git still records the whole release as merged and will not offer this skipped upstream change again.",
    { exact: true },
  );
  await page
    .getByRole("checkbox", { name: "Choose Your fork line 1 of Deleting change", exact: true })
    .click();
  await sent(app, 1);
  await showsWhatWasSaved(app);
  await expect.element(warning).toBeVisible();

  await page.getByRole("textbox", { name: "Lines that will be saved" }).fill("typed");
  await userEvent.tab();
  await sent(app, 2);
  await showsWhatWasSaved(app);
  await expect.element(warning).toBeVisible();
});

const KEPT = "kept one\nkept two";
const KEPT_ITEM: AppliedItem = { item: { kind: "both-changed" }, changes: TWO_CHANGES, kept: KEPT };
const keptText = () => page.getByRole("textbox", { name: "Started, not finished", exact: true });

const KEPT_CASES = views.flatMap((view) =>
  (["decide", "ai"] as const).map((step) => ({ view, step })),
);

it.each(KEPT_CASES)("uses the kept whole-file text in $view in the $step step", async (row) => {
  await using app = await setupApplying({ ...KEPT_ITEM, step: row.step }, row.view);
  await expect.element(keptText()).toHaveValue(KEPT);
  expect(app.decisions).toEqual([]);

  await button("Use these lines").click();

  await sent(app, 1);
  expect(app.decisions).toEqual([{ text: KEPT, complete: true }]);
  await expect
    .element(page.getByRole("textbox", { name: "Lines that will be saved" }))
    .toHaveValue(KEPT);
  await expect.element(keptText()).not.toBeInTheDocument();
  await expect.element(page.getByText("Nothing chosen yet")).not.toBeInTheDocument();
});

const CHANGE_PICKS = {
  "side-by-side": () =>
    page.getByRole("checkbox", { name: "Choose Upstream line 1 of Second change", exact: true }),
  "in-place": () =>
    page
      .getByRole("region", { name: "Second change", exact: true })
      .getByRole("checkbox", { name: "Choose this change: Upstream", exact: true }),
  "one-at-a-time": () => button("Take upstream"),
};

it.each(views)("replaces the kept text only on a choice in %s", async (view) => {
  await using app = await setupApplying(KEPT_ITEM, view);
  await expect.element(keptText()).toHaveValue(KEPT);
  expect(app.decisions).toEqual([]);

  // The click leaves the editor, so the save lands during it: the control must not move away.
  await keptText().fill("typed over");
  await CHANGE_PICKS[view]().click();

  await sent(app, 2);
  expect(app.decisions[0]).toEqual({ text: "typed over", complete: false });
  expect(app.decisions[1]).not.toHaveProperty("text");
  await expect.element(keptText()).not.toBeInTheDocument();
  await showsWhatWasSaved(app);
  await expect.element(page.getByText("This was not saved. Try again.")).not.toBeInTheDocument();
  expect(app.decisions).toHaveLength(2);
});

const CHOOSING = "Choosing here replaces the text you started below.";

it.each(views)("says before a choice that it replaces the kept text in %s", async (view) => {
  await page.viewport(420, 900);
  await using _app = await setupApplying(KEPT_ITEM, view);

  await expect.element(page.getByText("Choosing a change replaces this text.")).toBeVisible();
  const sentence = page.getByText(CHOOSING, { exact: true });
  await expect.element(sentence).toBeVisible();
  const first = button("Take upstream").element();
  expect(sentence.element().compareDocumentPosition(first)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(sentence.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
    first.getBoundingClientRect().top,
  );
});

it.each(views)("says nothing about replacing where no text was started in %s", async (view) => {
  await using _app = await setupApplying(
    { item: { kind: "both-changed" }, changes: TWO_CHANGES },
    view,
  );

  await expect.element(button("Take upstream")).toBeVisible();
  await expect.element(page.getByText(CHOOSING)).not.toBeInTheDocument();
});

it("says nothing about replacing a locked item's text", async () => {
  const item = { kind: "both-changed", locked: true } as const;
  await using _app = await setupApplying({ ...KEPT_ITEM, item }, "side-by-side");

  await expect.element(page.getByRole("group", { name: "Started, not finished" })).toBeVisible();
  await expect
    .element(page.getByText("Choosing a change replaces this text."))
    .not.toBeInTheDocument();
  await expect.element(page.getByText(CHOOSING)).not.toBeInTheDocument();
});

it("keeps typed text over the kept one when its save is refused", async () => {
  await using app = await setupApplying(KEPT_ITEM, "side-by-side");
  await expect.element(keptText()).toHaveValue(KEPT);
  app.refuseFrom(new MergeFailure({ code: "operation_failed", message: "The disk is full." }));

  await keptText().fill("typed over");
  await userEvent.tab();

  await expect.element(page.getByText("The disk is full.", { exact: true })).toBeVisible();
  await expect.element(keptText()).toHaveValue("typed over");
});

it("shows the kept text read only beside a locked change", async () => {
  const [first, second] = TWO_CHANGES;
  const changes = [{ ...first!, choice: "upstream" as const, locked: true as const }, second!];
  await using app = await setupApplying({ ...KEPT_ITEM, changes }, "side-by-side");

  const block = page.getByRole("group", { name: "Started, not finished" });
  await expect.element(block).toBeVisible();
  const lines = block.element().querySelectorAll("code");
  expect(Array.from(lines, (line) => line.textContent)).toEqual(["kept one", "kept two"]);
  await expect.element(button("Copy")).toBeVisible();
  await expect.element(button("Use these lines")).not.toBeInTheDocument();
  await expect.element(keptText()).not.toBeInTheDocument();
  expect(app.decisions).toEqual([]);
});

function wholeChoiceLabel(item: Partial<Item> & Pick<Item, "kind">, choice: string): string {
  if (item.kind === "upstream-deleted" || item.upstreamDeleted === true) {
    return choice === "ours" ? "Keep my file" : "Delete it too, drop my changes";
  }
  if (item.kind === "fork-test") {
    return choice === "reapply" ? "Re-apply my edit" : "Use upstream's file, drop my edit";
  }
  if (item.kind === "needs-place") return "Drop my change, use upstream's code";
  if (item.kind === "generated") return "Keep my file as it is";
  return { upstream: "Take upstream", ours: "Keep ours", both: "Keep both" }[choice] ?? choice;
}

const SAVED_BY_SERVER = views.flatMap((view) =>
  WHOLE_CHOICE_CASES.filter((row) => row.saves.length > 0).map((row) => ({ ...row, view })),
);

it.each(SAVED_BY_SERVER)("shows what the server saves for $name in $view", async (row) => {
  await using app = await setupApplying(row, row.view);
  for (const { choice, lines } of row.saves) {
    const count = app.decisions.length;
    await button(wholeChoiceLabel(row.item, choice)).click();
    await sent(app, count + 1);
    expect(app.decisions.at(-1)).toEqual({ choice });
    await expect.element(page.getByRole("heading", { name: app.title() })).toBeVisible();
    await expect.poll(() => app.shown()).toEqual(lines);
  }
});

it.each([
  { view: "side-by-side", name: "Choose this whole side Upstream Remove the legacy server" },
  { view: "in-place", name: "Choose this change: Upstream" },
] as const)("sets a change to a side without lines in $view", async ({ view, name }) => {
  const emptyUpstream: Item = {
    ...twoSided,
    path: "src/removed.ts",
    changes: fixtureItem("src/removed.ts").changes,
  };
  await using app = await setup([emptyUpstream], `run-empty-side-${view}`, view);
  const side = page.getByRole("checkbox", { name, exact: true });
  await side.click();
  await expect.element(side).toBeChecked();
  await vi.waitFor(() => expect(app.decisions).toHaveLength(1));
  expect(app.decisions[0]?.decision).toEqual({
    changes: [{ id: "change-1", choice: "upstream" }],
  });
});

it("warns that keeping your fork's lines skips upstream's deletion", async () => {
  const kept: Item = {
    ...twoSided,
    path: "src/removed.ts",
    changes: fixtureItem("src/removed.ts").changes.map((change) => ({ ...change, choice: "ours" })),
  };
  await using _app = await setup([kept], "run-kept-over-deletion");

  await expect
    .element(
      page.getByText(
        "Git still records the whole release as merged and will not offer this skipped upstream change again.",
        { exact: true },
      ),
    )
    .toBeVisible();
});

it.each(views)("keeps keyboard focus after a choice in %s", async (view) => {
  await using app = await setupRefetch([twoSided], `run-keyboard-${view}`, view);
  const choice = button("Take upstream");
  await expect.element(choice).toBeVisible();
  await userEvent.tab();
  await expect.element(choice).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(choice).toHaveAttribute("aria-pressed", "true");
  await vi.waitFor(() => expect(app.reloads()).toBe(1));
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
  const code = page.getByRole("group", { name: "Change the retry default", exact: true });
  await expect.element(code).toBeVisible();
  (code.element() as HTMLElement).focus();
  await userEvent.keyboard("{ArrowRight}");
  expect(app.onSelectPath).not.toHaveBeenCalled();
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

it("ignores modified and held keys", async () => {
  await using app = await setup([byHand], "run-key-modifiers", "one-at-a-time");
  await expect.element(button("Place my change by hand")).toBeVisible();
  await userEvent.keyboard("{Control>}u{/Control}");
  await userEvent.keyboard("{Meta>}u{/Meta}");
  await userEvent.keyboard("{Alt>}u{/Alt}");
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "u", repeat: true }));
  await userEvent.keyboard("a");
  await vi.waitFor(() => expect(app.decisions).toHaveLength(1));
  expect(app.decisions[0]?.decision).toEqual({ leaveForAi: true });
});

it("offers only applicable keys and ignores keys while typing", async () => {
  await using app = await setup([byHand], "run-key-guards", "one-at-a-time");
  await userEvent.keyboard("b");
  expect(app.onSelectPath).not.toHaveBeenCalled();
  await expect
    .element(page.getByText(/^Keys: O place my change by hand, U drop my change/))
    .toBeVisible();
  await button("Place my change by hand").click();
  expect(app.onSelectPath).toHaveBeenLastCalledWith(byHand.path);
  app.onSelectPath.mockClear();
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
  expect(app.onSelectPath).toHaveBeenLastCalledWith(twoSided.path);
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
    .element(page.getByRole("checkbox", { name: /Choose this whole side/ }).first())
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
  const project = fakeProject();
  const run = makeDecideRun({
    runId: "run-content-retry",
    projectId: project.id,
    items: [twoSided],
  });
  await using stack = new AsyncDisposableStack();
  stack.use(installFakeEnvironment([], { extraProjects: [project] }));
  stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.subscribe, () =>
      Stream.concat(Stream.succeed(decideSnapshot(run)), Stream.never),
    ),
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
        <Live>
          {(live) => (
            <Resolver
              run={live}
              path={twoSided.path}
              view="side-by-side"
              filter={ALL_ITEMS}
              onSelectPath={() => {}}
            />
          )}
        </Live>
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

const CONFIRMED_BLANK = [
  { name: "a change", row: { item: { kind: "both-changed" }, changes: DELETING } },
  { name: "a whole file", row: { item: { kind: "generated", canRebuild: false }, changes: [] } },
] as const;

it.each(CONFIRMED_BLANK)("takes confirmed spaces of $name as saved", async ({ row }) => {
  await using app = await setupApplying(row, "side-by-side");
  const whole = row.changes.length === 0;
  await button(whole ? "Merge it by hand" : "Take upstream").click();
  await page.getByRole("textbox").first().fill("   ");
  await userEvent.tab();
  await sent(app, whole ? 1 : 2);
  await button("Use these lines").click();
  await sent(app, whole ? 2 : 3);

  await expect.element(button("Use these lines")).not.toBeInTheDocument();
  await expect.element(page.getByText("This was not saved. Try again.")).not.toBeInTheDocument();
  await expect.element(page.getByRole("heading", { name: /Will be saved/ })).toBeVisible();
});
