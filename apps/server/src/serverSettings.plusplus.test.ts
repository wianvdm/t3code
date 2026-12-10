import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ManagedPolicyDocument } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as ServerConfig from "./config.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as ServerSettingsModule from "./serverSettings.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";

const layerServerSettings = (policy?: ManagedPolicyDocument) =>
  ServerSettingsModule.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest(policy)),
    Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provideMerge(
      Layer.fresh(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "t3code-server-settings-test-",
        }),
      ),
    ),
  );

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("server settings", (it) => {
  it.effect("persists the plusplus carrier and dual-writes context bridge patches", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;

      const seeded = yield* serverSettings.updateSettings({
        plusplus: { future: { kept: true } },
      });
      assert.deepEqual(seeded.plusplus, { future: { kept: true } });

      const patched = yield* serverSettings.updateSettings({
        contextBridge: { enabled: true, defaultSource: "pi" },
      });
      assert.deepEqual(patched.contextBridge, {
        enabled: true,
        defaultSource: "pi",
        routes: {},
      });
      assert.deepEqual(patched.plusplus, {
        future: { kept: true },
        contextBridge: patched.contextBridge,
      });

      // A sidecar patch wins over a conflicting legacy patch and survives normalization.
      const sidecarPatched = yield* serverSettings.updateSettings({
        contextBridge: { enabled: false },
        plusplus: { contextBridge: { enabled: true, routes: { codex: { skills: "pi" } } } },
      });
      assert.deepEqual(sidecarPatched.contextBridge, {
        enabled: true,
        defaultSource: "pi",
        routes: { codex: { skills: "pi" } },
      });
      assert.deepEqual(sidecarPatched.plusplus, {
        future: { kept: true },
        contextBridge: sidecarPatched.contextBridge,
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );
});
