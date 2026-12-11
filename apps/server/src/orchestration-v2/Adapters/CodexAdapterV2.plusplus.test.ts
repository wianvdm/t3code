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
import * as CodexClient from "effect-codex-app-server/client";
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
import {
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import * as CodexError from "effect-codex-app-server/errors";
import * as DateTime from "effect/DateTime";
import * as Exit from "effect/Exit";
import * as HostProcess from "@t3tools/shared/HostProcess";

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

const CODEX_TEST_MODEL_SELECTION = {
  instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
  model: "gpt-5.4",
} satisfies ModelSelection;

const CODEX_TEST_RUNTIME_POLICY = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});

const CODEX_TEST_THREAD_TITLE = "Codex continuation test";

function makeCodexTestAppThread(input: {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly now: DateTime.Utc;
}): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id: input.threadId,
    projectId: ProjectId.make(`project-${input.threadId}`),
    title: CODEX_TEST_THREAD_TITLE,
    providerInstanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
    modelSelection: CODEX_TEST_MODEL_SELECTION,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: input.providerThread.id,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: input.threadId,
    },
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

function makeCodexTestTurnInput(input: {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly now: DateTime.Utc;
  readonly attemptId: RunAttemptId;
  readonly text: string;
}): ProviderAdapter.ProviderAdapterV2TurnInput {
  return {
    appThread: makeCodexTestAppThread(input),
    threadId: input.threadId,
    runId: RunId.make(`run-${input.attemptId}`),
    runOrdinal: 1,
    providerTurnOrdinal: 1,
    attemptId: input.attemptId,
    rootNodeId: NodeId.make(`node-${input.attemptId}`),
    providerThread: input.providerThread,
    message: {
      createdBy: "user",
      creationSource: "web",
      messageId: MessageId.make(`message-${input.attemptId}`),
      text: input.text,
      attachments: [],
    },
    modelSelection: CODEX_TEST_MODEL_SELECTION,
    runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
  };
}

describe("CodexAdapterV2 context-bridged skills", () => {
  const makeBridgedTestProviderHost = (skillsRoute: string = "default") =>
    TestProviderHost.layer({
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        contextBridge: {
          enabled: true,
          defaultSource: "claudeAgent",
          routes: { codex: { skills: skillsRoute } },
        },
      },
    }).pipe(Layer.provide(NodeServices.layer));

  const makeMockClient = (options: {
    readonly onSkillsExtraRootsSet?: (
      params: unknown,
    ) => Effect.Effect<unknown, CodexError.CodexAppServerError>;
    readonly onRequest?: (method: string, params: unknown) => void;
  }) => {
    let turnCounter = 0;
    const client: CodexClient.CodexAppServerClient["Service"] = {
      raw: {} as any,
      request: (method: string, params: any): Effect.Effect<any, any> => {
        options.onRequest?.(method, params);
        if (method === "initialize") {
          return Effect.succeed({
            userAgent: "mock-codex",
            codexHome: "/tmp",
            platformFamily: "unix",
            platformOs: "macos",
          });
        }
        if (method === "skills/extraRoots/set") {
          if (options.onSkillsExtraRootsSet) {
            return options.onSkillsExtraRootsSet(params);
          }
          return Effect.succeed({});
        }
        if (method === "skills/list") {
          return Effect.succeed({
            data: [
              {
                cwd: "/workspace",
                errors: [],
                skills: [
                  {
                    name: "voice",
                    path: "/mock/home/.claude/skills/voice/SKILL.md",
                    enabled: true,
                    description: "Claude voice skill",
                  },
                ],
              },
            ],
          });
        }
        if (method === "thread/start") {
          return Effect.succeed({
            thread: {
              id: "native-thread-1",
              createdAt: 1000,
              updatedAt: 1000,
            },
          });
        }
        if (method === "turn/start") {
          return Effect.succeed({
            turn: {
              // The real app-server assigns a fresh id per turn; a reused id
              // reads as a stale earlier-run turn in startTurn.
              id: `turn-${++turnCounter}`,
              status: "completed",
              items: [],
            },
          });
        }
        if (method === "config/read") {
          return Effect.succeed({ config: {} });
        }
        return Effect.succeed({});
      },
      notify: () => Effect.void,
      handleServerRequest: () => Effect.void,
      handleServerNotification: () => Effect.void,
      handleUnknownServerRequest: () => Effect.void,
      handleUnknownServerNotification: () => Effect.void,
      // Never terminates: openSession forks an awaitTermination watcher that every client must provide.
      awaitTermination: Effect.never,
    };
    return client;
  };

  const openSessionWithMock = (client: CodexClient.CodexAppServerClient["Service"]) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const serverConfig = yield* ProviderReplayHarness.makeReplayServerConfig(
        "bridged-skills",
      ).pipe(Effect.orDie);
      const adapter = yield* CodexAdapterV2.makeCodexAdapterV2({
        instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
        settings: DEFAULT_CODEX_SETTINGS,
        environment: {},
        clientFactory: { open: () => Effect.succeed(client) },
        digest: yield* Digest.Digest,
        fileSystem,
        idAllocator,
        serverConfig,
      });
      const runtime = yield* adapter.openSession({
        threadId: ThreadId.make("thread-bridged-skills"),
        providerSessionId: ProviderSessionId.make("session-bridged-skills"),
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
      });
      return { adapter, runtime };
    });

  // A real on-disk bridged skill whose SKILL.md frontmatter name can differ
  // from its directory basename, so mentions are actual resolved skill names
  // rather than arbitrary $tokens.
  const makeSkillCwd = (options: { readonly dirName: string; readonly frontmatterName: string }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-codex-bridged-skill-" });
      const skillDir = path.join(cwd, ".claude", "skills", options.dirName);
      yield* fileSystem.makeDirectory(skillDir, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(skillDir, "SKILL.md"),
        `---\nname: ${options.frontmatterName}\ndescription: Test bridged skill\n---\n\n# ${options.frontmatterName}\n`,
      );
      return cwd;
    });

  const makeVoiceSkillCwd = makeSkillCwd({ dirName: "voice", frontmatterName: "voice" });

  it.effect(
    "synchronizes resolved skill roots to Codex app-server via skills/extraRoots/set and preserves native $voice mention",
    () =>
      Effect.gen(function* () {
        const sentRequests: Array<{ method: string; params: unknown }> = [];
        const mockClient = makeMockClient({
          onRequest: (method, params) => sentRequests.push({ method, params }),
        });
        const { runtime } = yield* openSessionWithMock(mockClient);

        const providerThread = yield* runtime.ensureThread({
          threadId: ThreadId.make("thread-bridged-skills"),
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
        });

        const userHome = yield* HostProcess.HomeDirectory;
        const path = yield* Path.Path;
        const expectedRoots = [
          path.join(userHome, ".claude", "skills"),
          path.resolve("/workspace", ".claude", "skills"),
        ];

        // skills/extraRoots/set was sent with the resolved roots
        const setRequest = sentRequests.find((r) => r.method === "skills/extraRoots/set");
        assert.isDefined(setRequest);
        assert.deepEqual(setRequest?.params, { extraRoots: expectedRoots });

        // Bridged Claude voice appears in app-server skills/list
        const skills = yield* mockClient.request("skills/list", { cwds: ["/workspace"] });
        assert.equal(skills.data[0]?.skills[0]?.name, "voice");

        // Starting turn with €voice sends $voice without fake prompt text
        yield* runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: ThreadId.make("thread-bridged-skills"),
            providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-voice"),
            text: "Please execute €voice for me",
          }),
        );

        const turnStartRequest = sentRequests.find((r) => r.method === "turn/start");
        assert.isDefined(turnStartRequest);
        // params is non-null once the request is found; keep the exact payload assertion
        const turnStartInput = turnStartRequest?.params as { input?: unknown } | undefined;
        assert.deepEqual(turnStartInput?.input, [
          { type: "text", text: "Please execute $voice for me" },
        ]);

        // Deduplication: extraRoots was not re-sent for identical roots on startTurn
        assert.equal(sentRequests.filter((r) => r.method === "skills/extraRoots/set").length, 1);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
            makeBridgedTestProviderHost("default"),
          ),
        ),
      ),
  );

  it.effect("preserves native behavior when skills route is native", () =>
    Effect.gen(function* () {
      const sentRequests: Array<{ method: string; params: unknown }> = [];
      const mockClient = makeMockClient({
        onRequest: (method, params) => sentRequests.push({ method, params }),
      });
      const { runtime } = yield* openSessionWithMock(mockClient);

      const providerThread = yield* runtime.ensureThread({
        threadId: ThreadId.make("thread-native-skills"),
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
      });

      yield* runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: ThreadId.make("thread-native-skills"),
          providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-native"),
          text: "Native turn text",
        }),
      );

      // No skills/extraRoots/set call should be made when route is native
      assert.isUndefined(sentRequests.find((r) => r.method === "skills/extraRoots/set"));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
          makeBridgedTestProviderHost("native"),
        ),
      ),
    ),
  );

  it.effect.each([
    { code: -32601, errorMessage: "Method not found: skills/extraRoots/set" },
    { code: -32602, errorMessage: "Invalid params for skills/extraRoots/set" },
  ])(
    "latches unsupported on permanent skills/extraRoots/set rejection $code: unrelated turns succeed and bridged skill mentions surface an honest diagnostic",
    ({ code, errorMessage }) =>
      Effect.gen(function* () {
        let extraRootsCalls = 0;
        const sentRequests: Array<{ method: string; params: unknown }> = [];
        const mockClient = makeMockClient({
          onRequest: (method, params) => sentRequests.push({ method, params }),
          onSkillsExtraRootsSet: () => {
            extraRootsCalls++;
            return Effect.fail(new CodexError.CodexAppServerRequestError({ code, errorMessage }));
          },
        });
        const { runtime } = yield* openSessionWithMock(mockClient);

        // Real bridged voice skill on disk, so a €voice mention is a genuine
        // bridged-skill mention rather than an arbitrary $token.
        const cwd = yield* makeVoiceSkillCwd;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd,
        });

        // ensureThread succeeds without failing unrelated setup
        const providerThread = yield* runtime.ensureThread({
          threadId: ThreadId.make("thread-unsupported-skills"),
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          runtimePolicy,
        });

        // Unrelated turn without skill mention succeeds
        yield* runtime.startTurn({
          ...makeCodexTestTurnInput({
            threadId: ThreadId.make("thread-unsupported-skills"),
            providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-unrelated"),
            text: "Unrelated turn text",
          }),
          runtimePolicy,
        });
        assert.equal(sentRequests.filter((r) => r.method === "turn/start").length, 1);

        // Misleading RPC dispatch is removed: extraRoots/set was not called again
        assert.equal(extraRootsCalls, 1);

        // Turn invoking a bridged skill fails honestly
        const skillTurnResult = yield* runtime
          .startTurn({
            ...makeCodexTestTurnInput({
              threadId: ThreadId.make("thread-unsupported-skills"),
              providerThread,
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make("attempt-skill"),
              text: "Please run €voice",
            }),
            runtimePolicy,
          })
          .pipe(Effect.exit);

        assert.isTrue(Exit.isFailure(skillTurnResult));
        if (Exit.isFailure(skillTurnResult)) {
          const failure: any = skillTurnResult.cause;
          assert.include(String(failure), "skills/extraRoots/set");
          assert.include(String(failure), "voice");
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
            makeBridgedTestProviderHost("default"),
          ),
        ),
      ),
  );

  it.effect("updates extraRoots when cwd changes between turns", () =>
    Effect.gen(function* () {
      const sentRequests: Array<{ method: string; params: unknown }> = [];
      const mockClient = makeMockClient({
        onRequest: (method, params) => sentRequests.push({ method, params }),
      });
      const { runtime } = yield* openSessionWithMock(mockClient);

      const providerThread = yield* runtime.ensureThread({
        threadId: ThreadId.make("thread-cwd-update"),
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
      });

      // Second turn with different cwd
      const otherCwdPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: "/other-workspace",
      });

      yield* runtime.startTurn({
        ...makeCodexTestTurnInput({
          threadId: ThreadId.make("thread-cwd-update"),
          providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-other-cwd"),
          text: "Turn with other cwd",
        }),
        runtimePolicy: otherCwdPolicy,
      });

      const userHome = yield* HostProcess.HomeDirectory;
      const path = yield* Path.Path;
      const setRequests = sentRequests.filter((r) => r.method === "skills/extraRoots/set");
      assert.equal(setRequests.length, 2);
      assert.deepEqual(setRequests[0]?.params, {
        extraRoots: [
          path.join(userHome, ".claude", "skills"),
          path.resolve("/workspace", ".claude", "skills"),
        ],
      });
      assert.deepEqual(setRequests[1]?.params, {
        extraRoots: [
          path.join(userHome, ".claude", "skills"),
          path.resolve("/other-workspace", ".claude", "skills"),
        ],
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
          makeBridgedTestProviderHost("default"),
        ),
      ),
    ),
  );

  it.effect(
    "keeps a transient skills/extraRoots/set failure fail-open: the bridged voice turn proceeds and a later sync retries instead of latching",
    () =>
      Effect.gen(function* () {
        const cwd = yield* makeVoiceSkillCwd;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd,
        });

        let extraRootsCalls = 0;
        const sentRequests: Array<{ method: string; params: unknown }> = [];
        const mockClient = makeMockClient({
          onRequest: (method, params) => sentRequests.push({ method, params }),
          onSkillsExtraRootsSet: () => {
            extraRootsCalls++;
            return Effect.fail(
              new CodexError.CodexAppServerRequestError({
                code: -32000,
                errorMessage: "app-server is unavailable",
              }),
            );
          },
        });
        const { runtime } = yield* openSessionWithMock(mockClient);

        // The transient RPC failure never propagates into session setup.
        const providerThread = yield* runtime.ensureThread({
          threadId: ThreadId.make("thread-extra-roots-fail-open"),
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          runtimePolicy,
        });

        // A native-only turn proceeds, including text that merely looks like a skill token.
        yield* runtime.startTurn({
          ...makeCodexTestTurnInput({
            threadId: ThreadId.make("thread-extra-roots-fail-open"),
            providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-native-path"),
            text: "Remember to put $PATH first",
          }),
          runtimePolicy,
        });

        // A real mention of the bridged voice skill proceeds too: a transient
        // failure never latches the unsupported guard.
        yield* runtime.startTurn({
          ...makeCodexTestTurnInput({
            threadId: ThreadId.make("thread-extra-roots-fail-open"),
            providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-voice"),
            text: "Please run €voice",
          }),
          runtimePolicy,
        });
        const turnStarts = sentRequests.filter((r) => r.method === "turn/start");
        assert.equal(turnStarts.length, 2);
        const turnStartInput = turnStarts[1]?.params as { input?: unknown } | undefined;
        assert.deepEqual(turnStartInput?.input, [{ type: "text", text: "Please run $voice" }]);

        // The failure is fail-open, so each later sync retries the RPC instead
        // of permanently downgrading bridged skills (ensureThread + 2 turns).
        assert.equal(extraRootsCalls, 3);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
            makeBridgedTestProviderHost("default"),
          ),
        ),
      ),
  );

  it.effect(
    "rescans bridged skill names on unchanged roots: added, removed, and renamed skills are reflected",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        let extraRootsCalls = 0;
        const mockClient = makeMockClient({
          onSkillsExtraRootsSet: () => {
            extraRootsCalls++;
            return Effect.fail(
              new CodexError.CodexAppServerRequestError({
                code: -32601,
                errorMessage: "Method not found: skills/extraRoots/set",
              }),
            );
          },
        });
        const { runtime } = yield* openSessionWithMock(mockClient);

        // Latch unsupported with on-disk skills registered under their
        // frontmatter names (the directory basenames differ).
        const cwd = yield* makeSkillCwd({ dirName: "alpha-dir", frontmatterName: "alpha" });
        const skillsRoot = path.join(cwd, ".claude", "skills");
        const gammaDir = path.join(skillsRoot, "gamma-dir");
        yield* fileSystem.makeDirectory(gammaDir, { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(gammaDir, "SKILL.md"),
          "---\nname: gamma\ndescription: Test bridged skill\n---\n\n# gamma\n",
        );
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId: ThreadId.make("thread-extra-roots-rescan"),
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        const runTurn = (attemptId: string, text: string) =>
          runtime
            .startTurn({
              ...makeCodexTestTurnInput({
                threadId: ThreadId.make("thread-extra-roots-rescan"),
                providerThread,
                now,
                attemptId: RunAttemptId.make(attemptId),
                text,
              }),
              runtimePolicy,
            })
            .pipe(Effect.exit);

        // The frontmatter name is guarded; the differing directory basename is not.
        assert.isTrue(Exit.isFailure(yield* runTurn("attempt-alpha", "Please run €alpha")));
        assert.isTrue(Exit.isSuccess(yield* runTurn("attempt-alpha-dir", "Please run €alpha-dir")));

        // Unchanged roots, changed skills: add beta, remove alpha, rename gamma.
        const betaDir = path.join(skillsRoot, "beta-dir");
        yield* fileSystem.makeDirectory(betaDir, { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(betaDir, "SKILL.md"),
          "---\nname: beta\ndescription: Test bridged skill\n---\n\n# beta\n",
        );
        yield* fileSystem.remove(path.join(skillsRoot, "alpha-dir"), { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(gammaDir, "SKILL.md"),
          "---\nname: gamma-renamed\ndescription: Test bridged skill\n---\n\n# gamma-renamed\n",
        );

        const betaResult = yield* runTurn("attempt-beta", "Please run €beta");
        assert.isTrue(Exit.isFailure(betaResult));
        if (Exit.isFailure(betaResult)) assert.include(String(betaResult.cause), "beta");
        assert.isTrue(Exit.isSuccess(yield* runTurn("attempt-alpha-gone", "Please run €alpha")));
        assert.isTrue(Exit.isSuccess(yield* runTurn("attempt-gamma", "Please run €gamma")));
        const renamedResult = yield* runTurn("attempt-gamma-renamed", "Please run €gamma-renamed");
        assert.isTrue(Exit.isFailure(renamedResult));
        if (Exit.isFailure(renamedResult)) {
          assert.include(String(renamedResult.cause), "gamma-renamed");
        }

        // Roots never changed, so the latched session never re-sent the RPC.
        assert.equal(extraRootsCalls, 1);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
            makeBridgedTestProviderHost("default"),
          ),
        ),
      ),
  );
});
