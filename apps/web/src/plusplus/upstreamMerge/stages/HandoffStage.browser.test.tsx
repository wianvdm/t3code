// oxlint-disable t3code/no-mock-soup-in-tests -- only the socket driver is replaced; all merge state crosses the real RPC boundary.
import { ORCHESTRATION_V2_WS_METHODS, ProjectId, ThreadId, WS_METHODS } from "@t3tools/contracts";
import {
  MergeFailure,
  UPSTREAM_MERGE_WS_METHODS,
  type Item,
  type ItemKind,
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

import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import {
  answerRpc,
  CODEX_PROVIDER,
  installFakeEnvironment,
  type FakeDriver,
} from "../../../../test/fakeEnvironment";
import { render } from "../../../../test/render";
import { mergeFixtures } from "../mergeFixtures";
import { closeReview, openReview, useMerge } from "../mergeState";
import { useResolver } from "../resolver/useResolver";
import { HandoffStage } from "./HandoffStage";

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

const PROJECT_ID = ProjectId.make("project-handoff");
const NO_DEFAULT_PROJECT_ID = ProjectId.make("project-handoff-no-default");
const TIME = "2026-12-27T08:00:00.000Z";

// The shell stays subscribed across tests, so every test serves this same project.
const forkProject = {
  id: PROJECT_ID,
  title: "fork",
  workspaceRoot: "/workspace/fork",
  repositoryIdentity: {
    canonicalKey: "github.com/wianvdm/t3code",
    locator: { source: "git-remote", remoteName: "origin", remoteUrl: "https://example.invalid" },
  },
  defaultModelSelection: { instanceId: "codex", model: "gpt-5.5" },
  scripts: [],
  createdAt: TIME,
  updatedAt: TIME,
};

const noDefaultProject = {
  ...forkProject,
  id: NO_DEFAULT_PROJECT_ID,
  title: "fork-no-default",
  defaultModelSelection: null,
};

const shellItems = [
  {
    kind: "snapshot",
    snapshot: {
      schemaVersion: 1,
      snapshotSequence: 1,
      projects: [forkProject],
      threads: [],
      archivedThreads: [],
    },
  },
  { kind: "synchronized" },
] as const;

function item(path: string, kind: ItemKind, extra: Partial<Item> = {}): Item {
  return {
    path,
    kind,
    area: "Application",
    title: `Change in ${path}`,
    summary: "A fake upstream change.",
    inputs: { base: "sha-base", ours: "sha-ours", theirs: "sha-theirs" },
    changes: [{ id: "change-1", label: "Guard", line: 1 }],
    revision: 1,
    ...extra,
  };
}

function yours(skipped?: { readonly whole: boolean }): Partial<Item> {
  return {
    decision: {
      by: "you",
      choice: "ours",
      result: "sha-result",
      at: TIME,
      ...(skipped === undefined ? {} : { skipped: { ...skipped, labels: ["Guard"] } }),
    },
  };
}

const ITEMS: ReadonlyArray<Item> = [
  item("src/a.ts", "both-changed", yours({ whole: false })),
  item("src/b.ts", "needs-place", { title: "Move the guard" }),
  item("src/c.ts", "upstream-deleted", yours({ whole: true })),
  item("src/d.ts", "fork-test", { assigned: "ai" }),
  item("src/e.ts", "generated", yours({ whole: true })),
  item("src/f.ts", "both-changed", {
    decision: { by: "rule", choice: "upstream", result: "sha-result", at: TIME },
  }),
  item("src/i.ts", "both-changed", yours()),
];

function handoffSnapshot(
  runId: string,
  projectId: ProjectId = PROJECT_ID,
  runOverrides: Partial<Run> = {},
): Snapshot {
  const { snapshot } = mergeFixtures.handoff;
  return {
    ...snapshot,
    run: { ...snapshot.run!, runId, projectId, items: [...ITEMS], ...runOverrides },
  };
}

// The app keeps one merge subscription across tests, so each test pushes its run into it.
let latestSnapshot: Snapshot;
let silent = false;
const subscribers = new Set<Queue.Queue<Snapshot>>();
const mergeSubscription = () =>
  Stream.unwrap(
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<Snapshot>();
      if (!silent) yield* Queue.offer(queue, latestSnapshot);
      subscribers.add(queue);
      yield* Effect.addFinalizer(() => Effect.sync(() => subscribers.delete(queue)));
      return Stream.fromQueue(queue);
    }),
  );

function publish(snapshot: Snapshot) {
  latestSnapshot = snapshot;
  for (const queue of subscribers) Queue.offerUnsafe(queue, snapshot);
}

function Review() {
  const merge = useMerge();
  if (merge.source.state !== "ready" || merge.source.snapshot.run === null) return null;
  const run = merge.source.snapshot.run;
  return (
    <>
      <EditsBeforeReview runId={run.runId} />
      {merge.view.screen === "handoff" ? (
        <HandoffStage run={run} view={merge.view} selectedPath={null} onSelectPath={() => {}} />
      ) : (
        <p>Deciding</p>
      )}
    </>
  );
}

// Stands in for the edits made in the decide stage before the review opened.
function EditsBeforeReview({ runId }: { readonly runId: string }) {
  const merge = useMerge();
  const run = merge.source.state === "ready" ? merge.source.snapshot.run : null;
  if (run === null || run.runId !== runId) return null;
  return <EditButtons run={run} />;
}

const DROP_CHANGE = {
  slot: "upstream",
  choice: "upstream",
  label: "Drop my change",
  help: "",
  warning: null,
} as const;
const PLACE_BY_HAND = {
  slot: "ours",
  choice: "by-hand",
  label: "Place my change by hand",
  help: "",
  warning: null,
} as const;

function EditButtons({ run }: { readonly run: NonNullable<Snapshot["run"]> }) {
  const resolver = useResolver(run);
  const target = run.items.find((candidate) => candidate.path === "src/b.ts")!;
  return (
    <>
      <button type="button" onClick={() => resolver.choose(target, DROP_CHANGE)}>
        Choose while reviewing
      </button>
      <button type="button" onClick={() => resolver.choose(target, PLACE_BY_HAND)}>
        Start by hand
      </button>
    </>
  );
}

const readFailure = (message: string) => new MergeFailure({ code: "operation_failed", message });

function answerModels(stack: AsyncDisposableStack, failing: () => boolean) {
  stack.use(
    answerRpc(WS_METHODS.serverGetConfig, () =>
      failing()
        ? Effect.fail(readFailure("The model list could not be read."))
        : Effect.succeed({ providers: [CODEX_PROVIDER] }),
    ),
  );
}

async function setup(
  runId: string,
  prepare?: (stack: AsyncDisposableStack) => void,
  options?: { readonly projectId?: ProjectId; readonly run?: Partial<Run> },
) {
  closeReview();
  const stack = new AsyncDisposableStack();
  silent = false;
  await page.viewport(1000, 900);
  stack.use(installFakeEnvironment([], { extraProjects: [forkProject, noDefaultProject] }));
  publish(handoffSnapshot(runId, options?.projectId, options?.run));
  stack.use(answerRpc(UPSTREAM_MERGE_WS_METHODS.subscribe, mergeSubscription));
  answerModels(stack, () => false);
  const handedOver: unknown[] = [];
  stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.handToAi, (input: unknown) => {
      handedOver.push(input);
      return Effect.succeed({ runId, revision: 2 });
    }),
  );
  prepare?.(stack);
  stack.use(
    await render(
      <AppAtomRegistryProvider>
        <Review />
      </AppAtomRegistryProvider>,
    ),
  );
  openReview("handoff", runId);
  return { stack, handedOver, [Symbol.asyncDispose]: () => stack.disposeAsync() };
}

const button = (name: string) => page.getByRole("button", { name, exact: true });
const heading = () => page.getByRole("heading", { name: "Your decisions: hand the rest to AI" });
const primary = () => button("Hand 2 items to AI");

// First, so the project list and the model list have not loaded in this page yet.
it("shows why the models or the project list did not load and restores them on retry", async () => {
  let failing = true;
  // Fails on a later pull than the rows, which the client drops if both arrive together.
  const shellFailure = Deferred.makeUnsafe<never, MergeFailure>();
  await using app = await setup("run-load", (stack) => {
    answerModels(stack, () => failing);
    stack.use(
      answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribeShell, () =>
        Stream.concat(
          Stream.fromIterable(shellItems),
          failing ? Stream.fromEffect(Deferred.await(shellFailure)) : Stream.never,
        ),
      ),
    );
  });

  await expect.element(page.getByText("Could not load the models.")).toBeVisible();
  await expect.element(page.getByText("The model list could not be read.")).toBeVisible();
  Deferred.doneUnsafe(
    shellFailure,
    Effect.fail(readFailure("The project list could not be read.")),
  );
  await expect.element(page.getByText("The project list could not be read.")).toBeVisible();
  await expect.element(heading()).toBeVisible();
  await expect.element(primary()).toBeDisabled();

  failing = false;
  await button("Try again").click();

  await expect.element(primary()).toBeEnabled();
  await expect.element(page.getByText("Could not load the models.")).not.toBeInTheDocument();
  await expect.element(page.getByText("Could not load the project list.")).not.toBeInTheDocument();
  await button("More").click();
  await expect.element(button("Model")).toHaveTextContent("GPT-5.5");
  await button("Model").click();
  await expect.element(page.getByRole("option", { name: /GPT-5\.4/ })).toBeVisible();
  expect(app.handedOver).toStrictEqual([]);
});

it("does not hand over before a reconnected session sends the run", async () => {
  await using _app = await setup("run-reconnect");
  await expect.element(primary()).toBeEnabled();

  silent = true;
  socket.drop();

  await expect.element(primary()).toBeDisabled();
});

it("says that a partly decided item goes to AI with the user's changes locked", async () => {
  const changes = [
    { id: "change-1", label: "Guard", line: 1, choice: "ours" as const },
    { id: "change-2", label: "Retry", line: 2 },
  ];
  await using _app = await setup("run-partly", undefined, {
    run: { items: [item("src/b.ts", "both-changed", { changes })] },
  });

  await expect
    .element(page.getByText("1 item is partly decided. It goes to AI with your changes locked."))
    .toBeVisible();
});

it("states what goes to AI and sends only the run on the primary click", async () => {
  await using app = await setup("run-default");

  await expect.element(heading()).toBeVisible();
  await expect.element(heading()).toHaveFocus();
  await expect
    .element(
      page.getByText(
        "Your choices will be locked when AI starts. If one cannot work, it asks to reopen that one item. It never overrides.",
      ),
    )
    .toBeVisible();
  await expect
    .poll(() => document.querySelector("dl")?.textContent)
    .toBe("4your choices2items AI gets3files with skipped upstream changes");
  await expect
    .poll(() =>
      Array.from(document.querySelectorAll("tr"), (row) =>
        Array.from(row.children, (cell) => cell.textContent),
      ),
    )
    .toStrictEqual([
      ["Kind", "You", "AI"],
      ["Both sides changed", "2", "0"],
      ["Your change needs a new place", "0", "1"],
      ["Upstream deleted this file", "1", "0"],
      ["Your own test edit", "0", "1"],
      ["Generated file", "1", "0"],
    ]);
  await expect
    .element(page.getByText("Skipped upstream changes: 2 whole files, 1 partly."))
    .toBeVisible();
  await expect
    .element(
      page.getByText(
        "Keep ours means your fork keeps its version. It is still one real git merge, so git records the whole release as merged and will not offer the skipped upstream change again.",
      ),
    )
    .toBeVisible();
  await button("Start by hand").click();
  await expect
    .element(page.getByText("1 item you started by hand is not finished. It goes to AI."))
    .toBeVisible();
  await expect.element(page.getByRole("listitem")).toHaveTextContent("Move the guardsrc/b.ts");

  await expect.element(primary()).toBeEnabled();
  expect(app.handedOver).toStrictEqual([]);
  await primary().click();

  await expect.element(page.getByText("Deciding")).toBeVisible();
  expect(app.handedOver).toStrictEqual([{ runId: "run-default" }]);
});

it("sends the model the user picked, and keeps it across Keep deciding", async () => {
  await using app = await setup("run-picked");

  await button("More").click();
  await button("Model").click();
  await page.getByRole("option", { name: /GPT-5\.4/ }).click();
  await button("Keep deciding").click();
  await expect.element(page.getByText("Deciding")).toBeVisible();
  expect(app.handedOver).toStrictEqual([]);

  openReview("handoff", "run-picked");
  await expect.element(button("Model")).toHaveTextContent("GPT-5.4");
  await primary().click();

  await expect.element(page.getByText("Deciding")).toBeVisible();
  expect(app.handedOver).toStrictEqual([
    { runId: "run-picked", model: { instanceId: "codex", model: "gpt-5.4" } },
  ]);
});

it("waits for an unsaved choice and stays blocked when it could not be saved", async () => {
  const saved = Deferred.makeUnsafe<never, MergeFailure>();
  await using app = await setup("run-saving", (stack) => {
    stack.use(answerRpc(UPSTREAM_MERGE_WS_METHODS.decide, () => Deferred.await(saved)));
  });

  await expect.element(primary()).toBeEnabled();
  await button("Choose while reviewing").click();
  await expect.element(primary()).toBeDisabled();
  await expect.element(page.getByText("Saving your choices…")).toBeVisible();

  Deferred.doneUnsafe(
    saved,
    Effect.fail(new MergeFailure({ code: "save_failed", message: "The disk is full." })),
  );

  await expect
    .element(page.getByText("Not every choice is saved. Keep deciding to send it again."))
    .toBeVisible();
  await expect.element(page.getByText("The disk is full.")).toBeVisible();
  await expect.element(primary()).toBeDisabled();
  expect(app.handedOver).toStrictEqual([]);
});

it("does not hold the handoff for a save refused on a locked item", async () => {
  const decides: unknown[] = [];
  await using _app = await setup("run-locked", (stack) => {
    stack.use(
      answerRpc(UPSTREAM_MERGE_WS_METHODS.decide, (input: unknown) => {
        decides.push(input);
        return Effect.suspend(() => {
          const snapshot = handoffSnapshot("run-locked");
          const run = snapshot.run!;
          publish({
            ...snapshot,
            run: {
              ...run,
              revision: run.revision + 1,
              items: run.items.map((entry) =>
                entry.path === "src/b.ts" ? { ...entry, locked: true, revision: 2 } : entry,
              ),
            },
          });
          return Effect.fail(new MergeFailure({ code: "locked", message: "Locked." }));
        });
      }),
    );
  });

  await button("Choose while reviewing").click();
  await vi.waitFor(() => expect(decides).toHaveLength(1));

  await expect.element(primary()).toBeEnabled();
  await expect
    .element(page.getByText("Not every choice is saved. Keep deciding to send it again."))
    .not.toBeInTheDocument();
});

it("keeps the review open and shows the server's reason when the handoff is refused", async () => {
  await using _app = await setup("run-refused", (stack) => {
    stack.use(
      answerRpc(UPSTREAM_MERGE_WS_METHODS.handToAi, () =>
        Effect.fail(
          new MergeFailure({ code: "invalid_state", message: "The rules are not done yet." }),
        ),
      ),
    );
  });

  await primary().click();

  await expect.element(page.getByText("The rules are not done yet.")).toBeVisible();
  await expect.element(heading()).toBeVisible();
  await expect.element(primary()).toBeEnabled();
});

it("sends the shown model on a first handoff without a project default, but leaves an existing thread alone", async () => {
  {
    await using first = await setup("run-no-default", undefined, {
      projectId: NO_DEFAULT_PROJECT_ID,
    });
    await button("More").click();
    await expect.element(button("Model")).toHaveTextContent("GPT-5.4");
    await primary().click();

    await expect.element(page.getByText("Deciding")).toBeVisible();
    expect(first.handedOver).toStrictEqual([
      { runId: "run-no-default", model: { instanceId: "codex", model: "gpt-5.4" } },
    ]);
  }

  await using existing = await setup("run-existing-thread", undefined, {
    projectId: NO_DEFAULT_PROJECT_ID,
    run: {
      ai: {
        threadId: ThreadId.make("thread-existing"),
        purpose: "items",
        state: "stopped",
        requests: [],
      },
    },
  });
  await primary().click();

  await expect.element(page.getByText("Deciding")).toBeVisible();
  expect(existing.handedOver).toStrictEqual([{ runId: "run-existing-thread" }]);
});
