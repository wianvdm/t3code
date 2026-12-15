import type { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { ServerConfig } from "./facade.tokenEfficiency.ts";

export const makeProjectArtifactHooks = Effect.gen(function* () {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  // encodeURIComponent keeps dots; encode them so "." and ".." ids cannot escape the project directory.
  const projectArtifactDirectory = (projectId: ProjectId) =>
    encodeURIComponent(projectId).replaceAll(".", "%2E");

  const clearDeleted = (projectId: ProjectId) =>
    fileSystem
      .remove(
        path.join(
          serverConfig.stateDir,
          "artifacts",
          "projects",
          projectArtifactDirectory(projectId),
        ),
        { recursive: true, force: true },
      )
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(`Failed to clear artifacts for deleted project ${projectId}.`, cause),
        ),
      );

  return { clearDeleted };
});
