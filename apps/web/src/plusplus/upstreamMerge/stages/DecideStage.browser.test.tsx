// oxlint-disable t3code/no-mock-soup-in-tests -- only the socket driver is replaced; all merge state crosses the real RPC boundary.
import { AuthOrchestrationReadScope } from "@t3tools/contracts";
import {
  MergeFailure,
  UPSTREAM_MERGE_WS_METHODS,
  type DecideInput,
  type Item,
  type ItemContent,
  type Run,
  type Snapshot,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import type * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { newProjectId } from "~/lib/utils";
import { appAtomRegistry, AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import {
  answerRpc,
  installFakeEnvironment,
  type FakeDriver,
} from "../../../../test/fakeEnvironment";
import { fakeTimers, render } from "../../../../test/render";
import { closeReview, openReview } from "../mergeState";
import {
  contentFor,
  decideItems,
  decideSnapshot,
  makeDecideRun,
} from "../resolver/resolverFixtures";
import { UpstreamMergePage } from "../UpstreamMergePage";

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

const EDITOR = "Your change: Place the retry guard";
const LOCKED = "Your choice is locked. It can change only if AI asks to reopen it.";

function fixtureItem(path: string): Item {
  const item = decideItems.find((candidate) => candidate.path === path);
  if (item === undefined) throw new Error(`No fixture item ${path}`);
  return item;
}

const twoSided = fixtureItem("src/feature.ts");
const byHand = fixtureItem("src/rewritten.ts");

const button = (name: string) => page.getByRole("button", { name, exact: true });
const editor = () => page.getByRole("textbox", { name: EDITOR });

let runs = 0;

/** Fixture content, with a change for each one the test gave the item. */
function contentOf(items: ReadonlyArray<Item>, path: string): ItemContent {
  const content = contentFor(path);
  const [template] = content.changes;
  const item = items.find((candidate) => candidate.path === path);
  if (template === undefined || item === undefined) return content;
  const changes = item.changes.map(
    ({ id, label, line }) =>
      content.changes.find((change) => change.id === id) ?? { ...template, id, label, line },
  );
  return { ...content, changes };
}

/** The server's side: it holds the run, answers commands and pushes what it saved. */
function mergeServer(first: Run) {
  let current = first;
  const queues = new Set<Queue.Queue<Snapshot>>();
  const writes: DecideInput[] = [];
  const contents = new Map<string, ItemContent>();
  const change = (path: string, edit: (item: Item) => Item = (item) => item) => {
    current = {
      ...current,
      revision: current.revision + 1,
      items: current.items.map((item) =>
        item.path === path ? { ...edit(item), revision: item.revision + 1 } : item,
      ),
    };
    for (const queue of queues) Queue.offerUnsafe(queue, decideSnapshot(current));
    return { runId: current.runId, revision: current.revision };
  };
  const subscribe = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const queue = yield* Queue.unbounded<Snapshot>();
        yield* Queue.offer(queue, decideSnapshot(current));
        queues.add(queue);
        yield* Effect.addFinalizer(() => Effect.sync(() => queues.delete(queue)));
        return Stream.fromQueue(queue);
      }),
    );
  const server = {
    runId: first.runId,
    writes,
    contents,
    content: (path: string) => contents.get(path) ?? contentOf(first.items, path),
    change,
    subscribe,
    decide: (input: DecideInput): Effect.Effect<unknown, MergeFailure> =>
      Effect.sync(() => change(input.path)),
  };
  return server;
}

/** Leaves the next write unanswered until the returned function saves it. */
function holdNextWrite(server: ReturnType<typeof mergeServer>) {
  const answer = Deferred.makeUnsafe<void>();
  const saveAtOnce = server.decide;
  server.decide = (input) => {
    server.decide = saveAtOnce;
    return Deferred.await(answer).pipe(Effect.andThen(saveAtOnce(input)));
  };
  return () => void Deferred.doneUnsafe(answer, Effect.void);
}

type Session = "operate" | "read-only";

async function setup(
  items: ReadonlyArray<Item>,
  overrides: Partial<Run> = {},
  session: Session = "operate",
) {
  closeReview();
  runs += 1;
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
  const server = mergeServer(
    makeDecideRun({
      runId: `run-stage-${runs}`,
      projectId: project.id,
      items: [...items],
      ...overrides,
    }),
  );
  const stack = new AsyncDisposableStack();
  await page.viewport(1200, 900);
  localStorage.setItem("t3code:upstream-merge-preview", "1");
  stack.defer(() => localStorage.removeItem("t3code:upstream-merge-preview"));
  stack.use(installFakeEnvironment([], { extraProjects: [project] }));
  stack.use(answerRpc(UPSTREAM_MERGE_WS_METHODS.subscribe, server.subscribe));
  stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.decide, (input: DecideInput) => {
      server.writes.push(input);
      return server.decide(input);
    }),
  );
  stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.itemContent, ({ path }: { readonly path: string }) =>
      Effect.succeed(server.content(path)),
    ),
  );
  if (session === "read-only") answerWithReadOnlySession(stack);
  const continued: unknown[] = [];
  stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.continueToChecks, (input: unknown) => {
      continued.push(input);
      return Effect.succeed({ runId: server.runId, revision: 2 });
    }),
  );
  const screen = stack.use(
    await render(
      <AppAtomRegistryProvider>
        <UpstreamMergePage />
      </AppAtomRegistryProvider>,
    ),
  );
  return {
    server,
    screen,
    continued,
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

async function openEditors() {
  await button("Place my change by hand").click();
  await expect.element(editor()).toBeVisible();
}

const textWrite = (text: string) => ({ changes: [{ id: "change-1", choice: "custom", text }] });

function answerWithReadOnlySession(stack: AsyncDisposableStack) {
  const fakeFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const response = await fakeFetch(input, init);
    const url = input instanceof Request ? input.url : String(input);
    if (!url.endsWith("/api/auth/session")) return response;
    return Response.json({ ...(await response.json()), scopes: [AuthOrchestrationReadScope] });
  };
  stack.defer(() => void (globalThis.fetch = fakeFetch));
}

it("shows the decide page copy and counts an unfinished item", async () => {
  await using _app = await setup([byHand, twoSided], { files: 34_198, noted: 46, estimate: 63 });

  await expect
    .element(page.getByRole("heading", { level: 1, name: "Your decisions" }))
    .toBeVisible();
  await expect
    .element(
      page.getByText("34,198 files checked · 46 more changes are noted for information", {
        exact: true,
      }),
    )
    .toBeVisible();
  await expect
    .element(
      page.getByText(
        "The estimate of 63 counted only files git cannot merge. The rules also list fork edits to check.",
        { exact: true },
      ),
    )
    .toBeVisible();
  const switcher = page.getByRole("group", { name: "Way of deciding" });
  await expect
    .element(switcher.getByRole("button", { name: "Side by side" }))
    .toHaveAttribute("aria-pressed", "true");
  await expect.element(switcher.getByRole("button", { name: "In place" })).toBeVisible();
  await expect.element(switcher.getByRole("button", { name: "One at a time" })).toBeVisible();
  const progress = page.getByRole("progressbar", { name: "Items decided" });
  await expect.element(progress).toHaveAttribute("aria-valuenow", "0");
  await expect.element(progress).toHaveAttribute("aria-valuemax", "2");
  await expect.element(button("Hand 2 undecided items to AI")).toBeVisible();

  await openEditors();
  await expect
    .element(
      page.getByText("1 item you started by hand is not finished. It goes to AI.", { exact: true }),
    )
    .toBeVisible();
  await button("Hand 2 undecided items to AI").click();
  await expect.element(button("Keep deciding")).toBeVisible();
});

it("continues to the checks once everything is decided", async () => {
  const decided: Item = {
    ...twoSided,
    decision: { by: "you", choice: "upstream", result: "sha", at: "2026-12-27T08:00:00.000Z" },
  };
  await using app = await setup([decided]);

  await expect
    .element(page.getByText("Your choices are locked once you continue.", { exact: true }))
    .toBeVisible();
  await button("Continue to checks").click();
  await vi.waitFor(() => expect(app.continued).toEqual([{ runId: app.server.runId }]));
});

it("sends one decide per click and the second only on the new revision", async () => {
  await using app = await setup([twoSided]);
  const release = holdNextWrite(app.server);

  await button("Take upstream").click();
  await button("Keep ours").click();
  await vi.waitFor(() => expect(app.server.writes).toHaveLength(1));
  expect(app.server.writes[0]).toMatchObject({ revision: 1, decision: { choice: "upstream" } });

  release();
  await vi.waitFor(() => expect(app.server.writes).toHaveLength(2));
  expect(app.server.writes[1]).toMatchObject({ revision: 2, decision: { choice: "ours" } });
});

it("sends ticked lines, collapsing later ticks of one change into the newest", async () => {
  await using app = await setup([twoSided]);
  const release = holdNextWrite(app.server);
  const side = (name: string) =>
    page.getByRole("checkbox", {
      name: `Choose the whole ${name} side for Change the retry default`,
    });

  await side("Upstream").click();
  await vi.waitFor(() => expect(app.server.writes).toHaveLength(1));
  await side("Your fork").click();
  await expect.element(side("Your fork")).toBeChecked();
  await side("Upstream").click();
  await expect.element(side("Upstream")).not.toBeChecked();
  release();

  await vi.waitFor(() => expect(app.server.writes).toHaveLength(2));
  expect(app.server.writes[1]).toMatchObject({
    revision: 2,
    decision: {
      changes: [{ id: "change-1", choice: "custom", upstreamLines: [], oursLines: [1] }],
    },
  });
});

it("sends typed text once after 600 ms", async () => {
  await using app = await setup([byHand]);
  await openEditors();

  using _timers = fakeTimers();
  await editor().fill("const placed = 1;");
  await vi.advanceTimersByTimeAsync(599);
  expect(app.server.writes).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);

  await vi.waitFor(() => expect(app.server.writes).toHaveLength(1));
  expect(app.server.writes[0]?.decision).toEqual(textWrite("const placed = 1;"));
});

it("sends typed text at once on blur, and not again", async () => {
  await using app = await setup([byHand]);
  await openEditors();

  using _timers = fakeTimers();
  await editor().fill("const placed = 2;");
  editor().element().blur();
  // Waiting advances the fake clock, by less than the debounce in all.
  await vi.waitFor(() => expect(app.server.writes).toHaveLength(1), { timeout: 500 });
  await vi.advanceTimersByTimeAsync(600);

  expect(app.server.writes).toHaveLength(1);
});

it("replaces the typed text with what the server saved", async () => {
  await using app = await setup([byHand]);
  app.server.decide = (input) =>
    Effect.sync(() => {
      const content = contentFor(input.path);
      app.server.contents.set(input.path, {
        ...content,
        changes: content.changes.map((change) => ({ ...change, text: "const saved = true;" })),
      });
      return app.server.change(input.path, (item) => ({
        ...item,
        changes: item.changes.map((change) => ({ ...change, choice: "custom" })),
      }));
    });
  await openEditors();

  await editor().fill("const typed = true;");
  editor().element().blur();

  await expect.element(editor()).toHaveValue("const saved = true;");
});

it("keeps the text when the item was stale and sends it again on the new revision", async () => {
  await using app = await setup([byHand]);
  const saveAtOnce = app.server.decide;
  app.server.decide = (input) =>
    Effect.suspend(() => {
      app.server.change(input.path);
      return Effect.fail(new MergeFailure({ code: "stale", message: "The item moved on." }));
    });
  await openEditors();

  await editor().fill("const kept = 1;");
  editor().element().blur();
  await expect.element(page.getByText("The item moved on.", { exact: true })).toBeVisible();
  await expect.element(editor()).toHaveValue("const kept = 1;");
  expect(app.server.writes).toHaveLength(1);

  app.server.decide = saveAtOnce;
  await button("Try again").click();
  await vi.waitFor(() => expect(app.server.writes).toHaveLength(2));
  expect(app.server.writes[1]).toMatchObject({
    revision: 2,
    decision: textWrite("const kept = 1;"),
  });
});

it("keeps the text and offers a retry when the save failed", async () => {
  await using app = await setup([byHand]);
  const saveAtOnce = app.server.decide;
  app.server.decide = () =>
    Effect.fail(new MergeFailure({ code: "save_failed", message: "The disk is full." }));
  await openEditors();

  await editor().fill("const kept = 2;");
  editor().element().blur();
  await expect.element(page.getByText("The disk is full.", { exact: true })).toBeVisible();
  await expect.element(editor()).toHaveValue("const kept = 2;");
  expect(app.server.writes).toHaveLength(1);

  app.server.decide = saveAtOnce;
  await button("Try again").click();
  await vi.waitFor(() => expect(app.server.writes).toHaveLength(2));
  expect(app.server.writes[1]?.decision).toEqual(textWrite("const kept = 2;"));
  await expect.element(page.getByText("The disk is full.")).not.toBeInTheDocument();
});

it("shows the locked refusal, keeps the text and never unlocks", async () => {
  await using app = await setup([byHand, twoSided]);
  app.server.decide = (input) =>
    Effect.suspend(() => {
      app.server.change(input.path, (item) => ({ ...item, locked: true }));
      return Effect.fail(new MergeFailure({ code: "locked", message: "Locked." }));
    });
  await openEditors();

  await editor().fill("const kept = 3;");
  editor().element().blur();

  await expect.element(page.getByText(LOCKED, { exact: true })).toBeVisible();
  await expect.element(editor()).toHaveValue("const kept = 3;");
  await expect.element(editor()).toBeDisabled();
  expect(app.server.writes).toHaveLength(1);
});

it("keeps text and view through the handoff review", async () => {
  await using app = await setup([byHand, twoSided]);
  holdNextWrite(app.server);
  await openEditors();
  await editor().fill("const kept = 4;");
  await button("In place").click();

  openReview("handoff", app.server.runId);
  await expect.element(button("Keep deciding")).toBeVisible();
  closeReview();

  await expect.element(button("In place")).toHaveAttribute("aria-pressed", "true");
  await expect.element(editor()).toHaveValue("const kept = 4;");
  expect(app.server.writes).toHaveLength(1);
});

it("still sends the newest text after the page was left", async () => {
  await using app = await setup([byHand]);
  const release = holdNextWrite(app.server);
  await openEditors();
  await editor().fill("const first = 1;");
  editor().element().blur();
  await vi.waitFor(() => expect(app.server.writes).toHaveLength(1));
  await editor().fill("const second = 2;");

  await app.screen.unmount();
  release();

  await vi.waitFor(() => expect(app.server.writes).toHaveLength(2));
  expect(app.server.writes[1]).toMatchObject({
    revision: 2,
    decision: textWrite("const second = 2;"),
  });
});

const handDecision = {
  by: "you",
  choice: "custom",
  result: "sha",
  at: "2026-12-27T08:00:00.000Z",
} as const;

const unfinishedNote = () =>
  page.getByText("1 item you started by hand is not finished. It goes to AI.", { exact: true });

it("finishes a hand placing once the server has every change of it", async () => {
  const twoPlaces: Item = {
    ...byHand,
    changes: [...byHand.changes, { id: "change-2", label: "Place the log line", line: 20 }],
  };
  await using app = await setup([twoPlaces]);
  app.server.decide = ({ path, decision }) =>
    Effect.sync(() => {
      const [saved] = "changes" in decision ? decision.changes : [];
      const content = app.server.content(path);
      app.server.contents.set(path, {
        ...content,
        changes: content.changes.map((change) =>
          change.id === saved?.id ? { ...change, text: saved.text ?? "" } : change,
        ),
      });
      return app.server.change(path, (item) => {
        const changes = item.changes.map((change) =>
          change.id === saved?.id ? { ...change, choice: "custom" as const } : change,
        );
        const placed = changes.every((change) => change.choice === "custom");
        return { ...item, changes, ...(placed ? { decision: handDecision } : {}) };
      });
    });
  const second = () => page.getByRole("textbox", { name: "Your change: Place the log line" });
  await openEditors();

  await editor().fill("const first = 1;");
  editor().element().blur();
  await vi.waitFor(() => expect(app.server.writes).toHaveLength(1));
  await expect.element(second()).toBeVisible();
  await expect.element(unfinishedNote()).toBeVisible();

  await second().fill("const second = 2;");
  second().element().blur();

  await expect.element(unfinishedNote()).not.toBeInTheDocument();
  await expect.element(editor()).toHaveValue("const first = 1;");
  await expect.element(second()).toHaveValue("const second = 2;");
});

it("finishes a merge by hand once the server has the whole file", async () => {
  await using app = await setup([fixtureItem("src/generated/manual.ts")]);
  app.server.decide = ({ path, decision }) =>
    Effect.sync(() => {
      const result = "text" in decision ? decision.text : null;
      app.server.contents.set(path, { ...app.server.content(path), result });
      return app.server.change(path, (item) => ({ ...item, decision: handDecision }));
    });
  await button("Merge it by hand").click();
  await expect.element(unfinishedNote()).toBeVisible();

  await button("Use these lines").click();

  await expect.element(unfinishedNote()).not.toBeInTheDocument();
  await expect.element(page.getByRole("textbox", { name: "The merged lines" })).toBeVisible();
  expect(app.server.writes.map(({ decision }) => decision)).toEqual([
    { text: "export const generatedClient = createClient('fork');\n", complete: true },
  ]);
});

const upstreamDecision = { ...handDecision, choice: "upstream" } as const;

it.each([
  { held: "a saved choice", state: { decision: upstreamDecision } },
  { held: "a mark for AI", state: { assigned: "ai" } as const },
])("clears $held before placing by hand", async ({ state }) => {
  await using app = await setup([{ ...byHand, ...state }]);
  app.server.decide = ({ path }) =>
    Effect.sync(() =>
      app.server.change(path, ({ decision: _decision, assigned: _assigned, ...item }) => item),
    );

  await openEditors();

  await vi.waitFor(() =>
    expect(app.server.writes.map(({ decision }) => decision)).toEqual([{ clear: true }]),
  );
  await expect.element(unfinishedNote()).toBeVisible();
  await expect.element(editor()).toBeVisible();
});

it("shows the saved choice and the failure when that clear is refused", async () => {
  await using app = await setup([{ ...byHand, decision: upstreamDecision }]);
  app.server.decide = () =>
    Effect.fail(new MergeFailure({ code: "save_failed", message: "The disk is full." }));

  await button("Place my change by hand").click();

  await expect.element(page.getByText("The disk is full.", { exact: true })).toBeVisible();
  await expect
    .element(button("Drop my change, use upstream's code"))
    .toHaveAttribute("aria-pressed", "true");
  await expect.element(editor()).not.toBeInTheDocument();

  app.server.decide = ({ path }) =>
    Effect.sync(() => app.server.change(path, ({ decision: _decision, ...item }) => item));
  await button("Try again").click();
  await expect.element(editor()).toBeVisible();
  expect(app.server.writes.map(({ decision }) => decision)).toEqual([
    { clear: true },
    { clear: true },
  ]);
});

// Last: the registry is reset so the session is fetched again, and the read-only one stays cached.
it("disables every control without operate permission", async () => {
  appAtomRegistry.reset();
  await using _app = await setup([twoSided], {}, "read-only");

  await expect.element(button("Take upstream")).toBeDisabled();
  await expect.element(button("Keep ours")).toBeDisabled();
  await expect.element(button("Side by side")).toBeDisabled();
  await expect.element(button("Hand 1 undecided item to AI")).toBeDisabled();
});
