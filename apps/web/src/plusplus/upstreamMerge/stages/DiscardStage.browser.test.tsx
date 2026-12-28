// oxlint-disable t3code/no-mock-soup-in-tests -- only the socket driver is replaced; merge state crosses the real RPC boundary.
import { ProjectId } from "@t3tools/contracts";
import {
  MergeFailure,
  UPSTREAM_MERGE_WS_METHODS,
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
  installFakeEnvironment,
  type FakeDriver,
} from "../../../../test/fakeEnvironment";
import { render } from "../../../../test/render";
import { mergeFixtures } from "../mergeFixtures";
import { closeReview, openReview, useMerge } from "../mergeState";
import { DiscardStage, Banner as DiscardBanner } from "./DiscardStage";
import { ResumeStage, Banner as ResumeBanner } from "./ResumeStage";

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

const PROJECT_ID = ProjectId.make("project-discard");
const TIME = "2026-12-27T08:00:00.000Z";
const button = (name: string) => page.getByRole("button", { name, exact: true });

const forkProject = {
  id: PROJECT_ID,
  title: "fork",
  workspaceRoot: "/workspace/fork",
  repositoryIdentity: {
    canonicalKey: "github.com/wianvdm/t3code",
    locator: { source: "git-remote", remoteName: "origin", remoteUrl: "https://example.invalid" },
  },
  scripts: [],
  createdAt: TIME,
  updatedAt: TIME,
};

let latestSnapshot: Snapshot;
let nextRevision = 0;
const subscribers = new Set<Queue.Queue<Snapshot>>();
const mergeSubscription = () =>
  Stream.unwrap(
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<Snapshot>();
      yield* Queue.offer(queue, latestSnapshot);
      subscribers.add(queue);
      yield* Effect.addFinalizer(() => Effect.sync(() => subscribers.delete(queue)));
      return Stream.fromQueue(queue);
    }),
  );

function publish(snapshot: Snapshot) {
  latestSnapshot = snapshot;
  for (const queue of subscribers) Queue.offerUnsafe(queue, snapshot);
}

function baseRun(overrides: Partial<Run> = {}): Run {
  const run = mergeFixtures.decide.snapshot.run;
  if (run === null) throw new Error("The decide fixture needs a run");
  return {
    ...run,
    runId: "run-discard",
    projectId: PROJECT_ID,
    ...overrides,
  };
}

function snapshotOf(run: Run): Snapshot {
  return { ...mergeFixtures.decide.snapshot, run };
}

function StageHarness() {
  const merge = useMerge();
  const run = merge.source.state === "ready" ? merge.source.snapshot.run : null;
  if (run === null || merge.runView === null) return null;
  const props = { run, view: merge.runView, selectedPath: null, onSelectPath: () => {} };
  if (merge.runView.screen === "resume") {
    return (
      <>
        <ResumeBanner {...props} />
        <ResumeStage {...props} />
      </>
    );
  }
  if (
    ["discard", "discard-removing", "discard-gone", "removal-failed"].includes(merge.runView.screen)
  ) {
    return (
      <>
        <DiscardBanner {...props} />
        <DiscardStage {...props} />
      </>
    );
  }
  return (
    <div data-merge-stage>
      <h2 data-stage-heading>Original saved state</h2>
      <p>{`${run.step}:${run.status}`}</p>
    </div>
  );
}

type SentCommands = Record<"discard" | "continueRun" | "close", unknown[]>;

async function setup(
  run: Run,
  prepare?: (stack: AsyncDisposableStack, sent: SentCommands) => void,
) {
  closeReview();
  const stack = new AsyncDisposableStack();
  await page.viewport(1000, 900);
  localStorage.setItem("t3code:upstream-merge-preview", "1");
  stack.defer(() => localStorage.removeItem("t3code:upstream-merge-preview"));
  stack.use(installFakeEnvironment([], { extraProjects: [forkProject] }));
  publish(snapshotOf({ ...run, revision: ++nextRevision }));
  stack.use(answerRpc(UPSTREAM_MERGE_WS_METHODS.subscribe, mergeSubscription));
  const sent: SentCommands = { discard: [], continueRun: [], close: [] };
  for (const name of ["discard", "continueRun", "close"] as const) {
    stack.use(
      answerRpc(UPSTREAM_MERGE_WS_METHODS[name], (input: unknown) => {
        sent[name].push(input);
        return Effect.succeed({ runId: run.runId, revision: run.revision + 1 });
      }),
    );
  }
  prepare?.(stack, sent);
  stack.use(
    await render(
      <AppAtomRegistryProvider>
        <StageHarness />
      </AppAtomRegistryProvider>,
    ),
  );
  const update = (edit: (current: Run) => Run) => {
    const current = latestSnapshot.run;
    if (current === null) throw new Error("The test run is gone");
    publish(snapshotOf(edit(current)));
  };
  return { sent, update, [Symbol.asyncDispose]: () => stack.disposeAsync() };
}

function withAi(run: Run): Run {
  const ai = mergeFixtures["ai-working"].snapshot.run?.ai;
  return { ...run, ...(ai === undefined ? {} : { ai }) };
}

function removing(stage: NonNullable<Run["removal"]>["stage"]): Run {
  return baseRun({
    status: "removing",
    removal: { reason: "discard", stage, from: { step: "decide", status: "waiting" } },
  });
}

it("asks before removal, updates the loss list, and Keep restores the exact saved state", async () => {
  const original = mergeFixtures.complete.snapshot.run;
  if (original === null) throw new Error("The complete fixture needs a run");
  const run = withAi(baseRun({ ...original, runId: "run-discard", projectId: PROJECT_ID }));
  await using app = await setup(run);
  openReview("discard", run.runId);

  await expect.element(page.getByRole("heading", { name: "Discard this merge?" })).toBeVisible();
  await expect.element(page.getByText("This cannot be undone.")).toBeVisible();
  await expect.element(page.getByText("You lose the work on this merge")).toBeVisible();
  await expect.element(page.getByText("3 choices you made")).toBeVisible();
  await expect.element(page.getByText("2 items AI finished")).toBeVisible();
  await expect.element(page.getByText(/were still left for AI/)).not.toBeInTheDocument();
  await expect.element(page.getByText(run.worktreePath, { exact: true })).toBeVisible();
  await expect.element(page.getByText(run.branch, { exact: true })).toBeVisible();
  await expect.element(page.getByText(original.commit!.sha, { exact: true })).toBeVisible();
  await expect.element(page.getByText("Lost", { exact: true }).first()).toBeInTheDocument();
  await expect.element(page.getByText("Failed", { exact: true })).not.toBeInTheDocument();
  expect(Object.values(app.sent).flat()).toEqual([]);

  app.update((current) => ({
    ...current,
    revision: current.revision + 1,
    worktreePath: "/work/new-merge-folder",
    branch: "sync/upstream-v9.9.1",
    commit: { ...current.commit!, sha: "new-merge-sha" },
  }));
  await expect.element(page.getByText("/work/new-merge-folder", { exact: true })).toBeVisible();
  await expect.element(page.getByText("sync/upstream-v9.9.1", { exact: true })).toBeVisible();
  await expect.element(page.getByText("new-merge-sha", { exact: true })).toBeVisible();

  await button("Keep this merge").click();
  await expect.element(page.getByRole("heading", { name: "Original saved state" })).toBeVisible();
  await expect.element(page.getByText("commit:waiting", { exact: true })).toBeVisible();
  expect(Object.values(app.sent).flat()).toEqual([]);
});

it("leaves the question when a newer server state no longer allows discard", async () => {
  const run = baseRun();
  await using app = await setup(run);
  openReview("discard", run.runId);
  await expect.element(button("Discard merge work")).toBeVisible();

  app.update((current) => ({
    ...current,
    revision: current.revision + 1,
    facts: { ...current.facts, "branch-pushed": { state: "yes" } },
  }));

  await expect.element(page.getByRole("heading", { name: "Original saved state" })).toBeVisible();
  expect(app.sent.discard).toEqual([]);
});

it("sends discard once and keeps a refusal on the question", async () => {
  const answer = Deferred.makeUnsafe<never, MergeFailure>();
  const run = baseRun();
  await using app = await setup(run, (stack, sent) => {
    stack.use(
      answerRpc(UPSTREAM_MERGE_WS_METHODS.discard, (input: unknown) => {
        sent.discard.push(input);
        return Deferred.await(answer);
      }),
    );
  });
  openReview("discard", run.runId);
  await expect.element(button("Discard merge work")).toBeEnabled();

  await button("Discard merge work").dblClick();
  await vi.waitFor(() => expect(app.sent.discard).toEqual([{ runId: run.runId }]));
  await expect.element(button("Discarding…")).toBeDisabled();
  Deferred.doneUnsafe(
    answer,
    Effect.fail(new MergeFailure({ code: "invalid_state", message: "The branch was pushed." })),
  );

  await expect.element(page.getByRole("alert")).toHaveTextContent("The branch was pushed.");
  await expect.element(page.getByRole("heading", { name: "Discard this merge?" })).toBeVisible();
  await expect.element(button("Discard merge work")).toBeEnabled();
});

it("ignores a late refusal after another client finished the discard", async () => {
  const answer = Deferred.makeUnsafe<never, MergeFailure>();
  const run = baseRun();
  await using app = await setup(run, (stack, sent) => {
    stack.use(
      answerRpc(UPSTREAM_MERGE_WS_METHODS.discard, (input: unknown) => {
        sent.discard.push(input);
        return Deferred.await(answer);
      }),
    );
  });
  openReview("discard", run.runId);
  await button("Discard merge work").click();
  await vi.waitFor(() => expect(app.sent.discard).toHaveLength(1));

  app.update((current) => ({
    ...current,
    revision: current.revision + 1,
    status: "discarded",
  }));
  Deferred.doneUnsafe(
    answer,
    Effect.fail(new MergeFailure({ code: "invalid_state", message: "Already discarded." })),
  );

  await expect.element(page.getByRole("heading", { name: "The merge is gone" })).toBeVisible();
  await expect.element(page.getByText("Already discarded.")).not.toBeInTheDocument();
  await expect.element(button("Close this merge")).toBeVisible();
});

it("shows all four removal stages and never offers a way back", async () => {
  await using app = await setup(removing("stop-work"));
  const stages = [
    ["stop-work", "0 of 4 steps done."],
    ["folder", "1 of 4 steps done."],
    ["branch", "2 of 4 steps done."],
    ["verify", "3 of 4 steps done."],
  ] as const;
  for (const [stage, progress] of stages) {
    app.update((current) => ({
      ...current,
      revision: current.revision + 1,
      removal: { ...current.removal!, stage },
    }));
    await expect.element(page.getByRole("heading", { name: "Removing the merge" })).toBeVisible();
    await expect.element(page.getByText(new RegExp(progress.replace(".", "\\.")))).toBeVisible();
    await expect.element(page.getByText("Stop merge work", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Remove the merge folder", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Remove the merge branch", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Check both are gone", { exact: true })).toBeVisible();
    await expect.element(button("Keep this merge")).not.toBeInTheDocument();
    await expect.element(button("Discard merge work")).not.toBeInTheDocument();
    await expect.element(button("Close this merge")).not.toBeInTheDocument();
  }
});

it("names the locked path and full removal error and retries once", async () => {
  const run = baseRun({
    status: "removing",
    removal: {
      reason: "discard",
      stage: "folder",
      from: { step: "decide", status: "waiting" },
      lockedPath: "/work/merge/locked-file.tmp",
      error: "error: locked-file.tmp is open in another process; nothing else was removed.",
    },
  });
  await using _app = await setup(run);

  await expect
    .element(page.getByText("The folder could not be removed.", { exact: true }))
    .toBeVisible();
  await expect
    .element(
      page.getByText(
        "error: locked-file.tmp is open in another process; nothing else was removed.",
        {
          exact: true,
        },
      ),
    )
    .toBeVisible();
  await expect
    .element(page.getByText("/work/merge/locked-file.tmp", { exact: true }))
    .toBeVisible();
  await expect.element(button("Copy error")).toBeVisible();
  await button("Try again").dblClick();
  await vi.waitFor(() => expect(_app.sent.continueRun).toEqual([{ runId: run.runId }]));
  await expect.element(button("Keep this merge")).not.toBeInTheDocument();
});

it("shows verified-gone only at discarded and closes once", async () => {
  await using app = await setup(removing("verify"));
  await expect
    .element(page.getByRole("heading", { name: "The merge is gone" }))
    .not.toBeInTheDocument();

  app.update((current) => ({
    ...current,
    revision: current.revision + 1,
    status: "discarded",
  }));
  await expect.element(page.getByRole("heading", { name: "The merge is gone" })).toBeVisible();
  await expect.element(page.getByText("Merge folder not found")).toBeVisible();
  await expect.element(page.getByText("Merge branch not found")).toBeVisible();
  await expect.element(page.getByText("Nothing was pushed by this removal.")).toBeVisible();
  await button("Close this merge").dblClick();
  await vi.waitFor(() => expect(app.sent.close).toEqual([{ runId: "run-discard" }]));
});

it.each([
  { reason: "discard", label: "Continue removing" },
  { reason: "close", label: "Continue closing" },
] as const)(
  "resumes an interrupted $reason showing only the removal",
  async ({ reason, label }) => {
    const run = baseRun({
      status: "interrupted",
      removal: { reason, stage: "branch", from: { step: "decide", status: "waiting" } },
    });
    await using app = await setup(run);

    await expect.element(page.getByRole("heading", { name: "Ready to resume" })).toBeVisible();
    const headline =
      reason === "close"
        ? "The app restarted while closing the merge."
        : "The app restarted during the removal.";
    await expect.element(page.getByText(headline, { exact: true }).last()).toBeVisible();
    await expect.element(page.getByText("Removal", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Remove the merge branch", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Merge folder is intact")).not.toBeInTheDocument();
    await expect.element(page.getByText("Choices and locks restored")).not.toBeInTheDocument();
    await expect.element(page.getByText("your choices kept")).not.toBeInTheDocument();
    await expect.element(button("Continue this merge")).not.toBeInTheDocument();
    await expect.element(button("Discard merge")).not.toBeInTheDocument();
    await button(label).click();
    await vi.waitFor(() => expect(app.sent.continueRun).toEqual([{ runId: run.runId }]));
  },
);

it("does not call a later step AI's work, and keeps the answered questions", async () => {
  const ai = mergeFixtures["ai-answered"].snapshot.run?.ai;
  if (ai === undefined) throw new Error("The answered fixture needs AI state");
  const run = baseRun({ step: "checks", status: "interrupted", ai: { ...ai, state: "finished" } });
  await using app = await setup(run);

  await expect.element(page.getByText("Paused at Checks", { exact: true })).toBeVisible();
  await expect.element(page.getByText("AI work is paused")).not.toBeInTheDocument();
  await expect.element(page.getByText("AI questions and answers")).toBeVisible();

  app.update((current) => ({ ...current, revision: current.revision + 1, status: "waiting" }));
  openReview("discard", run.runId);
  await expect.element(button("Discard merge work")).toBeVisible();
  await expect.element(page.getByText("AI questions and answers")).toBeVisible();
});

it("counts nothing as left for AI before anything was handed over", async () => {
  const items = baseRun().items.map(({ assigned: _assigned, ...item }) => item);
  await using _app = await setup(baseRun({ status: "interrupted", items }));

  await expect.element(page.getByText("not decided yet", { exact: true })).toBeVisible();
  await expect.element(page.getByText("left for AI", { exact: true })).not.toBeInTheDocument();
});

it.each([
  { step: "rules", name: "Rules" },
  { step: "ai", name: "AI" },
  { step: "checks", name: "Checks" },
] as const)("resumes $step from saved work without repeating it", async ({ step, name }) => {
  const fixture = step === "ai" ? mergeFixtures["ai-working"].snapshot.run : null;
  const run = baseRun({
    ...fixture,
    runId: "run-discard",
    projectId: PROJECT_ID,
    step,
    status: "interrupted",
  });
  await using app = await setup(run);

  await expect.element(page.getByRole("heading", { name: "Ready to resume" })).toBeVisible();
  await expect.element(page.getByText(name, { exact: true })).toBeVisible();
  const folderLine =
    step === "rules" ? "The rules start again from the saved state." : "Merge folder is intact";
  await expect.element(page.getByText(folderLine, { exact: true })).toBeVisible();
  if (step === "rules") {
    await expect.element(page.getByText("Merge folder is intact")).not.toBeInTheDocument();
  }
  if (step === "rules") {
    await expect.element(page.getByText("Choices and locks restored")).not.toBeInTheDocument();
  } else {
    await expect.element(page.getByText("Choices and locks restored")).toBeVisible();
    await expect.element(page.getByText("Nothing is redone.")).toBeVisible();
  }
  const paused = step === "ai" ? "AI work is paused" : `Paused at ${name}`;
  await expect.element(page.getByText(paused, { exact: true })).toBeVisible();
  if (step === "ai") {
    await expect
      .element(page.getByText("The app restarted during AI work. Nothing is lost."))
      .toBeVisible();
    await expect.element(page.getByText("AI results kept", { exact: true })).toBeVisible();
  }
  expect(app.sent.continueRun).toEqual([]);
  await button("Continue this merge").dblClick();
  await vi.waitFor(() => expect(app.sent.continueRun).toEqual([{ runId: run.runId }]));
});

it.each(["ship", "land"] as const)(
  "reads origin and GitHub before continuing an interrupted $step step",
  async (step) => {
    const source = mergeFixtures["ship-pr"].snapshot.run;
    if (source === null) throw new Error("The ship fixture needs a run");
    const run = baseRun({
      ...source,
      runId: "run-discard",
      projectId: PROJECT_ID,
      step,
      status: "interrupted",
    });
    await using app = await setup(run);

    await expect.element(page.getByRole("heading", { name: "Ready to resume" })).toBeVisible();
    await expect.element(page.getByText("Origin and GitHub are read again first.")).toBeVisible();
    await expect
      .element(page.getByRole("heading", { name: "Read from the repository" }))
      .toBeVisible();
    await expect.element(page.getByText("Branch pushed", { exact: true })).toBeVisible();
    await expect.element(page.getByText("CI green", { exact: true })).toBeVisible();
    await expect.element(button("Push the branch")).not.toBeInTheDocument();
    await expect.element(button("Open the pull request")).not.toBeInTheDocument();
    await expect.element(button("Merge into main")).not.toBeInTheDocument();
    expect(app.sent.continueRun).toEqual([]);
    await button("Continue this merge").click();
    await vi.waitFor(() => expect(app.sent.continueRun).toEqual([{ runId: run.runId }]));
  },
);
