// oxlint-disable effecttsgo/node-builtin-import -- Seeds real temp directories and files for the driver under test.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ContextBridgeSettings,
  DEFAULT_SERVER_SETTINGS,
  ProviderInstanceId,
  type ServerProviderSkill,
} from "@t3tools/contracts";
import type { ResolvedProviderInstanceEnvironment } from "@t3tools/contracts";
import type { OpenCodeSettings } from "../settings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import { OpenCodeDriver } from "./driver.ts";
import {
  OPENCODE_1_RESPONSES,
  OPENCODE_2_RESPONSES,
  OPENCODE_2_WORKSPACE_RESPONSES,
  replayOpenCodeServer,
} from "./probeResponses.fixture.ts";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";

const serverStarts: Array<string> = [];
const reachedServer = (operation: string) =>
  Effect.sync(() => serverStarts.push(operation)).pipe(
    Effect.andThen(
      Effect.fail(
        new OpenCodeRuntime.OpenCodeRuntimeError({
          operation,
          detail: "reached a 1.x server path",
        }),
      ),
    ),
  );
const openCode2Runtime = {
  runOpenCodeCommand: () => Effect.succeed({ stdout: "opencode v2.0.18\n", stderr: "", code: 0 }),
  startOpenCodeServerProcess: () => reachedServer("start"),
  connectToOpenCodeServer: () => reachedServer("connect"),
} as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"];

const layer = Layer.mergeAll(
  IdAllocator.layer,
  McpProviderSessions.layer,
  ProviderLatestVersions.layer,
  TestProviderHost.layer(),
  Layer.succeed(
    ProviderEventLoggers.ProviderEventLoggers,
    ProviderEventLoggers.NoOpProviderEventLoggers,
  ),
  Layer.succeed(OpenCodeRuntime.OpenCodeRuntime, openCode2Runtime),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const create = (
  config: Partial<OpenCodeSettings>,
  http: HttpClient.HttpClient,
  instance: {
    readonly environment?: ResolvedProviderInstanceEnvironment;
    readonly enabled?: boolean;
  } = {},
) =>
  OpenCodeDriver.create({
    instanceId: ProviderInstanceId.make("opencode-test"),
    displayName: undefined,
    environment: instance.environment ?? [],
    enabled: instance.enabled ?? true,
    config: { ...OpenCodeDriver.defaultConfig(), ...config },
  }).pipe(Effect.provideService(HttpClient.HttpClient, http));

const upstreamAuthHome = (
  entries: Record<string, { readonly type: "api"; readonly key: string }>,
) => {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-opencode-usage-")),
  );
  NodeFS.mkdirSync(NodePath.join(root, "opencode"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(root, "opencode", "auth.json"), JSON.stringify(entries));
  return root;
};

const countingHttp = (urls: Array<string>) =>
  HttpClient.make((request) =>
    Effect.sync(() => urls.push(request.url)).pipe(
      Effect.andThen(
        Effect.succeed(
          HttpClientResponse.fromWeb(request, Response.json({ data: { usage: 1, limit: 10 } })),
        ),
      ),
    ),
  );

it.layer(layer)("OpenCodeDriver upstream account usage", (it) => {
  it.effect("skips upstream account probes when OpenCode is not installed", () =>
    Effect.gen(function* () {
      const home = upstreamAuthHome({ openrouter: { type: "api", key: "sk-or-test" } });
      const urls: Array<string> = [];
      const uninstalled = {
        ...openCode2Runtime,
        runOpenCodeCommand: () =>
          Effect.fail(
            new OpenCodeRuntime.OpenCodeRuntimeError({
              operation: "probeOpenCodeBinary",
              detail: "spawn opencode ENOENT",
            }),
          ),
      } as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"];
      const instance = yield* OpenCodeDriver.create({
        instanceId: ProviderInstanceId.make("opencode-uninstalled"),
        displayName: undefined,
        environment: [{ name: "XDG_DATA_HOME", value: home, sensitive: true }],
        enabled: true,
        config: OpenCodeDriver.defaultConfig(),
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, countingHttp(urls)),
        Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, uninstalled),
      );

      yield* instance.snapshot.refresh;
      const snapshot = yield* instance.snapshot.getSnapshot;
      assert.strictEqual(snapshot.installed, false);
      assert.deepStrictEqual(snapshot.usageAccounts, []);
      assert.deepStrictEqual(urls, []);
    }).pipe(Effect.scoped),
  );

  it.effect("skips upstream account probes when OpenCode is not authenticated", () =>
    Effect.gen(function* () {
      const home = upstreamAuthHome({ openrouter: { type: "api", key: "sk-or-test" } });
      const urls: Array<string> = [];
      const instance = yield* create({}, countingHttp(urls), {
        environment: [{ name: "XDG_DATA_HOME", value: home, sensitive: true }],
      });

      yield* instance.snapshot.refresh;
      const snapshot = yield* instance.snapshot.getSnapshot;
      assert.strictEqual(snapshot.installed, true);
      assert.strictEqual(snapshot.auth.status, "unknown");
      assert.deepStrictEqual(snapshot.usageAccounts, []);
      assert.deepStrictEqual(urls, []);
    }).pipe(Effect.scoped),
  );

  it.effect("probes stored upstream accounts once OpenCode is installed and authenticated", () =>
    Effect.gen(function* () {
      const home = upstreamAuthHome({
        openrouter: { type: "api", key: "sk-or-test" },
        "opencode-go": { type: "api", key: "test-go-key" },
      });
      const probed: Array<string> = [];
      const usageStarted = yield* Deferred.make<void>();
      const server = HttpClient.make((request) => {
        const url = new URL(request.url);
        if (url.hostname === "openrouter.ai") {
          probed.push(url.hostname);
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, Response.json({ data: { usage: 1, limit: 10 } })),
          );
        }
        if (url.pathname === "/api/experimental/usage/limits") {
          const response = HttpClientResponse.fromWeb(
            request,
            Response.json({ location: { directory: "/work" }, data: null }),
          );
          return Deferred.succeed(usageStarted, undefined).pipe(Effect.as(response));
        }
        const body =
          url.pathname === "/api/info"
            ? JSON.parse(OPENCODE_2_RESPONSES["/api/info"].body)
            : url.pathname === "/api/model"
              ? {
                  location: { directory: "/work" },
                  data: [
                    {
                      id: "big-pickle",
                      modelID: "big-pickle",
                      providerID: "opencode",
                      name: "Big Pickle",
                      package: "@opencode/ai/providers/openai-compatible",
                      settings: {},
                      compatibility: {},
                      capabilities: { tools: true, input: ["text"], output: ["text"] },
                      variants: [],
                      time: { released: 1789516800000 },
                      cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
                      status: "active",
                      enabled: true,
                      limit: { context: 1000000, output: 65536 },
                    },
                  ],
                }
              : { location: { directory: "/work" }, data: [] };
        return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body)));
      });
      const runtime = {
        ...openCode2Runtime,
        startOpenCodeServerProcess: ({
          verify,
        }: Parameters<
          OpenCodeRuntime.OpenCodeRuntime["Service"]["startOpenCodeServerProcess"]
        >[0]) =>
          Effect.gen(function* () {
            const url = "http://127.0.0.1:4096";
            const version = verify ? yield* verify(url) : "2.0.18";
            return { url, version, isRunning: Effect.succeed(true), exitCode: Effect.never };
          }),
      };
      const instance = yield* OpenCodeDriver.create({
        instanceId: ProviderInstanceId.make("opencode-authenticated"),
        displayName: undefined,
        environment: [{ name: "XDG_DATA_HOME", value: home, sensitive: true }],
        enabled: true,
        config: OpenCodeDriver.defaultConfig(),
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, server),
        Effect.provideService(
          OpenCodeRuntime.OpenCodeRuntime,
          runtime as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"],
        ),
      );

      const checked = yield* instance.snapshot.streamChanges.pipe(
        Stream.filter((snapshot) => snapshot.auth.status === "authenticated"),
        Stream.take(1),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Deferred.await(usageStarted);
      yield* TestClock.adjust("5 seconds");
      const [snapshot] = Array.from(yield* Fiber.join(checked));
      assert.deepStrictEqual(
        snapshot?.usageAccounts?.map((account) => account.id),
        ["openrouter"],
      );
      assert.deepStrictEqual(probed, ["openrouter.ai"]);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );
});

const decodeContextBridge = Schema.decodeSync(ContextBridgeSettings);

// Ancestor walks reach the filesystem root, so fixtures must sit outside the
// user profile. Windows temp is inside the profile, so use Windows\Temp.
const makeBridgeRoot = () => {
  const tempBase =
    HostProcess.Platform.defaultValue() === "win32"
      ? NodePath.join(process.env.SystemDrive ?? "C:", "\\", "Windows", "Temp")
      : NodeFS.realpathSync(NodeOS.tmpdir());
  return NodeFS.mkdtempSync(NodePath.join(tempBase, "t3-opencode-bridge-"));
};

const writeBridgedSkill = (root: string, entry: string) => {
  const dir = NodePath.join(root, entry);
  NodeFS.mkdirSync(dir, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(dir, "SKILL.md"),
    `---\nname: ${entry}\ndescription: ${entry} description\n---\n\nBody.\n`,
    "utf8",
  );
};

interface BridgeFixture {
  readonly tempRoot: string;
  readonly userHome: string;
  readonly cwd: string;
}

const withBridgedClaudeSkills = <A, E, R>(
  use: (fixture: BridgeFixture) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const tempRoot = makeBridgeRoot();
    try {
      const userHome = NodePath.join(tempRoot, "home");
      const cwd = NodePath.join(tempRoot, "project");
      NodeFS.mkdirSync(cwd, { recursive: true });
      writeBridgedSkill(NodePath.join(userHome, ".claude", "skills"), "global-review");
      writeBridgedSkill(NodePath.join(cwd, ".claude", "skills"), "project-deploy");
      const testSettings = yield* TestProviderHost.TestProviderHostSettings;
      yield* testSettings.set({
        ...DEFAULT_SERVER_SETTINGS,
        contextBridge: decodeContextBridge({
          enabled: true,
          routes: { opencode: { skills: "claudeAgent" } },
        }),
      });
      return yield* use({ tempRoot, userHome, cwd }).pipe(
        Effect.provideService(HostProcess.HomeDirectory, userHome),
      );
    } finally {
      NodeFS.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

const bridgedEntries = (skills: ReadonlyArray<ServerProviderSkill>) =>
  skills
    .filter((skill) => skill.name === "global-review" || skill.name === "project-deploy")
    .map(({ name, scope, enabled }) => ({ name, scope, enabled }));

const expectedBridgedEntries = [
  { name: "global-review", scope: "user", enabled: true },
  { name: "project-deploy", scope: "project", enabled: true },
];

// Cold snapshots must read bridged skills in place: no copies, no destinations, no ownership marker.
const assertNoBridgeSideEffects = ({ tempRoot, userHome, cwd }: BridgeFixture) => {
  const markers: Array<string> = [];
  const walk = (dir: string) => {
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
      const full = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === ".t3-context-bridge.json") markers.push(full);
    }
  };
  walk(tempRoot);
  assert.deepStrictEqual(markers, []);
  assert.isFalse(NodeFS.existsSync(NodePath.join(userHome, ".opencode")));
  assert.isFalse(NodeFS.existsSync(NodePath.join(cwd, ".opencode")));
  assert.deepStrictEqual(NodeFS.readdirSync(NodePath.join(userHome, ".claude", "skills")), [
    "global-review",
  ]);
  assert.deepStrictEqual(NodeFS.readdirSync(NodePath.join(cwd, ".claude", "skills")), [
    "project-deploy",
  ]);
};

const openCode1WorkspaceRuntime = {
  runOpenCodeCommand: () => Effect.succeed({ stdout: "1.18.32\n", stderr: "", code: 0 }),
  startOpenCodeServerProcess: () => reachedServer("start"),
  connectToOpenCodeServer: () => Effect.succeed({ url: "http://127.0.0.1:4096" }),
  createOpenCodeSdkClient: () =>
    Effect.succeed({
      command: {
        list: () =>
          Promise.resolve({
            data: [
              { name: "init", description: "guided AGENTS.md setup", source: "command", hints: [] },
            ],
          }),
      },
    }),
  loadOpenCodeInventory: () =>
    Effect.fail(
      new OpenCodeRuntime.OpenCodeRuntimeError({ operation: "inventory", detail: "not served" }),
    ),
  loadOpenCodeSkills: () =>
    Effect.succeed([
      { name: "zeta-native", description: "native zeta", location: "/native/zeta/SKILL.md" },
      { name: "alpha-native", description: "native alpha", location: "/native/alpha/SKILL.md" },
    ]),
} as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"];

const layerV1Workspace = Layer.mergeAll(
  IdAllocator.layer,
  McpProviderSessions.layer,
  ProviderLatestVersions.layer,
  TestProviderHost.layer(),
  Layer.succeed(
    ProviderEventLoggers.ProviderEventLoggers,
    ProviderEventLoggers.NoOpProviderEventLoggers,
  ),
  Layer.succeed(OpenCodeRuntime.OpenCodeRuntime, openCode1WorkspaceRuntime),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

it.layer(layer)("OpenCodeDriver cold v2 workspace snapshots", (it) => {
  it.effect("merges bridged skills into the v2 workspace snapshot without syncing", () =>
    withBridgedClaudeSkills((fixture) =>
      Effect.gen(function* () {
        const instance = yield* create(
          { serverUrl: "http://127.0.0.1:4096", serverPassword: "secret" },
          replayOpenCodeServer(
            { ...OPENCODE_2_RESPONSES, ...OPENCODE_2_WORKSPACE_RESPONSES },
            "secret",
          ),
        );
        const snapshotForCwd = instance.snapshotForCwd;
        assert.isDefined(snapshotForCwd);
        const snapshot = yield* snapshotForCwd(fixture.cwd);
        assert.deepStrictEqual(
          snapshot.skills.map((skill) => skill.name),
          ["global-review", "opencode", "plum", "project-deploy", "report"],
        );
        assert.deepStrictEqual(bridgedEntries(snapshot.skills), expectedBridgedEntries);
        assert.deepStrictEqual(
          snapshot.slashCommands?.map((command) => command.name),
          ["compact", "init", "review", "bee"],
        );
        assertNoBridgeSideEffects(fixture);
      }).pipe(Effect.scoped),
    ),
  );
});

it.layer(layerV1Workspace)("OpenCodeDriver cold v1 workspace snapshots", (it) => {
  it.effect("lists native skills only in the v1 workspace snapshot without syncing", () =>
    withBridgedClaudeSkills((fixture) =>
      Effect.gen(function* () {
        const instance = yield* create(
          { serverUrl: "http://127.0.0.1:4096", serverPassword: "secret" },
          replayOpenCodeServer(OPENCODE_1_RESPONSES, "secret"),
        );
        const snapshotForCwd = instance.snapshotForCwd;
        assert.isDefined(snapshotForCwd);
        const snapshot = yield* snapshotForCwd(fixture.cwd);
        assert.deepStrictEqual(
          snapshot.skills.map((skill) => skill.name),
          ["alpha-native", "zeta-native"],
        );
        assert.deepStrictEqual(bridgedEntries(snapshot.skills), []);
        assert.deepStrictEqual(
          snapshot.slashCommands?.map((command) => command.name),
          ["compact", "init"],
        );
        assertNoBridgeSideEffects(fixture);
      }).pipe(Effect.scoped),
    ),
  );
});
