import * as NodeOS from "node:os";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import type { ContextBridgeSettings } from "@t3tools/contracts";

import { discoverCursorSkills, rewriteCursorSkillMentions } from "./skills.ts";

const runNode = <A, E>(
  effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>,
) => effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.runPromise);

describe("Cursor skills", () => {
  it("bridges Claude skills through contextBridge settings and rewrites $voice to /voice", async () =>
    await runNode(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const userHome = yield* fileSystem
          .makeTempDirectoryScoped({
            directory: NodeOS.tmpdir(),
            prefix: "cursor-skills-home-",
          })
          .pipe(Effect.flatMap((directory) => fileSystem.realPath(directory)));
        const workspace = yield* fileSystem
          .makeTempDirectoryScoped({
            directory: NodeOS.tmpdir(),
            prefix: "cursor-skills-workspace-",
          })
          .pipe(Effect.flatMap((directory) => fileSystem.realPath(directory)));
        const claudeRoot = path.join(workspace, ".claude", "skills", "voice");
        yield* fileSystem.makeDirectory(claudeRoot, { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(claudeRoot, "SKILL.md"),
          "---\ndescription: voice capture\n---\n",
        );

        const contextBridge: ContextBridgeSettings = {
          enabled: true,
          defaultSource: "claudeAgent",
          routes: { cursor: { skills: "claudeAgent" } },
        };
        const skills = yield* discoverCursorSkills(workspace, { HOME: userHome }, contextBridge);
        expect(skills).toEqual([
          {
            name: "voice",
            description: "voice capture",
            path: path.join(claudeRoot, "SKILL.md"),
            scope: "project",
            enabled: true,
          },
        ]);
        expect(
          rewriteCursorSkillMentions(
            "dictate $voice notes",
            new Set(skills.map((skill) => skill.name)),
          ),
        ).toBe("dictate /voice notes");
      }),
    ));
});
