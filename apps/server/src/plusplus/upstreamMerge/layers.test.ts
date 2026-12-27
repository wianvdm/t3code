import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
import { SubscriptionEvent } from "@t3tools/contracts/plusplus/upstreamMerge";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as SecretResolverCore from "@t3tools/secret-provider-core/server/SecretResolver";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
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
import type * as UpstreamMergeLayers from "./layers.ts";
import { AgentStatus, AiModule } from "./modules.ts";
import { UpstreamMergeService } from "./UpstreamMergeService.ts";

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
const layerVcs = Layer.empty.pipe(
  provideVcsPlusPlus(SourceControlProviderRegistry.layer, PullRequestService.layer),
  Layer.provideMerge(
    Layer.mergeAll(
      VcsStatusBroadcaster.layer.pipe(Layer.provide(VcsStatusBroadcaster.layerAutoPullPolicy)),
      TaskFolders.layer,
    ),
  ),
  Layer.provideMerge(GitWorkflowService.layer),
  Layer.provideMerge(GitManager.layer.pipe(Layer.provide(PullRequestService.layer))),
  Layer.provideMerge(layerProjects),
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

it("keeps thread services out of what the upstream merge layer requires", () => {
  const threadServicesRequired: [
    ThreadServicesRequiredBy<typeof UpstreamMergeLayers.layer>,
  ] extends [never]
    ? "none"
    : "cycle" = "none";
  expect(threadServicesRequired).toBe("none");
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
