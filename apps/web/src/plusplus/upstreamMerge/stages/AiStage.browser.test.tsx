// oxlint-disable t3code/no-mock-soup-in-tests -- only the socket driver is replaced; all merge state crosses the real RPC boundary.
import { ThreadId } from "@t3tools/contracts";
import {
  LEAVE_TO_ME,
  MergeFailure,
  UPSTREAM_MERGE_WS_METHODS,
  type AiWork,
  type DecideInput,
  type Item,
  type ItemContent,
  type Request,
  type Run,
  type Snapshot,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import type * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { useState } from "react";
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
import {
  contentFor,
  decideItems,
  decideSnapshot,
  makeDecideRun,
} from "../resolver/resolverFixtures";
import { AiStage } from "./AiStage";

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

const TIME = "2026-12-27T08:00:00.000Z";
const EDITOR = "Your change: Place the retry guard";

function fixtureItem(path: string): Item {
  const item = decideItems.find((candidate) => candidate.path === path);
  if (item === undefined) throw new Error(`No fixture item ${path}`);
  return item;
}

const handOver = fixtureItem("src/rewritten.ts");
const forAi: Item = { ...fixtureItem("src/feature.ts"), assigned: "ai" };
const yoursUndecided: Item = { ...handOver, assigned: "you" };
const yoursPlaced: Item = {
  ...handOver,
  changes: handOver.changes.map((change) => ({ ...change, choice: "custom" })),
  decision: { by: "you", choice: "custom", result: "sha", at: TIME },
};

const question = (id: string, text: string): Request => ({
  id,
  kind: "question",
  path: handOver.path,
  text,
  options: ["Use upstream's", "Fit my change in"],
  askedAt: TIME,
});

const reopen: Request = {
  id: "request-reopen",
  kind: "reopen",
  path: handOver.path,
  text: "The rest cannot fit one locked choice.",
  options: [],
  askedAt: TIME,
};

const answered = (request: Request, value: string): Request => ({
  ...request,
  answer: { value, at: TIME },
});

const ai = (state: AiWork["state"], requests: Request[] = []): AiWork => ({
  threadId: ThreadId.make("thread-1"),
  purpose: "items",
  state,
  requests,
});

const stopped: Partial<Run> = {
  status: "stopped",
  ai: ai("stopped"),
  stop: {
    step: "ai",
    code: "ai",
    lines: ["error: AI ended early"],
    action: "retry",
    hasOutput: true,
  },
};

function placedContent(path: string): ItemContent {
  const content = contentFor(path);
  return {
    ...content,
    changes: content.changes.map((change) => ({ ...change, text: "retries: 5;" })),
  };
}

/** The server's side: it holds the run and pushes what it saved. */
function mergeServer(first: Run) {
  let current = first;
  let content = placedContent(handOver.path);
  const queues = new Set<Queue.Queue<Snapshot>>();
  const push = (changes: Partial<Run>) => {
    current = { ...current, ...changes, revision: current.revision + 1 };
    for (const queue of queues) Queue.offerUnsafe(queue, decideSnapshot(current));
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
  const save = ({ path, decision }: DecideInput) => {
    const sent = "changes" in decision ? decision.changes[0] : undefined;
    content = {
      ...content,
      changes: content.changes.map((change) => ({ ...change, text: sent?.text ?? "" })),
    };
    push({
      items: current.items.map((item) =>
        item.path === path ? { ...item, revision: item.revision + 1 } : item,
      ),
    });
    return { runId: current.runId, revision: current.revision };
  };
  /** A whole-file text the server holds, by this client's write or another's. */
  const keep = (path: string, result: string) => {
    content = { ...contentFor(path), result };
    push({
      items: current.items.map((item) =>
        item.path === path ? { ...item, draft: "sha-kept", revision: item.revision + 1 } : item,
      ),
    });
    return { runId: current.runId, revision: current.revision };
  };
  return {
    runId: first.runId,
    subscribe,
    push,
    save,
    keep,
    setContent: (next: ItemContent) => {
      content = next;
    },
    content: () => content,
    answer: () => ({ runId: current.runId, revision: current.revision }),
  };
}

function Stage() {
  const [away, setAway] = useState(false);
  const merge = useMerge();
  const [selectedPath, onSelectPath] = useState<string | null>(null);
  const run = merge.source.state === "ready" ? merge.source.snapshot.run : null;
  if (run === null || merge.runView === null) return null;
  return (
    <div className="@container/merge">
      <button type="button" onClick={() => setAway(!away)}>
        {away ? "Return" : "Leave"}
      </button>
      {away ? null : (
        <AiStage
          run={run}
          view={merge.runView}
          selectedPath={selectedPath}
          onSelectPath={onSelectPath}
        />
      )}
    </div>
  );
}

let runs = 0;

async function setup(overrides: Partial<Run>) {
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
      runId: `run-ai-${runs}`,
      projectId: project.id,
      step: "ai",
      items: [forAi, yoursUndecided],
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
    answerRpc(UPSTREAM_MERGE_WS_METHODS.itemContent, () => Effect.sync(() => server.content())),
  );
  const sent = (method: string, respond: () => unknown = () => Effect.sync(server.answer)) => {
    const inputs: unknown[] = [];
    stack.use(
      answerRpc(method, (input: unknown) => {
        inputs.push(input);
        return respond();
      }),
    );
    return inputs;
  };
  const screen = stack.use(
    await render(
      <AppAtomRegistryProvider>
        <Stage />
      </AppAtomRegistryProvider>,
    ),
  );
  return {
    server,
    screen,
    sent,
    stack,
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

/** A command left unanswered until the test settles it. */
function held(stack: AsyncDisposableStack) {
  const reply = Deferred.makeUnsafe<unknown, MergeFailure>();
  stack.defer(() => void Deferred.doneUnsafe(reply, Effect.interrupt));
  return {
    respond: () => Deferred.await(reply),
    succeed: (value: unknown) => void Deferred.doneUnsafe(reply, Effect.succeed(value)),
    refuse: (message: string) =>
      void Deferred.doneUnsafe(
        reply,
        Effect.fail(new MergeFailure({ code: "invalid_state", message })),
      ),
  };
}

const button = (name: string) => page.getByRole("button", { name, exact: true });
const text = (value: string) => page.getByText(value, { exact: true });

it.each([
  {
    request: question("request-1", "Which one?"),
    label: "Use upstream's",
    answer: "Use upstream's",
  },
  {
    request: question("request-1", "Which one?"),
    label: "Leave rewritten.ts to me",
    answer: LEAVE_TO_ME,
  },
  { request: reopen, label: "Let AI decide it", answer: "ai" },
  { request: reopen, label: "Keep my choice", answer: "keep" },
  { request: reopen, label: "Decide it again myself", answer: "me" },
])("sends $answer for $label", async ({ request, label, answer }) => {
  await using app = await setup({ ai: ai("waiting", [request]) });
  const answers = app.sent(UPSTREAM_MERGE_WS_METHODS.answerRequest);

  await expect.element(page.getByRole("heading", { name: "AI: waiting for you" })).toBeVisible();
  await button(label).click();

  await vi.waitFor(() =>
    expect(answers).toEqual([{ runId: app.server.runId, requestId: request.id, answer }]),
  );
});

it("shows one request at a time and collapses the answered one", async () => {
  const first = question("request-1", "First question?");
  const second = question("request-2", "Second question?");
  await using app = await setup({ ai: ai("waiting", [first, second]) });
  const answers = app.sent(UPSTREAM_MERGE_WS_METHODS.answerRequest);

  await expect.element(text("1 of 2")).toBeVisible();
  await expect.element(text("First question?")).toBeVisible();
  await expect.element(text("Second question?")).not.toBeInTheDocument();
  await expect.element(page.getByRole("link", { name: "Answer in the thread" })).toBeVisible();

  await button("Use upstream's").dblClick();
  await vi.waitFor(() => expect(answers).toHaveLength(1));

  app.server.push({ ai: ai("waiting", [answered(first, "Use upstream's"), second]) });
  await expect.element(text("Second question?")).toBeVisible();
  await expect.element(text("1 of 2")).not.toBeInTheDocument();
  await expect.element(text("First question?")).not.toBeVisible();
  await text("AI questions and answers").click();
  await expect.element(text("First question?")).toBeVisible();
  await expect.element(text("Answered")).toBeVisible();
  expect(answers).toHaveLength(1);
});

it("keeps a late refusal of one request off the next", async () => {
  const first = question("request-1", "First question?");
  const second = question("request-2", "Second question?");
  await using app = await setup({ ai: ai("waiting", [first]) });
  const reply = held(app.stack);
  app.sent(UPSTREAM_MERGE_WS_METHODS.answerRequest, reply.respond);

  await button("Use upstream's").click();
  await expect.element(button("Sending…")).toBeDisabled();
  app.server.push({ ai: ai("waiting", [answered(first, "Fit my change in"), second]) });
  await expect.element(text("Second question?")).toBeVisible();
  await expect.element(button("Sending…")).not.toBeInTheDocument();
  reply.refuse("The request was already answered.");

  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent(
      "Your answer to “First question?” was not accepted: The request was already answered.",
    );
  await expect.element(button("Use upstream's")).toBeEnabled();
});

it("offers no hand-over of a locked choice and says when a reopened item is locked again", async () => {
  const locked: Item = { ...yoursPlaced, locked: true };
  await using _app = await setup({
    items: [forAi, locked],
    ai: ai("waiting", [answered(reopen, "me"), question("request-1", "About a locked one?")]),
  });

  await expect.element(button("Use upstream's")).toBeVisible();
  await expect.element(button("Leave rewritten.ts to me")).not.toBeInTheDocument();
  await text("AI questions and answers").click();
  await expect
    .element(text("Reopen request answered: you decided it yourself, locked again"))
    .toBeVisible();
});

it("shows the work and offers no continue or take back while a turn runs", async () => {
  await using _app = await setup({ status: "running", items: [forAi], ai: ai("working") });

  await expect
    .element(page.getByRole("heading", { name: "AI: working on the rest" }))
    .toBeVisible();
  await expect.element(text("0 by you · 0 by AI · 1 left for AI")).toBeVisible();
  await expect.element(page.getByRole("link", { name: "Open AI thread" })).toBeVisible();
  await expect.element(page.getByRole("progressbar")).toHaveAttribute("aria-valuemax", "1");
  await expect.element(text("AI decides the 1 item left for it")).toBeVisible();
  await expect.element(button("Let AI continue")).not.toBeInTheDocument();
  await expect.element(button("Decide the rest yourself")).not.toBeInTheDocument();
});

const RESUMED = "Resumed from saved work. Nothing is redone.";

it("says a resumed run redoes nothing once this client's Continue was accepted", async () => {
  await using app = await setup({ ...stopped, items: [forAi] });
  const reply = held(app.stack);
  app.sent(UPSTREAM_MERGE_WS_METHODS.continueRun, reply.respond);

  await button("Let AI continue").click();
  app.server.push({ status: "running", ai: ai("working") });
  await expect
    .element(page.getByRole("heading", { name: "AI: working on the rest" }))
    .toBeVisible();
  await expect.element(text(RESUMED)).not.toBeInTheDocument();
  reply.succeed(app.server.answer());

  await expect.element(text(RESUMED)).toBeVisible();
});

it("forgets the resume once the items were taken back and handed over again", async () => {
  await using app = await setup({ ...stopped, items: [forAi] });
  app.sent(UPSTREAM_MERGE_WS_METHODS.continueRun, () => Effect.succeed(app.server.answer()));

  await button("Let AI continue").click();
  app.server.push({ status: "running", ai: ai("working") });
  await expect.element(text(RESUMED)).toBeVisible();

  app.server.push({ step: "decide", status: "waiting", stepStartedAt: "2026-12-27T09:00:00.000Z" });
  app.server.push({ step: "ai", status: "running", stepStartedAt: "2026-12-27T10:00:00.000Z" });

  await expect.element(text("Questions and reopen requests can be answered here.")).toBeVisible();
  await expect.element(text(RESUMED)).not.toBeInTheDocument();
});

it("does not read a resumed run from the activity lines", async () => {
  await using _app = await setup({
    status: "running",
    items: [forAi],
    ai: ai("working"),
    activity: [{ at: TIME, by: "app", text: "AI work resumed from the saved merge state." }],
  });

  await expect.element(text("Questions and reopen requests can be answered here.")).toBeVisible();
  await expect.element(text(RESUMED)).not.toBeInTheDocument();
});

it("shows only the request while AI asks about a fix", async () => {
  await using _app = await setup({
    step: "checks",
    ai: { ...ai("waiting", [question("request-1", "Which one?")]), purpose: "checks" },
  });

  await expect.element(text("Which one?")).toBeVisible();
  await expect.element(page.getByRole("progressbar")).not.toBeInTheDocument();
  await expect.element(text("Yours to decide")).not.toBeInTheDocument();
  await expect.element(text("What comes next")).not.toBeInTheDocument();
});

it.each([
  { method: UPSTREAM_MERGE_WS_METHODS.continueRun, label: "Let AI continue" },
  { method: UPSTREAM_MERGE_WS_METHODS.takeBack, label: "Decide the rest yourself" },
])("sends $label once while stopped and shows a refusal", async ({ method, label }) => {
  await using app = await setup({ ...stopped, items: [forAi] });
  const reply = held(app.stack);
  const sent = app.sent(method, reply.respond);
  app.sent(UPSTREAM_MERGE_WS_METHODS.stopOutput, () =>
    Effect.succeed({ text: "the whole log", truncated: false }),
  );

  await expect.element(text("error: AI ended early")).toBeVisible();
  await expect
    .element(page.getByRole("heading", { name: "AI stopped with 1 item left." }))
    .toBeVisible();
  await button("Show full output").click();
  await expect.element(text("the whole log")).toBeVisible();
  await button(label).dblClick();
  await vi.waitFor(() => expect(sent).toEqual([{ runId: app.server.runId }]));
  reply.refuse("AI is not stopped.");

  await expect.element(page.getByRole("alert")).toHaveTextContent("AI is not stopped.");
  expect(sent).toHaveLength(1);
});

it("has no primary while AI has work and names the item once only yours remain", async () => {
  await using app = await setup({ ai: ai("working") });

  await expect.element(text("You kept this one. Decide it before checks run.")).toBeVisible();
  await expect.element(button("Open src/rewritten.ts")).toBeVisible();
  await expect.element(button("Decide rewritten.ts")).not.toBeInTheDocument();
  await expect.element(button("Done with rewritten.ts")).not.toBeInTheDocument();

  app.server.push({ items: [yoursUndecided] });
  await button("Decide rewritten.ts").click();
  await expect.element(page.getByRole("region", { name: "src/rewritten.ts" })).toHaveFocus();
});

it("reads as paused once only an item the user has to finish is left", async () => {
  await using _app = await setup({ items: [yoursPlaced], ai: ai("waiting") });

  await expect.element(text("AI progress, paused")).toBeVisible();
});

it("finishes an item once, and only after the typed text is saved", async () => {
  await using app = await setup({ items: [yoursPlaced], ai: ai("working") });
  const reply = held(app.stack);
  const writes = app.sent(UPSTREAM_MERGE_WS_METHODS.decide, reply.respond);
  // Answered with a revision the screen has not shown yet, as a saved finish is.
  const finished = app.sent(UPSTREAM_MERGE_WS_METHODS.finishItem, () => {
    const answer = app.server.answer();
    return Effect.succeed({ ...answer, revision: answer.revision + 1 });
  });
  const editor = page.getByRole("textbox", { name: EDITOR });

  await editor.fill("const placed = 1;");
  await button("Done with rewritten.ts").click();
  await vi.waitFor(() => expect(writes).toHaveLength(1));
  await expect.element(button("Done with rewritten.ts")).toBeDisabled();
  expect(finished).toEqual([]);
  reply.succeed(app.server.save(writes[0] as DecideInput));

  await vi.waitFor(() =>
    expect(finished).toEqual([{ runId: app.server.runId, path: yoursPlaced.path }]),
  );
  await expect.element(button("Done with rewritten.ts")).toBeDisabled();
});

it("keeps Done shut while a finish is on its way, also after the stage was left", async () => {
  await using app = await setup({ items: [yoursPlaced], ai: ai("working") });
  const reply = held(app.stack);
  const finished = app.sent(UPSTREAM_MERGE_WS_METHODS.finishItem, reply.respond);

  await button("Done with rewritten.ts").click();
  await vi.waitFor(() => expect(finished).toHaveLength(1));
  await button("Leave").click();
  await button("Return").click();

  await expect.element(button("Done with rewritten.ts")).toBeDisabled();
});

it("keeps typed text and frees the button when the save is refused", async () => {
  await using app = await setup({ items: [yoursPlaced], ai: ai("working") });
  const reply = held(app.stack);
  app.sent(UPSTREAM_MERGE_WS_METHODS.decide, reply.respond);
  const finished = app.sent(UPSTREAM_MERGE_WS_METHODS.finishItem);
  const editor = page.getByRole("textbox", { name: EDITOR });

  await editor.fill("const kept = 1;");
  await button("Done with rewritten.ts").click();
  reply.refuse("The item moved on.");

  await expect.element(text("src/rewritten.ts is not saved. Open it and try again.")).toBeVisible();
  await expect.element(editor).toHaveValue("const kept = 1;");
  await expect.element(button("Try again")).toBeVisible();
  expect(finished).toEqual([]);
});

it("does not overflow at 420 px with a long path", async () => {
  const path = `src/${"averyveryveryverylongfoldername".repeat(3)}/rewritten.ts`;
  await using app = await setup({
    items: [forAi, { ...yoursUndecided, path }],
    ai: ai("waiting", [{ ...reopen, path }]),
  });
  await page.viewport(420, 900);

  await expect.element(button("Keep my choice")).toBeVisible();
  const root = app.screen.container;
  expect(root.scrollWidth).toBeLessThanOrEqual(root.clientWidth);
});

const isFocused = (element: () => Element | null) =>
  expect.poll(() => element() !== null && document.activeElement === element()).toBe(true);

it("moves the focus to the next request's heading when the focused card is replaced", async () => {
  const first = question("request-1", "First question?");
  await using app = await setup({ ai: ai("waiting", [first]) });
  app.sent(UPSTREAM_MERGE_WS_METHODS.answerRequest);

  await button("Use upstream's").click();
  app.server.push({ ai: ai("waiting", [answered(first, "Use upstream's"), reopen]) });

  const heading = page.getByRole("heading", { name: "AI asks to reopen one of your choices" });
  await expect.element(heading).toBeVisible();
  await isFocused(() => heading.element());
});

it("leaves the focus where the user put it when a request is replaced", async () => {
  const first = question("request-1", "First question?");
  await using app = await setup({ ai: ai("waiting", [first]) });
  await expect.element(button("Use upstream's")).toBeVisible();
  const elsewhere = button("Leave");
  elsewhere.element().focus();

  app.server.push({ ai: ai("waiting", [answered(first, "Use upstream's"), reopen]) });

  await expect.element(button("Let AI decide it")).toBeVisible();
  await isFocused(() => elsewhere.element());
});

it("moves the focus to the next item's heading once Done removes the focused one", async () => {
  const next: Item = { ...yoursPlaced, path: "src/next.ts", title: "The next item" };
  await using app = await setup({ items: [yoursPlaced, next] });
  app.sent(UPSTREAM_MERGE_WS_METHODS.finishItem);

  await button("Done with rewritten.ts").click();
  app.server.push({ items: [{ ...yoursPlaced, locked: true }, next] });

  const heading = page.getByRole("heading", { name: next.title, exact: true });
  await expect.element(heading).toBeVisible();
  await isFocused(() => heading.element());
});

it("lets an item taken back during a check fix be decided", async () => {
  await using _app = await setup({
    items: [yoursUndecided],
    ai: { ...ai("working", [answered(reopen, "me")]), purpose: "checks" },
  });

  await expect.element(text("Yours to decide")).toBeVisible();
  await expect.element(button(`Open ${yoursUndecided.path}`)).toBeVisible();
});

it("lists at most five last decided items, AI's first, with who decided and the lock", async () => {
  const decided = (index: number, by: "ai" | "you"): Item => ({
    ...yoursPlaced,
    path: `src/done-${index}.ts`,
    title: `Decided ${index}`,
    decision: { by, choice: "custom", result: "sha", at: `2026-12-27T0${index}:00:00.000Z` },
    locked: true,
  });
  await using _app = await setup({
    items: [
      decided(1, "you"),
      decided(2, "you"),
      decided(3, "you"),
      decided(4, "ai"),
      decided(5, "ai"),
      decided(6, "you"),
      forAi,
    ],
    ai: ai("working"),
  });

  const rows = () =>
    Array.from(
      page
        .getByText("Last decided", { exact: true })
        .element()
        .closest("section")!
        .querySelectorAll("li"),
    );
  await expect.poll(() => rows().length).toBe(5);
  expect(rows().map((row) => row.querySelector("p")?.textContent)).toEqual([
    "Decided 5",
    "Decided 4",
    "Decided 6",
    "Decided 3",
    "Decided 2",
  ]);
  expect(rows()[0]?.textContent).toContain("AI");
  expect(rows()[0]?.textContent).toContain("Locked");
  expect(rows()[2]?.textContent).toContain("You");
});

it("offers no hand-over to AI on an item that is yours to decide", async () => {
  await using app = await setup({ items: [yoursUndecided], ai: ai("working") });

  await expect.element(button("Place my change by hand")).toBeVisible();
  await expect.element(button("Let AI place my change")).not.toBeInTheDocument();

  const noRebuild: Item = { ...fixtureItem("src/generated/manual.ts"), assigned: "you" };
  app.server.setContent(contentFor(noRebuild.path));
  app.server.push({ items: [noRebuild] });
  await expect.element(button("Merge it by hand")).toBeVisible();
  await expect.element(page.getByText("let AI merge it", { exact: false })).not.toBeInTheDocument();
  await expect
    .element(page.getByText("There are no two sides to pick from.", { exact: false }))
    .toBeVisible();
});

it("lets go of an emptied hand-placed file once the server holds it", async () => {
  const item = fixtureItem("src/no-excerpt.ts");
  await using app = await setup({ items: [], ai: ai("working") });
  app.server.setContent({ ...contentFor(item.path), result: null });
  const writes = app.sent(UPSTREAM_MERGE_WS_METHODS.decide, () =>
    Effect.sync(() => app.server.keep(item.path, "")),
  );
  app.server.push({ items: [item] });
  const editor = page.getByRole("textbox", { name: "Your fork's lines in the rewritten code" });

  await button("Place my change by hand").click();
  await editor.fill("typed");
  await editor.fill("");
  await userEvent.tab();
  await vi.waitFor(() => expect(writes).toHaveLength(1));

  app.server.push(stopped);
  await expect.element(text("error: AI ended early")).toBeVisible();
  await expect
    .element(page.getByText(`${item.path} has text that is not saved.`, { exact: false }))
    .not.toBeInTheDocument();

  app.server.push({ status: "waiting", ai: ai("working") });
  await expect.element(editor).toHaveValue("");
  app.server.keep(item.path, "from AI");
  await expect.element(editor).toHaveValue("from AI");
  expect(writes).toHaveLength(1);
});
