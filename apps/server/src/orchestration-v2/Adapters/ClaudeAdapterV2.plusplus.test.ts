// @effect-diagnostics nodeBuiltinImport:off -- workflow fixtures use files and the fake Claude CLI uses Node streams
import type { ProjectInstructions } from "@t3tools/plusplus/projectInstructions";
import { withProjectInstructionsKey } from "@t3tools/plusplus/projectInstructions";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { claudeEffectiveQueryKey } from "../../plusplus/projectInstructions/claude.ts";
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import { beforeEach, vi } from "vite-plus/test";
import type { SDKMessage, SDKResultMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ClaudeSettings,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  OrchestrationV2ProviderThread,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { type ClaudeModelCatalog } from "../../provider/ClaudeModelCatalog.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ClaudeAdapterV2 from "./ClaudeAdapterV2.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";

const first = { id: "snapshot-1", text: "<token_efficiency>first</token_efficiency>" };
const second = { id: "snapshot-2", text: "<token_efficiency>second</token_efficiency>" };
const base = "claude-query-policy";
const nativeThreadId = "native-claude-thread";

interface LiveQuery {
  readonly nativeThreadId: string;
  readonly stopping: boolean;
  readonly queryPolicyKey: string;
}

const effectiveKey = (
  existing: LiveQuery | null,
  projectInstructions: ProjectInstructions | undefined,
  backgroundBusy = false,
  baseKey = base,
) =>
  Ref.make(existing).pipe(
    Effect.flatMap((queryContext) =>
      claudeEffectiveQueryKey({
        base: baseKey,
        projectInstructions,
        queryContext,
        nativeThreadId,
        backgroundBusy: () => Effect.succeed(backgroundBusy),
      }),
    ),
  );

describe("Claude project instruction delivery", () => {
  it.effect(
    "defers enable, disable and refresh only while provider-native background work runs",
    () =>
      Effect.gen(function* () {
        const disabled = withProjectInstructionsKey(base, undefined);
        const enabled = withProjectInstructionsKey(base, first);
        const refreshed = withProjectInstructionsKey(base, second);

        assert.equal(
          yield* effectiveKey(
            { nativeThreadId, stopping: false, queryPolicyKey: disabled },
            first,
            true,
          ),
          disabled,
        );
        assert.equal(
          yield* effectiveKey(
            { nativeThreadId, stopping: false, queryPolicyKey: enabled },
            undefined,
            true,
          ),
          enabled,
        );
        assert.equal(
          yield* effectiveKey(
            { nativeThreadId, stopping: false, queryPolicyKey: enabled },
            second,
            true,
          ),
          enabled,
        );
        assert.equal(
          yield* effectiveKey({ nativeThreadId, stopping: false, queryPolicyKey: enabled }, second),
          refreshed,
        );
      }),
  );

  it.effect("reuses the live key only when project instructions are the sole difference", () =>
    Effect.gen(function* () {
      const enabled = withProjectInstructionsKey(base, first);
      const otherPolicy = withProjectInstructionsKey("other-query-policy", second);

      assert.equal(
        yield* effectiveKey(
          { nativeThreadId, stopping: false, queryPolicyKey: enabled },
          second,
          true,
          "other-query-policy",
        ),
        otherPolicy,
      );
      assert.equal(
        yield* effectiveKey(
          { nativeThreadId, stopping: true, queryPolicyKey: enabled },
          second,
          true,
        ),
        withProjectInstructionsKey(base, second),
      );
    }),
  );
});

vi.mock("@anthropic-ai/claude-agent-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof ClaudeSdk>()),
  resolveSettings: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(ClaudeSdk.resolveSettings).mockReset().mockResolvedValue({
    effective: {},
    provenance: {},
    sources: [],
  });
});

const DEFAULT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});

const layerTestProviderHost = TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer));

const CLAUDE_TEST_MODEL_SELECTION = {
  instanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
  model: "claude-sonnet-4-6",
  options: [{ id: "effort", value: "ultrathink" }],
} satisfies ModelSelection;

const CLAUDE_TEST_RUNTIME_POLICY = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});

function makeClaudeTestAppThread(input: {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly now: DateTime.Utc;
  readonly title?: string;
}): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id: input.threadId,
    projectId: ProjectId.make(`project-${input.threadId}`),
    title: input.title ?? "Claude attachment test",
    providerInstanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
    modelSelection: CLAUDE_TEST_MODEL_SELECTION,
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

function makeClaudeTestTurnInput(input: {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly now: DateTime.Utc;
  readonly attemptId: RunAttemptId;
  readonly text: string;
  readonly attachments: ProviderAdapter.ProviderAdapterV2TurnInput["message"]["attachments"];
  readonly providerTurnOrdinal?: number;
  readonly nativeThreadHasTurns?: boolean;
  readonly title?: string;
  readonly messageCreatedBy?: ProviderAdapter.ProviderAdapterV2TurnInput["message"]["createdBy"];
  readonly messageCreationSource?: ProviderAdapter.ProviderAdapterV2TurnInput["message"]["creationSource"];
  readonly modelSelection?: ModelSelection;
  readonly runtimePolicy?: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
}): ProviderAdapter.ProviderAdapterV2TurnInput {
  return {
    appThread: makeClaudeTestAppThread(input),
    threadId: input.threadId,
    runId: RunId.make(`run-${input.attemptId}`),
    runOrdinal: 1,
    providerTurnOrdinal: input.providerTurnOrdinal ?? 1,
    ...(input.nativeThreadHasTurns === undefined
      ? {}
      : { nativeThreadHasTurns: input.nativeThreadHasTurns }),
    attemptId: input.attemptId,
    rootNodeId: NodeId.make(`node-${input.attemptId}`),
    providerThread: input.providerThread,
    message: {
      createdBy: input.messageCreatedBy ?? "user",
      creationSource: input.messageCreationSource ?? "web",
      messageId: MessageId.make(`message-${input.attemptId}`),
      text: input.text,
      attachments: input.attachments,
    },
    modelSelection: input.modelSelection ?? CLAUDE_TEST_MODEL_SELECTION,
    runtimePolicy: input.runtimePolicy ?? CLAUDE_TEST_RUNTIME_POLICY,
  };
}

describe("ClaudeAdapterV2 context bridge", () => {
  const baseInput = {
    modelSelection: CLAUDE_TEST_MODEL_SELECTION,
    nativeThreadId: "bridged-thread",
    resume: false,
    cwd: "/workspace",
  } as const;

  it("appends bridged context to the preset system prompt", () => {
    const options = ClaudeAdapterV2.makeClaudeQueryOptions({
      ...baseInput,
      bridgedContext:
        '<!-- t3-context-bridge -->\n<project_context source="claudeAgent" target="claudeAgent" />',
    });
    const systemPrompt = options.systemPrompt;
    assert.isDefined(systemPrompt);
    if (
      systemPrompt === undefined ||
      typeof systemPrompt === "string" ||
      Array.isArray(systemPrompt) ||
      systemPrompt.type !== "preset"
    ) {
      throw new Error("expected a preset system prompt");
    }
    assert.include(systemPrompt.append, "<!-- t3-context-bridge -->");
    assert.include(systemPrompt.append, "<runtime_info>");
  });

  it.each([undefined, ""])(
    "leaves the system prompt byte-identical without bridged context (%s)",
    (bridgedContext) => {
      const options = ClaudeAdapterV2.makeClaudeQueryOptions({ ...baseInput, bridgedContext });
      const baseline = ClaudeAdapterV2.makeClaudeQueryOptions(baseInput);
      assert.deepEqual(options.systemPrompt, baseline.systemPrompt);
    },
  );
});

describe("ClaudeAdapterV2 background wake turns", () => {
  const WAKE_NATIVE_SESSION = "native-thread-claude-wake";

  const WAKE_TASK_ID = "bdqirlcyw";

  const WAKE_TOOL_USE_ID = "toolu_01Rs6JNNf5SqHRxpq5DeJHrW";

  const WAKE_TASK_DESCRIPTION = "Background sleep test";

  function claudeSdkFrame(frame: unknown): SDKMessage {
    if (
      typeof frame !== "object" ||
      frame === null ||
      typeof Reflect.get(frame, "type") !== "string"
    ) {
      throw new Error("Frame is not a Claude Agent SDK message.");
    }
    return frame as SDKMessage;
  }

  const wakeTaskStarted = claudeSdkFrame({
    type: "system",
    subtype: "task_started",
    task_id: WAKE_TASK_ID,
    tool_use_id: WAKE_TOOL_USE_ID,
    description: WAKE_TASK_DESCRIPTION,
    is_backgrounded: true,
    task_type: "local_bash",
    uuid: "00000000-0000-4000-8000-000000000101",
    session_id: WAKE_NATIVE_SESSION,
  });

  const makeResultFrame = (input: {
    readonly uuid: string;
    readonly result: string;
    readonly numTurns?: number;
    readonly origin?: { readonly kind: "task-notification" };
    readonly subtype?: string;
    readonly isError?: boolean;
    readonly errors?: ReadonlyArray<string>;
    readonly apiErrorStatus?: number;
    // null omits the field, as the CLI does on a zero-turn result.
    readonly terminalReason?: SDKResultMessage["terminal_reason"] | null;
    readonly usage?: {
      readonly input_tokens: number;
      readonly output_tokens: number;
      readonly cache_creation_input_tokens: number;
      readonly cache_read_input_tokens: number;
    };
    readonly modelUsage?: SDKResultMessage["modelUsage"];
  }) =>
    claudeSdkFrame({
      type: "result",
      subtype: input.subtype ?? "success",
      duration_ms: 10,
      duration_api_ms: 10,
      is_error: input.isError ?? false,
      num_turns: input.numTurns ?? 1,
      result: input.result,
      stop_reason: "end_turn",
      total_cost_usd: 0,
      usage: input.usage ?? {
        input_tokens: 1,
        output_tokens: 1,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
      modelUsage: input.modelUsage ?? {},
      permission_denials: [],
      uuid: input.uuid,
      session_id: WAKE_NATIVE_SESSION,
      ...(input.origin === undefined ? {} : { origin: input.origin }),
      ...(input.errors === undefined ? {} : { errors: input.errors }),
      ...(input.apiErrorStatus === undefined ? {} : { api_error_status: input.apiErrorStatus }),
      ...(input.terminalReason === null
        ? {}
        : { terminal_reason: input.terminalReason ?? "completed" }),
    });

  const turnOneResult = makeResultFrame({
    uuid: "00000000-0000-4000-8000-000000000102",
    result: "Kicked off the build in the background.",
  });

  const makeChangeSignal = Effect.gen(function* () {
    const changes = yield* PubSub.unbounded<void>();
    const until = (predicate: () => boolean): Effect.Effect<void> =>
      Effect.scoped(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          while (!predicate()) yield* PubSub.take(subscription);
        }),
      );
    return { notify: PubSub.publish(changes, undefined), until };
  });

  const makeWakeHarnessWithOptions = (options?: {
    readonly close?: (sdkMessages: Queue.Queue<SDKMessage>) => Effect.Effect<void>;
    readonly interrupt?: Effect.Effect<void, ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerError>;
    readonly setPermissionMode?: ClaudeAdapterV2.ClaudeAgentSdkQuerySession["setPermissionMode"];
    readonly setModel?: (
      model: string,
      offerAndWait: (message: SDKMessage) => Effect.Effect<void>,
    ) => Effect.Effect<void>;
    readonly renameSession?: ClaudeAdapterV2.ClaudeAgentSdkQuerySession["renameSession"];
    readonly applyFlagSettings?: ClaudeAdapterV2.ClaudeAgentSdkQuerySession["applyFlagSettings"];
    readonly stopTask?: (
      taskId: string,
    ) => Effect.Effect<void, ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerError>;
    readonly backgroundTasks?: (
      toolUseId: string,
    ) => Effect.Effect<boolean, ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerError>;
    readonly mcp?: Pick<
      ClaudeAdapterV2.ClaudeAgentSdkQuerySession,
      "mcpServerStatus" | "readMcpResource" | "callMcpTool"
    > &
      Partial<Pick<ClaudeAdapterV2.ClaudeAgentSdkQuerySession, "listPermissionRules">>;
    readonly environment?: NodeJS.ProcessEnv;
    readonly onSessionInit?: (cwd: string) => Effect.Effect<void>;
    readonly subagentLaunchToolUseId?: string;
    readonly subagentModel?: string;
    readonly nativeSessionId?: string;
    readonly settings?: ClaudeSettings;
    readonly modelCatalog?: Effect.Effect<ClaudeModelCatalog>;
    readonly freshQueueOnReopen?: boolean;
    readonly forkSession?: ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerShape["forkSession"];
    readonly allocateSessionId?: Effect.Effect<string>;
    readonly offer?: (message: SDKUserMessage) => Effect.Effect<void>;
    readonly promptSuggestions?: boolean;
    readonly routeModelCatalog?: ClaudeAdapterV2.ClaudeAdapterV2Options["routeModelCatalog"];
  }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-claude-v2-wake-",
      });
      const sdkMessages = yield* Queue.unbounded<SDKMessage>();
      const processQueues: Array<Queue.Queue<SDKMessage>> = [];
      const processedMessages = new WeakMap<SDKMessage, Deferred.Deferred<void>>();
      const offerAndWait = Effect.fnUntraced(function* (
        message: SDKMessage,
        offered?: Deferred.Deferred<void>,
      ) {
        const processed = yield* Deferred.make<void>();
        processedMessages.set(message, processed);
        yield* Queue.offer(processQueues.at(-1) ?? sdkMessages, message);
        if (offered !== undefined) yield* Deferred.succeed(offered, undefined);
        yield* Deferred.await(processed);
      });
      const changes = yield* makeChangeSignal;
      const offeredMessages: Array<SDKUserMessage> = [];
      const permissionModeChanges: Array<string> = [];
      const renameCalls: Array<string> = [];
      const liveSelectionChanges: Array<unknown> = [];
      const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
        [];
      const continuationReceipts =
        yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
      const terminalReceipts =
        yield* Queue.unbounded<
          Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }>
        >();
      const subagentReceipts =
        yield* Queue.unbounded<
          Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "subagent.updated" }>
        >();
      const systemNoticeReceipts =
        yield* Queue.unbounded<
          Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn_item.updated" }>
        >();
      const runtimeRequestReceipts =
        yield* Queue.unbounded<
          Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "runtime_request.updated" }>
        >();
      const planReceipts =
        yield* Queue.unbounded<
          Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "plan.updated" }>
        >();
      const providerThreadReceipts =
        yield* Queue.unbounded<
          Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "provider_thread.updated" }>
        >();
      let openedOptions: ClaudeAdapterV2.ClaudeAgentSdkQueryOptions | undefined;
      const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
        instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
        settings: options?.settings ?? DEFAULT_CLAUDE_SETTINGS,
        ...(options?.modelCatalog === undefined ? {} : { modelCatalog: options.modelCatalog }),
        environment: options?.environment ?? {},
        attachmentsDir,
        fileSystem,
        path: yield* Path.Path,
        random: yield* SecureRandom.SecureRandom,
        idAllocator,
        ...(options?.onSessionInit ? { onSessionInit: options.onSessionInit } : {}),
        ...(options?.routeModelCatalog ? { routeModelCatalog: options.routeModelCatalog } : {}),
        continuationRequests: {
          offer: (request) =>
            Effect.sync(() => {
              continuationRequests.push(request);
            }).pipe(
              Effect.andThen(Queue.offer(continuationReceipts, request)),
              Effect.andThen(changes.notify),
            ),
        },
        queryRunner: {
          allocateSessionId:
            options?.allocateSessionId ??
            Effect.succeed(options?.nativeSessionId ?? WAKE_NATIVE_SESSION),
          open: (input) =>
            Effect.gen(function* () {
              openedOptions = input.options;
              const processMessages =
                options?.freshQueueOnReopen === true && processQueues.length > 0
                  ? yield* Queue.unbounded<SDKMessage>()
                  : sdkMessages;
              const messages = Stream.fromQueue(processMessages).pipe(
                Stream.flatMap((message) =>
                  Stream.make(message).pipe(
                    Stream.concat(
                      Stream.fromEffect(
                        Effect.suspend(() => {
                          const processed = processedMessages.get(message);
                          return processed === undefined
                            ? Effect.void
                            : Deferred.succeed(processed, undefined);
                        }),
                      ).pipe(Stream.drain),
                    ),
                  ),
                ),
              );
              if (options?.freshQueueOnReopen === true && processQueues.length > 0) {
                processQueues.push(processMessages);
                return {
                  messages,
                  offer: (message: SDKUserMessage) =>
                    Effect.sync(() => {
                      offeredMessages.push(message);
                    }).pipe(Effect.andThen(changes.notify)),
                  setModel: () => Effect.void,
                  applyFlagSettings: () => Effect.void,
                  setPermissionMode: (mode) =>
                    Effect.sync(() => {
                      permissionModeChanges.push(mode);
                    }).pipe(
                      Effect.andThen(() => options?.setPermissionMode?.(mode) ?? Effect.void),
                    ),
                  renameSession: (title) =>
                    Effect.sync(() => {
                      renameCalls.push(title);
                    }).pipe(Effect.andThen(() => options?.renameSession?.(title) ?? Effect.void)),
                  backgroundTasks: options?.backgroundTasks ?? (() => Effect.succeed(false)),
                  mcpServerStatus: options?.mcp?.mcpServerStatus ?? Effect.succeed([]),
                  readMcpResource: () => Effect.die("unexpected MCP resource read"),
                  callMcpTool: () => Effect.die("unexpected MCP tool call"),
                  mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
                  mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
                  reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
                  listPermissionRules: Effect.die("unexpected permission rules read"),
                  stopTask: options?.stopTask ?? (() => Effect.void),
                  interrupt: Effect.void,
                  close: Queue.shutdown(processMessages),
                };
              }
              processQueues.push(sdkMessages);
              return {
                messages,
                offer: (message) =>
                  Effect.sync(() => {
                    offeredMessages.push(message);
                  }).pipe(
                    Effect.andThen(changes.notify),
                    Effect.andThen(options?.offer?.(message) ?? Effect.void),
                  ),
                setModel: (model) =>
                  Effect.sync(() => {
                    liveSelectionChanges.push({ model });
                  }).pipe(
                    Effect.andThen(() => options?.setModel?.(model, offerAndWait) ?? Effect.void),
                  ),
                applyFlagSettings: (settings) =>
                  Effect.sync(() => {
                    liveSelectionChanges.push(settings);
                  }).pipe(
                    Effect.andThen(() => options?.applyFlagSettings?.(settings) ?? Effect.void),
                  ),
                setPermissionMode: (mode) =>
                  Effect.sync(() => {
                    permissionModeChanges.push(mode);
                  }).pipe(Effect.andThen(() => options?.setPermissionMode?.(mode) ?? Effect.void)),
                renameSession: (title) =>
                  Effect.sync(() => {
                    renameCalls.push(title);
                  }).pipe(Effect.andThen(() => options?.renameSession?.(title) ?? Effect.void)),
                backgroundTasks: options?.backgroundTasks ?? (() => Effect.succeed(false)),
                mcpServerStatus: options?.mcp?.mcpServerStatus ?? Effect.succeed([]),
                readMcpResource:
                  options?.mcp?.readMcpResource ??
                  (() => Effect.die("unexpected MCP resource read")),
                callMcpTool:
                  options?.mcp?.callMcpTool ?? (() => Effect.die("unexpected MCP tool call")),
                mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
                mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
                reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
                listPermissionRules: options?.mcp?.listPermissionRules ?? Effect.succeed([]),
                stopTask: options?.stopTask ?? (() => Effect.void),
                interrupt: options?.interrupt ?? Effect.void,
                close: options?.close?.(sdkMessages) ?? Effect.void,
              };
            }),
          forkSession: options?.forkSession ?? (() => Effect.die("unused forkSession")),
          subagentLaunchToolUseId: () => Effect.succeed(options?.subagentLaunchToolUseId ?? null),
          subagentModel: () => Effect.succeed(options?.subagentModel ?? null),
          assertComplete: Effect.void,
        },
      });
      const threadId = ThreadId.make("thread-claude-wake");
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-claude-wake"),
        modelSelection: CLAUDE_TEST_MODEL_SELECTION,
        runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
        promptSuggestions: Effect.succeed(options?.promptSuggestions === true),
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: CLAUDE_TEST_MODEL_SELECTION,
        runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
      });
      const events: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      yield* runtime.events.pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            events.push(event);
            if (event.type === "subagent.updated") {
              yield* Queue.offer(subagentReceipts, event);
            }
            if (event.type === "turn.terminal") {
              yield* Queue.offer(terminalReceipts, event);
            }
            if (event.type === "runtime_request.updated") {
              yield* Queue.offer(runtimeRequestReceipts, event);
            }
            if (event.type === "plan.updated") {
              yield* Queue.offer(planReceipts, event);
            }
            if (event.type === "provider_thread.updated") {
              yield* Queue.offer(providerThreadReceipts, event);
            }
            if (event.type === "turn_item.updated" && event.turnItem.type === "system_notice") {
              yield* Queue.offer(systemNoticeReceipts, event);
            }
            yield* changes.notify;
          }),
        ),
        Effect.forkScoped,
      );
      if (runtime.hasPendingBackgroundWork === undefined) {
        throw new Error("Claude adapter runtime must expose hasPendingBackgroundWork.");
      }
      const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
      const terminalEvents = () =>
        events.filter(
          (
            event,
          ): event is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }> =>
            event.type === "turn.terminal",
        );
      return {
        adapter,
        attachmentsDir,
        runtime,
        providerThread,
        threadId,
        sdkMessages,
        processQueues,
        offerAndWait,
        offeredMessages,
        promptUuid: (index: number) => {
          const uuid = offeredMessages[index]?.uuid;
          if (uuid === undefined) throw new Error(`No prompt offered at index ${index}.`);
          return uuid;
        },
        permissionModeChanges,
        renameCalls,
        liveSelectionChanges,
        continuationRequests,
        continuationReceipts,
        events,
        terminalReceipts,
        subagentReceipts,
        systemNoticeReceipts,
        runtimeRequestReceipts,
        planReceipts,
        providerThreadReceipts,
        getOpenedOptions: () => openedOptions,
        terminalEvents,
        hasPendingBackgroundWork,
        until: changes.until,
        awaitTerminal: (count: number) => changes.until(() => terminalEvents().length >= count),
        awaitContinuation: (count: number) =>
          changes.until(() => continuationRequests.length >= count),
      };
    });

  const makeWakeHarness = makeWakeHarnessWithOptions();

  it.effect("reads and follows a built-in-shadowed voice skill instead of dispatching it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homePath = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skill-voice-" });
      const skillInstructionsPath = path.join(homePath, "skills", "voice", "SKILL.md");
      yield* fs.makeDirectory(path.dirname(skillInstructionsPath), { recursive: true });
      yield* fs.writeFileString(
        skillInstructionsPath,
        "---\nname: voice\ndescription: Read the summary aloud\n---\nSpeak the summary.\n",
      );
      const harness = yield* makeWakeHarnessWithOptions({
        settings: { ...DEFAULT_CLAUDE_SETTINGS, homePath },
      });
      const input = makeClaudeTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("skill-voice-dispatch"),
        text: "$voice read me the summary",
        attachments: [],
        runtimePolicy: { ...CLAUDE_TEST_RUNTIME_POLICY, cwd: homePath },
      });
      yield* harness.runtime.startTurn(input);

      // A dispatch starting with /voice hits Claude Code's built-in command instead of
      // the discovered skill, and headless sessions answer unavailable_headless, so the
      // fallback names the real SKILL.md path.
      assert.deepEqual(harness.offeredMessages[0]?.message.content, [
        { type: "text", text: "Ultrathink:\n/voice read me the summary" },
        {
          type: "text",
          text: `The user invoked the "voice" skill. Claude Code's built-in /voice command shadows it, so read and follow the skill instructions at: ${skillInstructionsPath}. Arguments: read me the summary`,
        },
      ]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
          layerTestProviderHost,
        ),
      ),
    ),
  );

  it.effect(
    "stamps a task_started roster start and preserves it through re-emission and snapshots",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeWakeHarness;
          const now = yield* DateTime.now;
          let frameNumber = 1000;
          const nextUuid = () =>
            `00000000-0000-4000-8000-${String(++frameNumber).padStart(12, "0")}`;

          yield* harness.runtime.startTurn(
            makeClaudeTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now,
              attemptId: RunAttemptId.make("attempt-claude-roster-timing"),
              text: "Run the build in the background.",
              attachments: [],
            }),
          );
          yield* Queue.offer(harness.sdkMessages, wakeTaskStarted);
          yield* harness.until(() =>
            providerThreadRosterEvents(harness.events).some(
              (event) => (event.providerThread.pendingBackgroundTasks?.length ?? 0) > 0,
            ),
          );
          const stamped = providerThreadRosterEvents(harness.events)
            .at(-1)
            ?.providerThread.pendingBackgroundTasks?.find((task) => task.taskId === WAKE_TASK_ID);
          assert.isString(stamped?.startedAt);
          assert.isTrue(Number.isFinite(Date.parse(stamped!.startedAt!)));
          // EXC-09 dual-write: the sidecar mirrors the released startedAt field.
          assert.deepEqual(stamped?.plusplus, { startedAt: stamped!.startedAt });

          // A re-emitted task_started for the same task keeps the original start.
          yield* Queue.offer(
            harness.sdkMessages,
            claudeSdkFrame({
              type: "system",
              subtype: "task_started",
              task_id: WAKE_TASK_ID,
              tool_use_id: WAKE_TOOL_USE_ID,
              description: WAKE_TASK_DESCRIPTION,
              is_backgrounded: true,
              task_type: "local_bash",
              uuid: nextUuid(),
              session_id: WAKE_NATIVE_SESSION,
            }),
          );
          yield* harness.until(
            () =>
              providerThreadRosterEvents(harness.events).length >
              providerThreadRosterEvents(harness.events).findLastIndex(
                (event) => event.providerThread.pendingBackgroundTasks?.length === 0,
              ) +
                2,
          );
          const reemitted = providerThreadRosterEvents(harness.events)
            .at(-1)
            ?.providerThread.pendingBackgroundTasks?.find((task) => task.taskId === WAKE_TASK_ID);
          assert.equal(reemitted?.startedAt, stamped!.startedAt);

          // A later background_tasks_changed snapshot preserves the stamped start.
          yield* Queue.offer(
            harness.sdkMessages,
            claudeSdkFrame({
              type: "system",
              subtype: "background_tasks_changed",
              tasks: [
                {
                  task_id: WAKE_TASK_ID,
                  task_type: "local_bash",
                  description: "Background sleep test (snapshot)",
                },
              ],
              uuid: nextUuid(),
              session_id: WAKE_NATIVE_SESSION,
            }),
          );
          yield* harness.until(() =>
            providerThreadRosterEvents(harness.events).some(
              (event) =>
                event.providerThread.pendingBackgroundTasks?.[0]?.description ===
                "Background sleep test (snapshot)",
            ),
          );
          const fromSnapshot = providerThreadRosterEvents(harness.events)
            .at(-1)
            ?.providerThread.pendingBackgroundTasks?.find((task) => task.taskId === WAKE_TASK_ID);
          assert.equal(fromSnapshot?.startedAt, stamped!.startedAt);
          assert.deepEqual(fromSnapshot?.plusplus, { startedAt: stamped!.startedAt });

          yield* Queue.offer(harness.sdkMessages, turnOneResult);
          yield* harness.until(() => harness.terminalEvents().length === 1);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              IdAllocator.layer,
              McpProviderSessions.layer,
              NodeServices.layer,
              NodeCrypto.layer,
              layerTestProviderHost,
            ),
          ),
        ),
      ),
  );

  it.effect("leaves snapshot-only roster tasks untimed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        const now = yield* DateTime.now;

        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-roster-snapshot-only"),
            text: "Anything running in the background?",
            attachments: [],
          }),
        );
        // A snapshot can list a task this session never saw a task_started for
        // (started before the server process, or reported by a resumed CLI).
        yield* Queue.offer(
          harness.sdkMessages,
          claudeSdkFrame({
            type: "system",
            subtype: "background_tasks_changed",
            tasks: [
              {
                task_id: "snapshot-only-task",
                task_type: "local_bash",
                description: "pre-existing watch",
              },
            ],
            uuid: "00000000-0000-4000-8000-000000000301",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        yield* harness.until(() =>
          providerThreadRosterEvents(harness.events).some(
            (event) => (event.providerThread.pendingBackgroundTasks?.length ?? 0) > 0,
          ),
        );
        const task = providerThreadRosterEvents(harness.events)
          .at(-1)
          ?.providerThread.pendingBackgroundTasks?.find(
            (entry) => entry.taskId === "snapshot-only-task",
          );
        assert.isDefined(task);
        assert.isUndefined(task!.startedAt);

        yield* Queue.offer(harness.sdkMessages, turnOneResult);
        yield* harness.until(() => harness.terminalEvents().length === 1);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
            layerTestProviderHost,
          ),
        ),
      ),
    ),
  );

  it.effect("keeps a resumed roster's start stamps without inventing replay timestamps", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        const now = yield* DateTime.now;
        const resumedStartedAt = "2020-01-01T00:00:00.000Z";

        // A resumed thread's persisted roster is the only start timing the session can
        // truthfully report.
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: {
              ...harness.providerThread,
              pendingBackgroundTasks: [
                {
                  taskId: WAKE_TASK_ID,
                  kind: "command",
                  description: WAKE_TASK_DESCRIPTION,
                  startedAt: resumedStartedAt,
                },
              ],
            },
            now,
            attemptId: RunAttemptId.make("attempt-claude-roster-resume"),
            text: "Resume and keep the background work going.",
            attachments: [],
          }),
        );

        // A replayed task_started for the known task must not stamp a fresh start.
        yield* Queue.offer(harness.sdkMessages, wakeTaskStarted);
        yield* harness.until(() =>
          providerThreadRosterEvents(harness.events).some(
            (event) => (event.providerThread.pendingBackgroundTasks?.length ?? 0) > 0,
          ),
        );
        const replayed = providerThreadRosterEvents(harness.events)
          .at(-1)
          ?.providerThread.pendingBackgroundTasks?.find((task) => task.taskId === WAKE_TASK_ID);
        assert.equal(replayed?.startedAt, resumedStartedAt);

        // A snapshot keeps the known task's stamp, and a task only the resumed CLI saw
        // started stays unknown.
        yield* Queue.offer(
          harness.sdkMessages,
          claudeSdkFrame({
            type: "system",
            subtype: "background_tasks_changed",
            tasks: [
              {
                task_id: WAKE_TASK_ID,
                task_type: "local_bash",
                description: "Background sleep test",
              },
              {
                task_id: "snapshot-only-task",
                task_type: "local_bash",
                description: "pre-existing watch",
              },
            ],
            uuid: "00000000-0000-4000-8000-000000000302",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        yield* harness.until(() =>
          providerThreadRosterEvents(harness.events).some(
            (event) => (event.providerThread.pendingBackgroundTasks?.length ?? 0) >= 2,
          ),
        );
        const roster = providerThreadRosterEvents(harness.events).at(-1)?.providerThread
          .pendingBackgroundTasks;
        assert.equal(
          roster?.find((task) => task.taskId === WAKE_TASK_ID)?.startedAt,
          resumedStartedAt,
        );
        assert.isUndefined(roster?.find((task) => task.taskId === "snapshot-only-task")?.startedAt);

        yield* Queue.offer(harness.sdkMessages, turnOneResult);
        yield* harness.until(() => harness.terminalEvents().length === 1);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
            layerTestProviderHost,
          ),
        ),
      ),
    ),
  );

  it.effect("keeps a sidecar-only persisted start stamp across roster reset and replay", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        const now = yield* DateTime.now;
        const resumedStartedAt = "2020-01-01T00:00:00.000Z";

        // A new-format persisted roster can carry its start stamp in the ++ sidecar only;
        // the reset-time snapshot and replay preservation must read it from there.
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: {
              ...harness.providerThread,
              pendingBackgroundTasks: [
                {
                  taskId: WAKE_TASK_ID,
                  kind: "command",
                  description: WAKE_TASK_DESCRIPTION,
                  plusplus: { startedAt: resumedStartedAt },
                },
              ],
            },
            now,
            attemptId: RunAttemptId.make("attempt-claude-roster-sidecar-resume"),
            text: "Resume and keep the background work going.",
            attachments: [],
          }),
        );

        // A replayed task_started for the sidecar-stamped task keeps the persisted stamp
        // instead of inventing a fresh start.
        yield* Queue.offer(harness.sdkMessages, wakeTaskStarted);
        yield* harness.until(() =>
          providerThreadRosterEvents(harness.events).some(
            (event) => (event.providerThread.pendingBackgroundTasks?.length ?? 0) > 0,
          ),
        );
        const replayed = providerThreadRosterEvents(harness.events)
          .at(-1)
          ?.providerThread.pendingBackgroundTasks?.find((task) => task.taskId === WAKE_TASK_ID);
        // EXC-09 dual-write: the rebuilt task mirrors the preserved stamp into both fields.
        assert.equal(replayed?.startedAt, resumedStartedAt);
        assert.deepEqual(replayed?.plusplus, { startedAt: resumedStartedAt });

        // A later snapshot preserves the same stamp.
        yield* Queue.offer(
          harness.sdkMessages,
          claudeSdkFrame({
            type: "system",
            subtype: "background_tasks_changed",
            tasks: [
              {
                task_id: WAKE_TASK_ID,
                task_type: "local_bash",
                description: "Background sleep test",
              },
            ],
            uuid: "00000000-0000-4000-8000-000000000312",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        yield* harness.until(() =>
          providerThreadRosterEvents(harness.events).some((event) =>
            event.providerThread.pendingBackgroundTasks?.some(
              (task) => task.startedAt === resumedStartedAt && task.plusplus !== undefined,
            ),
          ),
        );
        const fromSnapshot = providerThreadRosterEvents(harness.events)
          .at(-1)
          ?.providerThread.pendingBackgroundTasks?.find((task) => task.taskId === WAKE_TASK_ID);
        assert.equal(fromSnapshot?.startedAt, resumedStartedAt);
        assert.deepEqual(fromSnapshot?.plusplus, { startedAt: resumedStartedAt });

        yield* Queue.offer(harness.sdkMessages, turnOneResult);
        yield* harness.until(() => harness.terminalEvents().length === 1);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
            layerTestProviderHost,
          ),
        ),
      ),
    ),
  );

  it.effect("leaves a resumed untimed task untimed when its task_started replays after reset", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        const now = yield* DateTime.now;

        // A resumed roster names a task that never had a start stamp: known, untimed.
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: {
              ...harness.providerThread,
              pendingBackgroundTasks: [
                {
                  taskId: WAKE_TASK_ID,
                  kind: "command",
                  description: WAKE_TASK_DESCRIPTION,
                },
              ],
            },
            now,
            attemptId: RunAttemptId.make("attempt-claude-roster-resume-untimed"),
            text: "Resume with an untimed background task.",
            attachments: [],
          }),
        );

        // A replayed task_started for the known-but-untimed task must not pick up the
        // replay time; only a task this session never saw may be stamped.
        yield* Queue.offer(harness.sdkMessages, wakeTaskStarted);
        yield* harness.until(() =>
          providerThreadRosterEvents(harness.events).some(
            (event) => (event.providerThread.pendingBackgroundTasks?.length ?? 0) > 0,
          ),
        );
        const replayed = providerThreadRosterEvents(harness.events)
          .at(-1)
          ?.providerThread.pendingBackgroundTasks?.find((task) => task.taskId === WAKE_TASK_ID);
        assert.isDefined(replayed);
        assert.isUndefined(replayed!.startedAt);

        yield* Queue.offer(harness.sdkMessages, turnOneResult);
        yield* harness.until(() => harness.terminalEvents().length === 1);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
            layerTestProviderHost,
          ),
        ),
      ),
    ),
  );

  it.effect(
    "keeps a resumed start stamp after the wake cache overflows and the roster moves on",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeWakeHarness;
          const now = yield* DateTime.now;
          const evictedTaskId = "evicted-task-0";
          const evictedStartedAt = "2020-06-01T00:00:00.000Z";
          // More tasks than the wake-naming cache holds, so seeding evicts the oldest stamp.
          const persistedTasks = [
            {
              taskId: evictedTaskId,
              kind: "command" as const,
              description: "evicted task",
              startedAt: evictedStartedAt,
            },
            ...Array.from({ length: 64 }, (_, index) => ({
              taskId: `filler-task-${index + 1}`,
              kind: "command" as const,
              description: `filler ${index + 1}`,
              startedAt: `2020-06-02T00:00:${String(index).padStart(2, "0")}.000Z`,
            })),
          ];

          yield* harness.runtime.startTurn(
            makeClaudeTestTurnInput({
              threadId: harness.threadId,
              providerThread: {
                ...harness.providerThread,
                pendingBackgroundTasks: persistedTasks,
              },
              now,
              attemptId: RunAttemptId.make("attempt-claude-roster-resume-eviction"),
              text: "Resume with many stamped background tasks.",
              attachments: [],
            }),
          );

          // The roster drops the evicted task; only the reset-time identity snapshot keeps
          // its stamp.
          yield* Queue.offer(
            harness.sdkMessages,
            claudeSdkFrame({
              type: "system",
              subtype: "background_tasks_changed",
              tasks: persistedTasks.slice(1).map((task) => ({
                task_id: task.taskId,
                task_type: "local_bash",
                description: task.description,
              })),
              uuid: "00000000-0000-4000-8000-000000000401",
              session_id: WAKE_NATIVE_SESSION,
            }),
          );
          yield* harness.until(() =>
            providerThreadRosterEvents(harness.events).some(
              (event) =>
                event.providerThread.pendingBackgroundTasks?.some(
                  (task) => task.taskId === "filler-task-64",
                ) === true &&
                !event.providerThread.pendingBackgroundTasks.some(
                  (task) => task.taskId === evictedTaskId,
                ),
            ),
          );

          // A replayed task_started for the evicted task keeps its original stamp.
          yield* Queue.offer(
            harness.sdkMessages,
            claudeSdkFrame({
              type: "system",
              subtype: "task_started",
              task_id: evictedTaskId,
              tool_use_id: "toolu_evicted",
              description: "evicted task",
              is_backgrounded: true,
              task_type: "local_bash",
              uuid: "00000000-0000-4000-8000-000000000402",
              session_id: WAKE_NATIVE_SESSION,
            }),
          );
          yield* harness.until(() =>
            providerThreadRosterEvents(harness.events).some(
              (event) =>
                event.providerThread.pendingBackgroundTasks?.some(
                  (task) => task.taskId === evictedTaskId,
                ) === true,
            ),
          );
          const replayed = providerThreadRosterEvents(harness.events)
            .at(-1)
            ?.providerThread.pendingBackgroundTasks?.find((task) => task.taskId === evictedTaskId);
          assert.equal(replayed?.startedAt, evictedStartedAt);

          yield* Queue.offer(harness.sdkMessages, turnOneResult);
          yield* harness.until(() => harness.terminalEvents().length === 1);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              IdAllocator.layer,
              McpProviderSessions.layer,
              NodeServices.layer,
              NodeCrypto.layer,
              layerTestProviderHost,
            ),
          ),
        ),
      ),
  );

  it.effect("does not share start stamps across native threads that reuse a task id", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const forkedNativeSession = "native-thread-claude-wake-forked";
        const forkedThreadId = ThreadId.make("thread-claude-wake-forked");
        const sourceStartedAt = "2020-03-01T00:00:00.000Z";
        const forkedStartedAt = "2020-04-01T00:00:00.000Z";
        const harness = yield* makeWakeHarnessWithOptions({
          // Forking replaces the live query, so each process gets its own queue and the
          // closing stream cannot drain frames meant for the new one.
          close: (sdkMessages) => Queue.shutdown(sdkMessages),
          freshQueueOnReopen: true,
          forkSession: () => Effect.succeed({ sessionId: forkedNativeSession }),
        });
        const now = yield* DateTime.now;

        // The source native thread resumes with the shared task id stamped T_source.
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: {
              ...harness.providerThread,
              pendingBackgroundTasks: [
                {
                  taskId: WAKE_TASK_ID,
                  kind: "command",
                  description: WAKE_TASK_DESCRIPTION,
                  startedAt: sourceStartedAt,
                },
              ],
            },
            now,
            attemptId: RunAttemptId.make("attempt-claude-roster-shared-source"),
            text: "Resume the source background task.",
            attachments: [],
          }),
        );
        yield* harness.offerAndWait(turnOneResult);
        yield* harness.until(() => harness.terminalEvents().length === 1);

        // A forked sibling native thread resumes with the same task id stamped T_fork.
        const forkedProviderThread = yield* harness.runtime.forkThread({
          sourceProviderThread: harness.providerThread,
          targetThreadId: forkedThreadId,
        });
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: forkedThreadId,
            providerThread: {
              ...forkedProviderThread,
              pendingBackgroundTasks: [
                {
                  taskId: WAKE_TASK_ID,
                  kind: "command",
                  description: "Forked background task",
                  startedAt: forkedStartedAt,
                },
              ],
            },
            now,
            attemptId: RunAttemptId.make("attempt-claude-roster-shared-fork"),
            text: "Resume the forked background task.",
            attachments: [],
            nativeThreadHasTurns: false,
          }),
        );

        // A replayed task_started keeps the fork's own persisted stamp, not the source
        // thread's.
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "system",
            subtype: "task_started",
            task_id: WAKE_TASK_ID,
            tool_use_id: "toolu_forked",
            description: "Forked background task",
            is_backgrounded: true,
            task_type: "local_bash",
            uuid: "00000000-0000-4000-8000-000000000501",
            session_id: forkedNativeSession,
          }),
        );
        yield* harness.until(() =>
          providerThreadRosterEvents(harness.events).some(
            (event) =>
              event.providerThread.nativeThreadRef?.nativeId === forkedNativeSession &&
              (event.providerThread.pendingBackgroundTasks?.length ?? 0) > 0,
          ),
        );
        const forkedTask = providerThreadRosterEvents(harness.events)
          .findLast(
            (event) => event.providerThread.nativeThreadRef?.nativeId === forkedNativeSession,
          )
          ?.providerThread.pendingBackgroundTasks?.find((task) => task.taskId === WAKE_TASK_ID);
        assert.equal(forkedTask?.startedAt, forkedStartedAt);

        yield* harness.offerAndWait(
          claudeSdkFrame({
            ...(turnOneResult as unknown as Record<string, unknown>),
            uuid: "00000000-0000-4000-8000-000000000502",
            session_id: forkedNativeSession,
          }),
        );
        yield* harness.until(() => harness.terminalEvents().length === 2);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
            layerTestProviderHost,
          ),
        ),
      ),
    ),
  );

  const providerThreadRosterEvents = (
    events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
  ) =>
    events.filter(
      (
        event,
      ): event is Extract<
        ProviderAdapter.ProviderAdapterV2Event,
        { type: "provider_thread.updated" }
      > => event.type === "provider_thread.updated",
    );

  it.effect("keeps a running Claude monitor typed after many newer monitors end", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const now = yield* DateTime.now;
      let frameNumber = 0;
      const nextUuid = () => `00000000-0000-4000-8000-${String(++frameNumber).padStart(12, "0")}`;
      const monitorFrames = (index: number) => {
        const taskId = `monitor-task-${index}`;
        const toolUseId = `toolu_monitor_${index}`;
        const description = `Monitor ${index}`;
        return {
          taskId,
          start: [
            claudeSdkFrame({
              type: "assistant",
              message: {
                model: "claude-sonnet-4-6",
                id: `msg_monitor_${index}`,
                type: "message",
                role: "assistant",
                content: [
                  {
                    type: "tool_use",
                    id: toolUseId,
                    name: "Monitor",
                    input: { description, command: "sleep 8 && echo MONITOR_DONE" },
                  },
                ],
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: 1, output_tokens: 1 },
              },
              parent_tool_use_id: null,
              uuid: nextUuid(),
              session_id: WAKE_NATIVE_SESSION,
            }),
            claudeSdkFrame({
              type: "system",
              subtype: "task_started",
              task_id: taskId,
              tool_use_id: toolUseId,
              description,
              is_backgrounded: true,
              task_type: "local_bash",
              uuid: nextUuid(),
              session_id: WAKE_NATIVE_SESSION,
            }),
            claudeSdkFrame({
              type: "user",
              message: {
                role: "user",
                content: [
                  {
                    type: "tool_result",
                    tool_use_id: toolUseId,
                    content: `Monitor started (task ${taskId}).`,
                  },
                ],
              },
              parent_tool_use_id: null,
              uuid: nextUuid(),
              session_id: WAKE_NATIVE_SESSION,
              tool_use_result: { taskId, persistent: false },
            }),
          ],
          end: claudeSdkFrame({
            type: "system",
            subtype: "task_notification",
            task_id: taskId,
            tool_use_id: toolUseId,
            status: "completed",
            output_file: `/tmp/claude-replay/tasks/${taskId}.output`,
            summary: `Monitor "${description}" stream ended`,
            uuid: nextUuid(),
            session_id: WAKE_NATIVE_SESSION,
          }),
        };
      };

      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-many-monitors"),
          text: "Watch the deploy, then re-arm short watches.",
          attachments: [],
        }),
      );
      const longRunning = monitorFrames(0);
      for (const frame of longRunning.start) {
        yield* Queue.offer(harness.sdkMessages, frame);
      }
      for (let index = 1; index <= 65; index++) {
        const monitor = monitorFrames(index);
        for (const frame of monitor.start) {
          yield* Queue.offer(harness.sdkMessages, frame);
        }
        yield* Queue.offer(harness.sdkMessages, monitor.end);
      }
      yield* Queue.offer(
        harness.sdkMessages,
        claudeSdkFrame({
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [
            {
              task_id: longRunning.taskId,
              task_type: "local_bash",
              description: "Monitor 0",
            },
          ],
          uuid: nextUuid(),
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        makeResultFrame({ uuid: nextUuid(), result: "Watching." }),
      );
      yield* harness.awaitTerminal(1);

      const roster = providerThreadRosterEvents(harness.events).at(-1)?.providerThread
        .pendingBackgroundTasks;
      const monitorItem = harness.events.find(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "toolu_monitor_0",
      );
      assert.equal(monitorItem?.type, "turn_item.updated");
      if (monitorItem?.type !== "turn_item.updated") return;
      assert.deepEqual(roster, [
        {
          taskId: longRunning.taskId,
          kind: "monitor",
          awaited: true,
          description: "Monitor 0",
          nativeItemId: "toolu_monitor_0",
          command: "sleep 8 && echo MONITOR_DONE",
          itemId: monitorItem.turnItem.id,
          sourceThreadId: harness.threadId,
          startedAt: "1970-01-01T00:00:00.000Z",
          plusplus: { startedAt: "1970-01-01T00:00:00.000Z" },
        },
      ]);
      assert.isDefined(harness.runtime.awaitBackgroundTasks);
      const released = yield* harness.runtime.awaitBackgroundTasks!({
        providerThread: harness.providerThread,
        taskIds: [longRunning.taskId],
        awaited: false,
      });
      assert.deepEqual(released.matched, [longRunning.taskId]);
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [
            { task_id: longRunning.taskId, task_type: "local_bash", description: "Monitor 0" },
          ],
          uuid: nextUuid(),
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      assert.equal(
        providerThreadRosterEvents(harness.events).at(-1)?.providerThread
          .pendingBackgroundTasks?.[0]?.awaited,
        undefined,
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
          layerTestProviderHost,
        ),
      ),
    ),
  );

  it.effect(
    "clears the replaced sibling native thread roster when openQuery switches processes",
    () =>
      Effect.gen(function* () {
        const changes = yield* makeChangeSignal;
        const fileSystem = yield* FileSystem.FileSystem;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-claude-v2-sibling-replace-",
        });
        const nativeIds = ["native-thread-roster-a", "native-thread-roster-b"] as const;
        let allocateIndex = 0;
        // A shared queue would hide sibling process death on replacement.
        const processQueues: Array<{
          readonly nativeThreadId: string;
          readonly queue: Queue.Queue<SDKMessage>;
        }> = [];
        const events: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
        const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
          instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
          settings: DEFAULT_CLAUDE_SETTINGS,
          environment: {},
          attachmentsDir,
          fileSystem,
          path: yield* Path.Path,
          random: yield* SecureRandom.SecureRandom,
          idAllocator,
          continuationRequests: {
            offer: () => Effect.void,
          },
          queryRunner: {
            allocateSessionId: Effect.sync(() => {
              const next =
                nativeIds[allocateIndex] ?? `native-thread-roster-extra-${allocateIndex}`;
              allocateIndex += 1;
              return next;
            }),
            open: (openInput) =>
              Effect.gen(function* () {
                const nativeThreadId = openInput.options.sessionId ?? openInput.options.resume;
                if (typeof nativeThreadId !== "string" || nativeThreadId.length === 0) {
                  return yield* Effect.die("openQuery must supply a native session id");
                }
                const queue = yield* Queue.unbounded<SDKMessage>();
                processQueues.push({ nativeThreadId, queue });
                return {
                  messages: Stream.fromQueue(queue),
                  offer: () => Effect.void,
                  setModel: () => Effect.void,
                  applyFlagSettings: () => Effect.void,
                  setPermissionMode: () => Effect.void,
                  renameSession: () => Effect.void,
                  backgroundTasks: () => Effect.succeed(false),
                  mcpServerStatus: Effect.succeed([]),
                  readMcpResource: () => Effect.die("unexpected MCP resource read"),
                  callMcpTool: () => Effect.die("unexpected MCP tool call"),
                  mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
                  mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
                  reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
                  listPermissionRules: Effect.die("unexpected permission rules read"),
                  stopTask: () => Effect.void,
                  interrupt: Effect.void,
                  close: Queue.shutdown(queue),
                };
              }),
            forkSession: () => Effect.die("unused forkSession"),
            subagentLaunchToolUseId: () => Effect.succeed(null),
            subagentModel: () => Effect.succeed(null),
            assertComplete: Effect.void,
          },
        });
        const appThreadA = ThreadId.make("thread-claude-roster-a");
        const appThreadB = ThreadId.make("thread-claude-roster-b");
        const runtime = yield* adapter.openSession({
          threadId: appThreadA,
          providerSessionId: ProviderSessionId.make("provider-session-claude-sibling-replace"),
          modelSelection: CLAUDE_TEST_MODEL_SELECTION,
          runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
        });
        const providerThreadA = yield* runtime.ensureThread({
          threadId: appThreadA,
          modelSelection: CLAUDE_TEST_MODEL_SELECTION,
          runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
        });
        const providerThreadB = yield* runtime.ensureThread({
          threadId: appThreadB,
          modelSelection: CLAUDE_TEST_MODEL_SELECTION,
          runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
        });
        assert.notEqual(
          providerThreadA.nativeThreadRef?.nativeId,
          providerThreadB.nativeThreadRef?.nativeId,
        );
        yield* runtime.events.pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              events.push(event);
            }).pipe(Effect.andThen(changes.notify)),
          ),
          Effect.forkScoped,
        );
        if (runtime.hasPendingBackgroundWork === undefined) {
          return yield* Effect.die("Claude adapter runtime must expose hasPendingBackgroundWork.");
        }
        if (runtime.hasPendingBackgroundWorkForThread === undefined) {
          return yield* Effect.die(
            "Claude adapter runtime must expose hasPendingBackgroundWorkForThread.",
          );
        }
        const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
        const hasPendingBackgroundWorkForThread = runtime.hasPendingBackgroundWorkForThread;
        const now = yield* DateTime.now;
        const taskA = "task-roster-a";
        const taskB = "task-roster-b";

        yield* runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: appThreadA,
            providerThread: providerThreadA,
            now,
            attemptId: RunAttemptId.make("attempt-roster-iso-a"),
            text: "Background work on A.",
            attachments: [],
          }),
        );
        assert.equal(processQueues.length, 1);
        const processA = processQueues[0]!;
        yield* Queue.offer(
          processA.queue,
          claudeSdkFrame({
            type: "system",
            subtype: "task_started",
            task_id: taskA,
            tool_use_id: "toolu-roster-a",
            description: "work on A",
            is_backgrounded: true,
            task_type: "local_bash",
            uuid: "00000000-0000-4000-8000-000000000301",
            session_id: nativeIds[0],
          }),
        );
        yield* Queue.offer(
          processA.queue,
          makeResultFrame({
            uuid: "00000000-0000-4000-8000-000000000302",
            result: "A settled with background work.",
          }),
        );
        yield* changes.until(() =>
          events.some(
            (event) =>
              event.type === "turn.terminal" &&
              event.providerThreadId === providerThreadA.id &&
              event.status === "completed",
          ),
        );
        const rosterAAfterSettle = providerThreadRosterEvents(events).findLast(
          (event) => event.providerThread.id === providerThreadA.id,
        )?.providerThread.pendingBackgroundTasks;
        assert.deepEqual(rosterAAfterSettle ?? [], [
          // task_started stamps the genuine start; this harness's clock is frozen at epoch.
          {
            taskId: taskA,
            description: "work on A",
            kind: "command",
            startedAt: "1970-01-01T00:00:00.000Z",
            plusplus: { startedAt: "1970-01-01T00:00:00.000Z" },
            nativeItemId: "toolu-roster-a",
          },
        ]);
        assert.isTrue(yield* hasPendingBackgroundWork);
        assert.isTrue(yield* hasPendingBackgroundWorkForThread(providerThreadA));
        assert.isFalse(yield* hasPendingBackgroundWorkForThread(providerThreadB));

        yield* runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: appThreadB,
            providerThread: { ...providerThreadB, status: "active" },
            now,
            attemptId: RunAttemptId.make("attempt-roster-iso-b"),
            text: "Background work on B.",
            attachments: [],
          }),
        );
        assert.equal(processQueues.length, 2);
        yield* changes.until(() =>
          providerThreadRosterEvents(events).some(
            (event) =>
              event.providerThread.id === providerThreadA.id &&
              event.providerThread.status === "idle" &&
              (event.providerThread.pendingBackgroundTasks?.length ?? 0) === 0,
          ),
        );
        assert.isFalse(yield* hasPendingBackgroundWorkForThread(providerThreadA));

        const processB = processQueues[1]!;
        yield* Queue.offer(
          processB.queue,
          claudeSdkFrame({
            type: "system",
            subtype: "task_started",
            task_id: taskB,
            tool_use_id: "toolu-roster-b",
            description: "work on B",
            is_backgrounded: true,
            task_type: "local_bash",
            uuid: "00000000-0000-4000-8000-000000000303",
            session_id: nativeIds[1],
          }),
        );
        yield* changes.until(() =>
          providerThreadRosterEvents(events).some(
            (event) =>
              event.providerThread.id === providerThreadB.id &&
              (event.providerThread.pendingBackgroundTasks?.length ?? 0) > 0,
          ),
        );
        assert.isTrue(yield* hasPendingBackgroundWorkForThread(providerThreadB));
        assert.isTrue(yield* hasPendingBackgroundWork);
        assert.isFalse(yield* hasPendingBackgroundWorkForThread(providerThreadA));

        yield* Queue.offer(
          processB.queue,
          claudeSdkFrame({
            type: "result",
            subtype: "error_during_execution",
            duration_ms: 10,
            duration_api_ms: 10,
            is_error: true,
            num_turns: 1,
            result: "B failed",
            stop_reason: "end_turn",
            total_cost_usd: 0,
            usage: {
              input_tokens: 1,
              output_tokens: 1,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
            },
            modelUsage: {},
            permission_denials: [],
            errors: ["B failed"],
            terminal_reason: "model_error",
            uuid: "00000000-0000-4000-8000-000000000304",
            session_id: nativeIds[1],
          }),
        );
        yield* changes.until(() =>
          events.some(
            (event) =>
              event.type === "turn.terminal" &&
              event.providerThreadId === providerThreadB.id &&
              event.status === "failed",
          ),
        );

        const rosterBAfterFail = providerThreadRosterEvents(events).findLast(
          (event) => event.providerThread.id === providerThreadB.id,
        )?.providerThread.pendingBackgroundTasks;
        assert.deepEqual(rosterBAfterFail ?? [], [
          {
            taskId: taskB,
            description: "work on B",
            kind: "command",
            startedAt: "1970-01-01T00:00:00.000Z",
            plusplus: { startedAt: "1970-01-01T00:00:00.000Z" },
            nativeItemId: "toolu-roster-b",
          },
        ]);
        assert.isFalse(yield* hasPendingBackgroundWorkForThread(providerThreadA));
        assert.isTrue(yield* hasPendingBackgroundWorkForThread(providerThreadB));
        assert.isTrue(yield* hasPendingBackgroundWork);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
            layerTestProviderHost,
          ),
        ),
      ),
  );
});
