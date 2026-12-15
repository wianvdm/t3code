// oxlint-disable effecttsgo/node-builtin-import -- fixtures write real files to temp directories.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import type { ProjectInstructions } from "@t3tools/plusplus/projectInstructions";
import type { ProviderAdapterV2TurnInput } from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { makeOpenCodeAdapterHooks } from "./adapterHooks.ts";

const PROJECT_INSTRUCTIONS: ProjectInstructions = {
  id: "project-instructions-1",
  text: "<token_efficiency>Prefer concise changes.</token_efficiency>",
};

const layerTest = TestProviderHost.layer({ cwd: "/workspace" }).pipe(
  Layer.provide(NodeServices.layer),
);

const makeHooks = Effect.gen(function* () {
  return makeOpenCodeAdapterHooks(yield* ProviderHost.ProviderHost);
});

function makeTempRoot(): string {
  const tempBase =
    HostProcess.Platform.defaultValue() === "win32"
      ? NodePath.join(process.env.SystemDrive ?? "C:", "\\", "Windows", "Temp")
      : NodeFS.realpathSync(NodeOS.tmpdir());
  return NodeFS.mkdtempSync(NodePath.join(tempBase, "opencode-adapter-hooks-"));
}

const enableBridge = (routes: { readonly instructions?: "default"; readonly skills?: "default" }) =>
  Effect.gen(function* () {
    const settings = yield* TestProviderHost.TestProviderHostSettings;
    yield* settings.set({
      ...DEFAULT_SERVER_SETTINGS,
      contextBridge: {
        enabled: true,
        defaultSource: "claudeAgent",
        routes: { opencode: routes },
      },
    });
  });

describe("OpenCode adapter hooks prompt decoration", () => {
  it.effect(
    "leaves the system prompt and native command payload unchanged while the bridge is off",
    () =>
      Effect.gen(function* () {
        const hooks = yield* makeHooks;
        const turn = { runtimePolicy: { cwd: "/workspace" } };
        const payload = { system: "base" };
        const commandPayload: { system?: string } = {};

        yield* hooks.decoratePrompt(turn, payload);
        yield* hooks.decoratePrompt(turn, commandPayload);

        assert.equal(payload.system, "base");
        assert.isFalse("system" in commandPayload);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("scopes project instructions to the opened turn", () =>
    Effect.gen(function* () {
      const hooks = yield* makeHooks;
      const turn = { runtimePolicy: { cwd: "/workspace" } };
      const otherTurn = { runtimePolicy: { cwd: "/workspace" } };
      const payload = { system: "base" };
      const otherPayload = { system: "base" };
      hooks.openTurn(turn, { projectInstructions: PROJECT_INSTRUCTIONS });

      yield* hooks.decoratePrompt(turn, payload);
      yield* hooks.decoratePrompt(otherTurn, otherPayload);

      assert.equal(payload.system, `base\n\n${PROJECT_INSTRUCTIONS.text}`);
      assert.equal(otherPayload.system, "base");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("appends the bridged block before project instructions", () =>
    Effect.gen(function* () {
      const tempRoot = makeTempRoot();
      try {
        const userHome = NodePath.join(tempRoot, "home");
        const cwd = NodePath.join(tempRoot, "project");
        const claudeDirectory = NodePath.join(userHome, ".claude");
        NodeFS.mkdirSync(cwd, { recursive: true });
        NodeFS.mkdirSync(claudeDirectory, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(claudeDirectory, "CLAUDE.md"), "BRIDGED MARKER", "utf8");
        yield* enableBridge({ instructions: "default" });
        const hooks = yield* makeHooks;
        const turn = { runtimePolicy: { cwd } };
        const payload = { system: "base" };
        hooks.openTurn(turn, { projectInstructions: PROJECT_INSTRUCTIONS });

        yield* hooks
          .decoratePrompt(turn, payload)
          .pipe(Effect.provideService(HostProcess.HomeDirectory, userHome));

        const bridgeIndex = payload.system.indexOf("<!-- t3-context-bridge -->");
        const markerIndex = payload.system.indexOf("BRIDGED MARKER");
        const projectIndex = payload.system.indexOf(PROJECT_INSTRUCTIONS.text);
        assert.isTrue(payload.system.startsWith("base\n\n"));
        assert.isTrue(bridgeIndex > 4);
        assert.isTrue(markerIndex > bridgeIndex);
        assert.isTrue(projectIndex > markerIndex);
        assert.isTrue(payload.system.endsWith(PROJECT_INSTRUCTIONS.text));
      } finally {
        NodeFS.rmSync(tempRoot, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(layerTest)),
  );
});

describe("OpenCode adapter hooks skill synchronization", () => {
  it.effect("prepareTurn returns project instructions without writes while the bridge is off", () =>
    Effect.gen(function* () {
      const tempRoot = makeTempRoot();
      try {
        const userHome = NodePath.join(tempRoot, "home");
        const hooks = yield* makeHooks;
        const turnInput = {
          projectInstructions: PROJECT_INSTRUCTIONS,
        } as ProviderAdapterV2TurnInput;

        const result = yield* hooks
          .prepareTurn({ directory: tempRoot, turnInput })
          .pipe(Effect.provideService(HostProcess.HomeDirectory, userHome));

        assert.deepStrictEqual(result, {
          bridgedContext: "",
          projectInstructions: PROJECT_INSTRUCTIONS.text,
        });
        assert.isFalse(NodeFS.existsSync(userHome));
        assert.deepStrictEqual([...(yield* hooks.syncSkills({ directory: tempRoot }))], []);
      } finally {
        NodeFS.rmSync(tempRoot, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("syncSkills copies and returns a bridged Claude skill", () =>
    Effect.gen(function* () {
      const tempRoot = makeTempRoot();
      try {
        const userHome = NodePath.join(tempRoot, "home");
        const cwd = NodePath.join(tempRoot, "project");
        const skillDirectory = NodePath.join(userHome, ".claude", "skills", "voice");
        NodeFS.mkdirSync(skillDirectory, { recursive: true });
        NodeFS.mkdirSync(cwd, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(skillDirectory, "SKILL.md"),
          "---\nname: voice\n---\n",
          "utf8",
        );
        yield* enableBridge({ skills: "default" });
        const hooks = yield* makeHooks;

        const names = yield* hooks
          .syncSkills({ directory: cwd })
          .pipe(Effect.provideService(HostProcess.HomeDirectory, userHome));

        assert.deepStrictEqual([...names], ["voice"]);
        const copiedSkill = NodePath.join(
          userHome,
          ".config",
          "opencode",
          "skills",
          "voice",
          "SKILL.md",
        );
        assert.include(NodeFS.readFileSync(copiedSkill, "utf8"), "name: voice");
      } finally {
        NodeFS.rmSync(tempRoot, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(layerTest)),
  );
});
