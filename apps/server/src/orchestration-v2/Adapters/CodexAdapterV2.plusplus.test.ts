import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CodexSettings,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import type { ProjectInstructions } from "@t3tools/plusplus/projectInstructions";
import { assert, describe, it } from "@effect/vitest";
import type { V2TurnStartParams__AdditionalContextEntry } from "effect-codex-app-server/schema";
import type * as CodexClient from "effect-codex-app-server/client";
import * as CodexReplay from "effect-codex-app-server/replay";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import packageJson from "../../../package.json" with { type: "json" };

import { CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES } from "../../provider/CodexDeveloperInstructions.ts";
import { codexTurnAdditionalContext } from "../../plusplus/adapters/codexAdapterHooks.ts";
import { refreshCodexProjectInstructionsCache } from "../../plusplus/projectInstructions/codex.ts";
import * as CodexAdapterV2 from "./CodexAdapterV2.ts";
import * as CodexAdapterV2Testkit from "./CodexAdapterV2.testkit.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../testkit/ProviderReplayHarness.ts";

const first = { id: "snapshot-1", text: "<token_efficiency>first</token_efficiency>" };
const second = { id: "snapshot-2", text: "<token_efficiency>second</token_efficiency>" };
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const runtimePolicy = {
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: null,
} as const;
const DEFAULT_CODEX_SETTINGS = Schema.decodeSync(CodexSettings)({});
const utf8Length = (text: string) => new TextEncoder().encode(text).byteLength;

const buildParams = (input: {
  readonly hasT3Mcp?: boolean;
  readonly projectInstructions?: ProjectInstructions;
  readonly appContext?: ReadonlyArray<{ readonly key: string; readonly text: string }>;
}) =>
  CodexAdapterV2.buildCodexTurnStartParams({
    nativeThreadId: "native-codex-thread",
    codexInput: [{ type: "text", text: "Continue." }],
    runtimePolicy,
    modelSelection,
    ...(input.hasT3Mcp === undefined ? {} : { hasT3Mcp: input.hasT3Mcp }),
    ...(input.appContext === undefined ? {} : { appContext: input.appContext }),
  }).pipe(
    Effect.map((params) => ({
      ...params,
      additionalContext: codexTurnAdditionalContext(params.additionalContext, {
        bridgedContext: undefined,
        projectInstructions: input.projectInstructions,
      }),
    })),
  );

const instructionEntries = (
  additionalContext: Record<string, V2TurnStartParams__AdditionalContextEntry> | undefined,
) =>
  Object.entries(additionalContext ?? {}).filter(([key]) =>
    key.startsWith("t3_project_instructions_"),
  );

describe("Codex project instruction delivery", () => {
  it.effect.each([false, true])("delivers application context with hasT3Mcp=%s", (hasT3Mcp) =>
    Effect.gen(function* () {
      const params = yield* buildParams({ hasT3Mcp, projectInstructions: first });
      assert.deepEqual(instructionEntries(params.additionalContext), [
        ["t3_project_instructions_01", { kind: "application", value: first.text }],
      ]);
    }),
  );

  it.effect("chunks at UTF-8-safe paragraph and code-point boundaries with ordered keys", () =>
    Effect.gen(function* () {
      const text = `${"a".repeat(3900)}\n\n${"🙂".repeat(1000)}\nlast`;
      const params = yield* buildParams({
        projectInstructions: { id: "large", text },
      });
      const entries = instructionEntries(params.additionalContext);
      const keys = entries.map(([key]) => key);

      assert.deepEqual(keys, [
        "t3_project_instructions_01",
        "t3_project_instructions_02",
        "t3_project_instructions_03",
      ]);
      assert.equal(entries.map(([, entry]) => entry.value).join(""), text);
      assert.isTrue(entries[0]?.[1].value.endsWith("\n\n"));
      assert.isTrue(
        entries.every(
          ([, entry]) =>
            entry.value.length > 0 &&
            utf8Length(entry.value) <= CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
        ),
      );
    }),
  );

  it.effect("leaves untrusted appContext unchanged and omits instruction keys when disabled", () =>
    Effect.gen(function* () {
      const appContext = [{ key: "mcp_app_todos", text: "Filtered to overdue" }];
      const enabled = yield* buildParams({ projectInstructions: first, appContext });
      const disabled = yield* buildParams({ appContext });

      assert.deepEqual(enabled.additionalContext?.mcp_app_todos, {
        kind: "untrusted",
        value: "Filtered to overdue",
      });
      assert.deepEqual(disabled.additionalContext?.mcp_app_todos, {
        kind: "untrusted",
        value: "Filtered to overdue",
      });
      assert.deepEqual(instructionEntries(disabled.additionalContext), []);
    }),
  );

  it.effect(
    "refreshes compaction restoration after disable, replacement and an adapter restart",
    () =>
      Effect.gen(function* () {
        const threadId = "native-codex-thread";
        const existing = {
          t3_code_runtime: { kind: "application", value: "runtime" },
          mcp_app_todos: { kind: "untrusted", value: "user data" },
          t3_project_instructions_01: { kind: "application", value: "stale-1" },
          t3_project_instructions_02: { kind: "application", value: "stale-2" },
        } satisfies Record<string, V2TurnStartParams__AdditionalContextEntry>;
        const cache = yield* Ref.make(
          new Map<string, Record<string, V2TurnStartParams__AdditionalContextEntry>>([
            [threadId, existing],
          ]),
        );

        yield* refreshCodexProjectInstructionsCache(cache, threadId, first);
        const replaced = (yield* Ref.get(cache)).get(threadId);
        assert.deepEqual(instructionEntries(replaced), [
          ["t3_project_instructions_01", { kind: "application", value: first.text }],
        ]);
        assert.equal(replaced?.t3_code_runtime, existing.t3_code_runtime);
        assert.equal(replaced?.mcp_app_todos, existing.mcp_app_todos);

        yield* refreshCodexProjectInstructionsCache(cache, threadId, undefined);
        const disabled = (yield* Ref.get(cache)).get(threadId);
        assert.deepEqual(instructionEntries(disabled), []);
        assert.equal(disabled?.t3_code_runtime, existing.t3_code_runtime);
        assert.equal(disabled?.mcp_app_todos, existing.mcp_app_todos);

        const emptyCache = yield* Ref.make(
          new Map<string, Record<string, V2TurnStartParams__AdditionalContextEntry>>(),
        );
        yield* refreshCodexProjectInstructionsCache(emptyCache, threadId, second);
        assert.deepEqual(instructionEntries((yield* Ref.get(emptyCache)).get(threadId)), [
          ["t3_project_instructions_01", { kind: "application", value: second.text }],
        ]);
      }),
  );

  it.effect("refreshes instructions before Codex starts compaction", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nativeThreadId = "native-codex-project-instructions-compaction";
        const transcript: CodexReplay.CodexAppServerReplayTranscript = {
          provider: "codex",
          protocol: "codex.app-server",
          version: "0.144.0",
          scenario: "project_instructions_compaction_order",
          entries: [
            {
              type: "expect_outbound",
              label: "initialize",
              frame: {
                id: 1,
                method: "initialize",
                params: {
                  clientInfo: { name: "T3 Code", title: "T3 Code", version: packageJson.version },
                  capabilities: {
                    experimentalApi: true,
                    optOutNotificationMethods: ["turn/diff/updated"],
                    extensions: {
                      "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] },
                    },
                  },
                },
              },
            },
            {
              type: "emit_inbound",
              label: "initialize",
              frame: {
                id: 1,
                result: {
                  userAgent: "T3 Code/0.156.1",
                  codexHome: "/tmp/codex-home",
                  platformFamily: "unix",
                  platformOs: "macos",
                },
              },
            },
            { type: "expect_outbound", label: "initialized", frame: { method: "initialized" } },
            {
              type: "expect_outbound",
              label: "config/read",
              frame: {
                id: 2,
                method: "config/read",
                params: { cwd: "/workspace", includeLayers: false },
              },
            },
            {
              type: "emit_inbound",
              label: "config/read",
              frame: { id: 2, result: { config: {}, origins: {} } },
            },
            {
              type: "expect_outbound",
              label: "thread/start",
              frame: {
                id: 3,
                method: "thread/start",
                params: { config: CodexAdapterV2.CODEX_THREAD_CONFIG },
              },
            },
            {
              type: "emit_inbound",
              label: "thread/start",
              frame: {
                id: 3,
                result: {
                  thread: {
                    id: nativeThreadId,
                    sessionId: nativeThreadId,
                    projectId: null,
                    forkedFromId: null,
                    preview: "",
                    ephemeral: false,
                    modelProvider: "openai",
                    createdAt: 1782622440,
                    updatedAt: 1782622440,
                    status: { type: "idle" },
                    path: `/tmp/${nativeThreadId}.jsonl`,
                    cwd: "/workspace",
                    cliVersion: "0.144.0",
                    source: "vscode",
                    threadSource: null,
                    agentNickname: null,
                    agentRole: null,
                    gitInfo: null,
                    name: null,
                    turns: [],
                  },
                  model: "gpt-5.4",
                  modelProvider: "openai",
                  serviceTier: null,
                  cwd: "/workspace",
                  instructionSources: [],
                  approvalPolicy: "on-request",
                  approvalsReviewer: "user",
                  sandbox: { type: "workspaceWrite", writableRoots: [], networkAccess: false },
                  reasoningEffort: "medium",
                },
              },
            },
            {
              type: "expect_outbound",
              label: "compact",
              frame: {
                id: 4,
                method: "thread/compact/start",
                params: { threadId: nativeThreadId },
              },
            },
            { type: "emit_inbound", label: "compact response", frame: { id: 4, result: {} } },
            {
              type: "emit_inbound",
              label: "compaction turn started",
              frame: {
                method: "turn/started",
                params: {
                  threadId: nativeThreadId,
                  turn: {
                    id: "compact-turn",
                    items: [],
                    itemsView: "notLoaded",
                    status: "inProgress",
                    error: null,
                    startedAt: 1782622440,
                    completedAt: null,
                    durationMs: null,
                  },
                },
              },
            },
            {
              type: "emit_inbound",
              label: "compacted",
              frame: {
                method: "item/completed",
                params: {
                  threadId: nativeThreadId,
                  turnId: "compact-turn",
                  item: { type: "contextCompaction", id: "compact-item" },
                },
              },
            },
            {
              type: "emit_inbound",
              label: "compaction turn completed",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: {
                    id: "compact-turn",
                    items: [],
                    itemsView: "notLoaded",
                    status: "completed",
                    error: null,
                    startedAt: 1782622440,
                    completedAt: 1782622450,
                    durationMs: null,
                  },
                },
              },
            },
            {
              type: "expect_outbound",
              label: "restore refreshed instructions",
              frame: {
                id: 5,
                method: "thread/inject_items",
                params: {
                  threadId: nativeThreadId,
                  items: [
                    {
                      type: "message",
                      role: "developer",
                      content: [
                        {
                          type: "input_text",
                          text: `<t3_project_instructions_01>${first.text}</t3_project_instructions_01>`,
                        },
                      ],
                    },
                  ],
                },
              },
            },
            { type: "emit_inbound", label: "restored", frame: { id: 5, result: {} } },
          ],
        };
        const driver = yield* CodexReplay.makeReplayDriver(transcript);
        const registryContext = yield* Layer.build(
          CodexAdapterV2Testkit.layer({ transcript, driver }).pipe(
            Layer.provide(McpProviderSessions.layer),
          ),
        );
        const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2.pipe(
          Effect.provide(registryContext),
        );
        const adapter = yield* registry.get(CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID);
        const threadId = ThreadId.make("thread-codex-project-instructions-compaction");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: "/workspace",
        });
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-codex-compaction"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const attemptId = RunAttemptId.make("attempt-codex-project-instructions-compaction");
        const result = yield* runtime.compactThread!({
          appThread: {
            id: threadId,
            projectId: ProjectId.make("project-codex-project-instructions"),
            lineage: {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: threadId,
            },
          } as ProviderAdapter.ProviderAdapterV2TurnInput["appThread"],
          threadId,
          runId: RunId.make("run-codex-project-instructions-compaction"),
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId,
          rootNodeId: NodeId.make("node-codex-project-instructions-compaction"),
          providerThread,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("message-codex-project-instructions-compaction"),
            text: "/compact",
            attachments: [],
          },
          modelSelection,
          runtimePolicy,
          projectInstructions: first,
        });
        assert.isUndefined(result);
      }),
    ),
  );
});

describe("Codex context bridge delivery", () => {
  const BRIDGED_INSTRUCTIONS = "Bridge the house style.";

  it.effect("sends the bridged block inside the runtime entry of turn/start", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-codex-bridged-context-",
      });
      yield* fileSystem.writeFileString(path.join(cwd, "CLAUDE.md"), BRIDGED_INSTRUCTIONS);
      const threadId = ThreadId.make("thread-codex-bridged-context");
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("environment-codex-bridged-context"),
        threadId,
        providerSessionId: "mcp-session-codex-bridged-context",
        providerInstanceId: modelSelection.instanceId,
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer bridged-context-token",
        browserToolsAvailable: true,
      });
      const requests: Array<{ method: string; params: unknown }> = [];
      let turnCounter = 0;
      const client: CodexClient.CodexAppServerClient["Service"] = {
        raw: {} as never,
        request: ((method: string, params: unknown): Effect.Effect<unknown, never> => {
          requests.push({ method, params });
          if (method === "initialize") {
            return Effect.succeed({
              userAgent: "mock-codex",
              codexHome: "/tmp",
              platformFamily: "unix",
              platformOs: "macos",
            });
          }
          if (method === "thread/start") {
            return Effect.succeed({
              thread: { id: "native-bridged-context", createdAt: 1000, updatedAt: 1000 },
            });
          }
          if (method === "turn/start") {
            return Effect.succeed({
              turn: { id: `turn-${++turnCounter}`, status: "completed", items: [] },
            });
          }
          if (method === "config/read") return Effect.succeed({ config: {} });
          return Effect.succeed({});
        }) as CodexClient.CodexAppServerClient["Service"]["request"],
        notify: () => Effect.void,
        handleServerRequest: () => Effect.void,
        handleServerNotification: () => Effect.void,
        handleUnknownServerRequest: () => Effect.void,
        handleUnknownServerNotification: () => Effect.void,
        awaitTermination: Effect.never,
      };
      const adapter = yield* CodexAdapterV2.makeCodexAdapterV2({
        instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
        settings: DEFAULT_CODEX_SETTINGS,
        environment: {},
        clientFactory: { open: () => Effect.succeed(client) },
        digest: yield* Digest.Digest,
        fileSystem,
        idAllocator: yield* IdAllocator.IdAllocatorV2,
        serverConfig: yield* ProviderReplayHarness.makeReplayServerConfig("bridged-context").pipe(
          Effect.orDie,
        ),
      });
      const bridgedRuntimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd,
      });
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-codex-bridged-context"),
        modelSelection,
        runtimePolicy: bridgedRuntimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy: bridgedRuntimePolicy,
      });
      const attemptId = RunAttemptId.make("attempt-codex-bridged-context");
      yield* runtime.startTurn({
        appThread: {
          id: threadId,
          projectId: ProjectId.make("project-codex-bridged-context"),
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        } as ProviderAdapter.ProviderAdapterV2TurnInput["appThread"],
        threadId,
        runId: RunId.make("run-codex-bridged-context"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId,
        rootNodeId: NodeId.make("node-codex-bridged-context"),
        providerThread,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("message-codex-bridged-context"),
          text: "Continue.",
          attachments: [],
        },
        modelSelection,
        runtimePolicy: bridgedRuntimePolicy,
      });

      const turnStart = requests.find((request) => request.method === "turn/start");
      const turnStartParams = turnStart?.params as
        | { additionalContext?: Record<string, V2TurnStartParams__AdditionalContextEntry> }
        | undefined;
      const additionalContext = turnStartParams?.additionalContext;
      const runtimeEntry = additionalContext?.t3_code_runtime;
      assert.equal(runtimeEntry?.kind, "application");
      assert.include(runtimeEntry?.value ?? "", BRIDGED_INSTRUCTIONS);
      assert.isTrue(runtimeEntry?.value.includes("<runtime_info>"));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
          TestProviderHost.layer({
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              contextBridge: {
                enabled: true,
                defaultSource: "claudeAgent",
                routes: { codex: { instructions: "default" } },
              },
            },
          }).pipe(Layer.provide(NodeServices.layer)),
        ),
      ),
    ),
  );
});
