// oxlint-disable t3code/no-mock-soup-in-tests -- only the socket driver is replaced; all merge state crosses the real RPC boundary.
import { RegistryContext } from "@effect/atom-react";
import { AuthOrchestrationReadScope, ProjectId } from "@t3tools/contracts";
import {
  MergeFailure,
  UPSTREAM_MERGE_WS_METHODS,
  type Check,
  type Run,
  type Ship,
  type Snapshot,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import type * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { AtomRegistry } from "effect/reactivity";
import { useGT } from "gt-react";
import type { ComponentType } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { answerRpc, installFakeEnvironment, type FakeDriver } from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";
import {
  ActionErrors,
  CloseMergeButton,
  MergeIntoMainButton,
  mergeBlockReason,
  OpenPullRequestButton,
  PushButton,
  useGuardedCommand,
} from "./MergeActions";
import { mergeFixtures } from "./mergeFixtures";
import { useMerge, useMergeCommand } from "./mergeState";
import type { MergeView } from "./mergeView.logic";

const socket = vi.hoisted(() => ({ drop: () => {} }));

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Deferred, Effect, Layer, model] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Deferred"),
      import("effect/Effect"),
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

const RUN_ID = "run-actions";
const SHA = "sha-on-screen";

const forkProject = {
  id: ProjectId.make("project-1"),
  title: "fork",
  repositoryIdentity: {
    canonicalKey: "github.com/wianvdm/t3code",
    locator: { source: "git-remote", remoteName: "origin", remoteUrl: "https://example.invalid" },
  },
};

function check(label: string, state: Check["state"] = "passed"): Check {
  return { id: label, label, state, findings: [] };
}

const GREEN = [check("Check"), check("Agent context budget"), check("Fork Boundaries")];

interface Moment {
  readonly stage: Ship["stage"];
  readonly revision?: number;
  readonly requiredChecks?: ReadonlyArray<Check>;
  readonly pushedSha?: string;
  readonly mergedAt?: string;
}

function shipping({
  stage,
  revision = 1,
  requiredChecks = GREEN,
  pushedSha = SHA,
  mergedAt,
}: Moment): Snapshot {
  const { snapshot } = mergeFixtures["ship-push"];
  const run = snapshot.run!;
  return {
    ...snapshot,
    run: {
      ...run,
      runId: RUN_ID,
      revision,
      step: "ship",
      status: "waiting",
      commit: { ...run.commit!, sha: SHA },
      ship: {
        stage,
        requiredChecks: [...requiredChecks],
        ...(stage === "push" ? {} : { pushedSha }),
        ...(mergedAt === undefined ? {} : { mergedAt }),
      },
    },
  };
}

/** The merge subscription of a server whose state the test moves. */
function mergeServer(first: Snapshot) {
  let current: Snapshot | null = first;
  const queues = new Set<Queue.Queue<Snapshot>>();
  let subscriptions = 0;
  const rpc = answerRpc(UPSTREAM_MERGE_WS_METHODS.subscribe, () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const queue = yield* Queue.unbounded<Snapshot>();
        if (current !== null) yield* Queue.offer(queue, current);
        queues.add(queue);
        subscriptions += 1;
        yield* Effect.addFinalizer(() => Effect.sync(() => queues.delete(queue)));
        return Stream.fromQueue(queue);
      }),
    ),
  );
  return {
    publish: (next: Snapshot) => {
      current = next;
      for (const queue of queues) Queue.offerUnsafe(queue, next);
    },
    subscriptions: () => subscriptions,
    /** A new subscription hears nothing until the next `publish`. */
    fallSilent: () => {
      current = null;
    },
    [Symbol.dispose]: () => rpc[Symbol.dispose](),
  };
}

interface ControlProps {
  readonly run: Run;
  readonly view: MergeView;
}

function ShipControls({ run, view }: ControlProps) {
  const gt = useGT();
  const stage = run.ship?.stage;
  const openError = useMergeCommand("openPullRequest").error;
  const pushing = useMergeCommand("push").pending;
  return (
    <>
      {stage === "push" ? <PushButton run={run} view={view} /> : null}
      {stage === "open-pr" ? <OpenPullRequestButton run={run} view={view} /> : null}
      {stage === "ci" || stage === "ready" ? <MergeIntoMainButton run={run} view={view} /> : null}
      <CloseMergeButton run={run} view={view} />
      <ActionErrors names={["push", "openPullRequest", "mergeIntoMain", "close"]} run={run} />
      <output aria-label="revision">{run.revision}</output>
      <output aria-label="push command">{pushing ? "sending" : "answered"}</output>
      <output aria-label="block reason">{mergeBlockReason(run, gt) ?? "open"}</output>
      <output aria-label="open answer">{openError?.message ?? "none"}</output>
    </>
  );
}

/** A caller of the guard with no disabled rule of its own. */
function UnshutControls({ run, view }: ControlProps) {
  const { send } = useGuardedCommand("push", run);
  return (
    <>
      <button type="button" onClick={() => void send({ runId: run.runId, sha: SHA })}>
        Send anyway
      </button>
      <output aria-label="connection">{view.reconnecting ? "reconnecting" : "connected"}</output>
    </>
  );
}

function Client({
  name,
  controls: Controls,
}: {
  readonly name: string;
  readonly controls: ComponentType<ControlProps>;
}) {
  const { source, view } = useMerge();
  if (source.state !== "ready" || source.snapshot.run === null) return null;
  return (
    <section aria-label={name}>
      <Controls run={source.snapshot.run} view={view} />
    </section>
  );
}

function answerWithReadOnlySession() {
  const fakeFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const response = await fakeFetch(input, init);
    const url = input instanceof Request ? input.url : String(input);
    if (!url.endsWith("/api/auth/session")) return response;
    return Response.json({ ...(await response.json()), scopes: [AuthOrchestrationReadScope] });
  };
}

interface Setup {
  readonly clients?: ReadonlyArray<string>;
  readonly readOnly?: boolean;
  readonly controls?: ComponentType<ControlProps>;
}

async function setup(
  first: Snapshot,
  { clients = ["page"], readOnly = false, controls = ShipControls }: Setup = {},
) {
  const stack = new AsyncDisposableStack();
  await page.viewport(1000, 900);
  localStorage.setItem("t3code:upstream-merge-preview", "1");
  stack.defer(() => localStorage.removeItem("t3code:upstream-merge-preview"));
  stack.use(installFakeEnvironment([], { extraProjects: [forkProject] }));
  if (readOnly) answerWithReadOnlySession();
  const server = stack.use(mergeServer(first));
  const sent: unknown[] = [];
  const succeed = () => Effect.succeed({ runId: RUN_ID, revision: 2 });
  const answer = (
    method: string,
    reply: () => Effect.Effect<unknown, MergeFailure> = succeed,
  ): void =>
    void stack.use(
      answerRpc(method, (input: unknown) => {
        sent.push(input);
        return reply();
      }),
    );
  answer(UPSTREAM_MERGE_WS_METHODS.push);
  answer(UPSTREAM_MERGE_WS_METHODS.openPullRequest);
  answer(UPSTREAM_MERGE_WS_METHODS.mergeIntoMain);
  answer(UPSTREAM_MERGE_WS_METHODS.close);
  // Its own registry, so one test's presses and errors never reach the next.
  const registry = AtomRegistry.make();
  stack.defer(() => registry.dispose());
  stack.use(
    await render(
      <RegistryContext.Provider value={registry}>
        {clients.map((name) => (
          <Client key={name} name={name} controls={controls} />
        ))}
      </RegistryContext.Provider>,
    ),
  );
  return { server, sent, answer, [Symbol.asyncDispose]: () => stack.disposeAsync() };
}

const within = (client: string) => page.getByRole("region", { name: client });
const button = (name: string, client = "page") =>
  within(client).getByRole("button", { name, exact: true });
const output = (name: string, client = "page") => within(client).getByLabelText(name);
const alertIn = (client = "page") => within(client).getByRole("alert");

const press = (name: string, client: string) =>
  (button(name, client).element() as HTMLButtonElement).click();

const refusal = (code: MergeFailure["code"], message: string) =>
  new MergeFailure({ code, message });

const MOVED = "The branch moved. This page shows the new state.";

it.each([
  {
    method: UPSTREAM_MERGE_WS_METHODS.push,
    stage: "push",
    label: "Push the branch",
    pending: "Pushing the branch…",
    payload: { runId: RUN_ID, sha: SHA },
  },
  {
    method: UPSTREAM_MERGE_WS_METHODS.openPullRequest,
    stage: "open-pr",
    label: "Open the pull request",
    pending: "Opening the pull request…",
    payload: { runId: RUN_ID },
  },
  {
    method: UPSTREAM_MERGE_WS_METHODS.mergeIntoMain,
    stage: "ready",
    label: "Merge into main",
    pending: "Merging into main…",
    payload: { runId: RUN_ID, sha: SHA },
  },
] as const)(
  "sends $method once between page and panel and takes a stale refusal",
  async ({ method, stage, label, pending, payload }) => {
    await using app = await setup(shipping({ stage }), { clients: ["page", "panel"] });
    const answered = Deferred.makeUnsafe<never, MergeFailure>();
    app.answer(method, () => Deferred.await(answered));

    await expect.element(button(label)).toBeEnabled();
    await userEvent.dblClick(button(label).element());

    await expect.element(button(pending)).toBeDisabled();
    await expect.element(button(pending, "panel")).toBeDisabled();
    expect(app.sent).toStrictEqual([payload]);

    Deferred.doneUnsafe(answered, Effect.fail(refusal("stale", "The head moved.")));

    for (const client of ["page", "panel"]) {
      await expect.element(alertIn(client)).toHaveTextContent(`${MOVED}The head moved.`);
      await expect.element(button(label, client)).toBeEnabled();
    }
  },
);

it("sends one command when page and panel are pressed in the same tick", async () => {
  await using app = await setup(shipping({ stage: "push" }), { clients: ["page", "panel"] });
  await expect.element(button("Push the branch", "panel")).toBeEnabled();

  press("Push the branch", "page");
  press("Push the branch", "panel");

  await expect.element(button("Pushing the branch…", "panel")).toBeDisabled();
  expect(app.sent).toStrictEqual([{ runId: RUN_ID, sha: SHA }]);
});

it("stays shut after a success until the run moves, in every client", async () => {
  await using app = await setup(shipping({ stage: "push" }), { clients: ["page", "panel"] });
  await button("Push the branch").click();
  await expect.poll(() => app.sent.length).toBe(1);

  await expect.element(output("push command")).toHaveTextContent("answered");
  // The same revision again is not a move.
  app.server.publish(shipping({ stage: "push" }));
  await expect.element(button("Pushing the branch…")).toBeDisabled();
  await expect.element(button("Pushing the branch…", "panel")).toBeDisabled();

  app.server.publish(shipping({ stage: "push", revision: 2 }));

  await expect.element(button("Push the branch")).toBeEnabled();
  await expect.element(button("Push the branch", "panel")).toBeEnabled();
  expect(app.sent).toHaveLength(1);
});

it("stays shut through an unrelated save until the answered revision is on screen", async () => {
  await using app = await setup(shipping({ stage: "push" }));
  app.answer(UPSTREAM_MERGE_WS_METHODS.push, () => Effect.succeed({ runId: RUN_ID, revision: 3 }));
  await button("Push the branch").click();
  await expect.element(output("push command")).toHaveTextContent("answered");

  app.server.publish(shipping({ stage: "push", revision: 2 }));
  await expect.element(output("revision")).toHaveTextContent("2");
  await expect.element(button("Pushing the branch…")).toBeDisabled();
  press("Pushing the branch…", "page");
  expect(app.sent).toHaveLength(1);

  app.server.publish(shipping({ stage: "push", revision: 3 }));
  await expect.element(button("Push the branch")).toBeEnabled();
});

it("opens again when the new state arrived before the answer", async () => {
  await using app = await setup(shipping({ stage: "push" }));
  const answered = Deferred.makeUnsafe<unknown>();
  app.answer(UPSTREAM_MERGE_WS_METHODS.push, () => Deferred.await(answered));
  await button("Push the branch").click();

  app.server.publish(shipping({ stage: "push", revision: 2 }));
  await expect.element(output("revision")).toHaveTextContent("2");
  await expect.element(button("Pushing the branch…")).toBeDisabled();
  Deferred.doneUnsafe(answered, Effect.succeed({ runId: RUN_ID, revision: 2 }));

  await expect.element(button("Push the branch")).toBeEnabled();
});

it("does not press the next step with a held Enter or the rest of a double click", async () => {
  await using app = await setup(shipping({ stage: "push" }));
  await expect.element(button("Push the branch")).toBeEnabled();
  (button("Push the branch").element() as HTMLButtonElement).focus();
  await userEvent.keyboard("{Enter>3/}");
  await expect.poll(() => app.sent.length).toBe(1);

  app.server.publish(shipping({ stage: "open-pr", revision: 2 }));
  await expect.element(button("Open the pull request")).toBeEnabled();
  const next = button("Open the pull request").element() as HTMLButtonElement;
  // A key still held repeats onto the next button; cancelling the keydown stops its click.
  const repeated = new KeyboardEvent("keydown", {
    key: "Enter",
    repeat: true,
    bubbles: true,
    cancelable: true,
  });
  expect(next.dispatchEvent(repeated)).toBe(false);
  next.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 }));

  await expect.element(button("Open the pull request")).toBeEnabled();
  expect(app.sent).toStrictEqual([{ runId: RUN_ID, sha: SHA }]);
  await button("Open the pull request").click();
  await expect.poll(() => app.sent).toStrictEqual([{ runId: RUN_ID, sha: SHA }, { runId: RUN_ID }]);
});

it("frees the button after a refusal and drops it on the retry", async () => {
  await using app = await setup(shipping({ stage: "ready" }));
  let refuse = true;
  app.answer(UPSTREAM_MERGE_WS_METHODS.mergeIntoMain, () =>
    refuse
      ? Effect.fail(refusal("operation_failed", "GitHub refused the merge."))
      : Effect.succeed({ runId: RUN_ID, revision: 2 }),
  );

  await button("Merge into main").click();
  await expect.element(alertIn()).toHaveTextContent("GitHub refused the merge.");
  await expect.element(within("page").getByText(MOVED)).not.toBeInTheDocument();
  await expect.element(button("Copy the message")).not.toBeInTheDocument();

  refuse = false;
  await button("Merge into main").click();

  await expect.element(alertIn()).not.toBeInTheDocument();
  await expect.element(button("Merging into main…")).toBeDisabled();
  expect(app.sent).toStrictEqual([
    { runId: RUN_ID, sha: SHA },
    { runId: RUN_ID, sha: SHA },
  ]);
});

it("hides a refusal that arrives after the run moved to another step", async () => {
  await using app = await setup(shipping({ stage: "open-pr" }));
  const answered = Deferred.makeUnsafe<never, MergeFailure>();
  app.answer(UPSTREAM_MERGE_WS_METHODS.openPullRequest, () => Deferred.await(answered));
  await button("Open the pull request").click();

  app.server.publish(shipping({ stage: "ci", revision: 2 }));
  await expect.element(output("revision")).toHaveTextContent("2");
  Deferred.doneUnsafe(answered, Effect.fail(refusal("invalid_state", "Not at this step.")));

  await expect.element(output("open answer")).toHaveTextContent("Not at this step.");
  await expect.element(alertIn()).not.toBeInTheDocument();
});

it("shows a refused close in full and offers to copy it", async () => {
  await using app = await setup(shipping({ stage: "ready" }));
  const message =
    "These commits are on no other branch: abc1234, def5678.\nKeep them with git branch keep-merge def5678";
  app.answer(UPSTREAM_MERGE_WS_METHODS.close, () =>
    Effect.fail(refusal("operation_failed", message)),
  );

  await button("Close this merge").click();

  await expect.poll(() => alertIn().element().textContent).toContain(message);
  await expect.element(button("Copy the message")).toBeVisible();
});

it("keeps Merge into main shut and says why until every required check passed on that sha", async () => {
  await using app = await setup(shipping({ stage: "ci", requiredChecks: [] }));
  const green = "Merge is offered only once CI is green.";
  await expect.element(output("block reason")).toHaveTextContent(green);
  await expect.element(button("Merge into main")).toBeDisabled();

  const cases: ReadonlyArray<readonly [Omit<Moment, "revision">, string]> = [
    [
      { stage: "ready", requiredChecks: GREEN.slice(0, 2) },
      "The check Fork Boundaries has not reported.",
    ],
    [
      {
        stage: "ready",
        requiredChecks: [GREEN[0]!, check("Agent context budget", "skipped"), GREEN[2]!],
      },
      "The check Agent context budget was skipped.",
    ],
    [
      { stage: "ready", requiredChecks: [check("Check", "failed"), GREEN[1]!, GREEN[2]!] },
      "The check Check failed.",
    ],
    [{ stage: "ready", requiredChecks: [check("Check", "running")] }, green],
    [
      { stage: "ready", pushedSha: "sha-other" },
      "The pushed commit is not the local merge commit.",
    ],
  ];
  for (const [index, [moment, reason]] of cases.entries()) {
    app.server.publish(shipping({ ...moment, revision: index + 2 }));
    await expect.element(output("block reason")).toHaveTextContent(reason);
    await expect.element(button("Merge into main")).toBeDisabled();
  }

  app.server.publish(shipping({ stage: "ready", revision: cases.length + 2 }));
  await expect.element(output("block reason")).toHaveTextContent("open");
  await expect.element(button("Merge into main")).toBeEnabled();

  const mergedAt = "2020-01-01T08:00:00.000Z";
  app.server.publish(shipping({ stage: "ready", revision: cases.length + 3, mergedAt }));
  await expect
    .element(output("block reason"))
    .toHaveTextContent("The pull request is merged. Origin/main is read next.");
  await expect.element(button("Merge into main")).toBeDisabled();
  expect(app.sent).toStrictEqual([]);
});

it("waits through a reconnect until the new session sends the run", async () => {
  await using app = await setup(shipping({ stage: "ready" }));
  await expect.element(button("Merge into main")).toBeEnabled();

  app.server.fallSilent();
  socket.drop();
  await expect.element(button("Merge into main")).toBeDisabled();
  app.server.publish(shipping({ stage: "ready" }));

  await expect.element(button("Merge into main"), { timeout: 10_000 }).toBeEnabled();
});

it("is shut without the permission to operate", async () => {
  await using app = await setup(shipping({ stage: "push" }), { readOnly: true });

  await expect.element(button("Push the branch")).toBeDisabled();
  press("Push the branch", "page");
  await expect.element(button("Close this merge")).toBeDisabled();
  expect(app.sent).toStrictEqual([]);
});

it("says an answer lost with the connection is unknown and waits for a fresh snapshot", async () => {
  await using app = await setup(shipping({ stage: "push" }));
  const reply = Deferred.makeUnsafe<unknown>();
  app.answer(UPSTREAM_MERGE_WS_METHODS.push, () => Deferred.await(reply) as never);
  await button("Push the branch").click();
  await vi.waitFor(() => expect(app.sent).toHaveLength(1));

  app.server.fallSilent();
  socket.drop();
  Deferred.doneUnsafe(reply, Effect.interrupt);

  await expect
    .element(alertIn())
    .toHaveTextContent("The answer was lost with the connection. The state is read again.");
  await expect.element(button("Push the branch")).toBeDisabled();
  app.server.publish(shipping({ stage: "push" }));
  await expect.element(button("Push the branch"), { timeout: 10_000 }).toBeEnabled();
  await expect
    .element(alertIn())
    .toHaveTextContent("The answer was lost with the connection. The state is read again.");
});

it("keeps the lost-answer note when the reconnect shows the push happened", async () => {
  await using app = await setup(shipping({ stage: "push" }));
  const reply = Deferred.makeUnsafe<unknown>();
  app.answer(UPSTREAM_MERGE_WS_METHODS.push, () => Deferred.await(reply) as never);
  await button("Push the branch").click();
  await vi.waitFor(() => expect(app.sent).toHaveLength(1));

  app.server.fallSilent();
  socket.drop();
  Deferred.doneUnsafe(reply, Effect.interrupt);
  app.server.publish(shipping({ stage: "open-pr", revision: 2 }));

  await expect.element(button("Open the pull request"), { timeout: 10_000 }).toBeEnabled();
  await expect
    .element(alertIn())
    .toHaveTextContent("The answer was lost with the connection. The state is read again.");

  app.server.publish(shipping({ stage: "ci", revision: 3 }));
  await expect.element(button("Merge into main")).toBeDisabled();
  await expect.element(alertIn()).not.toBeInTheDocument();
});

it("sends nothing from a caller that forgot to shut its button while reconnecting", async () => {
  await using app = await setup(shipping({ stage: "push" }), { controls: UnshutControls });
  await expect.element(button("Send anyway")).toBeVisible();

  app.server.fallSilent();
  socket.drop();
  // Connected again and not yet heard from: a command would reach the server now.
  await vi.waitFor(() => expect(app.server.subscriptions()).toBe(2), { timeout: 10_000 });
  await expect.element(output("connection")).toHaveTextContent("reconnecting");
  press("Send anyway", "page");

  app.server.publish(shipping({ stage: "push" }));
  await expect.element(output("connection"), { timeout: 10_000 }).toHaveTextContent("connected");
  expect(app.sent).toStrictEqual([]);
  press("Send anyway", "page");
  await vi.waitFor(() => expect(app.sent).toHaveLength(1));
});

it("shuts what needs GitHub while the access could not be checked", async () => {
  const snapshot = shipping({ stage: "push" });
  await using app = await setup({ ...snapshot, access: "unknown" });

  await expect.element(button("Close this merge")).toBeEnabled();
  await expect.element(button("Push the branch")).toBeDisabled();
  app.server.publish({ ...shipping({ stage: "open-pr", revision: 2 }), access: "unknown" });
  await expect.element(button("Open the pull request")).toBeDisabled();
  app.server.publish({ ...shipping({ stage: "ready", revision: 3 }), access: "unknown" });
  await expect.element(button("Merge into main")).toBeDisabled();
});
