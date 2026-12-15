// oxlint-disable effecttsgo/node-builtin-import -- builds platform-native expected paths.
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { type ContextBridgeSettings, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { probeCursorSkills } from "../server/skills.ts";
import { cursorBridgedSkillRoots, probeBridgedCursorSkills } from "./driverHooks.ts";

const contextBridge = {
  enabled: true,
  defaultSource: "claudeAgent",
  routes: { cursor: { skills: "claudeAgent" } },
} satisfies ContextBridgeSettings;

const layer = TestProviderHost.layer({
  settings: { ...DEFAULT_SERVER_SETTINGS, contextBridge },
}).pipe(Layer.provideMerge(NodeServices.layer));

it.layer(layer)("Cursor driver hooks", (it) => {
  it("lists bridged global roots before project roots", () => {
    const userHome = NodePath.resolve("home");
    const cwd = NodePath.resolve("workspace");
    assert.deepStrictEqual(cursorBridgedSkillRoots({ contextBridge, cwd, userHome }), [
      { directory: NodePath.join(userHome, ".claude", "skills"), scope: "user" },
      { directory: NodePath.join(cwd, ".claude", "skills"), scope: "project" },
    ]);
    assert.deepStrictEqual(
      cursorBridgedSkillRoots({ contextBridge: undefined, cwd, userHome }),
      [],
    );
  });

  it.effect("probes skills with the host's current bridge settings", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const host = yield* ProviderHost.ProviderHost;
      const userHome = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cursor-hook-home-" });
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cursor-hook-cwd-" });
      const skillDirectory = path.join(cwd, ".claude", "skills", "voice");
      yield* fileSystem.makeDirectory(skillDirectory, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(skillDirectory, "SKILL.md"),
        "---\ndescription: voice capture\n---\n",
      );

      const skills = yield* probeBridgedCursorSkills(probeCursorSkills, host, cwd, {
        HOME: userHome,
      });
      assert.deepStrictEqual(
        skills.map(({ name, description, scope }) => ({ name, description, scope })),
        [{ name: "voice", description: "voice capture", scope: "project" }],
      );
    }).pipe(Effect.scoped),
  );
});
