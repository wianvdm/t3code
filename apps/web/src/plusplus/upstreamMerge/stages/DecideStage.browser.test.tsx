// oxlint-disable t3code/no-mock-soup-in-tests -- only the socket driver is replaced; all merge state crosses the real RPC boundary.
import { AuthOrchestrationReadScope } from "@t3tools/contracts";
import {
  MergeFailure,
  UPSTREAM_MERGE_WS_METHODS,
  type ChangeDecision,
  type DecideInput,
  type DecideManyInput,
  type Decision,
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
import type { ReactElement } from "react";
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
import { closeReview, openReview, useMerge } from "../mergeState";
import { useResolver } from "../resolver/useResolver";
import { Resolver } from "../resolver/Resolver";
import { ALL_ITEMS } from "../resolver/resolver.logic";
import {
  contentFor,
  decideItems,
  decideSnapshot,
  makeDecideRun,
} from "../resolver/resolverFixtures";
import { UpstreamMergePage } from "../UpstreamMergePage";
import { AiStage } from "./AiStage";
import { StatusLine } from "./DecideStage";

const socket = vi.hoisted(() => ({ drop: () => {} }));

vi.mock(
  "../../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Deferred, Effect, Layer, model] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../../test/fakeEnvironment"),
      import("effect/Deferred"),
      import("effect/Effect"),
      import("effect/Layer"),
      import("../../../../../../packages/client-runtime/src/connection/model.ts"),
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
  const changes = item.changes.map(({ id, label, line, choice }) => {
    const change = content.changes.find((candidate) => candidate.id === id);
    const shown = change ?? { ...template, id, label, line };
    return choice === "custom" ? { ...shown, text: "retries: 5;" } : shown;
  });
  const result = item.draft === undefined ? content.result : "kept text";
  return { ...content, changes, result };
}

const handDecision = {
  by: "you",
  choice: "custom",
  result: "sha",
  at: "2026-12-27T08:00:00.000Z",
} as const;

/** The content once the server saved this decision. */
function savedContent(content: ItemContent, decision: Decision): ItemContent {
  if ("text" in decision) return { ...content, result: decision.text };
  if ("choice" in decision) {
    const changes = content.changes.map(
      ({ text: _text, upstreamLines: _upstream, oursLines: _ours, ...change }) => change,
    );
    return { ...content, changes };
  }
  if (!("changes" in decision)) return content;
  const sent = new Map(decision.changes.map((change) => [change.id, change]));
  const changes = content.changes.map((change) => {
    const saved = sent.get(change.id);
    if (saved === undefined) return change;
    const { text: _text, upstreamLines: _upstream, oursLines: _ours, ...shown } = change;
    const { id: _id, choice: _choice, ...typed } = saved;
    return { ...shown, ...typed };
  });
  return { ...content, changes };
}

/** A change sent without a choice of its own, text or lines is undecided. */
function savedChange(
  change: Item["changes"][number],
  sent: ChangeDecision | undefined,
): Item["changes"][number] {
  if (sent === undefined) return change;
  const { choice: _choice, ...open } = change;
  const empty = sent.choice === "custom" && sent.text === undefined;
  return empty && sent.upstreamLines === undefined ? open : { ...open, choice: sent.choice };
}

function savedChanges(item: Item, decisions: ReadonlyArray<ChangeDecision>): Item {
  const changes = item.changes.map((change) =>
    savedChange(
      change,
      decisions.find((sent) => sent.id === change.id),
    ),
  );
  const { decision: _decision, assigned: _assigned, ...rest } = item;
  const complete = changes.every((change) => change.choice !== undefined);
  return { ...rest, changes, ...(complete ? { decision: handDecision } : {}) };
}

/** The item once the server saved this decision. */
function savedItem(item: Item, decision: Decision): Item {
  const { decision: _decision, assigned: _assigned, ...rest } = item;
  if ("choice" in decision) {
    const { choice } = decision;
    const whole = choice === "upstream" || choice === "ours" || choice === "both";
    const changes = whole ? rest.changes.map((change) => ({ ...change, choice })) : rest.changes;
    return { ...rest, changes, decision: { ...handDecision, choice } };
  }
  if ("changes" in decision) return savedChanges(item, decision.changes);
  if ("leaveForAi" in decision) return { ...rest, assigned: "ai" };
  if ("clear" in decision) {
    return { ...rest, changes: rest.changes.map(({ choice: _choice, ...change }) => change) };
  }
  if (decision.complete) return { ...rest, decision: handDecision };
  return { ...rest, draft: "sha-draft" };
}

/** The server's side: it holds the run, answers commands and pushes what it saved. */
function mergeServer(first: Run) {
  let current = first;
  const queues = new Set<Queue.Queue<Snapshot>>();
  const writes: DecideInput[] = [];
  const contents = new Map<string, ItemContent>();
  const change = (path: string, edit: (item: Item) => Item = (item) => item, steps = 1) => {
    current = {
      ...current,
      revision: current.revision + steps,
      items: current.items.map((item) =>
        item.path === path ? { ...edit(item), revision: item.revision + steps } : item,
      ),
    };
    for (const queue of queues) Queue.offerUnsafe(queue, decideSnapshot(current));
    return { runId: current.runId, revision: current.revision };
  };
  const subscribe = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const queue = yield* Queue.unbounded<Snapshot>();
        if (!silent) yield* Queue.offer(queue, decideSnapshot(current));
        queues.add(queue);
        yield* Effect.addFinalizer(() => Effect.sync(() => queues.delete(queue)));
        return Stream.fromQueue(queue);
      }),
    );
  const content = (path: string) => contents.get(path) ?? contentOf(first.items, path);
  const save = ({ path, decision }: DecideInput) => {
    contents.set(path, savedContent(content(path), decision));
    return change(path, (item) => savedItem(item, decision));
  };
  let silent = false;
  const server = {
    /** A new subscription hears nothing, as before a reconnected session sends its snapshot. */
    fallSilent: () => {
      silent = true;
    },
    runId: first.runId,
    writes,
    contents,
    content,
    save,
    change,
    subscribe,
    /** Replaces the run with an older one, as a restored state folder would. */
    restore: (edit: (item: Item) => Item) => {
      current = { ...first, items: first.items.map(edit) };
      for (const queue of queues) Queue.offerUnsafe(queue, decideSnapshot(current));
    },
    /** Saves the run where a command left it. */
    moveTo: (move: Pick<Run, "status"> & Partial<Pick<Run, "stop" | "removal">>) => {
      const { stop: _stop, removal: _removal, ...rest } = current;
      current = { ...rest, ...move, revision: current.revision + 1 };
      for (const queue of queues) Queue.offerUnsafe(queue, decideSnapshot(current));
      return { runId: current.runId, revision: current.revision };
    },
    decide: (input: DecideInput): Effect.Effect<unknown, MergeFailure> =>
      Effect.sync(() => save(input)),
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

/** The open item alone, for the AI step, where the page shows the AI stage instead. */
function ItemInAiStep() {
  const merge = useMerge();
  const run = merge.source.state === "ready" ? merge.source.snapshot.run : null;
  const path = run?.items[0]?.path;
  if (run === null || path === undefined) return null;
  return (
    <Resolver
      run={run}
      path={path}
      view="side-by-side"
      filter={ALL_ITEMS}
      onSelectPath={() => {}}
    />
  );
}

/** The AI stage, whose "Done with {file}" sits above the resolver's "Done with this item". */
function AiStageAlone() {
  const { source, runView } = useMerge();
  const run = source.state === "ready" ? source.snapshot.run : null;
  if (run === null || runView === null) return null;
  return <AiStage run={run} view={runView} selectedPath={null} onSelectPath={() => {}} />;
}

async function setup(
  items: ReadonlyArray<Item>,
  overrides: Partial<Run> = {},
  {
    session = "operate",
    content = <UpstreamMergePage />,
  }: { readonly session?: Session; readonly content?: ReactElement } = {},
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
    await render(<AppAtomRegistryProvider>{content}</AppAtomRegistryProvider>),
  );
  const answer = (method: string, handler: (input: never) => unknown) =>
    void stack.use(answerRpc(method, handler));
  return {
    server,
    screen,
    continued,
    answer,
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

async function openEditors() {
  await button("Place my change by hand").click();
  await expect.element(editor()).toBeVisible();
}

/** Types without a browser command: while one is pending, the fake clock moves with real time. */
function typeAtOnce(field: Element, text: string) {
  const value = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
  value?.set?.call(field, text);
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

const NOT_SAVED = "This was not saved. Try again.";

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

it("explains when a file is too large to edit", async () => {
  await using _app = await setup([{ ...byHand, path: "assets/large.txt" }]);

  await expect
    .element(page.getByText("This file is too large to edit here.", { exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByText(/There are no two sides to pick from/))
    .not.toBeInTheDocument();
});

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
  const muted = getComputedStyle(page.getByText(/^The estimate of 63/).element()).color;
  expect(getComputedStyle(button("In place").element()).color).toBe(muted);
  expect(getComputedStyle(button("Side by side").element()).color).not.toBe(muted);
  await expect.element(switcher.getByRole("button", { name: "In place" })).toBeVisible();
  await expect.element(switcher.getByRole("button", { name: "One at a time" })).toBeVisible();
  const progress = page.getByRole("progressbar", { name: "Items decided" });
  await expect.element(progress).toHaveAttribute("aria-valuenow", "0");
  await expect.element(progress).toHaveAttribute("aria-valuemax", "2");
  await expect.element(button("Hand 2 undecided items to AI")).toBeVisible();

  // Narrow, nothing may cover a view button.
  await page.viewport(420, 900);
  for (const view of ["One at a time", "In place", "Side by side"]) {
    await button(view).click();
    await expect.element(button(view)).toHaveAttribute("aria-pressed", "true");
  }
  await page.viewport(1200, 900);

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

it("says that it continues, and drops a refusal once the merge is rebuilt", async () => {
  await using app = await setup([
    { ...twoSided, decision: { ...handDecision, choice: "upstream" } },
  ]);
  const refusal = Deferred.makeUnsafe<never, MergeFailure>();
  app.answer(UPSTREAM_MERGE_WS_METHODS.continueToChecks, () => Deferred.await(refusal));

  await button("Continue to checks").click();
  await expect.element(button("Continuing…")).toBeDisabled();

  // The server saves the stop, then refuses. A rebuild from here never leaves the step, so the
  // run comes back with the same start time.
  const message = "The merge folder is on other instead of sync/upstream-v9.9.0.";
  const stop = { step: "decide", code: "folder", action: "rebuild", hasOutput: false } as const;
  app.server.moveTo({ status: "stopped", stop: { ...stop, lines: [message] } });
  const failure = new MergeFailure({ code: "operation_failed", message });
  Deferred.doneUnsafe(refusal, Effect.fail(failure));
  const from = { step: "decide", status: "stopped" } as const;
  app.answer(UPSTREAM_MERGE_WS_METHODS.rebuild, () =>
    Effect.sync(() =>
      app.server.moveTo({
        status: "removing",
        removal: { reason: "rebuild", stage: "stop-work", from },
      }),
    ),
  );
  await button("Rebuild the merge").click();
  await expect.element(button("Rebuild the merge")).not.toBeInTheDocument();

  app.server.moveTo({ status: "waiting" });
  await expect.element(button("Continue to checks")).toBeEnabled();
  await expect.element(page.getByText(message)).not.toBeInTheDocument();
});

it("does not continue to the checks before a reconnected session sends the run", async () => {
  await using app = await setup([
    { ...twoSided, decision: { ...handDecision, choice: "upstream" } },
  ]);
  await expect.element(button("Continue to checks")).toBeEnabled();

  app.server.fallSilent();
  socket.drop();

  await expect.element(button("Continue to checks")).toBeDisabled();
  // The next test must not start on the connection this one dropped.
  appAtomRegistry.reset();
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
      name: `Choose this whole side ${name} Change the retry default`,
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
    decision: { changes: [{ id: "change-1", choice: "ours" }] },
  });
});

it("sends typed text once after 600 ms", async () => {
  await using app = await setup([byHand]);
  await openEditors();

  using _timers = fakeTimers();
  typeAtOnce(editor().element(), "const placed = 1;");
  await vi.advanceTimersByTimeAsync(599);
  expect(app.server.writes).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);

  await vi.waitFor(() => expect(app.server.writes).toHaveLength(1));
  await vi.advanceTimersByTimeAsync(600);
  expect(app.server.writes.map(({ decision }) => decision)).toEqual([
    textWrite("const placed = 1;"),
  ]);
});

it("sends typed text at once on blur, and not again", async () => {
  await using app = await setup([byHand]);
  await openEditors();

  using _timers = fakeTimers();
  editor().element().focus();
  typeAtOnce(editor().element(), "const placed = 2;");
  editor().element().blur();
  // Waiting advances the fake clock, by less than the debounce in all.
  await vi.waitFor(() => expect(app.server.writes).toHaveLength(1), { timeout: 500 });
  await vi.advanceTimersByTimeAsync(600);

  expect(app.server.writes).toHaveLength(1);
});

it.each([
  { ending: "a final newline", typed: "const typed = true;", returned: "const typed = true;\n" },
  {
    ending: "lone carriage returns",
    typed: "const a;\nconst b;",
    returned: "const a;\rconst b;\r",
  },
])("takes the saved text as the typed one with $ending", async ({ typed, returned }) => {
  await using app = await setup([byHand]);
  app.server.decide = (input) =>
    Effect.sync(() => {
      const answer = app.server.save(input);
      const content = app.server.content(input.path);
      app.server.contents.set(input.path, {
        ...content,
        changes: content.changes.map((change) => ({ ...change, text: returned })),
      });
      return answer;
    });
  await openEditors();

  await editor().fill(typed);
  editor().element().blur();

  // A text area shows every line ending as a line feed.
  await expect.element(editor()).toHaveValue(`${typed}\n`);
  await expect.element(page.getByText(NOT_SAVED)).not.toBeInTheDocument();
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

const unfinishedNote = () =>
  page.getByText("1 item you started by hand is not finished. It goes to AI.", { exact: true });

it("finishes a hand placing once the server has every change of it", async () => {
  const twoPlaces: Item = {
    ...byHand,
    changes: [...byHand.changes, { id: "change-2", label: "Place the log line", line: 20 }],
  };
  await using app = await setup([twoPlaces]);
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

const placedByHand: Item = {
  ...byHand,
  changes: byHand.changes.map((change) => ({ ...change, choice: "custom" })),
  decision: handDecision,
};

it("takes back a saved decision when its editor is emptied, and holds the run until then", async () => {
  await using app = await setup([placedByHand]);
  const release = holdNextWrite(app.server);
  await expect.element(button("Continue to checks")).toBeEnabled();

  await editor().fill("");

  await expect.element(button("Continue to checks")).toBeDisabled();
  await expect
    .element(page.getByText(/is not finished\. Use its lines or choose again\./))
    .toBeVisible();
  editor().element().blur();
  await vi.waitFor(() =>
    expect(app.server.writes.map(({ decision }) => decision)).toEqual([
      { changes: [{ id: "change-1", choice: "custom" }] },
    ]),
  );
  release();
});

it("goes on after a save that the server counted but did not apply to this item", async () => {
  await using app = await setup([twoSided, byHand]);
  const saveAtOnce = app.server.decide;
  const release = holdNextWrite(app.server);
  await button("Take upstream").click();
  await button("Take upstream").click();
  await vi.waitFor(() => expect(app.server.writes).toHaveLength(1));
  // The second, identical write changes nothing here while another item is saved.
  app.server.decide = () =>
    Effect.sync(() => {
      app.server.decide = saveAtOnce;
      return app.server.change(byHand.path);
    });
  release();
  await vi.waitFor(() => expect(app.server.writes).toHaveLength(2));

  await button("Keep ours").click();

  await vi.waitFor(() => expect(app.server.writes).toHaveLength(3));
  expect(app.server.writes[2]).toMatchObject({ revision: 2, decision: { choice: "ours" } });
});

it("leaves an item alone when it was decided while a bulk choice waited for it", async () => {
  await using app = await setup([twoSided]);
  app.server.decide = ({ path }) =>
    Effect.sync(() =>
      app.server.change(path, (item) => ({
        ...item,
        changes: item.changes.map((change) => ({ ...change, choice: "upstream" })),
        decision: { ...handDecision, choice: "upstream" },
      })),
    );
  const release = holdNextWrite(app.server);
  await page
    .getByRole("checkbox", {
      name: "Choose this whole side Upstream Change the retry default",
    })
    .click();
  await vi.waitFor(() => expect(app.server.writes).toHaveLength(1));

  await button("Leave all for AI").click();
  release();

  await expect
    .element(page.getByRole("progressbar", { name: "Items decided" }))
    .toHaveAttribute("aria-valuenow", "1");
  expect(app.server.writes).toHaveLength(1);
});

const diskFull = new MergeFailure({ code: "save_failed", message: "The disk is full." });

it("sends the text a refused choice had dropped, ahead of that choice, on retry", async () => {
  await using app = await setup([byHand]);
  const saveAtOnce = app.server.decide;
  app.server.decide = () => Effect.fail(diskFull);
  await openEditors();
  using _timers = fakeTimers();
  typeAtOnce(editor().element(), "const dropped = 1;");
  // A click without focus: no blur sends the text first.
  button("Drop my change, use upstream's code")
    .element()
    .dispatchEvent(new MouseEvent("click", { bubbles: true }));
  await expect.element(page.getByText("The disk is full.", { exact: true })).toBeVisible();

  app.server.decide = saveAtOnce;
  await button("Try again").click();

  await vi.waitFor(() =>
    expect(app.server.writes.map(({ decision }) => decision)).toEqual([
      { choice: "upstream" },
      textWrite("const dropped = 1;"),
      { choice: "upstream" },
    ]),
  );
});

it("drops a refused choice that was typed over once the typed text is saved", async () => {
  await using app = await setup([twoSided]);
  const answer = Deferred.makeUnsafe<never, MergeFailure>();
  const saveAtOnce = app.server.decide;
  app.server.decide = () => {
    app.server.decide = saveAtOnce;
    return Deferred.await(answer);
  };
  using _timers = fakeTimers();
  await button("Take upstream").click();
  const result = page.getByRole("textbox", { name: "Lines that will be saved" }).first();
  await expect.element(result).toBeVisible();
  typeAtOnce(result.element(), "retries: 9");
  Deferred.doneUnsafe(answer, Effect.fail(diskFull));
  await expect.element(page.getByText("The disk is full.", { exact: true })).toBeVisible();

  await vi.advanceTimersByTimeAsync(600);
  await vi.waitFor(() => expect(app.server.writes).toHaveLength(2));

  await expect.element(page.getByText("The disk is full.")).not.toBeInTheDocument();
  await expect.element(result).toHaveValue("retries: 9");
  expect(app.server.writes).toHaveLength(2);
});

it("sends what is still typed on pagehide and warns before unloading", async () => {
  await using app = await setup([byHand]);
  await openEditors();
  using _timers = fakeTimers();
  typeAtOnce(editor().element(), "const leaving = 1;");

  const unload = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(unload);
  window.dispatchEvent(new Event("pagehide"));

  expect(unload.defaultPrevented).toBe(true);
  // Waiting advances the fake clock, by less than the debounce in all.
  await vi.waitFor(() => expect(app.server.writes).toHaveLength(1), { timeout: 500 });
});

it("decides on the revision of a run that was replaced by an older one", async () => {
  await using app = await setup([twoSided]);
  await button("Take upstream").click();
  await vi.waitFor(() => expect(app.server.writes).toHaveLength(1));

  app.server.restore((item) => ({ ...item, title: "Restored item" }));
  await expect.element(page.getByRole("heading", { name: "Restored item" })).toBeVisible();
  await button("Keep ours").click();

  await vi.waitFor(() => expect(app.server.writes).toHaveLength(2));
  expect(app.server.writes[1]?.revision).toBe(1);
});

it("sends finishItem once until the item moves, and again after a refusal", async () => {
  const typedByYou: Item = {
    ...twoSided,
    changes: twoSided.changes.map((change) => ({ ...change, choice: "custom" })),
    decision: handDecision,
  };
  await using app = await setup([typedByYou], { step: "ai" }, { content: <AiStageAlone /> });
  const answer = Deferred.makeUnsafe<never, MergeFailure>();
  const finished: unknown[] = [];
  app.answer(UPSTREAM_MERGE_WS_METHODS.finishItem, (input: unknown) => {
    finished.push(input);
    if (finished.length === 1) return Deferred.await(answer);
    // Answered, but the run that shows the lock has not arrived.
    return Effect.succeed({ runId: app.server.runId, revision: 2 });
  });

  await button("Done with this item").click();
  await vi.waitFor(() => expect(finished).toHaveLength(1));
  Deferred.doneUnsafe(answer, Effect.fail(diskFull));
  await expect.element(page.getByText("The disk is full.", { exact: true })).toBeVisible();

  await button("Done with this item").click();
  await vi.waitFor(() => expect(finished).toHaveLength(2));
  await expect.element(button("Done with this item")).toBeDisabled();
  await button("Done with feature.ts").click({ force: true });
  // A round trip through the run, so a queued second send would have gone out.
  app.server.change(twoSided.path, (item) => ({ ...item, locked: true }));
  await expect.element(button("Done with this item")).not.toBeInTheDocument();
  expect(finished).toHaveLength(2);
});

it("saves the typed text before finishing an item, and finishes nothing after a failed save", async () => {
  const typedByYou: Item = {
    ...twoSided,
    changes: twoSided.changes.map((change) => ({ ...change, choice: "custom" })),
    decision: handDecision,
  };
  await using app = await setup([typedByYou], { step: "ai" }, { content: <ItemInAiStep /> });
  const sent: string[] = [];
  const saveAtOnce = app.server.decide;
  app.server.decide = (input) => {
    sent.push("decide");
    return saveAtOnce(input);
  };
  app.answer(UPSTREAM_MERGE_WS_METHODS.finishItem, ({ path }: { readonly path: string }) => {
    sent.push("finishItem");
    return Effect.sync(() => app.server.change(path, (item) => ({ ...item, locked: true })));
  });
  const result = () => page.getByRole("textbox", { name: "Lines that will be saved" }).first();

  await result().fill("retries: 7");
  await button("Done with this item").click();
  await vi.waitFor(() => expect(sent).toEqual(["decide", "finishItem"]));

  // AI reopens it, so it can be edited again.
  app.server.change(twoSided.path, ({ locked: _locked, ...item }) => item);
  sent.length = 0;
  app.server.decide = () => {
    sent.push("decide");
    return Effect.fail(diskFull);
  };
  await result().fill("retries: 8");
  result().element().blur();
  await expect.element(page.getByText("The disk is full.", { exact: true })).toBeVisible();
  await button("Done with this item").click();
  await button("Try again").click();
  await vi.waitFor(() => expect(sent).toEqual(["decide", "decide"]));
});

it("goes on with an item that a bulk choice reached the server without changing", async () => {
  await using app = await setup([twoSided, byHand]);
  const bulk: unknown[] = [];
  app.answer(UPSTREAM_MERGE_WS_METHODS.decideMany, (input: unknown) => {
    bulk.push(input);
    return Effect.sync(() =>
      app.server.change(twoSided.path, (item) => ({ ...item, assigned: "ai" })),
    );
  });
  await button("Leave all for AI").click();
  await vi.waitFor(() => expect(bulk).toHaveLength(1));

  await button("Drop my change, use upstream's code").click();

  await vi.waitFor(() => expect(app.server.writes).toHaveLength(1));
  expect(app.server.writes[0]).toMatchObject({ path: byHand.path, revision: 1 });
});

it("takes back finished whole-file text that is edited again", async () => {
  await using app = await setup([
    { ...fixtureItem("src/generated/manual.ts"), decision: handDecision },
  ]);
  app.server.decide = ({ path, decision }) =>
    Effect.sync(() => {
      const result = "text" in decision ? decision.text : null;
      app.server.contents.set(path, { ...app.server.content(path), result });
      return app.server.change(path, ({ decision: _decision, ...item }) => ({
        ...item,
        draft: "sha-draft",
      }));
    });
  const merged = page.getByRole("textbox", { name: "The merged lines" });

  await merged.fill("const again = 1;");
  merged.element().blur();

  await vi.waitFor(() =>
    expect(app.server.writes.map(({ decision }) => decision)).toEqual([
      { text: "const again = 1;", complete: false },
    ]),
  );
  await expect.element(button("Hand 1 undecided item to AI")).toBeVisible();
  await expect.element(merged).toHaveValue("const again = 1;");
});

it("sends typed text on the revision it was typed on after someone else changed the item", async () => {
  await using app = await setup([byHand]);
  await openEditors();
  using _timers = fakeTimers();
  typeAtOnce(editor().element(), "const mine = 1;");

  app.server.change(byHand.path, (item) => ({ ...item, title: "Changed elsewhere" }));
  await expect.element(page.getByRole("heading", { name: "Changed elsewhere" })).toBeVisible();
  await vi.advanceTimersByTimeAsync(600);

  await vi.waitFor(() => expect(app.server.writes).toHaveLength(1));
  expect(app.server.writes[0]?.revision).toBe(1);
});

it("opens the editors when picking by hand right after clearing the decision", async () => {
  await using app = await setup([{ ...byHand, decision: upstreamDecision }]);
  holdNextWrite(app.server);
  await button("In place").click();
  await button("Clear decision").click();

  await button("Place my change by hand").click();

  await expect.element(editor()).toBeVisible();
});

it("returns focus to the decide heading on Keep deciding", async () => {
  await using app = await setup([byHand, twoSided]);
  openReview("handoff", app.server.runId);

  await button("Keep deciding").click();

  await expect.element(page.getByRole("heading", { name: "Your decisions" })).toHaveFocus();
});

it("leaves an item with a refused save out of a bulk choice", async () => {
  const partly: Item = {
    ...twoSided,
    changes: twoSided.changes.map((change, index) =>
      index === 0 ? { ...change, choice: "upstream" } : change,
    ),
  };
  await using app = await setup([partly, byHand]);
  const bulk: DecideManyInput[] = [];
  app.answer(UPSTREAM_MERGE_WS_METHODS.decideMany, (input: DecideManyInput) => {
    bulk.push(input);
    return Effect.succeed({ runId: app.server.runId, revision: 1 });
  });
  app.server.decide = () => Effect.fail(diskFull);
  const result = page.getByRole("textbox", { name: "Lines that will be saved" }).first();
  await result.fill("retries: 5");
  result.element().blur();
  await expect.element(page.getByText("The disk is full.", { exact: true })).toBeVisible();

  await button("Leave all for AI").click();

  await vi.waitFor(() => expect(bulk.map(({ paths }) => paths)).toEqual([[byHand.path]]));
  await expect.element(result).toHaveValue("retries: 5");
  await expect.element(button("Try again")).toBeVisible();
});

it("sends the next write on the old revision when the item's step was someone else's", async () => {
  await using app = await setup([twoSided]);
  const saveAtOnce = app.server.decide;
  app.server.decide = ({ path }) =>
    Effect.sync(() => {
      app.server.decide = saveAtOnce;
      return app.server.change(path, (item) => ({ ...item, title: "Changed elsewhere" }));
    });
  const release = holdNextWrite(app.server);
  await button("Take upstream").click();
  await button("Keep ours").click();
  await vi.waitFor(() => expect(app.server.writes).toHaveLength(1));

  release();

  await vi.waitFor(() => expect(app.server.writes).toHaveLength(2));
  expect(app.server.writes[1]?.revision).toBe(1);
});

it("keeps typed text and offers it again when the server answered but did not save it", async () => {
  await using app = await setup([byHand]);
  const saveAtOnce = app.server.decide;
  app.server.decide = ({ path }) => Effect.sync(() => app.server.change(path));
  await openEditors();

  await editor().fill("const lost = 1;");
  editor().element().blur();

  await expect.element(page.getByText(NOT_SAVED, { exact: true })).toBeVisible();
  await expect.element(editor()).toHaveValue("const lost = 1;");
  expect(app.server.writes).toHaveLength(1);
  app.server.decide = saveAtOnce;
  await button("Try again").click();
  await expect.element(page.getByText(NOT_SAVED)).not.toBeInTheDocument();
  expect(app.server.writes).toHaveLength(2);
});

it("does not wait on an answer to a write made before the run was replaced", async () => {
  await using app = await setup([byHand]);
  await openEditors();
  await editor().fill("const first = 1;");
  editor().element().blur();
  await expect.element(unfinishedNote()).not.toBeInTheDocument();
  const release = holdNextWrite(app.server);
  await editor().fill("const second = 2;");
  editor().element().blur();
  await vi.waitFor(() => expect(app.server.writes).toHaveLength(2));

  app.server.restore((item) => ({ ...item, title: "Restored item" }));
  await expect.element(page.getByRole("heading", { name: "Restored item" })).toBeVisible();
  release();

  await expect.element(page.getByText(NOT_SAVED, { exact: true })).toBeVisible();
  await expect.element(page.getByRole("textbox").first()).toHaveValue("const second = 2;");
  await button("Try again").click();
  await vi.waitFor(() => expect(app.server.writes).toHaveLength(3));
});

/** Stands in for a view whose content has not loaded when a line is ticked. */
function TickBeforeContent() {
  const merge = useMerge();
  const run = merge.source.state === "ready" ? merge.source.snapshot.run : null;
  return run === null ? null : <TickButtons run={run} />;
}

function TickButtons({ run }: { readonly run: Run }) {
  const resolver = useResolver(run);
  const item = run.items[0]!;
  const upstream = {
    slot: "upstream",
    choice: "upstream",
    label: "Take upstream",
    help: "",
    warning: null,
  } as const;
  return (
    <>
      <button
        type="button"
        disabled={!resolver.allowed}
        onClick={() => resolver.choose(item, upstream)}
      >
        Choose
      </button>
      <button
        type="button"
        onClick={() => resolver.pickSide(item, { id: "change-1", side: "ours", on: true })}
      >
        Tick
      </button>
      <p>{item.title}</p>
      <p>{resolver.failureOf(item.path)?.message}</p>
    </>
  );
}

it("sends a tick still waiting for content on the revision it was made on", async () => {
  await using app = await setup([twoSided], {}, { content: <TickBeforeContent /> });
  const content = Deferred.makeUnsafe<ItemContent>();
  app.answer(UPSTREAM_MERGE_WS_METHODS.itemContent, () => Deferred.await(content));
  const answer = Deferred.makeUnsafe<never, MergeFailure>();
  const saveAtOnce = app.server.decide;
  app.server.decide = () => {
    app.server.decide = saveAtOnce;
    return Deferred.await(answer);
  };
  await button("Choose").click();
  await button("Tick").click();
  app.server.change(twoSided.path, (item) => ({ ...item, title: "Changed elsewhere" }));
  await expect.element(page.getByText("Changed elsewhere")).toBeVisible();

  Deferred.doneUnsafe(
    answer,
    Effect.fail(new MergeFailure({ code: "stale", message: "The item moved on." })),
  );
  // The refusal has to land first, or the tick is queued behind the refused choice and held.
  await expect.element(page.getByText("The item moved on.", { exact: true })).toBeVisible();
  Deferred.doneUnsafe(content, Effect.succeed(contentFor(twoSided.path)));

  await vi.waitFor(() => expect(app.server.writes).toHaveLength(2));
  expect(app.server.writes[1]?.revision).toBe(1);
});

it.each([
  { events: "two events", lock: 1 },
  { events: "one event", lock: 2 },
])("goes on after a choice the AI step saves and locks, seen as $events", async ({ lock }) => {
  await using app = await setup(
    [{ ...twoSided, revision: 2 }],
    { step: "ai" },
    { content: <ItemInAiStep /> },
  );
  const saveAtOnce = app.server.decide;
  app.server.decide = (input) =>
    Effect.sync(() => {
      app.server.decide = saveAtOnce;
      const locked = (item: Item): Item => ({
        ...item,
        locked: true,
        decision: { ...handDecision, choice: "upstream" },
      });
      if (lock === 2) return app.server.change(input.path, locked, 2);
      app.server.save(input);
      return app.server.change(input.path, locked);
    });
  const release = holdNextWrite(app.server);
  await button("Take upstream").click();
  await button("Take upstream").click();
  await vi.waitFor(() => expect(app.server.writes).toHaveLength(1));

  release();

  await vi.waitFor(() => expect(app.server.writes).toHaveLength(2));
  expect(app.server.writes.map(({ revision }) => revision)).toEqual([2, 4]);
  await expect.element(page.getByText(NOT_SAVED)).not.toBeInTheDocument();
});

it("counts an emptied decided item only in the not finished note", async () => {
  const long =
    "Place the fork's retry guard around the rewritten request loader and every one of its options";
  await using app = await setup([{ ...placedByHand, title: long }]);
  holdNextWrite(app.server);

  await editor().fill("");

  const note = page.getByText(/is not finished\. Use its lines or choose again\./);
  await expect.element(note).toBeVisible();
  await expect.element(unfinishedNote()).not.toBeInTheDocument();
  // The message wraps within its fixed height; only the title is cut off.
  const shown = note.element() as HTMLElement;
  expect(shown.scrollWidth).toBeLessThanOrEqual(shown.clientWidth);
  expect(shown.offsetHeight).toBeLessThanOrEqual(32);
});

it("shows a note of three lines in full, in height reserved before it appears", async () => {
  const draw = (items: ReadonlyArray<Item>) => (
    <div className="w-48">
      <div className="flex items-end">
        <StatusLine saving={false} items={items} />
      </div>
      <p>Below the note</p>
    </div>
  );
  await using screen = await render(draw([]));
  const top = () => screen.getByText("Below the note").element().getBoundingClientRect().top;
  const before = top();

  await screen.rerender(
    draw([{ ...placedByHand, title: "Place the fork's retry guard around the request loader" }]),
  );

  const note = screen.getByRole("status").element() as HTMLElement;
  expect(note.offsetHeight).toBeGreaterThan(32);
  expect(note.offsetHeight).toBeLessThanOrEqual(note.parentElement!.clientHeight);
  expect(top()).toBe(before);
});

const partly: Item = {
  ...twoSided,
  changes: twoSided.changes.map((change, index) =>
    index === 0 ? { ...change, choice: "upstream" } : change,
  ),
};
const resultEditor = () => page.getByRole("textbox", { name: "Lines that will be saved" }).first();
const check = (name: string) => page.getByRole("checkbox", { name, exact: true });

/** Answers no content request until released. Call once the item is on screen. */
function holdContent(app: Awaited<ReturnType<typeof setup>>) {
  const gate = Deferred.makeUnsafe<void>();
  app.answer(UPSTREAM_MERGE_WS_METHODS.itemContent, ({ path }: { readonly path: string }) =>
    Deferred.await(gate).pipe(Effect.andThen(Effect.sync(() => app.server.content(path)))),
  );
  return () => void Deferred.doneUnsafe(gate, Effect.void);
}

it.each([
  {
    saves: "two ticks",
    first: "Choose Upstream line 1 of Change the retry default",
    second: "Choose Your fork line 1 of Change the retry default",
  },
  {
    saves: "two whole sides",
    first: "Choose this whole side Upstream Change the retry default",
    second: "Choose this whole side Your fork Change the retry default",
  },
])("judges only the newer of $saves of one change", async ({ first, second }) => {
  await using app = await setup([twoSided]);
  await expect.element(check(first)).toBeVisible();
  const release = holdContent(app);
  await check(first).click();
  await vi.waitFor(() => expect(app.server.writes).toHaveLength(1));
  await check(second).click();
  await vi.waitFor(() => expect(app.server.writes).toHaveLength(2));

  release();
  // A round trip through the page, so the content has been judged.
  await button("In place").click();

  await expect.element(button("In place")).toHaveAttribute("aria-pressed", "true");
  await expect.element(page.getByText(NOT_SAVED)).not.toBeInTheDocument();
  expect(app.server.writes).toHaveLength(2);
});

it("does not report typed text that a whole choice replaced as unsaved", async () => {
  await using app = await setup([partly]);
  await expect.element(resultEditor()).toBeVisible();
  const release = holdContent(app);
  await resultEditor().fill("retries: 5");
  resultEditor().element().blur();
  await vi.waitFor(() => expect(app.server.writes).toHaveLength(1));
  await button("Take upstream").click();
  await vi.waitFor(() => expect(app.server.writes).toHaveLength(2));

  release();
  await button("In place").click();

  await expect.element(button("Take upstream")).toHaveAttribute("aria-pressed", "true");
  await expect.element(page.getByText(NOT_SAVED)).not.toBeInTheDocument();
  expect(app.server.writes).toHaveLength(2);
});

it("keeps unsaved text when the write that replaced it is refused", async () => {
  await using app = await setup([partly]);
  await expect.element(resultEditor()).toBeVisible();
  const answer = Deferred.makeUnsafe<never, MergeFailure>();
  app.server.decide = ({ path }) =>
    Effect.sync(() => {
      app.server.decide = () => Deferred.await(answer);
      return app.server.change(path);
    });
  const release = holdContent(app);
  await resultEditor().fill("retries: 5");
  resultEditor().element().blur();
  await vi.waitFor(() => expect(app.server.writes).toHaveLength(1));
  await check("Choose this whole side Your fork Change the retry default").click();
  await vi.waitFor(() => expect(app.server.writes).toHaveLength(2));

  release();
  await button("In place").click();
  Deferred.doneUnsafe(answer, Effect.fail(diskFull));

  await expect.element(page.getByText("The disk is full.", { exact: true })).toBeVisible();
  await expect.element(resultEditor()).toHaveValue("retries: 5");
});

const keptLines = () => page.getByRole("textbox", { name: "Started, not finished", exact: true });

/** Not placed by hand, so only the server's saved text says it was started. */
const keptItem: Item = { ...twoSided, draft: "sha-draft" };

it("keeps the resolver in place while a started item is typed, saved and kept", async () => {
  await using app = await setup([keptItem]);
  await expect.element(keptLines()).toBeVisible();
  const release = holdNextWrite(app.server);
  const top = (element: Element) => element.getBoundingClientRect().top;
  const heading = page.getByRole("heading", { level: 1, name: "Your decisions" });
  // Measured from the heading: typing scrolls the page, which moves both.
  const resolverTop = () => top(keptLines().element()) - top(heading.element());

  const before = resolverTop();
  await keptLines().fill("typed by hand");
  await expect.element(unfinishedNote()).toBeVisible();
  keptLines().element().blur();
  await vi.waitFor(() => expect(app.server.writes).toHaveLength(1));
  release();

  await expect.element(page.getByText("Saving your choices…")).not.toBeInTheDocument();
  await expect.element(unfinishedNote()).toBeVisible();
  expect(resolverTop()).toBe(before);
});

it("sends lines used while the typed text is still being saved", async () => {
  await using app = await setup([keptItem]);
  await keptLines().fill("typed by hand");

  // The press leaves the editor, so the save lands during it.
  await button("Use these lines").click();

  await vi.waitFor(() =>
    expect(app.server.writes.map(({ decision }) => decision)).toEqual([
      { text: "typed by hand", complete: false },
      { text: "typed by hand", complete: true },
    ]),
  );
});

// Last: the registry is reset so the session is fetched again, and the read-only one stays cached.
it("disables every control without operate permission", async () => {
  appAtomRegistry.reset();
  await using _app = await setup([twoSided], {}, { session: "read-only" });

  await expect.element(button("Take upstream")).toBeDisabled();
  await expect.element(button("Keep ours")).toBeDisabled();
  await expect.element(button("Side by side")).toBeEnabled();
  await expect.element(button("Hand 1 undecided item to AI")).toBeDisabled();
  await expect
    .element(page.getByText("You do not have permission to decide these items.", { exact: true }))
    .toBeVisible();
});
