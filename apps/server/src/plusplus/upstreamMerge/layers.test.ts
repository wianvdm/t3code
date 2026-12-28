import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer";
import { expect, expectTypeOf, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
import {
  Run as RunSchema,
  type Run,
  SubscriptionEvent,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as SecretResolverCore from "@t3tools/secret-provider-core/server/SecretResolver";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";
import { HttpClient, HttpClientResponse } from "effect/http";
import { Rpc, RpcGroup } from "effect/rpc";
import * as RpcTest from "effect/rpc/RpcTest";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../../background/HostPowerMonitor.ts";
import * as CheckpointStore from "../../checkpointing/CheckpointStore.ts";
import * as CloudManagedEndpointRuntime from "../../cloud/ManagedEndpointRuntime.ts";
import * as ServerConfig from "../../config.ts";
import * as DeviceService from "../../device/DeviceService.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as GitManager from "../../git/GitManager.ts";
import * as GitWorkflowService from "../../git/GitWorkflowService.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpSessionRegistryTestkit from "../../mcp/McpSessionRegistry.testkit.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as MilestoneHub from "../../milestones/MilestoneHub.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as RuntimeLayer from "../../orchestration-v2/runtimeLayer.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadViewers from "../../orchestration-v2/ThreadViewers.ts";
import * as PullRequestFilesViewed from "../../persistence/PullRequestFilesViewed.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as PreviewManager from "../../preview/Manager.ts";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as ProjectCloneTracker from "../../project/ProjectCloneTracker.ts";
import * as ProjectEnrichmentService from "../../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../../project/T3ProjectFileLoader.ts";
import * as WorktreeSetupTracker from "../../project/WorktreeSetupTracker.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ModelManifest from "../../provider/ModelManifest.ts";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as PullRequestProviderRegistry from "../../pullRequest/PullRequestProviderRegistry.ts";
import * as PullRequestReadCache from "../../pullRequest/PullRequestReadCache.ts";
import * as PullRequestService from "../../pullRequest/PullRequestService.ts";
import * as HostResources from "../../resourceTelemetry/HostResources.ts";
import * as NativeTelemetryClient from "../../resourceTelemetry/NativeTelemetryClient.ts";
import { isProcessAlive } from "../../serverRuntimeState.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as SourceControlBuiltInDrivers from "../../sourceControl/builtInDrivers.ts";
import * as ServerSourceControlHost from "../../sourceControl/ServerSourceControlHost.ts";
import * as SourceControlProviderRegistry from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "../../sourceControl/SourceControlRepositoryService.ts";
import * as AnalyticsService from "../../telemetry/AnalyticsService.ts";
import * as TerminalManager from "../../terminal/Manager.ts";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../../vcs/VcsProjectConfig.ts";
import * as VcsStatusBroadcaster from "../../vcs/VcsStatusBroadcaster.ts";
import * as WorkflowForge from "../../workflows/WorkflowForge.ts";
import * as LayoutCommandApprovals from "../../workspace/LayoutCommandApprovals.ts";
import * as TaskFolderStore from "../../workspace/TaskFolderStore.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import * as WorkspaceFolders from "../../workspace/WorkspaceFolders.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import { provideVcsPlusPlus } from "../serverLayers.ts";
import { UpstreamMergeAccessState } from "../UpstreamMergeAccess.ts";
import * as UpstreamMergeLayers from "./layers.ts";
import * as LegacyRuns from "./legacyRuns.ts";
import * as Process from "./process.ts";
import {
  AgentStatus,
  AiModule,
  notBuilt,
  RunStore,
  runTrackedScript,
  Script,
  type ScriptDone,
  ScriptFailed,
} from "./modules.ts";
import { createRun } from "./runMachine.ts";
import * as Store from "./runStore.ts";
import { UpstreamMergeService } from "./UpstreamMergeService.ts";

const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeRun = Schema.decodeEffect(Schema.fromJsonString(RunSchema));

type ScriptGate = Deferred.Deferred<ScriptDone, ScriptFailed>;

type ThreadServices =
  | ThreadLaunchService.ThreadLaunchService
  | ThreadManagementService.ThreadManagementService;
type ThreadServicesRequiredBy<L extends Layer.Any> = Extract<Layer.Services<L>, ThreadServices>;

const layerOfflineHttpClient = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }))),
  ),
);

const layerEmptyProviderInstanceRegistry = Layer.succeed(
  ProviderInstanceRegistry.ProviderInstanceRegistry,
  {
    getInstance: () => Effect.undefined,
    listInstances: Effect.succeed([]),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
  },
);

const layerHostPowerMonitor = Layer.succeed(
  HostPowerMonitor.HostPowerMonitor,
  HostPowerMonitor.HostPowerMonitor.of({
    snapshot: Effect.succeed({
      source: "unknown",
      idle: "unknown",
      idleSeconds: null,
      locked: "unknown",
      suspended: false,
      onBattery: "unknown",
      lowPowerMode: "unknown",
      thermalState: "unknown",
      stale: true,
      updatedAt: DateTime.makeUnsafe("1970-01-01T00:00:00.000Z"),
    }),
    report: () => Effect.void,
    streamChanges: Stream.empty,
  }),
);

const layerCloudManagedEndpointRuntime = Layer.succeed(
  CloudManagedEndpointRuntime.CloudManagedEndpointRuntime,
  CloudManagedEndpointRuntime.CloudManagedEndpointRuntime.of({
    applyConfig: () => Effect.succeed({ status: "disabled" }),
    inspectConnector: Effect.succeed(null),
    readinessChanged: Stream.empty,
    recoveryRequests: Stream.empty,
    requestRecovery: () => Effect.void,
    restartConnector: () => Effect.succeed(false),
    tunnelConnected: Stream.empty,
    withLinkStateLock: (effect) => effect,
  }),
);

const layerPlatform = Layer.mergeAll(
  ProcessRunner.layer,
  SqlitePersistence.layerMemory,
  BackgroundPolicy.layer.pipe(Layer.provide(layerHostPowerMonitor)),
  SecretResolverCore.layer({ drivers: [], secretProviders: Effect.succeed({}) }),
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-upstream-merge-layers-" }),
).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      NodeServices.layer,
      NodeCrypto.layer,
      layerOfflineHttpClient,
      FeatureFlags.layer,
      ManagedPolicy.layerTest(),
      ServerSettings.layerTest(),
      ModelManifest.layerTest,
      ProviderRegistry.layerEmpty,
      layerEmptyProviderInstanceRegistry,
      ProviderInstallationGate.layer,
      ThreadViewers.layer,
      MilestoneHub.layer,
      WorktreeSetupTracker.layer,
      PortScanner.layerTest,
      McpProviderSessions.layer,
      McpSessionRegistryTestkit.layer,
      NativeTelemetryClient.layerTest(),
      layerCloudManagedEndpointRuntime,
      Layer.succeed(WorkflowForge.WorkflowForge, WorkflowForge.unavailable),
    ),
  ),
);

const layerStores = Layer.mergeAll(
  ServerEnvironment.layer,
  AnalyticsService.layer,
  DocumentText.layer,
  HostResources.layer,
  ProjectStore.layer,
  ProjectionStore.layer,
  PreviewManager.layer,
  VcsProjectConfig.layer,
  TaskFolderStore.layer,
  LayoutCommandApprovals.layer,
  SourceControlRateLimit.layer,
  PullRequestFilesViewed.layer,
  PullRequestReadCache.layer,
  ProjectFaviconResolver.layer,
  RepositoryIdentityResolver.layer,
).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      ServerSecretStore.layer,
      VcsProcess.layer,
      WorkspacePaths.layer,
      T3ProjectFileLoader.layer,
    ),
  ),
  Layer.provideMerge(layerPlatform),
);

const layerDrivers = Layer.mergeAll(
  SourceControlBuiltInDrivers.layer,
  ServerSourceControlHost.layer,
  CheckpointStore.layer,
  WorkspaceFolders.layer,
).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      GitVcsDriver.layer,
      VcsDriverRegistry.layer,
      Layer.effect(DeviceService.DeviceService, DeviceService.makeWithHosts(new Map())),
      Layer.effect(
        TerminalManager.TerminalManager,
        Effect.flatMap(ServerConfig.ServerConfig, (config) =>
          TerminalManager.makeWithOptions({
            logsDir: config.terminalLogsDir,
            ptyAdapter: { spawn: () => Effect.die("unused pty") },
          }),
        ),
      ),
    ),
  ),
  Layer.provideMerge(layerStores),
);

const layerSourceControl = Layer.mergeAll(
  SourceControlRepositoryService.layer,
  TextGeneration.layer,
).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      SourceControlProviderRegistry.layer,
      PullRequestProviderRegistry.layer,
      ProjectEnrichmentService.layer,
    ),
  ),
  Layer.provideMerge(layerDrivers),
);

const layerProjects = RuntimeLayer.layerProjectService.pipe(
  Layer.provideMerge(
    Layer.mergeAll(ProjectCloneTracker.layer, RuntimeLayer.layerProjectSetupScriptRunner),
  ),
  Layer.provideMerge(layerSourceControl),
);

// Below the orchestration runtime, as in server.ts: a thread requirement in ++ has no provider here.
const layerGitFileOnly = Layer.succeed(HostProcess.Environment, {
  ...HostProcess.Environment.defaultValue(),
  GIT_ALLOW_PROTOCOL: "file",
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
});

const layerVcsBase = Layer.mergeAll(
  VcsStatusBroadcaster.layer.pipe(Layer.provide(VcsStatusBroadcaster.layerAutoPullPolicy)),
  TaskFolders.layer,
).pipe(
  Layer.provideMerge(GitWorkflowService.layer),
  Layer.provideMerge(GitManager.layer.pipe(Layer.provide(PullRequestService.layer))),
  Layer.provideMerge(layerProjects),
  Layer.provideMerge(layerGitFileOnly),
);
const layerVcs = Layer.empty.pipe(
  provideVcsPlusPlus(SourceControlProviderRegistry.layer, PullRequestService.layer),
  Layer.provideMerge(layerVcsBase),
);

const layerRuntime = RuntimeLayer.layerProduction.pipe(Layer.provideMerge(layerVcs));

const Wiring = Schema.Struct({
  snapshot: Schema.optional(SubscriptionEvent),
  currentRun: Schema.NullOr(AgentStatus),
  threadTitle: Schema.String,
});
// The access depends on whether the machine is signed in to GitHub.
const NOTHING_RUNS = {
  snapshot: expect.objectContaining({
    _tag: "snapshot",
    release: { state: "none", attention: "new", skipped: [] },
    run: null,
  }),
  currentRun: null,
};
const WiringInput = Schema.Struct({ projectId: ProjectId, title: Schema.String });

const startThread = Effect.fn("test.startThread")(function* (input: typeof WiringInput.Type) {
  const merges = yield* UpstreamMergeService;
  yield* AiModule;
  const launches = yield* ThreadLaunchService.ThreadLaunchService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const launched = yield* launches
    .launch({
      commandId: CommandId.make(`launch:${input.title}`),
      projectId: input.projectId,
      title: input.title,
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
      createdBy: "user",
      creationSource: "web",
    })
    .pipe(Effect.orDie);
  const thread = yield* readThread(threads, launched.threadId);
  const snapshot = yield* merges
    .subscribe({ projectId: input.projectId })
    .pipe(Stream.runHead, Effect.map(Option.getOrUndefined), Effect.orDie);
  const currentRun = yield* merges.agent.current(input.projectId).pipe(Effect.orDie);
  return { snapshot, currentRun, threadTitle: thread.title };
});

const readThread = (
  threads: ThreadManagementService.ThreadManagementService["Service"],
  threadId: ThreadId,
) =>
  threads.getThreadProjection(threadId).pipe(
    Effect.map((projection) => projection.thread),
    Effect.orDie,
  );

const WIRING_METHOD = "test.upstreamMerge.wiring";
const WiringRpcs = RpcGroup.make(
  Rpc.make(WIRING_METHOD, { payload: WiringInput, success: Wiring }),
);
const layerWsHandlers = Layer.effectContext(
  WiringRpcs.toHandlers({ [WIRING_METHOD]: startThread }),
);

const WIRING_TOOL = "test_upstream_merge_wiring";
const WiringToolkit = Toolkit.make(
  Tool.make(WIRING_TOOL, {
    description: "Reads the upstream merge service and starts a thread.",
    parameters: WiringInput,
    success: Wiring,
    failure: OrchestratorMcpFailure,
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      UpstreamMergeService,
      AiModule,
      ThreadLaunchService.ThreadLaunchService,
      ThreadManagementService.ThreadManagementService,
    ],
  }),
);
const layerMcpHandlers = McpHttpServer.toolkitRegistration(
  WiringToolkit,
  McpToolAccess.toLayer(WiringToolkit, {
    [WIRING_TOOL]: McpToolAccess.writesEnvironment(startThread),
  }),
).pipe(Layer.provideMerge(McpHttpServer.layerInProcessMcpServer));

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "wiring", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "wiring", version: "1" },
  },
  getClient: Effect.die("unused"),
});
const mcpCaller: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:wiring"),
  requestNamespace: "client:wiring",
  thread: undefined,
  client: { sessionId: "wiring", label: "Wiring", access: "full-access", linked: false },
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
};

const createProject = Effect.fn("test.createProject")(function* (id: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const projects = yield* ProjectService.ProjectService;
  const projectId = ProjectId.make(id);
  yield* projects.create({
    commandId: CommandId.make(`create:${id}`),
    projectId,
    title: id,
    workspaceRoot: yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-merge-wiring-" }),
  });
  return projectId;
});

// A thread service among the layer's requirements is a cycle. This line then fails the type check.
expectTypeOf<ThreadServicesRequiredBy<typeof UpstreamMergeLayers.layer>>().toBeNever();

const endingOf = (exit: Exit.Exit<ScriptDone, ScriptFailed>) => {
  if (Exit.isSuccess(exit)) return "success";
  return Exit.hasInterrupts(exit) ? "interrupt" : "failure";
};

const scriptEndings = [
  {
    ending: "success",
    end: (gate: ScriptGate) => Deferred.succeed(gate, {}),
  },
  {
    ending: "failure",
    end: (gate: ScriptGate) =>
      Deferred.fail(gate, new ScriptFailed({ code: "git", lines: ["fatal: no"] })),
  },
  {
    ending: "interrupt",
    end: (_gate: ScriptGate, running: Fiber.Fiber<ScriptDone, ScriptFailed>) =>
      Fiber.interrupt(running),
  },
];

const layerStoreOnDisk = Store.layer.pipe(
  Layer.provide(
    Layer.succeed(Store.ChildProcesses, {
      isAlive: (pid) => Effect.sync(() => isProcessAlive(pid)),
      processStartedAt: () => Effect.succeed(null),
      end: notBuilt,
    }),
  ),
  Layer.provide(LegacyRuns.layer),
);
const layerRunStore = layerStoreOnDisk.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-tracked-script-" })),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

const readRunFile = Effect.fn("test.readRunFile")(function* (name: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const runDirectory = path.join(stateDir, "plusplus", "upstream-merge", "runs", "run-1");
  return yield* fileSystem.readFileString(path.join(runDirectory, name));
});
const recordedChildren = Effect.flatMap(readRunFile("children.json"), decodeJson);

it.effect.each(scriptEndings)(
  "keeps a script's process recorded until its $ending",
  Effect.fn(function* ({ ending, end }) {
    const gate: ScriptGate = yield* Deferred.make<ScriptDone, ScriptFailed>();
    const started = yield* Deferred.make<void>();
    const layerScript = Layer.succeed(Script, {
      run: (_command, _args, { onEvent, onSpawn }) =>
        onSpawn({ pid: 42, startedAt: 1_000 }).pipe(
          Effect.andThen(onEvent({ _tag: "noted", count: 1 })),
          Effect.andThen(Deferred.await(gate)),
        ),
    });

    const running = yield* runTrackedScript({
      runId: "run-1",
      label: "rules",
      command: "apply",
      args: [],
      onEvent: () => Deferred.succeed(started, undefined),
    }).pipe(Effect.provide(layerScript), Effect.forkChild);
    yield* Effect.raceFirst(Deferred.await(started), Fiber.join(running));
    expect(yield* recordedChildren).toEqual([{ pid: 42, startedAt: 1_000, label: "rules" }]);

    yield* end(gate, running);
    expect(endingOf(yield* Fiber.await(running))).toBe(ending);
    expect(yield* recordedChildren).toEqual([]);
  }, Effect.provide(layerRunStore)),
);

/** Saved by its own store, as an earlier server process would have. */
const saveEarlierRun = Effect.fn("test.saveEarlierRun")(function* (
  projectId: ProjectId,
  position: Pick<Run, "step" | "status">,
) {
  const run = createRun({
    runId: "run-1",
    projectId,
    forkCheckoutPath: "/fork",
    tag: "v1.2.3",
    release: { state: "ready", attention: "new", skipped: [] },
    pins: { baseSha: "a", upstreamSha: "b", mergeBaseSha: "c" },
    now: "2026-01-01T00:00:00.000Z",
  });
  yield* RunStore.use((store) => store.create({ ...run, ...position })).pipe(
    Effect.provide(layerStoreOnDisk),
  );
});

// The server's own composition: the real store under the service, and every module still a stub.
const layerMerge = UpstreamMergeLayers.layer.pipe(
  Layer.provide(PullRequestService.layer),
  Layer.provide(
    Layer.succeed(UpstreamMergeAccessState, { access: Effect.succeed("allowed" as const) }),
  ),
);

it.effect("provides the source control provider registry to the merge modules", () =>
  Effect.gen(function* () {
    expect(yield* SourceControlProviderRegistry.SourceControlProviderRegistry).toBeDefined();
  }).pipe(Effect.provide(layerMerge.pipe(Layer.provideMerge(layerVcsBase))), Effect.scoped),
);

it.live("a run saved as running is interrupted after a restart, for clients and on disk", () =>
  Effect.gen(function* () {
    const projectId = yield* createProject("restart");
    yield* saveEarlierRun(projectId, { step: "rules", status: "running" });

    const snapshot = yield* UpstreamMergeService.pipe(
      Effect.flatMap((merges) => merges.subscribe({ projectId }).pipe(Stream.runHead)),
      Effect.provide(layerMerge),
    );

    expect(Option.getOrUndefined(snapshot)).toMatchObject({
      _tag: "snapshot",
      run: { runId: "run-1", status: "interrupted" },
    });
    expect(yield* readRunFile("run.json").pipe(Effect.flatMap(decodeJson))).toMatchObject({
      status: "interrupted",
    });
  }).pipe(Effect.provide(layerVcsBase), Effect.scoped),
);

const watchForSavedFacts = (
  fileSystem: FileSystem.FileSystem,
  input: {
    readonly directory: string;
    readonly saved: Deferred.Deferred<void>;
    readonly ready: Deferred.Deferred<void>;
  },
) =>
  fileSystem
    .watch(input.directory, {
      onReady: () => Deferred.doneUnsafe(input.ready, Effect.void),
    })
    .pipe(
      Stream.filter((event) => event.path.endsWith("run.json")),
      Stream.tap(() => Deferred.succeed(input.saved, undefined)),
      Stream.runHead,
      Effect.forkScoped,
    );

it.effect("a minute of refreshes without an origin only records why the facts are unknown", () => {
  const factsSaved = Deferred.makeUnsafe<void>();
  const watcherReady = Deferred.makeUnsafe<void>();
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const environment = yield* HostProcess.Environment;
    expect(environment.GIT_ALLOW_PROTOCOL).toBe("file");
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-merge-no-network-" });
    const blocked = yield* driver.execute({
      operation: "test.upstreamMerge.networkBlock",
      cwd,
      args: ["ls-remote", "https://example.invalid/repository.git"],
      allowNonZeroExit: true,
    });
    expect(blocked.exitCode).not.toBe(0);
    expect(blocked.stderr).toMatch(
      /transport 'https' not allowed|protocol 'https' is not supported/i,
    );

    const projectId = yield* createProject("refresh");
    yield* saveEarlierRun(projectId, { step: "decide", status: "waiting" });
    const before = yield* readRunFile("run.json").pipe(Effect.flatMap(decodeRun));
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const runDirectory = path.join(stateDir, "plusplus", "upstream-merge", "runs", "run-1");
    yield* watchForSavedFacts(fileSystem, {
      directory: runDirectory,
      saved: factsSaved,
      ready: watcherReady,
    });
    yield* Deferred.await(watcherReady);
    const merges = yield* UpstreamMergeService;
    yield* TestClock.adjust("60 seconds");
    yield* merges
      .decide({
        runId: "run-1",
        path: "drain",
        revision: 0,
        decision: { choice: "ours" },
      })
      .pipe(Effect.exit);
    yield* Deferred.await(factsSaved);

    const after = yield* readRunFile("run.json").pipe(Effect.flatMap(decodeRun));
    expect(after.revision).toBe(before.revision + 1);
    expect({
      step: after.step,
      status: after.status,
      items: after.items,
      checks: after.checks,
      ship: after.ship,
    }).toEqual({
      step: before.step,
      status: before.status,
      items: before.items,
      checks: before.checks,
      ship: before.ship,
    });
    expect(after.facts["no-conflicts"].state).toBe("yes");
    expect(after.facts["checks-pass"].state).toBe("no");
    for (const name of [
      "merge-commit",
      "branch-pushed",
      "pr-open",
      "ci-green",
      "tag-in-main",
    ] as const) {
      expect(after.facts[name].state).toBe("unknown");
      expect(after.facts[name].evidence).toEqual(expect.any(String));
      expect(after.facts[name].evidence).not.toBe("");
    }

    const firstFile = yield* readRunFile("run.json");
    yield* TestClock.adjust("60 seconds");
    yield* merges
      .decide({
        runId: "run-1",
        path: "drain",
        revision: 0,
        decision: { choice: "ours" },
      })
      .pipe(Effect.exit);
    expect(yield* readRunFile("run.json")).toBe(firstFile);
    expect((yield* readRunFile("run.json").pipe(Effect.flatMap(decodeRun))).revision).toBe(
      after.revision,
    );
  }).pipe(Effect.provide(layerMerge.pipe(Layer.provideMerge(layerVcsBase))), Effect.scoped);
});

it.layer(Layer.mergeAll(layerWsHandlers, layerMcpHandlers).pipe(Layer.provideMerge(layerRuntime)))(
  "upstream merge wiring",
  (it) => {
    it.effect("gives a WebSocket handler the merge service and both thread services", () =>
      Effect.gen(function* () {
        const projectId = yield* createProject("ws");
        const client = yield* RpcTest.makeClient(WiringRpcs);

        expect(yield* client[WIRING_METHOD]({ projectId, title: "From ws" })).toEqual({
          ...NOTHING_RUNS,
          threadTitle: "From ws",
        });
      }).pipe(Effect.scoped),
    );

    it.effect("gives an MCP tool the merge service and both thread services", () =>
      Effect.gen(function* () {
        const projectId = yield* createProject("mcp");
        const mcp = yield* McpServer.McpServer;
        const result = yield* mcp
          .callTool({ name: WIRING_TOOL, arguments: { projectId, title: "From MCP" } })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, mcpCaller),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          );

        expect(result.structuredContent).toEqual({
          ...NOTHING_RUNS,
          threadTitle: "From MCP",
        });
      }).pipe(Effect.scoped),
    );
  },
);

// The self-exit only covers a grandchild that the test failed to end.
const holdSocketSource = (port: number) => `
  require("node:net").connect(${port}, "127.0.0.1");
  setTimeout(() => process.exit(), 300000);
`;

const grandchildParentSource = (port: number) => `
  const { spawn } = require("node:child_process");
  const child = spawn(process.execPath, ["-e", ${JSON.stringify(holdSocketSource(port))}], { stdio: "ignore" });
  // Not console.log: with FORCE_COLOR set, it wraps a number in colour codes.
  process.stdout.write(child.pid + "\\n");
  setInterval(() => {}, 1000);
`;

// The socket closes only when its process dies, even while that process is still an unreaped zombie.
const watchSocket = Effect.gen(function* () {
  const server = yield* NodeSocketServer.make({ host: "127.0.0.1", port: 0 });
  if (server.address._tag !== "InetAddressV4") return yield* Effect.die("Unexpected address.");
  const connected = yield* Deferred.make<void>();
  const closed = yield* Deferred.make<void>();
  yield* server
    .run((socket) =>
      socket.reader.pipe(
        Effect.flatMap(({ pull }) =>
          Deferred.succeed(connected, undefined).pipe(Effect.andThen(Effect.forever(pull))),
        ),
        Effect.scoped,
        Effect.ignore,
        Effect.ensuring(Deferred.succeed(closed, undefined)),
      ),
    )
    .pipe(Effect.forkScoped);
  return {
    port: server.address.port,
    connected: Deferred.await(connected),
    closed: Deferred.await(closed),
  };
});

it.live("ends a child and its grandchild, and accepts a process that is already gone", () =>
  Effect.gen(function* () {
    const socket = yield* watchSocket;
    const runner = yield* Process.ProcessRunner;
    const children = yield* Store.ChildProcesses;
    const childPid = yield* Deferred.make<number>();
    const grandchildPid = yield* Deferred.make<number>();
    const running = yield* runner
      .run({
        command: process.execPath,
        args: ["-e", grandchildParentSource(socket.port)],
        cwd: process.cwd(),
        onSpawn: (child) => Deferred.succeed(childPid, child.pid),
        onStdoutLine: (line) => Deferred.succeed(grandchildPid, Number(line)),
      })
      .pipe(Effect.forkScoped);
    const child = yield* Deferred.await(childPid);
    const grandchild = yield* Deferred.await(grandchildPid);
    yield* socket.connected;
    expect([child, grandchild].map(isProcessAlive)).toEqual([true, true]);

    yield* children.end(child);
    yield* Fiber.join(running);
    yield* socket.closed;

    expect(isProcessAlive(child)).toBe(false);
    yield* children.end(child);
  }).pipe(
    Effect.scoped,
    Effect.provide(UpstreamMergeLayers.layerChildProcesses.pipe(Layer.provideMerge(Process.layer))),
  ),
);
