// oxlint-disable t3code/no-mock-soup-in-tests -- ++ test predates upstream's mock ban; migrate to fakes separately.
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ServerProvider,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { UpstreamSyncRun } from "@t3tools/contracts/plusplus/upstreamSync";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { act, render } from "../../../test/render";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const PROJECT_ID = ProjectId.make("project-1");
const CODEX = ProviderInstanceId.make("codex");
const CLAUDE = ProviderInstanceId.make("claude");
const IDLE_THREAD = ThreadId.make("thread-idle");
const RUNNING_THREAD = ThreadId.make("thread-running");
const CLAUDE_THREAD = ThreadId.make("thread-claude");
const GENERATED_PROMPT = "Resolve the listed stops in /work/fork-sync.";
const NOW = DateTime.makeUnsafe("2026-12-02T10:00:00.000Z");

const server = vi.hoisted(() => ({
  prompt: null as unknown,
  shells: [] as ReadonlyArray<unknown>,
  startTurn: vi.fn(),
  recordHandoff: vi.fn(),
}));

vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: ((command: { readonly execute: (value: unknown) => unknown }) =>
    async (value: unknown) =>
      command.execute(value)) as never,
}));
vi.mock(import("~/state/use-orchestration-command"), async (original) => ({
  ...(await original()),
  useOrchestrationCommand: ((command: { readonly execute: (value: unknown) => unknown }) =>
    async (value: unknown) =>
      command.execute(value)) as never,
}));
vi.mock(import("~/state/threads"), async (original) => {
  const real = await original();
  return {
    ...real,
    threadEnvironment: { ...real.threadEnvironment, startTurn: { execute: server.startTurn } },
  } as never;
});
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useVisibleThreadShells: (() => server.shells) as never,
  useProject: (() => null) as never,
  useQuietThreadShell: ((ref: { readonly threadId: string } | null) =>
    server.shells.find((shell) => (shell as { id: string }).id === ref?.threadId) ?? null) as never,
}));
vi.mock(import("~/state/server"), async (original) => {
  const real = await original();
  return {
    ...real,
    serverEnvironment: { ...real.serverEnvironment, providersValueAtom: () => providersAtom },
  } as never;
});
vi.mock(import("~/hooks/useSettings"), async (original) => {
  const real = await original();
  return {
    ...real,
    useEnvironmentSettings: (() =>
      real.mergeEnvironmentSettings(DEFAULT_SERVER_SETTINGS, DEFAULT_CLIENT_SETTINGS)) as never,
  };
});
vi.mock(import("./upstreamSyncState"), () => ({
  useUpstreamSyncHandoffPrompt: (() => server.prompt) as never,
  failureMessage: ((result: Parameters<typeof squashAtomCommandFailure>[0], fallback: string) => {
    const error = squashAtomCommandFailure(result);
    return error instanceof Error ? error.message : fallback;
  }) as never,
  upstreamSyncCommands: {
    recordHandoff: {
      execute: server.recordHandoff,
      permissionAtom: () => Atom.make(true),
    },
  } as never,
}));

import { UpstreamSyncHandoffPanel } from "./UpstreamSyncHandoffPanel";

const provider = (
  instanceId: ProviderInstanceId,
  driver: string,
  models: ReadonlyArray<[slug: string, name: string]>,
): ServerProvider => ({
  instanceId,
  driver: ProviderDriverKind.make(driver),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: models.map(([slug, name]) => ({ slug, name, isCustom: false, capabilities: {} })),
  slashCommands: [],
  skills: [],
});

const providersAtom = Atom.make<ReadonlyArray<ServerProvider>>([
  provider(CODEX, "codex", [
    ["first-model", "First model"],
    ["second-model", "Second model"],
  ]),
  provider(CLAUDE, "claudeAgent", [["opus-model", "Opus model"]]),
]);

const thread = (id: ThreadId, title: string, provider: ProviderInstanceId, running = false) => ({
  environmentId: ENVIRONMENT_ID,
  id,
  projectId: PROJECT_ID,
  title,
  modelSelection: {
    instanceId: provider,
    model: provider === CODEX ? "first-model" : "opus-model",
  },
  runtimeMode: "approval-required",
  interactionMode: "plan",
  lineage: { parentThreadId: null, relationshipToParent: null },
  archivedAt: null,
  updatedAt: "2026-12-02T09:00:00.000Z",
  runtime: { status: running ? "running" : "idle", providerInstanceId: provider },
});

const WORKTREE = "/work/fork-sync";
const BRANCH = "sync/upstream-v0.1.13";

function makeRun(overrides: Partial<UpstreamSyncRun> = {}): UpstreamSyncRun {
  return {
    runId: "run-1",
    projectId: PROJECT_ID,
    tag: "v0.1.13",
    forkCheckoutPath: "/work/fork",
    worktreePath: WORKTREE,
    branch: BRANCH,
    phase: "prepare",
    status: "halted",
    stops: [{ stop: 3, path: "apps/web/src/a.ts", reason: "Merge conflict" }],
    events: [],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function setup() {
  server.prompt = AsyncResult.success({ prompt: GENERATED_PROMPT });
  server.shells = [
    thread(IDLE_THREAD, "Idle codex thread", CODEX),
    thread(RUNNING_THREAD, "Running codex thread", CODEX, true),
    thread(CLAUDE_THREAD, "Claude thread", CLAUDE),
  ];
  server.startTurn.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  server.recordHandoff.mockReset().mockResolvedValue(AsyncResult.success({}));
}

const panel = (run: UpstreamSyncRun) => (
  <AppAtomRegistryProvider>
    <UpstreamSyncHandoffPanel environmentId={ENVIRONMENT_ID} run={run} onNavigate={() => {}} />
  </AppAtomRegistryProvider>
);
const renderPanel = (run: UpstreamSyncRun) => render(panel(run));

const promptBox = () => page.getByRole("textbox", { name: "Prompt" });
const send = () =>
  act(async () =>
    (page.getByRole("button", { name: "Send to agent" }).element() as HTMLElement).click(),
  );

it("offers no handoff without stops or outside a halt", async () => {
  setup();
  await using screen = await renderPanel(makeRun({ stops: [] }));
  await expect.element(page.getByText("Hand the stops to an agent")).not.toBeInTheDocument();

  await screen.rerender(panel(makeRun({ status: "running" })));
  await expect.element(page.getByText("Hand the stops to an agent")).not.toBeInTheDocument();
});

it("prefills the generated prompt and starts a new thread in the sync worktree", async () => {
  setup();
  await using _screen = await renderPanel(makeRun());

  await expect.element(promptBox()).toHaveValue(GENERATED_PROMPT);
  const edited = `${GENERATED_PROMPT}\nAlso keep the sidebar delta at two lines.`;
  await promptBox().fill(edited);
  await page.getByRole("button", { name: "Model" }).click();
  await page.getByRole("option", { name: /Second model/ }).click();
  await send();

  expect(server.startTurn).toHaveBeenCalledTimes(1);
  const { environmentId, input } = server.startTurn.mock.calls[0]![0];
  expect(environmentId).toBe(ENVIRONMENT_ID);
  expect(input.message.text).toBe(edited);
  expect(input.modelSelection).toMatchObject({ instanceId: CODEX, model: "second-model" });
  expect(input.bootstrap.createThread).toMatchObject({
    projectId: PROJECT_ID,
    worktreePath: WORKTREE,
    branch: BRANCH,
    modelSelection: { instanceId: CODEX, model: "second-model" },
  });
  expect(input.bootstrap.runSetupScript).toBe(false);
  expect(input.bootstrap).not.toHaveProperty("prepareWorktree");
  expect(server.recordHandoff).toHaveBeenCalledWith({
    environmentId: ENVIRONMENT_ID,
    input: { runId: "run-1", threadId: input.threadId },
  });
});

it("continues an existing thread with its provider and no bootstrap", async () => {
  setup();
  await using _screen = await renderPanel(makeRun());

  await page.getByRole("combobox", { name: "Thread" }).click();
  await expect
    .element(page.getByRole("option", { name: /Running codex thread \(running\)/ }))
    .toHaveAttribute("aria-disabled", "true");
  await expect
    .element(page.getByRole("option", { name: "Idle codex thread" }))
    .not.toHaveAttribute("aria-disabled", "true");
  await page.getByRole("option", { name: "Idle codex thread" }).click();

  await page.getByRole("button", { name: "Model" }).click();
  await expect.element(page.getByRole("option", { name: /Second model/ })).toBeVisible();
  await expect.element(page.getByRole("option", { name: /Opus model/ })).not.toBeInTheDocument();
  await page.getByRole("option", { name: /Second model/ }).click();
  await send();

  const { input } = server.startTurn.mock.calls[0]![0];
  expect(input.threadId).toBe(IDLE_THREAD);
  expect(input).not.toHaveProperty("bootstrap");
  expect(input.message.text).toBe(GENERATED_PROMPT);
  expect(input.modelSelection).toMatchObject({ instanceId: CODEX, model: "second-model" });
  expect(input).toMatchObject({
    runtimeMode: "approval-required",
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
  });
  expect(server.recordHandoff).toHaveBeenCalledWith({
    environmentId: ENVIRONMENT_ID,
    input: { runId: "run-1", threadId: IDLE_THREAD },
  });
});

it("shows the recorded handoff thread instead of the form until handing off again", async () => {
  setup();
  await using _screen = await renderPanel(makeRun({ handoffThreadId: CLAUDE_THREAD }));

  const link = page.getByRole("link", { name: "Claude thread" });
  await expect.element(link).toBeVisible();
  await expect.element(link).toHaveAttribute("href", "/environment-1/thread-claude");
  await expect.element(page.getByRole("button", { name: "Send to agent" })).not.toBeInTheDocument();

  await page.getByRole("button", { name: "Hand off again" }).click();

  await expect.element(page.getByRole("button", { name: "Send to agent" })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Hand off again" }))
    .not.toBeInTheDocument();
});

it("shows the handed-to state after a successful send", async () => {
  setup();
  await using _screen = await renderPanel(makeRun());

  await page.getByRole("combobox", { name: "Thread" }).click();
  await page.getByRole("option", { name: "Idle codex thread" }).click();
  await send();

  const link = page.getByRole("link", { name: "Idle codex thread" });
  await expect.element(link).toHaveAttribute("href", "/environment-1/thread-idle");
  await expect.element(page.getByRole("button", { name: "Send to agent" })).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Hand off again" })).toBeVisible();
});

it("keeps edits while the prompt refetches and resets for a new halt", async () => {
  setup();
  await using screen = await renderPanel(makeRun());
  await promptBox().fill("My edited prompt");

  server.prompt = AsyncResult.success({ prompt: GENERATED_PROMPT }, { waiting: true });
  await screen.rerender(panel(makeRun()));
  await expect.element(promptBox()).toHaveValue("My edited prompt");

  server.prompt = AsyncResult.success({ prompt: "Prompt for the new halt." });
  await screen.rerender(
    panel(makeRun({ stops: [{ stop: 4, path: "apps/web/src/b.ts", reason: "Deleted upstream" }] })),
  );
  await expect.element(promptBox()).toHaveValue("Prompt for the new halt.");
});

it("does not prefill the previous halt's cached prompt for a new halt", async () => {
  setup();
  await using screen = await renderPanel(makeRun());
  await expect.element(promptBox()).toHaveValue(GENERATED_PROMPT);

  const newStops = [{ stop: 4, path: "apps/web/src/b.ts", reason: "Deleted upstream" }];
  server.prompt = AsyncResult.success({ prompt: GENERATED_PROMPT }, { waiting: true });
  await screen.rerender(panel(makeRun({ stops: newStops })));
  server.prompt = AsyncResult.success({ prompt: "Prompt for the new halt." });
  await screen.rerender(panel(makeRun({ stops: newStops })));

  await expect.element(promptBox()).toHaveValue("Prompt for the new halt.");
});

it("shows a failed start and does not record a thread", async () => {
  setup();
  server.startTurn.mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("No such model."))));
  await using _screen = await renderPanel(makeRun());

  await send();

  await expect.element(page.getByText("No such model.")).toBeVisible();
  expect(server.recordHandoff).not.toHaveBeenCalled();
});

it("keeps the thread reachable when recording it fails", async () => {
  setup();
  server.recordHandoff.mockResolvedValue(
    AsyncResult.failure(Cause.fail(new Error("Only a halted sync can record a handoff thread."))),
  );
  await using _screen = await renderPanel(makeRun());

  await send();

  await expect
    .element(page.getByText(/The agent started, but the sync could not record its thread/))
    .toBeVisible();
  await expect.element(page.getByRole("link", { name: "Open thread" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Send to agent" })).not.toBeInTheDocument();
  expect(server.startTurn).toHaveBeenCalledTimes(1);
});
