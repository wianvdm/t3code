// oxlint-disable t3code/no-mock-soup-in-tests -- only the socket driver is replaced; commands cross the real RPC boundary.
import { AuthOrchestrationReadScope } from "@t3tools/contracts";
import {
  MergeFailure,
  UPSTREAM_MERGE_WS_METHODS,
  type Check,
  type Run,
  type RunRevision,
  type Snapshot,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { newProjectId } from "~/lib/utils";
import { appAtomRegistry, AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import {
  answerRpc,
  installFakeEnvironment,
  type FakeDriver,
} from "../../../../test/fakeEnvironment";
import { render } from "../../../../test/render";
import { FORK_REPOSITORY } from "../../upstreamRelease.logic";
import { mergeFixtures } from "../mergeFixtures";
import { closeReview, useMerge } from "../mergeState";
import { CommitStage, Banner as CommitBanner } from "./CommitStage";
import { MergedStage, Banner as MergedBanner } from "./MergedStage";
import { ShipStage, Banner as ShipBanner } from "./ShipStage";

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

const SHA = "abcdef1234567890abcdef1234567890abcdef12";
const OTHER_SHA = "1234567890abcdef1234567890abcdef12345678";
const FORK_SHA = "fork1234567890abcdef1234567890abcdef123456";
const UPSTREAM_SHA = "upstream567890abcdef1234567890abcdef123456";
const SHORT_SHA = SHA.slice(0, 10);
const TIME = "2026-12-27T08:00:00.000Z";
const button = (name: string) => page.getByRole("button", { name, exact: true });

const mergeCommit = {
  sha: SHA,
  parents: [FORK_SHA, UPSTREAM_SHA],
  tree: "tree1234567890abcdef1234567890abcdef123456",
} as const;

function requiredChecks(state: Check["state"]): Check[] {
  return ["Check", "Agent context budget", "Fork Boundaries"].map((label, index) => ({
    id: `required-${index}`,
    label,
    state,
    startedAt: TIME,
    ...(state === "running" || state === "queued" ? {} : { endedAt: TIME }),
    findings: [],
    ...(state === "failed" ? { url: `https://example.invalid/check/${index}` } : {}),
  }));
}

function StageHarness() {
  const merge = useMerge();
  if (merge.source.state !== "ready" || merge.source.snapshot.run === null) return null;
  const run = merge.source.snapshot.run;
  const props = { run, view: merge.view, selectedPath: null, onSelectPath: () => {} };
  if (merge.view.screen === "complete" || merge.view.screen === "self-complete") {
    return (
      <>
        <CommitBanner {...props} />
        <CommitStage {...props} />
      </>
    );
  }
  if (["merged", "self-merged", "outside"].includes(merge.view.screen)) {
    return (
      <>
        <MergedBanner {...props} />
        <MergedStage {...props} />
      </>
    );
  }
  return (
    <>
      <ShipBanner {...props} />
      <ShipStage {...props} />
    </>
  );
}

interface SentCommand {
  readonly method: string;
  readonly input: unknown;
}

async function setup(
  fixtureName: keyof typeof mergeFixtures,
  overrides: Partial<Run> = {},
  options: { readonly readOnly?: boolean } = {},
) {
  closeReview();
  const projectId = newProjectId();
  const base = mergeFixtures[fixtureName].snapshot.run;
  if (base === null) throw new Error(`Fixture ${fixtureName} has no run`);
  const runId = `run-${projectId}`;
  let current: Snapshot = {
    ...mergeFixtures[fixtureName].snapshot,
    run: { ...base, ...overrides, projectId, runId },
  };
  const subscribers = new Set<Queue.Queue<Snapshot>>();
  const sent: SentCommand[] = [];
  const stack = new AsyncDisposableStack();
  const project = {
    id: projectId,
    title: "fork",
    repositoryIdentity: {
      canonicalKey: `github.com/${FORK_REPOSITORY.toLowerCase()}`,
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://example.invalid/repository",
      },
    },
  };
  await page.viewport(1000, 900);
  localStorage.setItem("t3code:upstream-merge-preview", "1");
  stack.defer(() => localStorage.removeItem("t3code:upstream-merge-preview"));
  stack.use(installFakeEnvironment([], { extraProjects: [project] }));
  stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.subscribe, () =>
      Stream.unwrap(
        Effect.gen(function* () {
          const queue = yield* Queue.unbounded<Snapshot>();
          yield* Queue.offer(queue, current);
          subscribers.add(queue);
          yield* Effect.addFinalizer(() => Effect.sync(() => subscribers.delete(queue)));
          return Stream.fromQueue(queue);
        }),
      ),
    ),
  );
  stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.itemContent, () =>
      Effect.succeed({
        path: "src/file-1.ts",
        changes: [],
        result: "const fixed = true;\n",
        binary: false,
        tooLarge: false,
      }),
    ),
  );
  if (options.readOnly === true) {
    appAtomRegistry.reset();
    answerWithReadOnlySession(stack);
  }
  stack.use(
    await render(
      <AppAtomRegistryProvider>
        <div className="@container/merge">
          <StageHarness />
        </div>
      </AppAtomRegistryProvider>,
    ),
  );
  const publish = (edit: (run: Run) => Run) => {
    const run = current.run;
    if (run === null) throw new Error("No current run");
    current = { ...current, run: edit(run) };
    for (const queue of subscribers) Queue.offerUnsafe(queue, current);
  };
  const answer = (
    method: string,
    handler: (input: never) => RunRevision | Effect.Effect<RunRevision, MergeFailure>,
  ) => {
    stack.use(
      answerRpc(method, (input: never) => {
        sent.push({ method, input });
        const result = handler(input);
        return Effect.isEffect(result) ? result : Effect.succeed(result);
      }),
    );
  };
  const advance = (method: string, edit: (run: Run) => Run) => {
    answer(method, (input: { readonly runId: string }) => {
      publish((run) => ({ ...edit(run), revision: run.revision + 1 }));
      return { runId: input.runId, revision: current.run?.revision ?? 1 };
    });
  };
  return {
    runId,
    sent,
    publish,
    answer,
    advance,
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

function answerWithReadOnlySession(stack: AsyncDisposableStack) {
  const fakeFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const response = await fakeFetch(input, init);
    const url = input instanceof Request ? input.url : String(input);
    if (!url.endsWith("/api/auth/session")) return response;
    return Response.json({ ...(await response.json()), scopes: [AuthOrchestrationReadScope] });
  };
  stack.defer(() => {
    globalThis.fetch = fakeFetch;
    // The next test must not read the read-only session this one cached.
    appAtomRegistry.reset();
  });
}

async function expectStageWithoutOverflow() {
  const stage = page.getByRole("heading").first().element().closest("section");
  expect(stage).not.toBeNull();
  expect(stage?.scrollWidth).toBeLessThanOrEqual(stage?.clientWidth ?? 0);
}

it("walks continue, push, open and merge as one RPC each with the sha on screen", async () => {
  await using app = await setup("complete", { commit: mergeCommit });
  app.advance(UPSTREAM_MERGE_WS_METHODS.continueToShip, (run) => ({
    ...run,
    step: "ship",
    ship: { stage: "push", requiredChecks: [] },
  }));
  app.advance(UPSTREAM_MERGE_WS_METHODS.push, (run) => ({
    ...run,
    ship: { stage: "open-pr", pushedSha: SHA, requiredChecks: [] },
    facts: { ...run.facts, "branch-pushed": { state: "yes" } },
  }));
  app.advance(UPSTREAM_MERGE_WS_METHODS.openPullRequest, (run) => ({
    ...run,
    ship: {
      stage: "ci",
      pushedSha: SHA,
      prNumber: 17,
      prUrl: "https://example.invalid/pull/17",
      openedAt: TIME,
      requiredChecks: requiredChecks("running"),
    },
    facts: { ...run.facts, "pr-open": { state: "yes" } },
  }));
  app.advance(UPSTREAM_MERGE_WS_METHODS.mergeIntoMain, (run) => ({
    ...run,
    step: "land",
    status: "done",
    ship: { ...run.ship!, stage: "ready", mergedAt: TIME },
    facts: { ...run.facts, "tag-in-main": { state: "yes" } },
  }));

  await expect.element(button("Continue to push and PR")).toBeVisible();
  expect(app.sent).toEqual([]);
  await userEvent.dblClick(button("Continue to push and PR"));
  await expect.element(button("Push the branch")).toBeVisible();
  await expect.element(page.getByText(SHORT_SHA, { exact: true }).last()).toBeVisible();

  await userEvent.dblClick(button("Push the branch"));
  await expect.element(button("Open the pull request")).toBeVisible();
  await expect
    .element(page.getByText("Next. Then the pull request is read from GitHub."))
    .toBeVisible();
  expect(app.sent).toHaveLength(2);

  await userEvent.dblClick(button("Open the pull request"));
  await expect.element(button("Merge into main")).toBeDisabled();
  await expect.element(page.getByText("PR #17 opened at 10:00 SAST.")).toBeVisible();
  expect(app.sent).toHaveLength(3);

  app.publish((run) => ({
    ...run,
    revision: run.revision + 1,
    ship: { ...run.ship!, stage: "ready", requiredChecks: requiredChecks("passed") },
    facts: { ...run.facts, "ci-green": { state: "yes" } },
  }));
  await expect.element(button("Merge into main")).toBeEnabled();
  expect(app.sent).toHaveLength(3);
  await userEvent.dblClick(button("Merge into main"));

  await expect.element(button("Close this merge")).toBeVisible();
  expect(app.sent).toEqual([
    { method: UPSTREAM_MERGE_WS_METHODS.continueToShip, input: { runId: app.runId } },
    { method: UPSTREAM_MERGE_WS_METHODS.push, input: { runId: app.runId, sha: SHA } },
    { method: UPSTREAM_MERGE_WS_METHODS.openPullRequest, input: { runId: app.runId } },
    { method: UPSTREAM_MERGE_WS_METHODS.mergeIntoMain, input: { runId: app.runId, sha: SHA } },
  ]);
});

it("sends nothing when another client moves a focused shipping button", async () => {
  await using app = await setup("ship-ci", {
    commit: mergeCommit,
    ship: {
      stage: "ci",
      pushedSha: SHA,
      prNumber: 17,
      openedAt: TIME,
      requiredChecks: requiredChecks("running"),
    },
  });
  app.answer(UPSTREAM_MERGE_WS_METHODS.mergeIntoMain, (input: { readonly runId: string }) => ({
    runId: input.runId,
    revision: 2,
  }));
  button("Merge into main").element().focus();
  app.publish((run) => ({
    ...run,
    revision: run.revision + 1,
    ship: { ...run.ship!, stage: "ready", requiredChecks: requiredChecks("passed") },
  }));
  await expect.element(button("Merge into main")).toBeEnabled();
  expect(app.sent).toEqual([]);
});

it.each([
  { name: "CI running", checks: requiredChecks("running"), pushedSha: SHA },
  { name: "a missing check", checks: requiredChecks("passed").slice(0, 2), pushedSha: SHA },
  { name: "a skipped check", checks: requiredChecks("skipped"), pushedSha: SHA },
  { name: "a failed check", checks: requiredChecks("failed"), pushedSha: SHA },
  { name: "another sha", checks: requiredChecks("passed"), pushedSha: OTHER_SHA },
])("keeps Merge into main disabled with $name", async ({ checks, pushedSha }) => {
  await using _app = await setup("ship-merge", {
    commit: mergeCommit,
    ship: { stage: "ready", pushedSha, prNumber: 17, requiredChecks: checks },
  });
  await expect.element(button("Merge into main")).toBeVisible();
  await expect.element(button("Merge into main")).toBeDisabled();
});

it("continues from the repository-proven local commit without pushing", async () => {
  await using app = await setup("complete", { commit: mergeCommit });
  app.answer(UPSTREAM_MERGE_WS_METHODS.continueToShip, (input: { readonly runId: string }) => ({
    runId: input.runId,
    revision: 2,
  }));
  await expect.element(page.getByRole("heading", { name: "Merged locally" })).toBeVisible();
  await expect.element(page.getByText(SHORT_SHA, { exact: true }).first()).toBeVisible();
  await expect
    .element(page.getByText(new RegExp(`Parents: ${FORK_SHA.slice(0, 10)}`)))
    .toBeVisible();
  await expect.element(page.getByText("No conflicts left", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Branch pushed", { exact: true })).not.toBeInTheDocument();

  await userEvent.dblClick(button("Continue to push and PR"));
  expect(app.sent).toEqual([
    { method: UPSTREAM_MERGE_WS_METHODS.continueToShip, input: { runId: app.runId } },
  ]);
});

it("pushes a fix with the replacement sha on screen", async () => {
  await using app = await setup("push-fix", {
    commit: { ...mergeCommit, sha: OTHER_SHA },
    ship: { stage: "push-fix", pushedSha: SHA, requiredChecks: [] },
  });
  app.answer(UPSTREAM_MERGE_WS_METHODS.push, (input: { readonly runId: string }) => ({
    runId: input.runId,
    revision: 2,
  }));
  await expect.element(page.getByText(new RegExp(`Replaces ${SHORT_SHA}`))).toBeVisible();
  await expect
    .element(page.getByText(OTHER_SHA.slice(0, 10), { exact: true }).last())
    .toBeVisible();
  await userEvent.dblClick(button("Push the fix"));
  expect(app.sent).toEqual([
    { method: UPSTREAM_MERGE_WS_METHODS.push, input: { runId: app.runId, sha: OTHER_SHA } },
  ]);
});

it("reopens a closed pull request and allows discard again", async () => {
  await using app = await setup("pr-closed", {
    commit: mergeCommit,
    ship: { stage: "pr-closed", pushedSha: SHA, prNumber: 17, requiredChecks: [] },
  });
  app.answer(UPSTREAM_MERGE_WS_METHODS.openPullRequest, (input: { readonly runId: string }) => ({
    runId: input.runId,
    revision: 2,
  }));
  await expect.element(page.getByText("Discard is allowed again.", { exact: true })).toBeVisible();
  await userEvent.dblClick(button("Open the pull request"));
  expect(app.sent).toEqual([
    { method: UPSTREAM_MERGE_WS_METHODS.openPullRequest, input: { runId: app.runId } },
  ]);
});

it("shows every post-push user command once, without a source fix action", async () => {
  const workflow = "gh workflow disable example.yml";
  const budget = "gh pr edit 17 --add-label agent-context-increase";
  const finding = {
    path: "src/verwaltungszusammenfassungskomponente/mit-einem-sehr-langen-dateinamen.ts",
    message:
      "Disable the example workflow before pushing more changes. Verwaltungszusammenfassungskomponentenprüfungsanweisung.",
    userOnly: true,
    commands: [workflow],
  };
  await using _app = await setup("ship-pr", {
    commit: mergeCommit,
    checks: {
      state: "passed",
      results: [{ ...requiredChecks("passed")[0]!, findings: [finding] }],
    },
    ship: {
      stage: "open-pr",
      pushedSha: SHA,
      requiredChecks: [
        { ...requiredChecks("passed")[0]!, findings: [finding] },
        {
          ...requiredChecks("passed")[1]!,
          findings: [{ message: "The context budget grew.", userOnly: true, commands: [budget] }],
        },
      ],
    },
  });
  await expect.element(page.getByText(workflow, { exact: true })).toBeVisible();
  await expect.element(page.getByText(budget, { exact: true })).toBeVisible();
  expect(page.getByText(workflow, { exact: true }).elements()).toHaveLength(1);
  expect(page.getByText(budget, { exact: true }).elements()).toHaveLength(1);
  await expect.element(button("Fix it here")).not.toBeInTheDocument();
  await expect.element(button("Ask AI to fix them")).not.toBeInTheDocument();
  for (const width of [420, 800, 801]) {
    await page.viewport(width, 900);
    await expectStageWithoutOverflow();
  }
});

it("keeps a push refusal in full, restarts once and never repeats push by itself", async () => {
  const lines = ["error: push refused by the remote", "fatal: the shown branch moved"];
  await using app = await setup("push-refused", {
    commit: mergeCommit,
    stop: { step: "ship", code: "github", lines, action: "retry", hasOutput: false },
  });
  app.advance(UPSTREAM_MERGE_WS_METHODS.continueRun, (run) => {
    const { stop: _stop, ...rest } = run;
    return {
      ...rest,
      status: "waiting",
      ship: { stage: "push", requiredChecks: [] },
    };
  });
  await expect.element(page.getByText(lines[0]!, { exact: true })).toBeVisible();
  await expect.element(page.getByText(lines[1]!, { exact: true })).toBeVisible();
  await userEvent.dblClick(button("Try again"));
  await expect.element(button("Push the branch")).toBeVisible();
  expect(app.sent).toEqual([
    { method: UPSTREAM_MERGE_WS_METHODS.continueRun, input: { runId: app.runId } },
  ]);
});

it("offers rebuild with choices kept after main moved", async () => {
  await using app = await setup("main-moved", { commit: mergeCommit });
  app.advance(UPSTREAM_MERGE_WS_METHODS.rebuild, (run) => ({
    ...run,
    status: "removing",
    removal: { reason: "rebuild", stage: "stop-work", from: { step: "ship", status: "stopped" } },
  }));
  await expect.element(page.getByText("Your choices are kept.")).toBeVisible();
  await userEvent.dblClick(button("Rebuild the merge"));
  expect(app.sent).toEqual([
    { method: UPSTREAM_MERGE_WS_METHODS.rebuild, input: { runId: app.runId } },
  ]);
});

it("shows linked CI failures and offers both fix paths", async () => {
  const checks = requiredChecks("failed").map((check, index) => ({
    ...check,
    findings:
      index === 0
        ? [{ path: "src/file-1.ts", line: 4, message: "A fake CI failure with a source path." }]
        : [{ message: `Fake CI failure ${index}` }],
  }));
  await using app = await setup("ci-failed", {
    commit: mergeCommit,
    items: mergeFixtures.complete.snapshot.run!.items,
    ship: { stage: "ci-failed", pushedSha: SHA, prNumber: 17, requiredChecks: checks },
  });
  app.answer(UPSTREAM_MERGE_WS_METHODS.askAiToFix, (input: { readonly runId: string }) => ({
    runId: input.runId,
    revision: 2,
  }));
  await expect
    .element(page.getByRole("link", { name: "Open the log" }).first())
    .toHaveAttribute("href", "https://example.invalid/check/0");
  await expect.element(page.getByRole("heading", { name: "Fix it here" })).toBeVisible();
  await userEvent.dblClick(button("Ask AI to fix them"));
  expect(app.sent).toEqual([
    { method: UPSTREAM_MERGE_WS_METHODS.askAiToFix, input: { runId: app.runId } },
  ]);
});

it("shows a context-budget command once and offers no source fix", async () => {
  const command = "gh pr edit 17 --add-label agent-context-increase";
  const checks = requiredChecks("passed").map((check, index) =>
    index === 1
      ? {
          ...check,
          state: "failed" as const,
          findings: [{ message: "The context budget grew.", userOnly: true, commands: [command] }],
        }
      : check,
  );
  await using _app = await setup("ci-failed", {
    commit: mergeCommit,
    ship: { stage: "ci-failed", pushedSha: SHA, prNumber: 17, requiredChecks: checks },
  });
  await expect.element(page.getByText(command, { exact: true })).toBeVisible();
  expect(page.getByText(command, { exact: true }).elements()).toHaveLength(1);
  await expect.element(button("Fix it here")).not.toBeInTheDocument();
  await expect.element(button("Ask AI to fix them")).not.toBeInTheDocument();
});

it("closes a merged run once and keeps the full close refusal", async () => {
  const message =
    "error: origin/main does not reach the shown commit\ngit branch example abcdef1234";
  await using app = await setup("merged", { commit: mergeCommit });
  app.answer(UPSTREAM_MERGE_WS_METHODS.close, () =>
    Effect.fail(new MergeFailure({ code: "operation_failed", message })),
  );
  await expect.element(button("Discard merge work")).not.toBeInTheDocument();
  await expect.element(button("Push the branch")).not.toBeInTheDocument();
  await userEvent.dblClick(button("Close this merge"));
  await expect.element(page.getByRole("alert").getByText(message, { exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("alert").getByRole("button", { name: "Copy the message" }))
    .toBeVisible();
  expect(app.sent).toEqual([
    { method: UPSTREAM_MERGE_WS_METHODS.close, input: { runId: app.runId } },
  ]);
});

it("reads outside facts in all four states and only offers Close", async () => {
  await using _app = await setup("outside", {
    commit: mergeCommit,
    facts: {
      "no-conflicts": { state: "unknown" },
      "checks-pass": { state: "failed" },
      "merge-commit": { state: "yes" },
      "branch-pushed": { state: "no" },
      "pr-open": { state: "no", evidence: "No pull request was found." },
      "ci-green": { state: "failed", evidence: "A required check broke." },
      "tag-in-main": { state: "yes", evidence: "The server's own words." },
    },
  });
  await expect.element(page.getByText("Finished outside the app", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Unknown", { exact: true }).first()).toBeInTheDocument();
  await expect.element(page.getByText("Failed", { exact: true }).first()).toBeInTheDocument();
  await expect.element(page.getByText("Yes", { exact: true }).first()).toBeInTheDocument();
  await expect.element(page.getByText("A required check broke.", { exact: true })).toBeVisible();
  await expect.element(page.getByText("No pull request was found.")).toBeVisible();
  await expect.element(page.getByText(/^Git reaches .+ from origin\/main\.$/)).toBeVisible();
  await expect.element(page.getByText("The server's own words.")).not.toBeInTheDocument();
  await expect.element(page.getByText("Not found for this merge.").first()).toBeVisible();
  await expect.element(page.getByText(/Will read/)).not.toBeInTheDocument();
  await expect.element(button("Close this merge")).toBeVisible();
  await expect.element(button("Discard merge work")).not.toBeInTheDocument();
  for (const width of [420, 800, 801]) {
    await page.viewport(width, 900);
    await expectStageWithoutOverflow();
  }
});

it("disables shipping commands without operate permission", async () => {
  await using _app = await setup(
    "ship-push",
    { commit: mergeCommit, ship: { stage: "push", requiredChecks: [] } },
    { readOnly: true },
  );
  await expect.element(button("Push the branch")).toBeDisabled();
});

it("keeps the server's evidence for a passed fact whose data the run lacks", async () => {
  await using app = await setup("outside");
  app.publish(({ commit: _commit, ship: _ship, ...run }) => ({
    ...run,
    revision: run.revision + 1,
    facts: {
      ...run.facts,
      "merge-commit": { state: "yes", evidence: "Found on origin/main." },
      "pr-open": { state: "yes", evidence: "Merged without the app." },
    },
  }));
  await expect.element(page.getByText("Found on origin/main.", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Merged without the app.", { exact: true })).toBeVisible();
});

it("offers Ask AI for failed CI checks that carry only a log, with refusals beside it", async () => {
  await using app = await setup("ci-failed", {
    commit: mergeCommit,
    ship: {
      stage: "ci-failed",
      pushedSha: SHA,
      prNumber: 17,
      requiredChecks: requiredChecks("failed"),
    },
  });
  app.answer(UPSTREAM_MERGE_WS_METHODS.askAiToFix, () =>
    Effect.fail(new MergeFailure({ code: "operation_failed", message: "AI could not start." })),
  );
  await expect.element(button("Ask AI to fix them")).toBeVisible();
  await expect.element(button("Fix it here")).not.toBeInTheDocument();
  await expect.element(page.getByRole("heading", { name: "Fix it here" })).not.toBeInTheDocument();
  await userEvent.dblClick(button("Ask AI to fix them"));
  await expect.element(page.getByRole("alert")).toHaveTextContent("AI could not start.");
  const steps = page.getByRole("heading", { name: "Steps" }).element().closest("section");
  expect(steps?.contains(page.getByRole("alert").element())).toBe(false);
  expect(app.sent).toEqual([
    { method: UPSTREAM_MERGE_WS_METHODS.askAiToFix, input: { runId: app.runId } },
  ]);
});

it("keeps the open pull request done while a fix waits to be pushed", async () => {
  await using _app = await setup("push-fix", {
    commit: { ...mergeCommit, sha: OTHER_SHA },
    ship: {
      stage: "push-fix",
      pushedSha: SHA,
      prNumber: 17,
      openedAt: TIME,
      requiredChecks: [],
    },
  });
  await expect.element(page.getByText("PR #17 opened at 10:00 SAST.")).toBeVisible();
  expect(page.getByText("Not yet.", { exact: true }).elements()).toHaveLength(2);
});

it.each([
  {
    screen: "push-refused" as const,
    ship: { stage: "push" as const, requiredChecks: [] },
    line: "Trying again does not help here. Rebuilding keeps your choices; discarding starts over.",
  },
  {
    screen: "merge-refused" as const,
    ship: { stage: "ready" as const, pushedSha: SHA, requiredChecks: requiredChecks("passed") },
    line: "Trying again does not help here. Rebuild the merge, or finish it outside the app; the result is read from the repository.",
  },
])("says what to do when $screen offers no retry", async ({ screen, ship, line }) => {
  const facts = mergeFixtures[screen].snapshot.run!.facts;
  await using _app = await setup(screen, {
    commit: mergeCommit,
    ship,
    facts: { ...facts, "branch-pushed": { state: screen === "push-refused" ? "no" : "yes" } },
    stop: { step: "ship", code: "github", lines: ["fatal: no"], action: "none", hasOutput: false },
  });
  await expect.element(page.getByText(line, { exact: true })).toBeVisible();
  await expect.element(button("Try again")).not.toBeInTheDocument();
  await expect.element(button("Rebuild the merge")).toBeEnabled();
});

it("shows when the pull request was merged and offers no second merge", async () => {
  await using _app = await setup("ship-merge", {
    commit: mergeCommit,
    ship: {
      stage: "ready",
      pushedSha: SHA,
      prNumber: 17,
      openedAt: TIME,
      mergedAt: "2026-12-27T08:30:00.000Z",
      requiredChecks: requiredChecks("passed"),
    },
  });
  await expect
    .element(page.getByText("Merged at 10:30 SAST, 30 minutes after opening."))
    .toBeVisible();
  await expect.element(page.getByText(/^Next\. Then origin\/main is read for /)).toBeVisible();
  await expect.element(button("Merge into main")).not.toBeInTheDocument();
});

it("leaves no empty foot under the steps once CI failed", async () => {
  await using _app = await setup("ci-failed");

  const steps = page.getByRole("heading", { name: "Steps" });
  await expect.element(steps).toBeVisible();
  const card = steps.element().closest("section")!;
  expect(card.children).toHaveLength(2);
});

it.each(["complete", "ship-push", "merged"] as const)(
  "keeps the answered questions under the %s page",
  async (fixture) => {
    const ai = mergeFixtures["ai-answered"].snapshot.run?.ai;
    if (ai === undefined) throw new Error("The answered fixture needs AI state");
    await using _app = await setup(fixture, { ai: { ...ai, state: "finished" } });

    await expect.element(page.getByText("AI questions and answers")).toBeVisible();
  },
);

it("says what a finished merge does not have, with Close at the top", async () => {
  const facts = mergeFixtures.outside.snapshot.run!.facts;
  await using _app = await setup("outside", {
    commit: mergeCommit,
    facts: {
      ...facts,
      "branch-pushed": { state: "no", evidence: "Origin has no merge branch." },
      "pr-open": { state: "no" },
      "ci-green": { state: "unknown" },
    },
  });

  await expect.element(page.getByText("Origin has no merge branch.")).toBeVisible();
  await expect.element(page.getByText("Not found for this merge.").first()).toBeVisible();
  expect(page.getByText("Not found for this merge.").all()).toHaveLength(2);
  await expect.element(page.getByText(/Will read/)).not.toBeInTheDocument();
  await expect.element(page.getByText("Not yet")).not.toBeInTheDocument();
  const close = button("Close this merge").element().getBoundingClientRect();
  const commit = page.getByText("Merge commit", { exact: true }).element();
  expect(close.bottom).toBeLessThan(commit.getBoundingClientRect().top);
});

it("says when origin and GitHub were last read beside the push", async () => {
  const facts = mergeFixtures["ship-push"].snapshot.run!.facts;
  await using _app = await setup("ship-push", {
    facts: {
      ...facts,
      "branch-pushed": { state: "no", checkedAt: "2026-12-27T08:00:00.000Z" },
      "tag-in-main": { state: "no", checkedAt: "2026-12-27T09:30:00.000Z" },
      "ci-green": { state: "unknown", checkedAt: "2026-12-27T09:00:00.000Z" },
    },
  });

  await expect.element(page.getByText("Read from origin and GitHub at 10:00 SAST.")).toBeVisible();
});

const readLine = () => page.getByText(/^Read from origin and GitHub/);

it("says the oldest read opening the pull request depends on", async () => {
  const facts = mergeFixtures["ship-pr"].snapshot.run!.facts;
  await using _app = await setup("ship-pr", {
    facts: {
      ...facts,
      "branch-pushed": { state: "yes", checkedAt: "2026-12-27T09:00:00.000Z" },
      "pr-open": { state: "no", checkedAt: "2026-12-27T07:00:00.000Z" },
    },
  });

  await expect.element(button("Open the pull request")).toBeVisible();
  await expect.element(page.getByText("Read from origin and GitHub at 09:00 SAST.")).toBeVisible();
});

it("says the oldest read the merge button depends on, and nothing when one is missing", async () => {
  const facts = mergeFixtures["ship-merge"].snapshot.run!.facts;
  const read = (hour: string) => ({
    state: "yes" as const,
    checkedAt: `2026-12-27T${hour}:00:00.000Z`,
  });
  await using app = await setup("ship-merge", {
    facts: {
      ...facts,
      "branch-pushed": read("09"),
      "pr-open": read("07"),
      "ci-green": read("08"),
    },
  });

  await expect.element(page.getByText("Read from origin and GitHub at 09:00 SAST.")).toBeVisible();

  app.publish((run) => ({
    ...run,
    revision: run.revision + 1,
    facts: { ...run.facts, "ci-green": { state: "yes" } },
  }));
  await expect.element(readLine()).not.toBeInTheDocument();
});

it("asks AI first and edits nothing when CI names no merged item", async () => {
  await using _app = await setup("ci-failed", {
    commit: mergeCommit,
    ship: {
      stage: "ci-failed",
      pushedSha: SHA,
      prNumber: 17,
      requiredChecks: requiredChecks("failed").map((check) => ({
        ...check,
        findings: [{ path: "scripts/elsewhere.ts", message: "A fake failure." }],
      })),
    },
  });

  await expect.element(button("Ask AI to fix them")).toBeVisible();
  await expect.element(button("Fix it here")).not.toBeInTheDocument();
});

it("offers no Ask AI for a leftover draft when only the user can solve the failure", async () => {
  const failing = (finding: Check["findings"][number]) => ({
    stage: "ci-failed" as const,
    pushedSha: SHA,
    prNumber: 17,
    requiredChecks: requiredChecks("failed").map((check) => ({ ...check, findings: [finding] })),
  });
  await using app = await setup("ci-failed", {
    commit: mergeCommit,
    items: mergeFixtures.complete.snapshot.run!.items,
    ship: failing({ path: "src/file-1.ts", message: "A fake failure." }),
  });
  await page.getByRole("textbox").fill("const typed = 1;\n");

  app.publish((run) => ({
    ...run,
    revision: run.revision + 1,
    ship: failing({ message: "Add the label.", userOnly: true }),
  }));

  await expect.element(page.getByText("Add the label.").first()).toBeVisible();
  await expect.element(button("Fix it here")).toBeVisible();
  await expect.element(button("Ask AI to fix them")).not.toBeInTheDocument();
});

it("shows and sends no old draft when CI fails again after a saved fix", async () => {
  const requiredAfter = requiredChecks("failed").map((check, index) => ({
    ...check,
    findings: index === 0 ? [{ path: "src/file-1.ts", line: 4, message: "A fake failure." }] : [],
  }));
  const ciFailed = {
    stage: "ci-failed" as const,
    pushedSha: SHA,
    prNumber: 17,
    requiredChecks: requiredAfter,
  };
  await using app = await setup("ci-failed", {
    commit: mergeCommit,
    items: mergeFixtures.complete.snapshot.run!.items,
    ship: ciFailed,
  });
  app.advance(UPSTREAM_MERGE_WS_METHODS.saveFix, (run) => ({
    ...run,
    ship: { stage: "push-fix", pushedSha: SHA, prNumber: 17, requiredChecks: [] },
  }));
  const editor = page.getByRole("textbox");
  await editor.fill("const typed = 1;\n");
  await button("Fix it here").click();
  await expect.element(button("Push the fix")).toBeVisible();

  app.publish((run) => ({ ...run, revision: run.revision + 1, ship: ciFailed }));

  await expect.element(editor).toHaveValue("const fixed = true;\n");
  await expect.element(button("Fix it here")).toBeDisabled();
  expect(app.sent).toHaveLength(1);
});
