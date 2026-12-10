import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { type ContextBridgeSettings, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import type * as PlatformError from "effect/PlatformError";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { discoverAntigravitySkills } from "../../provider/Drivers/AntigravitySkills.ts";
import {
  AntigravityBridgeSettings,
  antigravityBridgedSkillRoots,
  antigravityProfileUsageRoots,
  antigravityTierRateModel,
  makeAntigravityDriverHooks,
} from "./antigravityDriverHooks.ts";

const bridgedToClaude: ContextBridgeSettings = {
  enabled: true,
  defaultSource: "claudeAgent",
  routes: { antigravity: { skills: "claudeAgent" } },
};

const hostLayer = (contextBridge: ContextBridgeSettings) =>
  TestProviderHost.layer({ settings: { ...DEFAULT_SERVER_SETTINGS, contextBridge } });

const makeTemporaryDirectory = Effect.fn("makeTemporaryDirectory")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-antigravity-hooks-" });
});

const writeSkill = Effect.fn("writeSkill")(function* (directory: string, description: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(directory, { recursive: true });
  yield* fileSystem.writeFileString(
    path.join(directory, "SKILL.md"),
    `---\nname: ${path.basename(directory)}\ndescription: ${description}\n---\n`,
  );
});

describe("antigravityTierRateModel", () => {
  it("maps every tier suffix to its base model", () => {
    for (const tier of ["high", "medium", "low", "minimal", "trial"]) {
      assert.strictEqual(antigravityTierRateModel(`gemini-3.1-pro-${tier}`), "gemini-3.1-pro");
    }
  });

  it("prices static base models through the rate table key", () => {
    assert.strictEqual(antigravityTierRateModel("gemini-4-argon-high"), "gemini/gemini-4-argon");
    assert.strictEqual(antigravityTierRateModel("gemini-3.8-flash-low"), "gemini-3.8-flash");
  });

  it("leaves -n, bare and suffix-only names unpriced", () => {
    assert.isUndefined(antigravityTierRateModel("gemini-3.1-pro-n"));
    assert.isUndefined(antigravityTierRateModel("gemini-3.1-pro"));
    assert.isUndefined(antigravityTierRateModel("-high"));
  });
});

describe("antigravityBridgedSkillRoots", () => {
  it.effect("returns no roots when no bridge settings are provided", () =>
    Effect.gen(function* () {
      const roots = yield* antigravityBridgedSkillRoots({ cwd: "/work", userHome: "/home" });
      assert.deepEqual(roots, []);
    }),
  );

  it.effect("lists global roots before project roots", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const roots = yield* antigravityBridgedSkillRoots({
        cwd: path.resolve("work"),
        userHome: path.resolve("home"),
      }).pipe(Effect.provideService(AntigravityBridgeSettings, bridgedToClaude));
      assert.isAbove(roots.length, 0);
      const scopes = roots.map((root) => root.scope);
      assert.include(scopes, "user");
      assert.include(scopes, "project");
      assert.isBelow(scopes.lastIndexOf("user"), scopes.indexOf("project"));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("discoverAntigravitySkills with the bridge reference", () => {
  const discover = Effect.fn("discover")(function* (withBridge: boolean) {
    const path = yield* Path.Path;
    const root = yield* makeTemporaryDirectory();
    const cwd = path.join(root, "workspace");
    const userHome = path.join(root, "home");
    yield* writeSkill(path.join(cwd, ".claude", "skills", "x"), "Bridged skill.");
    yield* writeSkill(path.join(cwd, ".gemini", "skills", "x"), "Native skill.");
    const discovery = discoverAntigravitySkills({
      cwd,
      userHome,
      profileDirectory: path.join(root, "profile"),
    });
    return yield* withBridge
      ? discovery.pipe(Effect.provideService(AntigravityBridgeSettings, bridgedToClaude))
      : discovery;
  });

  it.effect("lets a bridged skill win a name collision with a native one", () =>
    Effect.gen(function* () {
      const skills = yield* discover(true);
      assert.deepEqual(
        skills.map((skill) => skill.description),
        ["Bridged skill."],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps upstream behaviour without the reference", () =>
    Effect.gen(function* () {
      const skills = yield* discover(false);
      assert.deepEqual(
        skills.map((skill) => skill.description),
        ["Native skill."],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("antigravityProfileUsageRoots", () => {
  const scan = (options: {
    readonly prepare?: (
      providers: string,
    ) => Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path>;
    readonly knownKeys?: ReadonlyArray<string>;
  }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* makeTemporaryDirectory();
      const providers = path.join(stateDir, "providers", "antigravity");
      yield* (options.prepare ?? makeProfiles)(providers);
      const host = yield* ProviderHost.ProviderHost;
      const known = (options.knownKeys ?? []).map((key) =>
        path.join(providers, key, "antigravity-acp"),
      );
      const roots = yield* antigravityProfileUsageRoots({
        fileSystem,
        path,
        host: { ...host, paths: { ...host.paths, stateDir } },
        roots: known,
      });
      return { providers, roots };
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.provideMerge(
          hostLayer({ ...DEFAULT_SERVER_SETTINGS.contextBridge }),
          NodeServices.layer,
        ),
      ),
    );

  const makeProfiles = (providers: string) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      for (const key of ["a", "b"]) {
        yield* fileSystem.makeDirectory(path.join(providers, key), { recursive: true });
      }
    });

  it.effect("lists the acp directory of every profile", () =>
    Effect.gen(function* () {
      const { providers, roots } = yield* scan({});
      const path = yield* Path.Path;
      assert.sameMembers(
        [...roots],
        ["a", "b"].map((key) => path.join(providers, key, "antigravity-acp")),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("skips roots the scan already holds", () =>
    Effect.gen(function* () {
      const { providers, roots } = yield* scan({ knownKeys: ["a"] });
      const path = yield* Path.Path;
      assert.deepEqual(roots, [path.join(providers, "b", "antigravity-acp")]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("returns nothing when the providers directory is missing", () =>
    Effect.gen(function* () {
      const { roots } = yield* scan({ prepare: () => Effect.void });
      assert.deepEqual(roots, []);
    }),
  );

  it.effect("fails with scanFailed when the providers path is a file", () =>
    Effect.gen(function* () {
      const error = yield* scan({
        prepare: (providers) =>
          Effect.gen(function* () {
            const fileSystem = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            yield* fileSystem.makeDirectory(path.dirname(providers), { recursive: true });
            yield* fileSystem.writeFileString(providers, "not a directory");
          }),
      }).pipe(Effect.flip);
      assert.strictEqual(error._tag, "UsageReadError");
      assert.strictEqual("reason" in error && error.reason, "scanFailed");
    }),
  );
});

describe("makeAntigravityDriverHooks", () => {
  const withHooks = <A, E>(
    contextBridge: ContextBridgeSettings,
    use: (
      hooks: Effect.Success<ReturnType<typeof makeAntigravityDriverHooks>>,
    ) => Effect.Effect<A, E, never>,
    failSettingsRead = false,
  ) =>
    Effect.gen(function* () {
      const host = yield* ProviderHost.ProviderHost;
      const failingHost = ProviderHost.ProviderHost.of({
        ...host,
        settings: { ...host.settings, get: Effect.die("settings unreadable") },
      });
      const hooks = yield* makeAntigravityDriverHooks({
        userHome: "/home",
        processEnvironment: {},
      }).pipe(
        Effect.provideService(ProviderHost.ProviderHost, failSettingsRead ? failingHost : host),
      );
      return yield* use(hooks);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.provideMerge(hostLayer(contextBridge), NodeServices.layer)),
    );

  it.effect("links user skills and syncs nothing while the bridge is off", () =>
    withHooks({ ...DEFAULT_SERVER_SETTINGS.contextBridge, enabled: false }, (hooks) =>
      Effect.gen(function* () {
        const session = yield* hooks.openSession("/work");
        assert.isTrue(session.linkUserSkills);
        yield* session.syncProfile({ geminiHome: "/nonexistent/gemini", platform: "linux" });
      }),
    ),
  );

  it.effect("stops linking user skills once skills are routed", () =>
    withHooks(bridgedToClaude, (hooks) =>
      Effect.gen(function* () {
        const session = yield* hooks.openSession("/work");
        assert.isFalse(session.linkUserSkills);
      }),
    ),
  );

  it.effect("syncs bridged skills into the profile", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* makeTemporaryDirectory();
      const userHome = path.join(root, "home");
      const geminiHome = path.join(root, "profile");
      yield* writeSkill(path.join(userHome, ".claude", "skills", "bridge-skill"), "Bridged skill.");
      yield* fileSystem.makeDirectory(geminiHome, { recursive: true });
      const host = yield* ProviderHost.ProviderHost;
      const hooks = yield* makeAntigravityDriverHooks({ userHome, processEnvironment: {} }).pipe(
        Effect.provideService(ProviderHost.ProviderHost, host),
      );
      const session = yield* hooks.openSession(path.join(root, "workspace"));
      yield* session.syncProfile({ geminiHome, platform: yield* HostProcess.Platform });
      const configSkills = path.join(geminiHome, "config", "skills");
      assert.isTrue(yield* fileSystem.exists(path.join(configSkills, "bridge-skill", "SKILL.md")));
      const marker = JSON.parse(
        yield* fileSystem.readFileString(path.join(configSkills, ".t3-context-bridge.json")),
      );
      assert.deepEqual(marker.owned, ["bridge-skill"]);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.provideMerge(hostLayer(bridgedToClaude), NodeServices.layer)),
    ),
  );

  it.effect("keeps the session when the settings read fails", () =>
    withHooks(
      bridgedToClaude,
      (hooks) =>
        Effect.gen(function* () {
          const session = yield* hooks.openSession("/work");
          assert.isTrue(session.linkUserSkills);
        }),
      true,
    ),
  );

  it.effect("withBridgeSettings provides the settings to the wrapped effect", () =>
    withHooks(bridgedToClaude, (hooks) =>
      Effect.gen(function* () {
        const settings = yield* hooks.withBridgeSettings(Effect.service(AntigravityBridgeSettings));
        assert.strictEqual(settings?.defaultSource, "claudeAgent");
        assert.isUndefined(yield* AntigravityBridgeSettings);
      }),
    ),
  );
});
