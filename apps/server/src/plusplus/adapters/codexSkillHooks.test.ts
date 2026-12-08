import { DEFAULT_SERVER_SETTINGS, type ServerProviderSkill } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import {
  mergeCodexBridgedSnapshotSkills,
  withCodexBridgedSkills,
  withCodexBridgedSkillsProbe,
} from "./codexSkillHooks.ts";

const nativeSkill: ServerProviderSkill = {
  name: "native-skill",
  path: "/native/native-skill/SKILL.md",
  enabled: true,
};

const hostLayer = (contextBridge: typeof DEFAULT_SERVER_SETTINGS.contextBridge) =>
  TestProviderHost.layer({
    settings: { ...DEFAULT_SERVER_SETTINGS, contextBridge },
  }).pipe(Layer.provide(NodeServices.layer));

const bridgeOffHostLayer = hostLayer({ ...DEFAULT_SERVER_SETTINGS.contextBridge, enabled: false });
const bridgeOnHostLayer = hostLayer({
  enabled: true,
  defaultSource: "claudeAgent",
  routes: { codex: { skills: "claudeAgent" } },
});

describe("bridged skill helpers with the bridge off", () => {
  const withBridgeOff = <A, E>(effect: Effect.Effect<A, E, ProviderHost.ProviderHost>) =>
    effect.pipe(Effect.provide(bridgeOffHostLayer));

  it.effect("withCodexBridgedSkills returns the native skills unchanged", () =>
    withBridgeOff(
      Effect.gen(function* () {
        const host = yield* ProviderHost.ProviderHost;
        const skills = yield* withCodexBridgedSkills(Effect.succeed([nativeSkill]), {
          host,
          cwd: "/workspace",
        });
        assert.deepEqual(skills, [nativeSkill]);
      }),
    ),
  );

  it.effect("withCodexBridgedSkillsProbe wraps a probe and reads the host itself", () =>
    withBridgeOff(
      Effect.gen(function* () {
        const probe = yield* withCodexBridgedSkillsProbe((input: { readonly cwd: string }) =>
          Effect.succeed([{ ...nativeSkill, path: `${input.cwd}/SKILL.md` }]),
        );
        const skills = yield* probe({ cwd: "/workspace" });
        assert.deepEqual(skills, [{ ...nativeSkill, path: "/workspace/SKILL.md" }]);
      }),
    ),
  );

  it.effect("mergeCodexBridgedSnapshotSkills keeps the rest of the snapshot", () =>
    withBridgeOff(
      Effect.gen(function* () {
        const host = yield* ProviderHost.ProviderHost;
        const snapshot = { skills: [nativeSkill], version: "1.2.3" };
        const merged = yield* mergeCodexBridgedSnapshotSkills(host, "/workspace")(snapshot);
        assert.deepEqual(merged, snapshot);
      }),
    ),
  );
});

describe("bridged skill helpers with the bridge on", () => {
  const withBridgedProject = <A, E>(
    run: (input: {
      readonly host: ProviderHost.ProviderHost["Service"];
      readonly cwd: string;
    }) => Effect.Effect<A, E, never>,
  ) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempRoot = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-codex-skills-" });
      const userHome = path.join(tempRoot, "home");
      const cwd = path.join(tempRoot, "project");
      const skillDirectory = path.join(cwd, ".claude", "skills", "bridged-project");
      yield* fileSystem.makeDirectory(skillDirectory, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(skillDirectory, "SKILL.md"),
        "---\nname: bridged-project\ndescription: bridged-project description\n---\n\nBody.\n",
      );
      const host = yield* ProviderHost.ProviderHost;
      return yield* run({ host, cwd }).pipe(
        Effect.provideService(HostProcess.HomeDirectory, userHome),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, bridgeOnHostLayer)));

  it.effect("withCodexBridgedSkillsProbe adds the bridged skill to the probe result", () =>
    withBridgedProject(({ cwd }) =>
      Effect.gen(function* () {
        const probe = yield* withCodexBridgedSkillsProbe((_input: { readonly cwd: string }) =>
          Effect.succeed([nativeSkill]),
        );
        const skills = yield* probe({ cwd });
        assert.deepEqual(
          skills.map((skill) => skill.name),
          ["bridged-project", "native-skill"],
        );
      }).pipe(Effect.provide(bridgeOnHostLayer)),
    ),
  );

  it.effect("mergeCodexBridgedSnapshotSkills adds the bridged skill and keeps the snapshot", () =>
    withBridgedProject(({ host, cwd }) =>
      Effect.gen(function* () {
        const merged = yield* mergeCodexBridgedSnapshotSkills(
          host,
          cwd,
        )({ skills: [nativeSkill], version: "1.2.3" });
        assert.equal(merged.version, "1.2.3");
        assert.deepEqual(
          merged.skills.map((skill) => skill.name),
          ["bridged-project", "native-skill"],
        );
        assert.equal(merged.skills[0]?.scope, "project");
      }),
    ),
  );
});
