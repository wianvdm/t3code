// oxlint-disable t3code/no-mock-soup-in-tests -- ++ test predates upstream's mock ban; migrate to fakes separately.
import * as CodexInstallation from "../CodexInstallation.ts";
import * as CodexManagedTokenBroker from "../CodexManagedTokenBroker.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
// oxlint-disable effecttsgo/node-builtin-import -- builds real skill fixture paths in a temp home.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings as ServerSettingsContract,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ResetCreditCoordinator from "../resetCreditCoordinator.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ModelManifest from "../ModelManifest.ts";
import { CodexDriver } from "./CodexDriver.ts";
import * as CodexAdapterSupport from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as ProviderHostLive from "../ProviderHostLive.ts";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";

const bridgedManagedSettings: ServerSettingsContract = {
  ...DEFAULT_SERVER_SETTINGS,
  contextBridge: {
    enabled: true,
    defaultSource: "claudeAgent",
    routes: { codex: { skills: "claudeAgent" } },
  },
};

const layerDeps = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-codex-driver-maintenance-",
}).pipe(
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(PortScanner.layerTest),
  Layer.provideMerge(
    Layer.mock(CodexAdapterSupport.CodexAppServerClientFactory)({
      open: () => Effect.die("Maintenance resolution must not open a Codex session"),
    }),
  ),
  Layer.provideMerge(
    Layer.mock(CodexInstallation.CodexInstallation)({
      managedDirectory: "unused-managed-installation",
      changes: Stream.empty,
      state: Effect.succeed({
        driver: ProviderDriverKind.make("codex"),
        operationId: null,
        phase: "idle",
        downloadedBytes: 0,
        totalBytes: null,
        version: null,
        installedVersion: null,
        canRemove: false,
        message: null,
      }),
    }),
  ),
  Layer.provideMerge(Layer.mock(ServerSecretStore.ServerSecretStore)({})),
  Layer.provideMerge(
    Layer.mock(CodexManagedTokenBroker.CodexManagedTokenBroker)({
      endpoint: Effect.succeed("unused-private-pipe"),
      awaitIdle: Effect.void,
    }),
  ),
  Layer.provideMerge(
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("00000000-0000-4000-8000-000000000001")),
    }),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(ModelManifest.layerTest),
  Layer.provideMerge(ResetCreditCoordinator.layerTest),
  Layer.provideMerge(
    Layer.mock(BackgroundPolicy.BackgroundPolicy)({
      shouldRunScopeWork: () => Effect.succeed(false),
    }),
  ),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(ProviderLatestVersions.layer),
  Layer.provideMerge(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Disabled Codex must not make an HTTP request")),
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layerTest = ProviderHostLive.layer.pipe(Layer.provideMerge(layerDeps));

it.layer(layerTest)("CodexDriver", (it) => {
  it.effect("managed signed-out scans merge bridged skills without spawning app-server", () => {
    const credentials = new Map<string, Uint8Array>();
    const secrets = ServerSecretStore.ServerSecretStore.of({
      get: (key) => Effect.sync(() => Option.fromUndefinedOr(credentials.get(key))),
      set: (key, value) =>
        Effect.sync(() => {
          credentials.set(key, value);
        }),
      remove: (key) =>
        Effect.sync(() => {
          credentials.delete(key);
        }),
      create: () => Effect.die("unused"),
      getOrCreateRandom: () => Effect.die("unused"),
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempDir = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-codex-managed-bridge-" })
        .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
      const userHome = NodePath.join(tempDir, "home");
      const projectDir = NodePath.join(tempDir, "project");
      const skillDir = NodePath.join(userHome, ".claude", "skills", "bridged-managed");
      yield* fs.makeDirectory(skillDir, { recursive: true });
      yield* fs.makeDirectory(projectDir, { recursive: true });
      yield* fs.writeFileString(
        NodePath.join(skillDir, "SKILL.md"),
        "---\nname: bridged-managed\ndescription: Bridged managed skill\n---\n\nBody.\n",
      );
      const installation = yield* CodexInstallation.CodexInstallation;
      const executable = {
        executablePath: "/user/bin/codex",
        managedVersionDirectory: null,
        source: "local" as const,
        version: "0.156.1",
      };
      const spawns: Array<string> = [];
      const instance = yield* CodexDriver.create({
        instanceId: ProviderInstanceId.make("managed-bridged-skills"),
        displayName: "Managed bridged skills",
        enabled: true,
        environment: [],
        config: {
          ...CodexDriver.defaultConfig(),
          setupMode: "managed",
          homePath: NodePath.join(tempDir, "codex-home"),
        },
      }).pipe(
        Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
        Effect.provideService(
          CodexInstallation.CodexInstallation,
          CodexInstallation.CodexInstallation.of({
            ...installation,
            managedDirectory: "unused-managed-installation",
            resolve: () => Effect.succeed(executable),
            acquire: () => Effect.succeed(executable),
          }),
        ),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) =>
            Effect.sync(() =>
              spawns.push(ChildProcess.isStandardCommand(command) ? command.command : "unknown"),
            ).pipe(
              Effect.andThen(
                Effect.die("A signed-out managed scan must not spawn the Codex app-server"),
              ),
            ),
          ),
        ),
      );
      const machine = yield* instance.snapshot.refresh;
      expect(machine.auth.status).toBe("unauthenticated");
      const scan = yield* instance.snapshotForCwd!(projectDir).pipe(
        Effect.provideService(HostProcess.HomeDirectory, userHome),
      );
      expect(scan.skills.map((skill) => skill.name)).toEqual(["bridged-managed"]);
      expect(scan.skills[0]?.scope).toBe("user");
      expect(spawns).toEqual([]);
    }).pipe(
      Effect.provide(TestProviderHost.layer({ settings: bridgedManagedSettings })),
      Effect.scoped,
    );
  });
});
