// oxlint-disable t3code/no-mock-soup-in-tests -- only the socket driver is replaced; all merge state crosses the real RPC boundary.
import {
  MergeFailure,
  UPSTREAM_MERGE_WS_METHODS,
  type Check,
  type Item,
  type ItemContent,
  type Run,
  type SaveFixInput,
  type Snapshot,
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
import { ThreadId } from "@t3tools/contracts";
import {
  answerRpc,
  installFakeEnvironment,
  type FakeDriver,
} from "../../../../test/fakeEnvironment";
import { render } from "../../../../test/render";
import { mergeFixtures } from "../mergeFixtures";
import { useMerge } from "../mergeState";
import { useResolver } from "../resolver/useResolver";
import { ChecksStage } from "./ChecksStage";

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

const PACKAGE = "src/file-1.ts";
const ADAPTER = "src/file-2.ts";
const OUTSIDE = "pnpm-lock.yaml";
const START = "2020-01-01T08:00:00.000Z";

function failedCheck(id: string, label: string, path: string): Check {
  return {
    id,
    label,
    state: "failed",
    startedAt: START,
    endedAt: "2020-01-01T08:01:05.000Z",
    findings: [{ path, line: 3, message: `${path} still has conflict lines` }],
  };
}

const twoFailures = [
  failedCheck("types", "Types and lint", PACKAGE),
  failedCheck("tests", "Tests", ADAPTER),
];

/** Stands for the decide view, which leaves a failed write behind in the resolver. */
function FailAChoice({ run }: { readonly run: Run }) {
  const resolver = useResolver(run);
  return (
    <>
      <button type="button" onClick={() => resolver.finish(run.items[0]!)}>
        Fail a choice
      </button>
      <button
        type="button"
        onClick={() => {
          resolver.editFile(run.items[0]!, "typed text");
          resolver.flush(run.items[0]!);
        }}
      >
        Fail a text
      </button>
    </>
  );
}

function Stage() {
  const merge = useMerge();
  const run = merge.source.state === "ready" ? merge.source.snapshot.run : null;
  if (run === null) return null;
  return (
    <div className="@container/merge">
      <FailAChoice run={run} />
      <ChecksStage run={run} view={merge.view} selectedPath={null} onSelectPath={() => {}} />
    </div>
  );
}

let runs = 0;

/** The server's side: it holds the run and the merge folder, and pushes what changed. */
function checksServer(first: Run) {
  let current = first;
  const queues = new Set<Queue.Queue<Snapshot>>();
  const files = new Map([
    [PACKAGE, "package before"],
    [ADAPTER, "adapter before"],
  ]);
  const snapshot = (): Snapshot => ({
    ...mergeFixtures["checks-failed"].snapshot,
    run: current,
  });
  const publish = (change: Partial<Run>) => {
    current = { ...current, ...change, revision: current.revision + 1 };
    for (const queue of queues) Queue.offerUnsafe(queue, snapshot());
  };
  const writes: SaveFixInput[] = [];
  // The server answers with the revision the command saved, which is past the one on screen.
  const answerNow = () => Effect.succeed({ runId: current.runId, revision: current.revision + 1 });
  const server = {
    writes,
    files,
    publish,
    runId: first.runId,
    answerSave: answerNow as () => Effect.Effect<unknown, MergeFailure>,
    /** Writes a file the way AI or a save would, so its item is read again. */
    writeFile: (path: string, text: string) => {
      files.set(path, text);
      publish({
        items: current.items.map((item): Item =>
          item.path === path ? { ...item, revision: item.revision + 1 } : item,
        ),
      });
    },
    runChecksAgain: (results: ReadonlyArray<Check> = twoFailures) => {
      publish({ status: "running", checks: { state: "running", results: [] } });
      return () => publish({ status: "waiting", checks: { state: "failed", results } });
    },
    content: (path: string): ItemContent => ({
      path,
      changes: [],
      result: files.get(path) ?? null,
      binary: false,
      tooLarge: false,
    }),
    subscribe: () =>
      Stream.unwrap(
        Effect.gen(function* () {
          const queue = yield* Queue.unbounded<Snapshot>();
          yield* Queue.offer(queue, snapshot());
          queues.add(queue);
          yield* Effect.addFinalizer(() => Effect.sync(() => queues.delete(queue)));
          return Stream.fromQueue(queue);
        }),
      ),
  };
  return server;
}

async function setup(
  overrides: Partial<Run> = {},
  unreadable: Readonly<Record<string, Partial<ItemContent>>> = {},
) {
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
  const base = mergeFixtures["checks-failed"].snapshot.run as Run;
  const server = checksServer({
    ...base,
    runId: `run-checks-${runs}`,
    projectId: project.id,
    checks: { state: "failed", results: twoFailures },
    ...overrides,
  });
  const stack = new AsyncDisposableStack();
  await page.viewport(900, 900);
  stack.use(installFakeEnvironment([], { extraProjects: [project] }));
  stack.use(answerRpc(UPSTREAM_MERGE_WS_METHODS.subscribe, server.subscribe));
  stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.itemContent, ({ path }: { readonly path: string }) =>
      Effect.succeed({ ...server.content(path), ...unreadable[path] }),
    ),
  );
  stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.saveFix, (input: SaveFixInput) => {
      server.writes.push(input);
      return server.answerSave();
    }),
  );
  stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.finishItem, () =>
      Effect.fail(new MergeFailure({ code: "operation_failed", message: "Not saved." })),
    ),
  );
  stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.decide, () =>
      Effect.fail(new MergeFailure({ code: "operation_failed", message: "Not saved." })),
    ),
  );
  const commits: unknown[] = [];
  stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.commit, (input: unknown) => {
      commits.push(input);
      return Effect.succeed({ runId: server.runId, revision: 1 });
    }),
  );
  const runChecks: unknown[] = [];
  stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.runChecks, (input: unknown) => {
      runChecks.push(input);
      return Effect.succeed({ runId: server.runId, revision: 1 });
    }),
  );
  stack.use(
    await render(
      <AppAtomRegistryProvider>
        <Stage />
      </AppAtomRegistryProvider>,
    ),
  );
  return { server, commits, runChecks, [Symbol.asyncDispose]: () => stack.disposeAsync() };
}

const button = (name: string) => page.getByRole("button", { name, exact: true });
const editor = (path: string) =>
  page.getByRole("textbox", { name: `Contents of ${path}`, exact: true });
const row = (label: string) => page.getByRole("listitem").filter({ hasText: label });
const text = (value: string) => page.getByText(value, { exact: true });

it("shows every check together with its state and time", async () => {
  const results: Check[] = [
    failedCheck("types", "Types and lint", PACKAGE),
    { id: "tests", label: "Unit tests", state: "running", startedAt: START, findings: [] },
    { id: "lock", label: "Lockfile", state: "queued", findings: [] },
    { id: "native", label: "Native build", state: "skipped", findings: [] },
    {
      id: "format",
      label: "Format",
      state: "passed",
      startedAt: START,
      endedAt: "2020-01-01T08:00:12.000Z",
      findings: [],
    },
  ];
  await using _app = await setup({ status: "running", checks: { state: "running", results } });

  const exactly = { exact: true };
  await expect.element(row("Types and lint").first().getByText("1 minute", exactly)).toBeVisible();
  await expect.element(row("Unit tests").getByText(/^\d+ hours$/)).toBeVisible();
  await expect.element(row("Lockfile").getByText("Queued", exactly)).toBeVisible();
  await expect.element(row("Native build").getByText("Skipped", exactly)).toBeVisible();
  await expect.element(row("Format").getByText("12 seconds", exactly)).toBeVisible();
  await expect.element(text(`${PACKAGE} still has conflict lines`)).toBeVisible();
  await expect.element(button("Cancel")).toBeEnabled();
});

it("shows the only running check, then its failure with the finding", async () => {
  const install: Check = { id: "install", label: "Install", state: "running", findings: [] };
  await using app = await setup({
    status: "running",
    checks: { state: "running", results: [install] },
  });

  await expect.element(row("Install").getByText("Running", { exact: true })).toBeVisible();
  app.server.publish({
    status: "waiting",
    checks: {
      state: "failed",
      results: [{ ...install, state: "failed", findings: [{ message: "A package is missing." }] }],
    },
  });

  await expect
    .element(row("Install").first().getByText("Failed", { exact: true }).last())
    .toBeVisible();
  await expect.element(text("A package is missing.")).toBeVisible();
});

it("saves exactly the changed files with the text on screen, once", async () => {
  const lockfile = failedCheck("lock", "Lockfile", OUTSIDE);
  await using app = await setup({
    checks: { state: "failed", results: [...twoFailures, lockfile] },
  });

  await expect.element(text("3 new findings from the checks")).toBeVisible();
  await expect.element(editor(PACKAGE)).toHaveValue("package before");
  await expect.element(button("Fix both here")).toBeDisabled();
  expect(editor(OUTSIDE).query()).toBeNull();
  await editor(PACKAGE).fill("package typed");
  await editor(ADAPTER).fill("adapter before");
  await button("Fix both here").dblClick();

  await vi.waitFor(() =>
    expect(app.server.writes).toEqual([
      { runId: app.server.runId, files: [{ path: PACKAGE, text: "package typed" }] },
    ]),
  );
  await expect.element(button("Saving the fix…")).toBeDisabled();
});

it("sends both files and keeps the text when the save is refused", async () => {
  await using app = await setup();
  app.server.answerSave = () =>
    Effect.fail(
      new MergeFailure({ code: "operation_failed", message: "The file could not be written." }),
    );

  await editor(PACKAGE).fill("package typed");
  await editor(ADAPTER).fill("adapter typed");
  await button("Fix both here").click();

  await expect.element(page.getByRole("alert")).toHaveTextContent("The file could not be written.");
  await expect.element(editor(PACKAGE)).toHaveValue("package typed");
  await expect.element(editor(ADAPTER)).toHaveValue("adapter typed");
  await button("Fix both here").click();
  await vi.waitFor(() => expect(app.server.writes).toHaveLength(2));
  expect(app.server.writes[1]?.files).toEqual([
    { path: PACKAGE, text: "package typed" },
    { path: ADAPTER, text: "adapter typed" },
  ]);
});

it("keeps text typed after the press through a late answer, a rerun and changed findings", async () => {
  await using app = await setup();
  const answer = Deferred.makeUnsafe<void>();
  app.server.answerSave = () =>
    Deferred.await(answer).pipe(Effect.as({ runId: app.server.runId, revision: 2 }));

  await editor(PACKAGE).fill("package typed");
  await button("Fix both here").click();
  await vi.waitFor(() => expect(app.server.writes).toHaveLength(1));
  const finishChecks = app.server.runChecksAgain([failedCheck("tests", "Tests", ADAPTER)]);
  await expect.element(button("Cancel")).toBeVisible();
  finishChecks();
  await editor(PACKAGE).fill("package typed more");
  Deferred.doneUnsafe(answer, Effect.void);

  // No check names the file now, but its text would be sent, so it stays on screen.
  await expect.element(editor(PACKAGE)).toHaveValue("package typed more");
  await expect.element(text("No check names this file now. Your text is kept.")).toBeVisible();
});

it("forgets sent text once the server has it, so a later failure offers none of it", async () => {
  await using app = await setup();

  await editor(PACKAGE).fill("package typed");
  await button("Fix both here").click();
  await vi.waitFor(() => expect(app.server.writes).toHaveLength(1));
  app.server.publish({ status: "waiting", checks: { state: "passed", results: [] } });
  await expect.element(text("All checks pass")).toBeVisible();

  app.server.files.set(PACKAGE, "package from AI");
  app.server.publish({ checks: { state: "failed", results: twoFailures } });
  await expect.element(editor(PACKAGE)).toHaveValue("package from AI");
  await expect.element(button("Fix both here")).toBeDisabled();
  expect(page.getByText(/This file changed after you started typing/).query()).toBeNull();
});

it("names what runs before the first run", async () => {
  await using _app = await setup({ checks: { state: "not-run", results: [] } });

  for (const name of ["Types and lint", "Tests", "Lockfile and generated files"]) {
    await expect.element(row(name)).toBeVisible();
  }
  await expect.element(button("Run the checks")).toBeEnabled();
});

it("offers Cancel only while the checks themselves run", async () => {
  await using app = await setup({ status: "running" });

  await expect.element(text("2 new findings from the checks")).toBeVisible();
  app.server.publish({
    status: "running",
    ai: {
      threadId: ThreadId.make("thread-checks"),
      purpose: "checks",
      state: "working",
      requests: [],
    },
  });

  await expect.element(row("Types and lint").first()).toBeVisible();
  await expect.element(editor(PACKAGE)).not.toBeInTheDocument();
  expect(button("Cancel").query()).toBeNull();
});

it.each([
  ["working", "You can decide this when AI's turn ends."],
  ["finished", "The merge is past the AI step, so this cannot be decided here."],
] as const)("says why a waiting item cannot be decided while AI is %s", async (state, line) => {
  const base = mergeFixtures["checks-failed"].snapshot.run as Run;
  const [first, ...others] = base.items;
  const { decision: _decision, ...waiting } = first!;
  await using _app = await setup({
    items: [{ ...waiting, assigned: "you" }, ...others],
    ai: { threadId: ThreadId.make("thread-checks"), purpose: "checks", state, requests: [] },
  });

  await expect.element(text("Yours to decide")).toBeVisible();
  await expect.element(text(line)).toBeVisible();
});

it.each([
  [{ binary: true }, "This is a binary file, so it cannot be edited here. Ask AI to fix it."],
  [{ tooLarge: true }, "This file is too large to edit here. Ask AI to fix it."],
  [{ result: null }, "There is no file text to edit here. Ask AI to fix it."],
])("shows no editor for a file that cannot be edited: %o", async (content, reason) => {
  await using _app = await setup(
    { checks: { state: "failed", results: [twoFailures[0]!] } },
    { [PACKAGE]: content },
  );

  await expect.element(page.getByText(reason)).toBeVisible();
  expect(page.getByRole("textbox").query()).toBeNull();
  await expect.element(button("Fix it here")).toBeDisabled();
});

it("counts one file and two files in their own sentences", async () => {
  await using app = await setup();

  await expect.element(text("Fixing both runs the checks again.")).toBeVisible();
  app.server.publish({ checks: { state: "failed", results: [twoFailures[0]!] } });
  await expect.element(text("Fixing it runs the checks again.")).toBeVisible();
  await expect.element(button("Fix it here")).toBeVisible();
});

it("offers to run the checks again after any failure and replaces earlier results", async () => {
  const lockfile = { ...twoFailures[0]!, findings: [{ message: "The lockfile is stale." }] };
  const passing: Check = { id: "tests", label: "Tests", state: "passed", findings: [] };
  await using app = await setup({ checks: { state: "failed", results: [lockfile] } });

  await expect.element(button("Run the checks again")).toBeEnabled();

  app.server.publish({ checks: { state: "failed", results: [twoFailures[0]!, passing] } });
  await expect.element(button("Run the checks again")).toBeEnabled();
  await button("Run the checks again").click();
  await vi.waitFor(() => expect(app.runChecks).toEqual([{ runId: app.server.runId }]));

  const finishChecks = app.server.runChecksAgain([
    { id: "types", label: "Types and lint", state: "passed", findings: [] },
    { id: "tests", label: "Tests", state: "failed", findings: [{ message: "A test failed." }] },
  ]);
  await expect.element(button("Cancel")).toBeVisible();
  finishChecks();

  await expect.element(text("1 new finding from the checks")).toBeVisible();
  await expect.element(text("A test failed.")).toBeVisible();
  await expect.element(text(`${PACKAGE} still has conflict lines`)).not.toBeInTheDocument();
});

it("names an item whose choice the server never got", async () => {
  await using app = await setup();

  await button("Fail a choice").click();
  await expect.element(text("src/file-1.ts has a choice that is not saved.")).toBeVisible();
  app.server.publish({ checks: { state: "passed", results: [] } });
  await expect.element(text("src/file-1.ts has a choice that is not saved.")).toBeVisible();
});

it("says typed text is kept and asks before leaving after its save was refused", async () => {
  await using _app = await setup();

  await button("Fail a text").click();

  await expect
    .element(text("src/file-1.ts has text that is not saved. It is kept here."))
    .toBeVisible();
  const leaving = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(leaving);
  expect(leaving.defaultPrevented).toBe(true);
});

it("drops typed text only once the file holds it", async () => {
  await using app = await setup();

  await editor(PACKAGE).fill("package typed");
  await button("Fix both here").click();
  await vi.waitFor(() => expect(app.server.writes).toHaveLength(1));
  const finishChecks = app.server.runChecksAgain();
  // The editors leave the screen while the checks run, so they read the file again after.
  await expect.element(button("Cancel")).toBeVisible();
  app.server.files.set(PACKAGE, "package typed");
  finishChecks();

  await expect.element(editor(PACKAGE)).toHaveValue("package typed");
  await expect.element(button("Fix both here")).toBeDisabled();
  app.server.writeFile(PACKAGE, "package from AI");
  await expect.element(editor(PACKAGE)).toHaveValue("package from AI");
});

it("says when the file changed under typed text and keeps the text", async () => {
  await using app = await setup();

  await editor(PACKAGE).fill("package typed");
  app.server.writeFile(PACKAGE, "package from AI");

  await expect.element(page.getByText(/This file changed after you started typing/)).toBeVisible();
  await expect.element(editor(PACKAGE)).toHaveValue("package typed");
  await userEvent.click(page.getByText("Show the file as it is now"));
  await button("Use the file as it is now").click();
  await expect.element(editor(PACKAGE)).toHaveValue("package from AI");
  await expect.element(button("Fix both here")).toBeDisabled();
});

it("shows a warning's commands without counting a failure and finishes once", async () => {
  const warned: Check = {
    id: "workflows",
    label: "Workflows",
    state: "passed",
    findings: [
      {
        message: "A new workflow arrived.",
        userOnly: true,
        commands: ["gh workflow disable example.yml"],
      },
    ],
  };
  await using app = await setup({
    checks: { state: "passed", results: [warned], fixed: { you: 0, ai: 2 } },
  });

  await expect.element(text("All checks pass")).toBeVisible();
  await expect.element(text("AI fixed 2 checks.")).toBeVisible();
  await expect.element(text("A new workflow arrived.")).toBeVisible();
  await expect.element(text("gh workflow disable example.yml")).toBeVisible();
  await expect.element(button("Copy")).toBeVisible();
  expect(page.getByRole("textbox").query()).toBeNull();
  await expect.element(button("Run the checks again")).toBeEnabled();
  await button("Finish the merge locally").dblClick();
  await vi.waitFor(() => expect(app.commits).toEqual([{ runId: app.server.runId }]));

  app.server.publish({ step: "commit", status: "running" });
  await expect.element(text("Finishing the merge locally")).toBeVisible();
  expect(button("Finish the merge locally").query()).toBeNull();
});
