import { describe, it, assert } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ProviderHost from "./ProviderHost.ts";
import { makeManagedServerProvider } from "./managedProvider.ts";

interface TestSettings {
  readonly enabled: boolean;
}

const maintenanceCapabilities = {
  provider: ProviderDriverKind.make("codex"),
  packageName: "@openai/codex",
  update: {
    command: "npm install -g @openai/codex@latest",
    executable: "npm",
    args: ["install", "-g", "@openai/codex@latest"],
    lockKey: "npm-global",
  },
} as const;

const initialSnapshot: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "warning",
  auth: { status: "unknown" },
  checkedAt: "2026-04-10T00:00:00.000Z",
  message: "Checking provider availability...",
  models: [],
  slashCommands: [],
  skills: [],
};

const refreshedSnapshot: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-10T00:00:01.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

const layerAlwaysRunTest = Layer.succeed(
  ProviderHost.ProviderHost,
  ProviderHost.ProviderHost.of({
    compatibility: () => Effect.undefined,
    paths: {
      cwd: process.cwd(),
      baseDir: "/t3",
      stateDir: "/t3/userdata",
      providerStatusCacheDir: "/t3/caches",
      attachmentsDir: "/t3/userdata/attachments",
    },
    settings: {
      get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
      withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
      changes: Stream.empty,
      subscribe: Effect.succeed(Stream.empty),
    },
    shouldRunBackgroundWork: () => Effect.succeed(true),
    resolveAttachmentPath: () => null,
    credentials: () => Effect.die("unused"),
  }),
);

describe("makeManagedServerProvider", () => {
  it.effect("retains last-good usage accounts across a failed discovery", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const account = (usedPercent: number) => ({
          id: "kimi",
          driver: ProviderDriverKind.make("pi"),
          usageLimits: {
            checkedAt: "2026-04-10T00:00:01.000Z",
            windows: [{ id: "credits", kind: "other" as const, label: "Credits", usedPercent }],
          },
        });
        const probeSnapshot = yield* Ref.make<ServerProvider>({
          ...refreshedSnapshot,
          usageAccounts: [account(10)],
        });
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.get(probeSnapshot),
          refreshOnInterval: false,
        });
        yield* Stream.take(provider.streamChanges, 1).pipe(Stream.runDrain);
        assert.deepStrictEqual((yield* provider.getSnapshot).usageAccounts, [account(10)]);

        // A malformed or unreadable auth file folds to an empty discovery while the
        // provider stays authenticated; the last-good accounts must survive.
        yield* Ref.set(probeSnapshot, refreshedSnapshot);
        assert.deepStrictEqual((yield* provider.refresh).usageAccounts, [account(10)]);

        // A later successful discovery replaces the retained accounts.
        yield* Ref.set(probeSnapshot, { ...refreshedSnapshot, usageAccounts: [account(40)] });
        assert.deepStrictEqual((yield* provider.refresh).usageAccounts, [account(40)]);

        // Signing out is a genuine state change, not a transient failure: accounts clear.
        yield* Ref.set(probeSnapshot, {
          ...refreshedSnapshot,
          auth: { status: "unauthenticated" },
        });
        assert.strictEqual((yield* provider.refresh).usageAccounts, undefined);
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );
});
