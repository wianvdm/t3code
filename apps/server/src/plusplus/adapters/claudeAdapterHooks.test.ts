import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, type ContextBridgeSettings } from "@t3tools/contracts";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import {
  claudeBridgedSkillRoots,
  claudeSkillCommand,
  makeClaudeAdapterHooks,
  makeClaudeContextBridge,
} from "./claudeAdapterHooks.ts";

const layerTest = Layer.mergeAll(
  NodeServices.layer,
  TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
);

const bridgedSettings = {
  enabled: true,
  defaultSource: "codex",
  routes: { claudeAgent: { skills: "codex" } },
} satisfies ContextBridgeSettings;

describe("Claude adapter hooks", () => {
  it.effect("re-reads context bridge settings for every use", () =>
    Effect.gen(function* () {
      const bridge = yield* makeClaudeContextBridge;
      const before = yield* bridge.settings;
      const settings = yield* TestProviderHost.TestProviderHostSettings;
      yield* settings.set({
        ...DEFAULT_SERVER_SETTINGS,
        contextBridge: bridgedSettings,
      });
      const after = yield* bridge.settings;

      assert.isFalse(before?.enabled);
      assert.isTrue(after?.enabled);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("resolves value and Effect-valued skill bridges", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const cwd = yield* path.fromFileUrl(new URL("../../../..", import.meta.url));
      const userHome = yield* HostProcess.HomeDirectory;

      assert.deepStrictEqual(yield* claudeBridgedSkillRoots(undefined, cwd), []);
      const fromValue = yield* claudeBridgedSkillRoots(bridgedSettings, cwd);
      const fromEffect = yield* claudeBridgedSkillRoots(Effect.succeed(bridgedSettings), cwd);

      assert.deepStrictEqual(fromValue, [
        { directory: path.join(userHome, ".codex", "skills"), scope: "user" },
        { directory: path.resolve(cwd, ".codex", "skills"), scope: "project" },
        { directory: path.resolve(cwd, ".agents", "skills"), scope: "project" },
      ]);
      assert.deepStrictEqual(fromEffect, fromValue);
    }).pipe(Effect.provide(layerTest)),
  );

  it("keeps native commands and rewrites both shadowed skill forms", () => {
    const skill = { path: "/skills/voice/SKILL.md" };

    assert.deepStrictEqual(
      claudeSkillCommand({ name: "deploy", skill: { path: "/skills/deploy/SKILL.md" } }, " now  "),
      { commandText: "/deploy now", skillName: "deploy" },
    );
    assert.deepStrictEqual(claudeSkillCommand({ name: "voice", skill }, " gently"), {
      commandText:
        'The user invoked the "voice" skill. Claude Code\'s built-in /voice command shadows it, so read and follow the skill instructions at: /skills/voice/SKILL.md. Arguments: gently',
      skillName: "voice",
    });
    assert.deepStrictEqual(
      claudeSkillCommand({ name: "voice", skill: { ...skill, userInvocationOnly: true } }, " now"),
      {
        commandText:
          "The user invoked this skill. Follow the instructions at: /skills/voice/SKILL.md now",
        skillName: "voice",
      },
    );
  });

  it.effect("returns empty turn context when the bridge is off", () =>
    Effect.gen(function* () {
      const hooks = yield* makeClaudeAdapterHooks;

      assert.deepStrictEqual(yield* hooks.turnContext({ runtimePolicy: { cwd: process.cwd() } }), {
        bridgedContext: "",
        projectInstructions: undefined,
      });
    }).pipe(Effect.provide(layerTest)),
  );
});
