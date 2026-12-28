import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  ProviderInteractionMode,
  RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import {
  type Item,
  type ItemContent,
  MergeFailure,
  type Release,
  type Request,
  type Run,
  type RunId,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer, Tool } from "effect/ai";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import { createRun } from "../../../plusplus/upstreamMerge/runMachine.ts";
import { UpstreamMergeService } from "../../../plusplus/upstreamMerge/UpstreamMergeService.ts";
import { agentStatus } from "../../../plusplus/upstreamMerge/view.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as UpstreamSyncHandlers from "./handlers.ts";
import { UpstreamSyncToolkit } from "./tools.ts";

const EPOCH = "2026-01-01T00:00:00.000Z";
const projectId = ProjectId.make("project:fork");
const mergeThreadId = ThreadId.make("thread:merge");
const otherThreadId = ThreadId.make("thread:other");

const READY: Release = {
  state: "ready",
  tag: "v0.1.13",
  attention: "new",
  skipped: [],
  trial: {
    baseSha: "base",
    upstreamSha: "upstream",
    commits: 1,
    filesChanged: 2,
    filesBoth: 1,
    estimate: 2,
    durationMs: 1,
  },
};

const makeItem = (path: string, overrides: Partial<Item> = {}): Item => ({
  path,
  kind: "both-changed",
  area: "server",
  title: `Conflict in ${path}`,
  summary: "Both sides modified the file.",
  inputs: { base: "a", ours: "b", theirs: "c" },
  changes: [],
  revision: 0,
  ...overrides,
});

const makeRun = (runId: RunId, overrides: Partial<Run> = {}): Run => ({
  ...createRun({
    runId,
    projectId,
    forkCheckoutPath: "/work/fork",
    tag: "v0.1.13",
    release: READY,
    pins: { baseSha: "base", upstreamSha: "upstream", mergeBaseSha: "merge-base" },
    now: EPOCH,
  }),
  step: "ai",
  status: "running",
  items: [makeItem("apps/server/src/ws.ts", { assigned: "ai" })],
  ai: {
    threadId: mergeThreadId,
    purpose: "items",
    state: "working",
    requests: [],
  },
  ...overrides,
});

interface FakeState {
  readonly runs: Map<RunId, Run>;
  readonly calls: Array<string>;
  readonly askInputs: Array<{
    readonly runId: RunId;
    readonly kind: Request["kind"];
    readonly path: string;
    readonly text: string;
    readonly options: ReadonlyArray<string>;
  }>;
  readonly contents: Map<string, ItemContent>;
  statusFailure: MergeFailure | undefined;
  resolvedFailure: MergeFailure | undefined;
  askFailure: MergeFailure | undefined;
}

const makeFakeState = (): FakeState => ({
  runs: new Map(),
  calls: [],
  askInputs: [],
  contents: new Map(),
  statusFailure: undefined,
  resolvedFailure: undefined,
  askFailure: undefined,
});

const makeFakeUpstreamMergeService = (state: FakeState) => {
  const unexpected = (name: string) => () =>
    Effect.sync(() => {
      state.calls.push(name);
    }).pipe(Effect.andThen(Effect.die(`Unexpected non-agent call: ${name}`)));

  const requireRun = (runId: RunId) => {
    const run = state.runs.get(runId);
    return run === undefined
      ? Effect.fail(new MergeFailure({ code: "run_not_found", message: `No run ${runId}.` }))
      : Effect.succeed(run);
  };

  return UpstreamMergeService.of({
    subscribe: () =>
      Stream.suspend(() => {
        state.calls.push("subscribe");
        return Stream.empty;
      }),
    checkRelease: unexpected("checkRelease"),
    setOffer: unexpected("setOffer"),
    fixBlocker: unexpected("fixBlocker"),
    cancelFix: unexpected("cancelFix"),
    start: unexpected("start"),
    itemContent: unexpected("itemContent"),
    decide: unexpected("decide"),
    decideMany: unexpected("decideMany"),
    finishItem: unexpected("finishItem"),
    handToAi: unexpected("handToAi"),
    answerRequest: unexpected("answerRequest"),
    takeBack: unexpected("takeBack"),
    askAiToFix: unexpected("askAiToFix"),
    continueToChecks: unexpected("continueToChecks"),
    runChecks: unexpected("runChecks"),
    saveFix: unexpected("saveFix"),
    commit: unexpected("commit"),
    continueToShip: unexpected("continueToShip"),
    push: unexpected("push"),
    openPullRequest: unexpected("openPullRequest"),
    mergeIntoMain: unexpected("mergeIntoMain"),
    cancel: unexpected("cancel"),
    continueRun: unexpected("continueRun"),
    rebuild: unexpected("rebuild"),
    discard: unexpected("discard"),
    close: unexpected("close"),
    markSeen: unexpected("markSeen"),
    stopOutput: unexpected("stopOutput"),
    agent: {
      start: (input) =>
        Effect.sync(() => {
          state.calls.push("agent.start");
          const run = makeRun("run-started", { projectId: input.projectId, tag: input.tag });
          state.runs.set(run.runId, run);
          return agentStatus(run);
        }),
      current: (targetProjectId) =>
        Effect.sync(() => {
          state.calls.push("agent.current");
          const found = [...state.runs.values()].find((run) => run.projectId === targetProjectId);
          return found === undefined ? null : agentStatus(found);
        }),
      status: ({ runId }) =>
        Effect.gen(function* () {
          state.calls.push("agent.status");
          if (state.statusFailure !== undefined) return yield* state.statusFailure;
          return agentStatus(yield* requireRun(runId));
        }),
      item: ({ runId, path }) =>
        Effect.gen(function* () {
          state.calls.push("agent.item");
          const run = yield* requireRun(runId);
          const item = run.items.find((entry) => entry.path === path);
          if (item === undefined) {
            return yield* new MergeFailure({ code: "invalid_state", message: "No such item." });
          }
          const content = state.contents.get(path) ?? {
            path,
            changes: [],
            result: null,
            binary: false,
            tooLarge: false,
          };
          return { item, content };
        }),
      resolved: ({ runId, path }) =>
        Effect.gen(function* () {
          state.calls.push("agent.resolved");
          if (state.resolvedFailure !== undefined) return yield* state.resolvedFailure;
          const run = yield* requireRun(runId);
          const updated: Run = {
            ...run,
            items: run.items.map((entry) =>
              entry.path === path
                ? {
                    ...entry,
                    decision: { by: "ai", choice: "custom", result: "sha", at: EPOCH },
                  }
                : entry,
            ),
          };
          state.runs.set(runId, updated);
          return agentStatus(updated);
        }),
      ask: (input) =>
        Effect.gen(function* () {
          state.calls.push("agent.ask");
          state.askInputs.push(input);
          if (state.askFailure !== undefined) return yield* state.askFailure;
          const run = yield* requireRun(input.runId);
          const request: Request = {
            id: `req-${(run.ai?.requests.length ?? 0) + 1}`,
            kind: input.kind,
            path: input.path,
            text: input.text,
            options: input.options,
            askedAt: EPOCH,
          };
          const updated: Run = {
            ...run,
            ai: {
              threadId: run.ai?.threadId ?? mergeThreadId,
              purpose: run.ai?.purpose ?? "items",
              state: run.ai?.state ?? "waiting",
              requests: [...(run.ai?.requests ?? []), request],
            },
          };
          state.runs.set(input.runId, updated);
          return agentStatus(updated);
        }),
    },
  });
};

const state = makeFakeState();
const shells = new Map<ThreadId, OrchestrationV2ThreadShell>();

const resetHarness = () => {
  state.runs.clear();
  state.calls.length = 0;
  state.askInputs.length = 0;
  state.contents.clear();
  state.statusFailure = undefined;
  state.resolvedFailure = undefined;
  state.askFailure = undefined;
  shells.clear();
};

const baseLayer = McpToolkitSupport.makeMcpTestBaseLayer({
  prefix: "t3-upstream-sync-mcp-",
  name: "upstream-sync-mcp",
});

const threadsFakeLayer = Layer.effect(
  ThreadManagement.ThreadManagementService,
  Effect.map(ThreadManagement.ThreadManagementService, (real) =>
    ThreadManagement.ThreadManagementService.of({
      ...real,
      getThreadShell: (threadId) => Effect.succeed(shells.get(threadId) ?? null),
    }),
  ),
).pipe(Layer.provide(baseLayer));

const serviceLayer = Layer.succeed(UpstreamMergeService, makeFakeUpstreamMergeService(state));

const serverLayer = McpHttpServer.toolkitRegistration(
  UpstreamSyncToolkit,
  UpstreamSyncHandlers.layer,
).pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provideMerge(serviceLayer),
  Layer.provideMerge(threadsFakeLayer),
  Layer.provideMerge(baseLayer),
);

const toolkitLayer = McpToolAccess.HandlersLayer.layer(UpstreamSyncHandlers.layer).pipe(
  Layer.provideMerge(serviceLayer),
  Layer.provideMerge(threadsFakeLayer),
  Layer.provideMerge(baseLayer),
);

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const threadScope = (
  threadId: ThreadId,
  modes: {
    readonly runtimeMode?: RuntimeMode;
    readonly interactionMode?: ProviderInteractionMode;
  } = {},
): McpInvocationContext.McpInvocationScope => {
  shells.set(threadId, liveThreadShell(threadId, modes));
  return {
    environmentId: EnvironmentId.make("environment:upstream-sync"),
    requestNamespace: `provider:${threadId}`,
    thread: {
      threadId,
      providerSessionId: `provider:${threadId}`,
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
  };
};

const outsideClientScope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:upstream-sync"),
  requestNamespace: "client:outside",
  thread: undefined,
  client: { sessionId: "session:outside", label: "Outside", access: "full-access" },
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
};

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const callTool = (
  name: keyof typeof UpstreamSyncToolkit.tools,
  args: Record<string, unknown>,
  scope: McpInvocationContext.McpInvocationScope,
) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name, arguments: args })),
    Effect.map((result) => {
      const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
      return {
        isError: result.isError === true,
        text,
        payload: text === "" ? undefined : decodeJson(text),
      };
    }),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );

it.effect(
  "exposes only the six agent tools without offering commit, push, PR, discard or merge",
  () =>
    Effect.sync(() => {
      expect(Object.keys(UpstreamSyncToolkit.tools).toSorted()).toEqual([
        "t3_upstream_sync_ask",
        "t3_upstream_sync_current",
        "t3_upstream_sync_item",
        "t3_upstream_sync_resolved",
        "t3_upstream_sync_start",
        "t3_upstream_sync_status",
      ]);

      const forbidden =
        /\b(discard|commit|push|pull request|merge-into-main|merge into main|resume|rerun)\b/i;
      const forbiddenNamePart = /(?:^|_)(?:discard|commit|push|resume|rerun)(?:_|$)/i;
      for (const tool of Object.values(UpstreamSyncToolkit.tools)) {
        const description = Tool.getDescription(tool) ?? "";
        expect(tool.name).not.toMatch(forbiddenNamePart);
        expect(description).not.toMatch(forbidden);
      }

      expect(
        Context.get(UpstreamSyncToolkit.tools.t3_upstream_sync_start.annotations, Tool.Readonly),
      ).toBe(false);
      for (const name of [
        "t3_upstream_sync_current",
        "t3_upstream_sync_status",
        "t3_upstream_sync_item",
        "t3_upstream_sync_resolved",
        "t3_upstream_sync_ask",
      ] as const) {
        expect(Context.get(UpstreamSyncToolkit.tools[name].annotations, Tool.Readonly)).toBe(true);
      }
      for (const name of ["t3_upstream_sync_resolved", "t3_upstream_sync_ask"] as const) {
        expect(
          Context.getOrUndefined(
            UpstreamSyncToolkit.tools[name].annotations,
            McpSchema.EnabledWhen,
          ),
        ).toBe(McpInvocationContext.hiddenFromOutsideClients);
      }
    }),
);

it.layer(serverLayer)("upstream sync MCP tools", (it) => {
  it.effect("reaches only UpstreamMergeService.agent.* across every tool", () =>
    Effect.gen(function* () {
      resetHarness();
      const scope = threadScope(mergeThreadId, { runtimeMode: "full-access" });
      const runId = "run-1";
      state.runs.set(runId, makeRun(runId));

      const started = yield* callTool(
        "t3_upstream_sync_start",
        { projectId, tag: "v0.1.13" },
        scope,
      );
      expect(started.isError).toBe(false);
      expect(started.payload).toMatchObject({ runId: "run-started" });

      const current = yield* callTool("t3_upstream_sync_current", { projectId }, scope);
      expect(current.isError).toBe(false);
      expect(current.payload).toMatchObject({ runId });

      const status = yield* callTool("t3_upstream_sync_status", { runId }, scope);
      expect(status.isError).toBe(false);
      expect(status.payload).toMatchObject({ runId });

      const item = yield* callTool(
        "t3_upstream_sync_item",
        { runId, path: "apps/server/src/ws.ts" },
        scope,
      );
      expect(item.isError).toBe(false);
      expect(item.payload).toMatchObject({ item: { path: "apps/server/src/ws.ts" } });

      const ask = yield* callTool(
        "t3_upstream_sync_ask",
        { runId, kind: "question", path: "apps/server/src/ws.ts", text: "Keep fork hook?" },
        scope,
      );
      expect(ask.isError).toBe(false);
      expect(ask.payload).toMatchObject({
        runId,
        requests: [{ kind: "question", options: [] }],
      });

      const resolved = yield* callTool(
        "t3_upstream_sync_resolved",
        { runId, path: "apps/server/src/ws.ts" },
        scope,
      );
      expect(resolved.isError).toBe(false);
      expect(resolved.payload).toMatchObject({ runId, counts: { ai: 1, forAi: 0 } });

      expect(state.calls.every((call) => call.startsWith("agent."))).toBe(true);
      expect(state.calls).toEqual([
        "agent.start",
        "agent.current",
        "agent.status",
        "agent.item",
        "agent.status",
        "agent.ask",
        "agent.status",
        "agent.resolved",
      ]);
      expect(state.askInputs[0]?.options).toEqual([]);
    }),
  );

  it.effect("refuses start below full access without reaching the service", () =>
    Effect.gen(function* () {
      for (const modes of [
        { runtimeMode: "approval-required" },
        { runtimeMode: "auto-accept-edits" },
        { runtimeMode: "auto" },
        { runtimeMode: "full-access", interactionMode: "plan" },
      ] as const) {
        resetHarness();
        const result = yield* callTool(
          "t3_upstream_sync_start",
          { projectId, tag: "v0.1.13" },
          threadScope(mergeThreadId, modes),
        );
        expect(result.isError).toBe(true);
        expect(result.payload).toMatchObject({ code: "capability_denied" });
        expect(state.calls).toEqual([]);
      }
    }),
  );

  it.effect(
    "allows ask and resolved for the merge thread in every runtime and interaction mode",
    () =>
      Effect.gen(function* () {
        for (const runtimeMode of RuntimeMode.literals) {
          for (const interactionMode of ProviderInteractionMode.literals) {
            resetHarness();
            const runId = "run-modes";
            state.runs.set(runId, makeRun(runId));
            const scope = threadScope(mergeThreadId, { runtimeMode, interactionMode });

            const asked = yield* callTool(
              "t3_upstream_sync_ask",
              {
                runId,
                kind: "reopen",
                path: "apps/server/src/ws.ts",
                text: "Reopen?",
                options: ["ai", "me"],
              },
              scope,
            );
            expect(asked.isError).toBe(false);

            const resolved = yield* callTool(
              "t3_upstream_sync_resolved",
              { runId, path: "apps/server/src/ws.ts" },
              scope,
            );
            expect(resolved.isError).toBe(false);
            expect(state.calls).toEqual([
              "agent.status",
              "agent.ask",
              "agent.status",
              "agent.resolved",
            ]);
          }
        }
      }),
  );

  it.effect("refuses ask and resolved for another thread before calling resolved or ask", () =>
    Effect.gen(function* () {
      resetHarness();
      const runId = "run-other";
      state.runs.set(runId, makeRun(runId));
      const scope = threadScope(otherThreadId, { runtimeMode: "full-access" });

      for (const [name, args] of [
        ["t3_upstream_sync_resolved", { runId, path: "apps/server/src/ws.ts" }],
        [
          "t3_upstream_sync_ask",
          { runId, kind: "question", path: "apps/server/src/ws.ts", text: "Which?" },
        ],
      ] as const) {
        const result = yield* callTool(name, args, scope);
        expect(result.isError).toBe(true);
        expect(result.payload).toMatchObject({
          _tag: "MergeFailure",
          code: "access_denied",
          message: "Only the thread that works on this merge may do this.",
        });
      }
      expect(state.calls).toEqual(["agent.status", "agent.status"]);
    }),
  );

  it.effect("refuses ask and resolved when the service answers access_denied", () =>
    Effect.gen(function* () {
      resetHarness();
      const runId = "run-denied";
      state.runs.set(runId, makeRun(runId));
      const scope = threadScope(mergeThreadId, { runtimeMode: "full-access" });
      const denied = new MergeFailure({
        code: "access_denied",
        message: "You may not merge upstream here.",
      });

      state.statusFailure = denied;
      const onStatus = yield* callTool(
        "t3_upstream_sync_resolved",
        { runId, path: "apps/server/src/ws.ts" },
        scope,
      );
      expect(onStatus.isError).toBe(true);
      expect(onStatus.payload).toMatchObject({ _tag: "MergeFailure", code: "access_denied" });
      expect(state.calls).toEqual(["agent.status"]);

      state.statusFailure = undefined;
      state.resolvedFailure = denied;
      const onResolved = yield* callTool(
        "t3_upstream_sync_resolved",
        { runId, path: "apps/server/src/ws.ts" },
        scope,
      );
      expect(onResolved.isError).toBe(true);
      expect(onResolved.payload).toMatchObject({ _tag: "MergeFailure", code: "access_denied" });

      state.askFailure = denied;
      const onAsk = yield* callTool(
        "t3_upstream_sync_ask",
        { runId, kind: "question", path: "apps/server/src/ws.ts", text: "Which?" },
        scope,
      );
      expect(onAsk.isError).toBe(true);
      expect(onAsk.payload).toMatchObject({ _tag: "MergeFailure", code: "access_denied" });
    }),
  );

  it.effect(
    "keeps status under 32 KiB JSON with 125 realistic open items and an open request, with no events or results",
    () =>
      Effect.gen(function* () {
        resetHarness();
        const runId = "run-large";
        const items = Array.from({ length: 125 }, (_, index) =>
          makeItem(`apps/server/src/orchestration-v2/legacy/LegacyThreadImporter${index}.test.ts`, {
            kind: "upstream-deleted",
            title: "t".repeat(120),
            assigned: "ai",
          }),
        );
        const openRequest: Request = {
          id: "req-open",
          kind: "question",
          path: items[0]!.path,
          text: "Keep or drop this legacy importer test?",
          options: ["Keep", "Drop"],
          askedAt: EPOCH,
        };
        state.runs.set(
          runId,
          makeRun(runId, {
            items,
            activity: [{ at: EPOCH, by: "ai", text: "Started resolving items" }],
            checks: {
              state: "failed",
              results: [
                {
                  id: "check-1",
                  label: "Check",
                  state: "failed",
                  findings: [{ message: "Type error" }],
                },
              ],
            },
            ai: {
              threadId: mergeThreadId,
              purpose: "items",
              state: "waiting",
              requests: [
                openRequest,
                { ...openRequest, id: "req-done", answer: { value: "Keep", at: EPOCH } },
              ],
            },
          }),
        );

        const result = yield* callTool(
          "t3_upstream_sync_status",
          { runId },
          threadScope(mergeThreadId, { runtimeMode: "full-access" }),
        );
        expect(result.isError).toBe(false);
        expect(Buffer.byteLength(result.text, "utf8")).toBeLessThan(32 * 1024);

        const status = result.payload as Record<string, unknown>;
        expect(status).not.toHaveProperty("events");
        expect(status).not.toHaveProperty("results");
        expect(status).not.toHaveProperty("activity");
        expect(status).not.toHaveProperty("checks");
        expect(status).toMatchObject({
          runId,
          counts: { total: 125, forAi: 125, undecided: 0 },
          requests: [openRequest],
        });
        expect((status.items as ReadonlyArray<unknown>).length).toBe(125);
      }),
  );

  it.effect("defaults ask options to [] and enforces the 4-option limit", () =>
    Effect.gen(function* () {
      resetHarness();
      const runId = "run-options";
      state.runs.set(runId, makeRun(runId));
      const scope = threadScope(mergeThreadId, { runtimeMode: "full-access" });

      const withoutOptions = yield* callTool(
        "t3_upstream_sync_ask",
        { runId, kind: "question", path: "apps/server/src/ws.ts", text: "Which?" },
        scope,
      );
      expect(withoutOptions.isError).toBe(false);
      expect(state.askInputs[0]?.options).toEqual([]);

      const tooMany = yield* callTool(
        "t3_upstream_sync_ask",
        {
          runId,
          kind: "question",
          path: "apps/server/src/ws.ts",
          text: "Which?",
          options: ["1", "2", "3", "4", "5"],
        },
        scope,
      ).pipe(Effect.exit);
      expect(Exit.isFailure(tooMany)).toBe(true);
      if (Exit.isFailure(tooMany)) {
        expect(Cause.pretty(tooMany.cause)).toContain("InvalidParams");
      }
      expect(state.calls).toEqual(["agent.status", "agent.ask"]);
    }),
  );
});

it.layer(toolkitLayer)("upstream sync caller checks behind discovery", (it) => {
  it.effect("refuses ask and resolved for a caller without a thread", () =>
    Effect.gen(function* () {
      resetHarness();
      const runId = "run-outside";
      state.runs.set(runId, makeRun(runId));
      const built = yield* UpstreamSyncToolkit;

      const resolvedPart = yield* built
        .handle("t3_upstream_sync_resolved", { runId, path: "apps/server/src/ws.ts" })
        .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption));
      expect(resolvedPart.isFailure).toBe(true);
      expect(resolvedPart.result).toMatchObject({ code: "thread_credential_required" });

      const askPart = yield* built
        .handle("t3_upstream_sync_ask", {
          runId,
          kind: "question",
          path: "apps/server/src/ws.ts",
          text: "Which?",
          options: [],
        })
        .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption));
      expect(askPart.isFailure).toBe(true);
      expect(askPart.result).toMatchObject({ code: "thread_credential_required" });

      expect(state.calls).toEqual([]);
    }).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, outsideClientScope)),
  );
});
