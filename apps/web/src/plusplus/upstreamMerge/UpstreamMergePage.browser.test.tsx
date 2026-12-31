// oxlint-disable t3code/no-mock-soup-in-tests -- only the socket driver is replaced; all merge state crosses the real RPC boundary.
import {
  MergeFailure,
  UPSTREAM_MERGE_WS_METHODS,
  type Item,
  type Run,
  type Snapshot,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import type * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { StrictMode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent, type Locator } from "vite-plus/test/browser";

import "~/index.css";

import { newProjectId } from "~/lib/utils";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { answerRpc, installFakeEnvironment, type FakeDriver } from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";
import { keptBranch, mergeFixtures, rebuiltActivity, STOP_STATES } from "./mergeFixtures";
import { closeReview, openReview } from "./mergeState";
import {
  contentFor,
  decideItems,
  decideSnapshot,
  makeDecideRun,
} from "./resolver/resolverFixtures";
import { UpstreamMergePage } from "./UpstreamMergePage";

const socket = vi.hoisted(() => ({ drop: () => {} }));

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer, model] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
      import("../../../../../packages/client-runtime/src/connection/model.ts"),
    ]);
    const connect: FakeDriver["connect"] = (entry) =>
      Effect.gen(function* () {
        const lease = yield* fakeDriver.connect(entry);
        const closed = yield* Deferred.make<
          never,
          InstanceType<typeof model.ConnectionTransientError>
        >();
        socket.drop = () =>
          void Deferred.doneUnsafe(
            closed,
            Effect.fail(
              new model.ConnectionTransientError({
                reason: "transport",
                detail: "The test dropped the connection.",
              }),
            ),
          );
        return { ...lease, session: { ...lease.session, closed: Deferred.await(closed) } };
      });
    return {
      ...actual,
      layer: Layer.succeed(actual.ConnectionDriver, { ...fakeDriver, connect }),
    };
  },
);

const forkProject = () => ({
  id: newProjectId(),
  title: "fork",
  repositoryIdentity: {
    canonicalKey: "github.com/wianvdm/t3code",
    locator: { source: "git-remote", remoteName: "origin", remoteUrl: "https://example.invalid" },
  },
});

type Subscription = () => Stream.Stream<Snapshot, Error>;

function movingSubscription(first: Snapshot) {
  const queues = new Set<Queue.Queue<Snapshot>>();
  const subscription: Subscription = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const queue = yield* Queue.unbounded<Snapshot>();
        yield* Queue.offer(queue, first);
        queues.add(queue);
        yield* Effect.addFinalizer(() => Effect.sync(() => queues.delete(queue)));
        return Stream.fromQueue(queue);
      }),
    );
  return {
    subscription,
    push: (next: Snapshot) => {
      for (const queue of queues) Queue.offerUnsafe(queue, next);
    },
  };
}

async function setup(
  snapshot: Snapshot,
  subscription?: Subscription,
  options: { readonly withForkProject?: boolean; readonly strictMode?: boolean } = {},
) {
  // Press records outlive a page, and the fixtures share their run id.
  appAtomRegistry.reset();
  closeReview();
  const stack = new AsyncDisposableStack();
  await page.viewport(1200, 900);
  stack.use(
    installFakeEnvironment([], {
      extraProjects: options.withForkProject === false ? [] : [forkProject()],
    }),
  );
  let subscriptionCalls = 0;
  stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.subscribe, () => {
      subscriptionCalls += 1;
      return (subscription ?? (() => Stream.concat(Stream.succeed(snapshot), Stream.never)))();
    }),
  );
  const seen: unknown[] = [];
  stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.markSeen, (input: unknown) => {
      seen.push(input);
      return Effect.succeed({ runId: "run-1", revision: 2 });
    }),
  );
  const pageElement = (
    <AppAtomRegistryProvider>
      <UpstreamMergePage />
    </AppAtomRegistryProvider>
  );
  const screen = stack.use(
    await render(options.strictMode ? <StrictMode>{pageElement}</StrictMode> : pageElement),
  );
  return {
    stack,
    screen,
    seen,
    get subscriptionCalls() {
      return subscriptionCalls;
    },
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

function successfulCommand(stack: AsyncDisposableStack, method: string) {
  const inputs: unknown[] = [];
  stack.use(
    answerRpc(method, (input: unknown) => {
      inputs.push(input);
      return Effect.succeed({ runId: "run-1", revision: 2 });
    }),
  );
  return inputs;
}

function heldFailure(stack: AsyncDisposableStack, method: string) {
  const failure = Deferred.makeUnsafe<never, MergeFailure>();
  stack.use(answerRpc(method, () => Deferred.await(failure)));
  return () =>
    Deferred.doneUnsafe(
      failure,
      Effect.fail(new MergeFailure({ code: "operation_failed", message: "Could not read it." })),
    );
}

const button = (name: string) => page.getByRole("button", { name, exact: true });
const threadLink = () => page.getByRole("link", { name: "Open AI thread" }).first();

it("keeps loading, access-unknown and no-run states distinct", async () => {
  await using loading = await setup(mergeFixtures.idle.snapshot, () => Stream.never);
  await expect.element(page.getByText("Loading the merge…")).toBeVisible();
  await loading[Symbol.asyncDispose]();

  await using unknown = await setup(mergeFixtures["access-unknown"].snapshot);
  await expect.element(page.getByText("Could not check your GitHub access.")).toBeVisible();
  await unknown[Symbol.asyncDispose]();

  await using _empty = await setup(mergeFixtures.found.snapshot);
  await expect
    .element(page.getByText("Start the merge first. There is nothing to show yet."))
    .toBeVisible();
  await expect.element(button("Start merge")).not.toBeInTheDocument();
});

it("frames unavailable and access-denied visits instead of returning a blank page", async () => {
  await using unavailable = await setup(mergeFixtures.idle.snapshot, undefined, {
    withForkProject: false,
  });
  await expect.element(page.getByRole("heading", { name: "Upstream merge" })).toBeVisible();
  await expect
    .element(page.getByText("Start the merge first. There is nothing to show yet."))
    .toBeVisible();
  expect(unavailable.subscriptionCalls).toBe(0);
  await unavailable[Symbol.asyncDispose]();

  await using _denied = await setup(mergeFixtures["no-access"].snapshot);
  await expect.element(page.getByRole("heading", { name: "Upstream merge" })).toBeVisible();
  await expect
    .element(page.getByText("Upstream merge is not available for this checkout."))
    .toBeVisible();
});

it("shows a load failure and tries the subscription again", async () => {
  let attempts = 0;
  const subscription: Subscription = () => {
    attempts += 1;
    return attempts === 1
      ? Stream.fail(new Error("The saved merge could not be read."))
      : Stream.succeed(mergeFixtures.rules.snapshot);
  };
  await using _app = await setup(mergeFixtures.idle.snapshot, subscription);

  await expect.element(page.getByText("The saved merge could not be read.")).toBeVisible();
  await button("Try again").click();
  await expect.element(page.getByText("Rules: checking files")).toBeVisible();
  expect(attempts).toBe(2);
});

it("keeps the last snapshot while reconnecting", async () => {
  await using _app = await setup(mergeFixtures.rules.snapshot);
  await expect.element(page.getByText("Rules: checking files")).toBeVisible();
  socket.drop();
  await expect.element(page.getByText("Reconnecting…")).toBeVisible();
  await expect.element(page.getByText("Rules: checking files")).toBeVisible();
});

it("renders rules progress without counts, conflicts or a primary action", async () => {
  const { snapshot } = mergeFixtures.rules;
  const run = snapshot.run!;
  await using _app = await setup({
    ...snapshot,
    run: { ...run, progress: { label: "Checking files", done: 5, total: 12 } },
  });

  await expect.element(page.getByText("Rules: checking files")).toBeVisible();
  const stage = page.getByRole("region", { name: "Rules: checking files" });
  await expect.element(stage.getByText("5", { exact: true })).toBeVisible();
  await expect.element(page.getByText("of 12 files checked", { exact: true })).toBeVisible();
  const progress = page.getByRole("progressbar", { name: "Rules progress" });
  await expect.element(progress).toHaveAttribute("aria-valuenow", "5");
  await expect.element(progress).toHaveAttribute("aria-valuemax", "12");
  await expect.element(progress).toHaveClass(/bg-border/);
  await expect.element(page.getByRole("navigation", { name: "Merge steps" })).toBeVisible();
  await expect.element(page.getByText(/by you/)).not.toBeInTheDocument();
  await expect.element(button("Conflicts")).not.toBeInTheDocument();
  await expect.element(button("Start merge")).not.toBeInTheDocument();
});

it("shows indeterminate rules progress without invented numbers", async () => {
  const { snapshot } = mergeFixtures.rules;
  const run = snapshot.run!;
  const runWithoutTotal = { ...run, progress: { label: "Checking files" } };
  delete runWithoutTotal.files;
  await using _app = await setup({ ...snapshot, run: runWithoutTotal });

  await expect
    .element(
      page
        .getByRole("region", { name: "Rules: checking files" })
        .getByText("Checking files", { exact: true }),
    )
    .toBeVisible();
  await expect.element(page.getByText(/0 of 0/)).not.toBeInTheDocument();
  const progress = page.getByRole("progressbar", { name: "Rules progress" });
  await expect.element(progress).not.toHaveAttribute("aria-valuenow");
});

it("groups rules progress numbers for the host locale", async () => {
  const { snapshot } = mergeFixtures.rules;
  const run = snapshot.run!;
  await using _app = await setup({
    ...snapshot,
    run: { ...run, progress: { label: "Checking files", done: 1234, total: 5678 } },
  });

  await expect.element(page.getByText("1,234", { exact: true })).toBeVisible();
  await expect.element(page.getByText("of 5,678 files checked", { exact: true })).toBeVisible();
});

it("renders seven steps, the skipped AI explanation and the folder copy action", async () => {
  await using _app = await setup(mergeFixtures["self-checks"].snapshot);
  const steps = page.getByRole("navigation", { name: "Merge steps" });
  await expect.element(steps.getByRole("listitem").nth(6)).toBeVisible();
  await expect.element(steps.getByText("Not needed, you decided everything")).toBeVisible();
  await expect.element(page.getByText("/work/app-sync-v9.9.0", { exact: true })).toBeVisible();
  await expect.element(button("Copy")).toBeVisible();
  await expect.element(button("Copy")).toHaveClass(/focus-visible:ring-2/);
});

it("retains stopped errors after an exit line, loads full output and returns from discard", async () => {
  const { snapshot } = mergeFixtures.stopped;
  const run = snapshot.run!;
  const stop = run.stop!;
  await using app = await setup({
    ...snapshot,
    run: {
      ...run,
      stop: {
        ...stop,
        lines: ["FATAL: before exit", "Process exited with code 1", "ERROR: after exit"],
      },
    },
  });
  app.stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.stopOutput, () =>
      Effect.succeed({
        text: "FATAL: before exit\nERROR: after exit\nfull output",
        truncated: true,
      }),
    ),
  );
  const retries = successfulCommand(app.stack, UPSTREAM_MERGE_WS_METHODS.continueRun);

  await expect.element(page.getByText("FATAL: before exit", { exact: true })).toBeVisible();
  await expect
    .element(page.getByText("FATAL: before exit", { exact: true }))
    .toHaveClass(/font-semibold/);
  await expect.element(page.getByText("Process exited with code 1", { exact: true })).toBeVisible();
  await expect.element(page.getByText("ERROR: after exit", { exact: true })).toBeVisible();
  await expect.element(button("Resume")).not.toBeInTheDocument();
  await button("Show full output").click();
  await expect.element(page.getByRole("region", { name: "Full output" })).toHaveFocus();
  await expect
    .element(page.getByText(/FATAL: before exit\s+ERROR: after exit\s+full output/))
    .toBeVisible();
  await expect.element(page.getByText("Earlier output not shown")).toBeVisible();
  await button("Try again").click();
  await vi.waitFor(() => expect(retries).toEqual([{ runId: "run-1" }]));
  await button("Discard").click();
  await expect.element(page.getByRole("heading", { name: /^Discard this merge/ })).toBeVisible();
  await button("Keep this merge").click();
  await expect.element(page.getByRole("heading", { name: /stopped\.$/ })).toHaveFocus();
  await expect.element(page.getByText("FATAL: before exit", { exact: true })).toBeVisible();
  // Accepted, and the run has not moved yet.
  await expect.element(button("Trying again…")).toBeDisabled();
});

it("shows a discard failure on its confirmation without removing the way back", async () => {
  await using app = await setup(mergeFixtures.stopped.snapshot);
  const failDiscard = heldFailure(app.stack, UPSTREAM_MERGE_WS_METHODS.discard);

  await button("Discard").click();
  await button("Discard merge work").click();
  await expect.element(button("Discarding…")).toBeDisabled();
  failDiscard();

  await expect.element(page.getByText("Could not read it.", { exact: true })).toBeVisible();
  await expect.element(button("Discard merge work")).toBeEnabled();
  await button("Keep this merge").click();
  await expect.element(page.getByText("fatal: example failure", { exact: true })).toBeVisible();
  await expect.element(button("Try again")).toBeVisible();
});

it("shows every stop line when none has a fatal or error prefix", async () => {
  const { snapshot } = mergeFixtures.stopped;
  const run = snapshot.run!;
  await using _app = await setup({
    ...snapshot,
    run: {
      ...run,
      stop: { ...run.stop!, lines: ["Process exited with code 1", "Check the merge folder"] },
    },
  });

  await expect.element(page.getByText("Process exited with code 1", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Check the merge folder", { exact: true })).toBeVisible();
});

it("does not invent a retry action when a stop has no action", async () => {
  const { snapshot } = mergeFixtures.stopped;
  const run = snapshot.run!;
  const runWithoutStop = { ...run };
  delete runWithoutStop.stop;
  await using _app = await setup({ ...snapshot, run: runWithoutStop });

  await expect.element(button("Try again")).not.toBeInTheDocument();
  await expect.element(button("Rebuild the merge")).not.toBeInTheDocument();
});

it("labels a pending retry and offers to retry output that cannot be read", async () => {
  const { snapshot } = mergeFixtures.stopped;
  await using app = await setup(snapshot);
  const failRetry = heldFailure(app.stack, UPSTREAM_MERGE_WS_METHODS.continueRun);
  const firstOutput = Deferred.makeUnsafe<never, MergeFailure>();
  let outputReads = 0;
  app.stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.stopOutput, () => {
      outputReads += 1;
      return outputReads === 1
        ? Deferred.await(firstOutput)
        : Effect.succeed({ text: "Recovered full output.", truncated: false });
    }),
  );

  await button("Try again").click();
  await expect.element(button("Trying again…")).toBeDisabled();
  failRetry();
  await button("Show full output").click();
  await expect.element(page.getByText("Loading output…")).toBeVisible();
  Deferred.doneUnsafe(
    firstOutput,
    Effect.fail(new MergeFailure({ code: "operation_failed", message: "Could not read it." })),
  );
  await expect.element(page.getByText("Could not read full output.")).toBeVisible();
  await button("Try again").last().click();
  await expect.element(page.getByRole("region", { name: "Full output" })).toHaveFocus();
  await expect.element(page.getByText("Recovered full output.")).toBeVisible();
  expect(outputReads).toBe(2);
});

it("keeps a failed retry error through unrelated saves until a new stop arrives", async () => {
  const { snapshot } = mergeFixtures.stopped;
  const server = movingSubscription(snapshot);
  await using app = await setup(snapshot, server.subscription);
  const failRetry = heldFailure(app.stack, UPSTREAM_MERGE_WS_METHODS.continueRun);

  await button("Try again").click();
  failRetry();
  await expect.element(page.getByText("Could not read it.", { exact: true })).toBeVisible();

  const run = snapshot.run!;
  const saved = { ...run, revision: run.revision + 1, worktreePath: "/work/moved" };
  server.push({ ...snapshot, run: saved });
  await expect.element(page.getByText("/work/moved", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Could not read it.", { exact: true })).toBeVisible();

  server.push({
    ...snapshot,
    run: {
      ...saved,
      revision: saved.revision + 1,
      stop: { ...run.stop!, lines: ["fatal: a new stop"] },
    },
  });

  await expect.element(page.getByText("fatal: a new stop", { exact: true })).toBeVisible();
  await expect
    .element(page.getByText("Could not read it.", { exact: true }))
    .not.toBeInTheDocument();
  await expect.element(button("Try again")).toBeVisible();
});

it("offers rebuild instead of a blind retry", async () => {
  const { snapshot } = mergeFixtures.stopped;
  const run = snapshot.run!;
  await using app = await setup({
    ...snapshot,
    run: { ...run, stop: { ...run.stop!, action: "rebuild" } },
  });
  const rebuilds = successfulCommand(app.stack, UPSTREAM_MERGE_WS_METHODS.rebuild);
  await button("Rebuild the merge").click();
  await vi.waitFor(() => expect(rebuilds).toEqual([{ runId: "run-1" }]));
  await expect.element(button("Try again")).not.toBeInTheDocument();
});

it("swaps the stage and conflicts at narrow width", async () => {
  await using _app = await setup(mergeFixtures.decide.snapshot);
  await page.viewport(375, 812);
  await button("Conflicts").click();
  await expect.element(button("Back to stage")).toBeVisible();
  await expect.element(page.getByRole("complementary", { name: "Conflicts" })).toBeVisible();
  await button("Back to stage").click();
  await expect.element(button("Conflicts")).toBeVisible();
});

it("keeps a seen done run's own headline and steps when a newer release is offered", async () => {
  const { snapshot } = mergeFixtures.merged;
  const run = snapshot.run!;
  await using _app = await setup({
    ...snapshot,
    release: { ...snapshot.release, tag: "v9.10.0", previousTag: run.tag },
    run: { ...run, seenAt: run.updatedAt },
  });

  await expect.element(page.getByText("v9.9.0 is merged into main.").last()).toBeVisible();
  await expect.element(page.getByRole("navigation", { name: "Merge steps" })).toBeVisible();
  await expect.element(page.getByText("v9.10.0 is out.")).not.toBeInTheDocument();
});

it("marks a done run seen once on a real StrictMode page leave", async () => {
  await using app = await setup(mergeFixtures.merged.snapshot, undefined, { strictMode: true });
  await expect.element(page.getByText("v9.9.0 is merged into main.").last()).toBeVisible();
  await expect.element(button("Close this merge")).toBeEnabled();
  expect(app.seen).toEqual([]);
  await app.screen.unmount();
  await vi.waitFor(() => expect(app.seen).toEqual([{ runId: "run-1" }]));
});

it("never hides the stage behind conflicts that are gone or under a discard question", async () => {
  const { snapshot } = mergeFixtures.decide;
  const server = movingSubscription(snapshot);
  await using _app = await setup(snapshot, server.subscription);
  await page.viewport(375, 812);
  const question = page.getByRole("heading", { name: /^Discard this merge/ });

  await button("Conflicts").click();
  await button("Discard").click();
  await expect.element(question).toBeVisible();

  await button("Keep this merge").click();
  await button("Conflicts").click();
  openReview("discard", snapshot.run!.runId);
  await expect.element(question).toBeVisible();

  await button("Keep this merge").click();
  await button("Conflicts").click();
  server.push(mergeFixtures.rules.snapshot);
  await expect.element(page.getByRole("heading", { name: "Rules: checking files" })).toBeVisible();
});

it("says each step's state and keeps the names readable when collapsed", async () => {
  await using _app = await setup(mergeFixtures.decide.snapshot);
  await page.viewport(1000, 812);
  const steps = page.getByRole("navigation", { name: "Merge steps" });

  await expect
    .element(steps.getByRole("listitem").nth(0).getByText("done", { exact: true }))
    .toBeInTheDocument();
  await expect
    .element(steps.getByRole("listitem").nth(1).getByText("current", { exact: true }))
    .toBeInTheDocument();
  await expect
    .element(steps.getByRole("listitem").nth(2).getByText("waiting", { exact: true }))
    .toBeInTheDocument();
  await expect
    .element(steps.getByText("Your decisions", { exact: true }))
    .toHaveStyle({ display: "block", position: "absolute" });
  await expect.element(steps.getByText(/by you$/)).not.toBeVisible();

  await page.viewport(375, 812);
  await button("All steps").click();
  await expect
    .element(steps.getByText("Your decisions", { exact: true }))
    .toHaveStyle({ position: "static" });
  await expect.element(steps.getByText(/by you$/)).toBeVisible();
});

it("checks GitHub access again when asked", async () => {
  let attempts = 0;
  const subscription: Subscription = () => {
    attempts += 1;
    const { snapshot } = mergeFixtures[attempts === 1 ? "access-unknown" : "found"];
    return Stream.concat(Stream.succeed(snapshot), Stream.never);
  };
  await using _app = await setup(mergeFixtures.idle.snapshot, subscription);

  await button("Try again").click();
  await expect
    .element(page.getByText("Start the merge first. There is nothing to show yet."))
    .toBeVisible();
  expect(attempts).toBe(2);
});

it("names the unreadable run file under the load failure", async () => {
  await using _app = await setup(mergeFixtures.unreadable.snapshot);
  await expect
    .element(page.getByText("/work/state/upstream-merge/runs/run-1/run.json"))
    .toBeVisible();
  await expect.element(page.getByText("Invalid run file.", { exact: true })).toBeVisible();
  await expect.element(button("Try again")).toBeVisible();
});

it("shows neither elapsed time nor finished rows while rebuilding", async () => {
  const { snapshot } = mergeFixtures.rules;
  const run = snapshot.run!;
  await using _app = await setup({
    ...snapshot,
    run: {
      ...run,
      status: "removing",
      removal: { reason: "rebuild", stage: "folder", from: { step: "rules", status: "stopped" } },
    },
  });

  await expect.element(page.getByRole("heading", { name: "Rebuilding the merge" })).toBeVisible();
  await expect.element(page.getByText("elapsed", { exact: true })).not.toBeInTheDocument();
  await expect.element(page.getByText("Tag is local.")).not.toBeInTheDocument();
  await expect.element(page.getByText("Set up the merge folder")).not.toBeInTheDocument();
});

it("does not report a done run that access rules keep off the page", async () => {
  await using app = await setup({ ...mergeFixtures.merged.snapshot, access: "denied" });
  await expect
    .element(page.getByText("Upstream merge is not available for this checkout."))
    .toBeVisible();

  await app.screen.unmount();
  await Promise.resolve();
  expect(app.seen).toEqual([]);
});

it("moves focus to the new stage when the focused action disappears", async () => {
  const { snapshot } = mergeFixtures.stopped;
  const server = movingSubscription(snapshot);
  await using app = await setup(snapshot, server.subscription);
  successfulCommand(app.stack, UPSTREAM_MERGE_WS_METHODS.continueRun);

  await button("Try again").click();
  server.push(mergeFixtures.rules.snapshot);

  await expect.element(page.getByRole("heading", { name: "Rules: checking files" })).toHaveFocus();
});

it("moves focus to a stage heading that is not focusable on its own", async () => {
  const { snapshot } = mergeFixtures.checks;
  const server = movingSubscription(snapshot);
  await using _app = await setup(snapshot, server.subscription);
  // A button still waiting for the permission is disabled and takes no focus.
  await expect.element(button("Run the checks")).toBeEnabled();
  button("Run the checks").element().focus();
  await expect.element(button("Run the checks")).toHaveFocus();

  server.push(mergeFixtures.stopped.snapshot);

  await expect.element(page.getByRole("heading", { name: "Rules stopped." })).toHaveFocus();
});

it("keeps answered AI questions on the checks screens", async () => {
  const { snapshot } = mergeFixtures["checks-pass"];
  const ai = mergeFixtures["ai-answered"].snapshot.run!.ai!;
  await using _app = await setup({
    ...snapshot,
    run: { ...snapshot.run!, ai: { ...ai, purpose: "checks" } },
  });

  await page.getByText("AI questions and answers").click();

  await expect.element(page.getByText("Yes, use upstream's")).toBeVisible();
});

it("politely announces waiting, failed and done headlines", async () => {
  const { snapshot } = mergeFixtures.stopped;
  const server = movingSubscription(snapshot);
  await using _app = await setup(snapshot, server.subscription);
  const announcement = page.getByRole("status", { name: "Merge status" });
  await expect.element(announcement).toHaveTextContent("Rules stopped.");

  server.push(mergeFixtures["ai-question"].snapshot);
  await expect
    .element(announcement)
    .toHaveTextContent("AI has a question. Which result should I keep?");
  server.push(mergeFixtures.merged.snapshot);
  await expect.element(announcement).toHaveTextContent("v9.9.0 is merged into main.");
});

it("keeps post-push cleanup guidance and restores Discard only for a closed PR", async () => {
  await using app = await setup(mergeFixtures["ship-pr"].snapshot);
  await expect
    .element(page.getByText("The branch is already pushed. Close it on GitHub instead."))
    .toBeVisible();
  await expect.element(button("Discard")).not.toBeInTheDocument();
  await app.screen.unmount();

  await using _closed = await setup(mergeFixtures["pr-closed"].snapshot);
  await expect.element(button("Discard")).toBeVisible();
  await expect
    .element(page.getByText("The branch is already pushed. Close it on GitHub instead."))
    .not.toBeInTheDocument();
});

it("removes both rails after a discard is verified", async () => {
  await using _app = await setup(mergeFixtures["discard-gone"].snapshot);
  await expect
    .element(page.getByRole("navigation", { name: "Merge steps" }))
    .not.toBeInTheDocument();
  await expect.element(button("Conflicts")).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("complementary", { name: "Conflicts" }))
    .not.toBeInTheDocument();
});

it("stacks without a breakpoint gap at 420, 800 and 801 px", async () => {
  for (const width of [420, 800, 801]) {
    await using _app = await setup(mergeFixtures.decide.snapshot);
    await page.viewport(width, 900);
    const currentLine = page.getByText("Step 2 of 7 · Your decisions", { exact: true });
    if (width <= 800) {
      await expect.element(currentLine).toBeVisible();
      await button("Conflicts").click();
    }

    const list = page.getByRole("complementary", { name: "Conflicts" });
    await expect.element(list).toBeVisible();
    const listElement = list.element();
    const listWidth = listElement.getBoundingClientRect().width;
    const availableWidth = listElement.parentElement!.getBoundingClientRect().width;
    if (width <= 800) expect(listWidth).toBeCloseTo(availableWidth, 0);
    else expect(listWidth).toBe(232);

    const steps = page.getByRole("navigation", { name: "Merge steps" });
    if (width === 801) await expect.element(steps).toBeVisible();
    if (width === 801) await expect.element(currentLine).not.toBeVisible();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  }
});

it("wraps header actions instead of overflowing at narrow width", async () => {
  await using _app = await setup(mergeFixtures["ai-working"].snapshot);
  await page.viewport(420, 812);
  await expect.element(threadLink()).toBeVisible();
  const actions = threadLink().element().parentElement!;
  expect(getComputedStyle(actions).flexWrap).toBe("wrap");
  expect(actions.scrollWidth).toBeLessThanOrEqual(actions.clientWidth);
});

it("does not report a result another client has already seen", async () => {
  const { snapshot } = mergeFixtures.merged;
  const run = snapshot.run!;
  const server = movingSubscription(snapshot);
  await using app = await setup(snapshot, server.subscription);
  await expect.element(page.getByText("v9.9.0 is merged into main.").last()).toBeVisible();

  server.push({
    ...snapshot,
    run: { ...run, seenAt: run.updatedAt, worktreePath: "/work/seen" },
  });
  await expect.element(page.getByText("/work/seen", { exact: true })).toBeVisible();
  server.push({ ...snapshot, run: { ...run, runId: "run-2", worktreePath: "/work/next" } });
  await expect.element(page.getByText("/work/next", { exact: true })).toBeVisible();
  await expect.element(button("Close this merge")).toBeEnabled();
  await app.screen.unmount();

  await vi.waitFor(() => expect(app.seen).toEqual([{ runId: "run-2" }]));
});

it("keeps every button inside its card and pairs the cards only when both fit", async () => {
  for (const width of [801, 1200, 1600]) {
    await using _app = await setup(mergeFixtures["ship-merge"].snapshot);
    await page.viewport(width, 900);
    await expect.element(button("Merge into main")).toBeInTheDocument();

    const merge = button("Merge into main").element();
    const card = merge.closest("section")!;
    const box = card.getBoundingClientRect();
    expect(merge.getBoundingClientRect().left).toBeGreaterThanOrEqual(box.left);
    expect(merge.getBoundingClientRect().right).toBeLessThanOrEqual(box.right);
    const beside = card.nextElementSibling!.getBoundingClientRect();
    if (beside.top === box.top) {
      expect(Math.min(box.width, beside.width)).toBeGreaterThanOrEqual(280);
    }
    if (width === 801) expect(beside.top).toBeGreaterThan(box.bottom);
  }
});

it("drops the header Discard while the discard question is open", async () => {
  const { snapshot } = mergeFixtures.decide;
  await using _app = await setup(snapshot);
  await expect.element(button("Discard")).toBeVisible();

  openReview("discard", snapshot.run!.runId);

  await expect.element(button("Discard merge work")).toBeVisible();
  await expect.element(button("Discard")).not.toBeInTheDocument();
});

function sidewaysScrollers(): Element[] {
  return [document.documentElement, ...document.querySelectorAll("*")].filter((element) => {
    const { overflowX } = getComputedStyle(element);
    const scrolls = overflowX === "auto" || overflowX === "scroll";
    return (
      (scrolls || element === document.documentElement) && element.scrollWidth > element.clientWidth
    );
  });
}

it("never scrolls sideways with skipped changes in the conflict list", async () => {
  const { snapshot } = mergeFixtures.checks;
  const run = snapshot.run!;
  const items = run.items.map((item) =>
    item.decision === undefined
      ? item
      : { ...item, decision: { ...item.decision, skipped: { whole: true, labels: [] } } },
  );
  for (const width of [420, 800, 801, 1100]) {
    await using _app = await setup({ ...snapshot, run: { ...run, items } });
    await page.viewport(width, 900);
    if (width <= 800) await button("Conflicts").click();
    const skipped = page.getByRole("button", { name: /Skipped upstream changes/ });
    await skipped.click();

    const list = page.getByRole("complementary", { name: "Conflicts" }).element();
    expect(skipped.element().getBoundingClientRect().right).toBeLessThanOrEqual(
      list.getBoundingClientRect().right,
    );
    expect(sidewaysScrollers()).toEqual([]);
  }
});

/** The text's contrast on what is painted behind it, through translucent and mixed colours. */
function contrast(element: Element): number {
  const context = document.createElement("canvas").getContext("2d")!;
  const paint = (color: string) => {
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
    return Array.from(context.getImageData(0, 0, 1, 1).data.slice(0, 3));
  };
  const luminance = (rgb: number[]) => {
    const [red = 0, green = 0, blue = 0] = rgb.map((channel) => {
      const share = channel / 255;
      return share <= 0.04045 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  };
  const layers: string[] = [];
  for (let node: Element | null = element; node !== null; node = node.parentElement) {
    layers.unshift(getComputedStyle(node).backgroundColor);
  }
  paint("white");
  const background = layers.map(paint).at(-1)!;
  const text = paint(getComputedStyle(element).color);
  const [light, dark] = [luminance(text), luminance(background)].toSorted((a, b) => b - a);
  return (light! + 0.05) / (dark! + 0.05);
}

it.each(["light", "dark"])(
  "keeps the current step and the banner readable in %s",
  async (theme) => {
    const { snapshot } = mergeFixtures.decide;
    await using app = await setup(snapshot);
    document.documentElement.classList.toggle("dark", theme === "dark");
    app.stack.defer(() => document.documentElement.classList.remove("dark"));

    const detail = page.getByRole("navigation", { name: "Merge steps" }).getByText("1 by you");
    await expect.element(detail).toBeInTheDocument();
    expect(contrast(detail.element())).toBeGreaterThanOrEqual(4.5);

    openReview("discard", snapshot.run!.runId);
    const banner = page.getByText("Nothing is removed until you confirm.", { exact: true });
    await expect.element(banner).toBeVisible();
    expect(contrast(banner.element())).toBeGreaterThanOrEqual(4.5);
  },
);

/** The command each button label of the frame and the stages sends. */
const COMMAND_LABELS: Readonly<Record<string, string>> = {
  "Try again": "continueRun",
  "Let AI continue": "continueRun",
  "Continue this merge": "continueRun",
  "Continue removing": "continueRun",
  "Continue closing": "continueRun",
  "Rebuild the merge": "rebuild",
  "Decide the rest yourself": "takeBack",
  Discard: "discard",
  "Discard merge": "discard",
  "Ask AI to fix it": "askAiToFix",
  "Ask AI to fix them": "askAiToFix",
  "Fix it here": "saveFix",
  "Push the branch": "push",
  "Push the fix": "push",
  "Open the pull request": "openPullRequest",
  "Merge into main": "mergeIntoMain",
  "Finish the merge locally": "commit",
  "Continue to push and PR": "continueToShip",
  "Run the checks": "runChecks",
  "Run the checks again": "runChecks",
};

function enabledCommands(): string[] {
  return [...document.querySelectorAll("button")].flatMap((element) => {
    const command = COMMAND_LABELS[element.textContent?.trim() ?? ""];
    return command === undefined || element.disabled ? [] : [command];
  });
}

it("offers only commands the server accepts in every stop state, and always one", async () => {
  const { snapshot } = mergeFixtures.stopped;
  const server = movingSubscription(snapshot);
  await using _app = await setup(snapshot, server.subscription);
  const dead: string[] = [];
  // A push before the page subscribed would be lost.
  await expect.element(button("Try again")).toBeVisible();

  for (const { name, run, accepts } of STOP_STATES) {
    const worktreePath = `/work/${name}`;
    server.push({ ...snapshot, run: { ...run, runId: name, worktreePath } });
    await expect.element(page.getByText(worktreePath, { exact: true }).first()).toBeInTheDocument();
    const offered = enabledCommands();
    const refused = offered.filter((command) => !accepts.some((accepted) => accepted === command));
    if (refused.length > 0) dead.push(`${name}: refused ${refused.join()}`);
    if (offered.length === refused.length) dead.push(`${name}: no way out`);
    // Rebuilding keeps the choices, so a stop that cannot be retried must not leave only discard.
    if (run.stop?.action === "none" && !offered.includes("rebuild")) {
      dead.push(`${name}: no rebuild`);
    }
  }

  expect(dead).toEqual([]);
});

it("offers rebuild beside the line when a pushed merge cannot be retried", async () => {
  const state = STOP_STATES.find(({ name }) => name === "stopped-ship-ready-none");
  await using _app = await setup({ ...mergeFixtures.stopped.snapshot, run: state!.run });

  await expect.element(page.getByText(/Trying again does not help here/)).toBeVisible();
  await expect.element(button("Rebuild the merge")).toBeEnabled();
});

it("lists a git stop after AI work and offers Try again, not the AI's way on", async () => {
  const { run } = STOP_STATES.find(({ name }) => name === "stopped-ai-git-retry")!;
  await using _app = await setup({ ...mergeFixtures.stopped.snapshot, run });

  for (const line of run.stop!.lines) {
    await expect.element(page.getByText(line, { exact: true })).toBeVisible();
  }
  await expect.element(button("Try again")).toBeEnabled();
  expect(button("Let AI continue").elements()).toHaveLength(0);
});

it("announces a second question even though the headline is the same", async () => {
  const { snapshot } = mergeFixtures["ai-two-requests"];
  const run = snapshot.run!;
  const [first, second] = run.ai!.requests;
  const server = movingSubscription(snapshot);
  await using _app = await setup(snapshot, server.subscription);
  const announcement = page.getByRole("status", { name: "Merge status" });
  await expect.element(announcement).toHaveTextContent(`AI has a question. ${first!.text}`);

  const answered = { ...first!, answer: { value: "Yes, use upstream's", at: run.updatedAt } };
  server.push({ ...snapshot, run: { ...run, ai: { ...run.ai!, requests: [answered, second!] } } });

  await expect.element(announcement).toHaveTextContent(`AI has a question. ${second!.text}`);
});

it("says who decided a merge of one item in the singular", async () => {
  const { snapshot } = mergeFixtures["self-merged"];
  const run = snapshot.run!;
  await using _app = await setup({ ...snapshot, run: { ...run, items: run.items.slice(0, 1) } });

  await expect.element(page.getByText("You decided everything yourself")).toBeVisible();
  await expect.element(page.getByText("1 decision is yours.")).toBeVisible();
  await expect.element(page.getByText("1 item has a recorded result.")).toBeVisible();
});

it("says every decision is yours on a self-decided merge", async () => {
  await using _app = await setup(mergeFixtures["self-merged"].snapshot);

  await expect.element(page.getByText("You decided everything yourself")).toBeVisible();
  await expect.element(page.getByText("All 5 decisions are yours.")).toBeVisible();
});

const EDITOR = "Your change: Place the retry guard";

/** The AI step with one item the user kept and still writes. */
function yoursToWrite() {
  const item = decideItems.find((candidate) => candidate.path === "src/rewritten.ts")!;
  const placed: Item = {
    ...item,
    changes: item.changes.map((change) => ({ ...change, choice: "custom" })),
    decision: { by: "you", choice: "custom", result: "sha", at: "2026-12-27T08:00:00.000Z" },
  };
  return makeDecideRun({
    step: "ai",
    items: [placed],
    ai: { ...mergeFixtures["ai-working"].snapshot.run!.ai!, requests: [] },
  });
}

async function setupWriting() {
  const run = yoursToWrite();
  const project = forkProject();
  const first = decideSnapshot({ ...run, projectId: project.id, runId: `write-${project.id}` });
  const server = movingSubscription(first);
  const app = await setup(first, server.subscription);
  app.stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.itemContent, () =>
      Effect.sync(() => contentFor("src/rewritten.ts")),
    ),
  );
  return { app, server, first, run: first.run! };
}

it("leaves the focus in the text being typed when a question arrives", async () => {
  const { app, server, first, run } = await setupWriting();
  await using _app = app;
  successfulCommand(app.stack, UPSTREAM_MERGE_WS_METHODS.decide);
  const editor = page.getByRole("textbox", { name: EDITOR });
  await editor.fill("const kept = 1;");
  await expect.element(editor).toHaveFocus();

  const ai = mergeFixtures["ai-question"].snapshot.run!.ai!;
  server.push({ ...first, run: { ...run, revision: 2, ai } });
  await expect.element(page.getByText("AI has a question.").first()).toBeInTheDocument();

  await expect.element(editor).toHaveFocus();
  await userEvent.keyboard("2");
  await expect.element(editor).toHaveValue("const kept = 1;2");
});

it("does not claim nothing is lost while a choice is not saved", async () => {
  const { app, server, first, run } = await setupWriting();
  await using _app = app;
  app.stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.decide, () =>
      Effect.fail(new MergeFailure({ code: "invalid_state", message: "The item moved on." })),
    ),
  );
  await page.getByRole("textbox", { name: EDITOR }).fill("const kept = 1;");
  await userEvent.tab();
  await expect.element(page.getByText("The item moved on.").first()).toBeInTheDocument();

  server.push({ ...first, run: { ...run, revision: 2, status: "interrupted" } });

  await expect
    .element(page.getByText(/src\/rewritten.ts has text that is not saved/))
    .toBeVisible();
  await expect.element(page.getByText(/Nothing is lost/)).not.toBeInTheDocument();
});

it.each([
  { name: "main-moved", press: "Rebuild the merge", folder: "old folder" },
  { name: "merged", press: "Close this merge", folder: "merge folder" },
  // The folder is already gone, so closing deletes nothing.
  { name: "discard-gone", press: "Close this merge", folder: null },
] as const)(
  "says what the click deletes beside $press on $name",
  async ({ name, press, folder }) => {
    await using _app = await setup(mergeFixtures[name].snapshot);
    await page.viewport(420, 800);
    await expect.element(button(press)).toBeVisible();
    const sentence = page.getByText(/Files that \.gitignore hides, such as \.env\.local/);
    if (folder === null) {
      await expect.element(sentence).not.toBeInTheDocument();
      return;
    }
    await expect.element(sentence).toMatchTextContent(`are deleted with the ${folder}.`);
    sentence.element().scrollIntoView({ block: "nearest" });
    await expect.element(sentence).toBeInViewport({ ratio: 1 });
  },
);

/** Labels that send a command and are not stop exits. */
const OTHER_COMMAND_LABELS: ReadonlySet<string> = new Set([
  "Continue to checks",
  "Discard merge work",
  "Close this merge",
  "Cancel",
  "Ask AI to fix both",
  "Ask AI to fix all 3",
]);
/** These open the discard question and send nothing. */
const REVIEW_LABELS: ReadonlySet<string> = new Set(["Discard", "Discard merge"]);

function commandButtons(): HTMLButtonElement[] {
  return [...document.querySelectorAll("button")].filter((element) => {
    const label = element.textContent?.trim() ?? "";
    if (element.disabled || REVIEW_LABELS.has(label)) return false;
    // The decide screen has a button of the same name that only opens the handoff review.
    if (/^Hand \d+ items? to AI$/.test(label)) {
      return document.body.textContent?.includes("hand the rest to AI") === true;
    }
    return label in COMMAND_LABELS || OTHER_COMMAND_LABELS.has(label);
  });
}

it("sends each command button of every screen once and keeps it shut until the run moves", async () => {
  const { snapshot } = mergeFixtures.stopped;
  const server = movingSubscription(snapshot);
  await using app = await setup(snapshot, server.subscription);
  const sent: string[] = [];
  for (const [name, method] of Object.entries(UPSTREAM_MERGE_WS_METHODS)) {
    if (["subscribe", "itemContent", "stopOutput", "markSeen"].includes(name)) continue;
    app.stack.use(
      answerRpc(method, () => {
        sent.push(name);
        return Effect.succeed({ runId: "run-1", revision: 2 });
      }),
    );
  }
  const reopened: string[] = [];
  const pressed: string[] = [];
  // A push before the page subscribed would be lost.
  await expect.element(button("Try again")).toBeVisible();

  for (const [name, { snapshot: screen, review }] of Object.entries(mergeFixtures)) {
    if (screen.run === null || screen.run.status === "closed") continue;
    closeReview();
    const worktreePath = `/work/${name}`;
    server.push({ ...screen, run: { ...screen.run, runId: name, worktreePath } });
    if (review !== null) openReview(review, name);
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(
        name === "discard-gone" ? "The merge is gone" : worktreePath,
      ),
    );
    const pressedHere: HTMLButtonElement[] = [];
    for (const element of commandButtons()) {
      if (!element.isConnected || element.disabled) continue;
      const before = sent.length;
      const label = element.textContent?.trim() ?? "";
      element.click();
      element.click();
      await vi.waitFor(() => expect(sent.length, `${name}: ${label}`).toBeGreaterThan(before));
      pressed.push(`${name}: ${label}`);
      pressedHere.push(element);
    }
    // An unrelated save: the answers have landed and the run has not moved.
    const saved = `/saved/${name}`;
    server.push({ ...screen, run: { ...screen.run, runId: name, worktreePath: saved } });
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(
        name === "discard-gone" ? "The merge is gone" : saved,
      ),
    );
    for (const element of pressedHere) {
      if (element.isConnected && !element.disabled)
        reopened.push(`${name}: ${element.textContent}`);
    }
  }

  expect(reopened).toEqual([]);
  expect(sent).toHaveLength(pressed.length);
  expect(new Set(sent)).toContain("continueToChecks");
  expect(new Set(sent)).toContain("continueRun");
});

const withActivity = (name: keyof typeof mergeFixtures, overrides: Partial<Run> = {}): Snapshot => {
  const { snapshot } = mergeFixtures[name];
  return { ...snapshot, run: { ...snapshot.run!, activity: rebuiltActivity, ...overrides } };
};
const important = () => page.getByRole("note");
const activity = () => page.getByRole("region", { name: "Activity" });
const linesIn = (locator: Locator) =>
  locator
    .getByRole("listitem")
    .elements()
    .map((line) => line.querySelector("p")!.textContent);

it("shows what a rebuild saved without a click, and the whole history by keyboard", async () => {
  await using app = await setup(withActivity("decide"));
  const copied: string[] = [];
  using _clipboard = vi.spyOn(navigator.clipboard, "writeText").mockImplementation(async (text) => {
    copied.push(text);
  });
  const texts = rebuiltActivity.map(({ text }) => text);

  await expect.element(important().getByText(/Not carried over, check it/)).toBeInTheDocument();
  expect(linesIn(important())).toEqual([texts[12], ...texts.slice(1, 5).toReversed()]);
  const box = important().element();
  const stage = page.getByRole("heading", { name: "Your decisions" });
  expect(box.compareDocumentPosition(stage.element())).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(box.getBoundingClientRect().height).toBeLessThanOrEqual(300);
  await expect.element(stage).toBeInViewport({ ratio: 1 });
  await userEvent.hover(box.querySelector("time")!);
  await expect.element(page.getByText(/^December 27, 2026/)).toBeVisible();

  const copy = important()
    .getByRole("button", { name: `Copy ${keptBranch}` })
    .first();
  (copy.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(copied).toEqual([keptBranch]));

  const history = activity().getByRole("button", { name: "Activity", exact: true });
  await expect.element(history).toHaveAttribute("aria-expanded", "false");
  (history.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(history).toHaveAttribute("aria-expanded", "true");
  expect(linesIn(activity())).toEqual(texts.toReversed());
  await app[Symbol.asyncDispose]();

  await using nothingMore = await setup(
    withActivity("decide", { activity: rebuiltActivity.slice(1, 5) }),
  );
  await expect.element(important()).toBeVisible();
  await expect.element(activity()).not.toBeInTheDocument();
  await nothingMore[Symbol.asyncDispose]();

  await using _quiet = await setup(mergeFixtures.decide.snapshot);
  await expect.element(page.getByRole("navigation", { name: "Merge steps" })).toBeVisible();
  await expect.element(important()).not.toBeInTheDocument();
  await expect.element(activity()).not.toBeInTheDocument();
});

it("copies a selected line as the one line it is, also around the branch", async () => {
  const command = `Not carried over: seams.json. To take it, run: git -C "/work/app" checkout ${keptBranch} -- plusplus/seams.json`;
  const entry = { at: "2026-12-27T09:00:00.000Z", by: "app", text: command } as const;
  await using _app = await setup(withActivity("decide", { activity: [...rebuiltActivity, entry] }));
  await expect.element(important().getByText(/To take it, run/)).toBeInTheDocument();

  const selected = [...important().element().querySelectorAll("li p")].map((line) => {
    const selection = getSelection()!;
    selection.selectAllChildren(line);
    return selection.toString();
  });

  const texts = rebuiltActivity.map(({ text }) => text);
  expect(selected).toEqual([command, texts[12], ...texts.slice(1, 5).toReversed()]);
});

it("drops a line about a step once the step is over, and shows a repeated one once", async () => {
  const label = rebuiltActivity[12]!;
  const repeated = [...rebuiltActivity, { ...rebuiltActivity[1]!, at: "2026-12-27T09:00:00.000Z" }];
  const first = withActivity("ship-ci", { activity: repeated });
  const server = movingSubscription(first);
  await using _app = await setup(first, server.subscription);
  await expect.element(important().getByText(label.text)).toBeInTheDocument();
  expect(linesIn(important()).filter((text) => text === rebuiltActivity[1]!.text)).toHaveLength(1);

  server.push(withActivity("merged", { stepStartedAt: "2026-12-27T09:00:00.000Z" }));

  await expect.element(important().getByText(label.text)).not.toBeInTheDocument();
  await expect.element(important().getByText(/old merge folder is saved/)).toBeVisible();
});

it.each(["stopped", "discard", "discard-removing", "removal-failed"] as const)(
  "still names the branch with saved work on %s",
  async (name) => {
    await using _app = await setup(withActivity(name));
    if (name === "discard") openReview("discard", "run-1");
    await expect.element(important().getByText(/old merge folder is saved/)).toBeVisible();
  },
);

it.each(["merged", "outside", "discard-gone"] as const)(
  "never shows Close on %s without the branch beside it",
  async (name) => {
    await using _app = await setup(withActivity(name));
    await page.viewport(420, 800);
    await expect.element(important().getByText(/old merge folder is saved/)).toBeVisible();
    const close = button("Close this merge");
    close.element().scrollIntoView({ block: "nearest" });

    await expect.element(close).toBeInViewport({ ratio: 1 });
    const line = page.getByText(/old merge folder is saved/).last();
    await expect.element(line).toBeInViewport({ ratio: 1 });
    await expect
      .element(line.getByRole("button", { name: `Copy ${keptBranch}` }))
      .toBeInViewport({ ratio: 1 });
  },
);
