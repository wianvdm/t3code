import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { prepareAntigravityProfile } from "./antigravityAuthSupport.ts";

it.layer(NodeServices.layer)("Antigravity context bridge skill ownership", (it) => {
  it.effect.skipIf(!symlinksSupported)(
    "leaves skill directories unlinked while config files still link",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
        const userHome = path.join(temporaryDirectory, "home");
        const profileDirectory = path.join(temporaryDirectory, "profile");
        const userGemini = path.join(userHome, ".gemini");
        const configSkills = path.join(userGemini, "config", "skills");
        const cliSkills = path.join(userGemini, "antigravity-cli", "skills");
        const isLink = (link: string) =>
          fs.readLink(link).pipe(
            Effect.as(true),
            Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
          );

        yield* fs.makeDirectory(configSkills, { recursive: true });
        yield* fs.makeDirectory(cliSkills, { recursive: true });
        yield* fs.writeFileString(path.join(userGemini, "AGENTS.md"), "global agents rule");
        yield* fs.writeFileString(path.join(userGemini, "config", "skills.json"), "{}");

        yield* prepareAntigravityProfile({
          profileDirectory,
          userHome,
          linkUserSkills: false,
        });

        expect(yield* isLink(path.join(profileDirectory, "config", "skills"))).toBe(false);
        expect(yield* isLink(path.join(profileDirectory, "antigravity-cli", "skills"))).toBe(false);
        expect(yield* fs.readLink(path.join(profileDirectory, "AGENTS.md"))).toBe(
          path.join(userGemini, "AGENTS.md"),
        );
        expect(yield* fs.readLink(path.join(profileDirectory, "config", "skills.json"))).toBe(
          path.join(userGemini, "config", "skills.json"),
        );
      }),
  );
});
