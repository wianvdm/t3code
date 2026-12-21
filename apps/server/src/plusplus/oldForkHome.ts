import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as CliError from "effect/cli/CliError";

// Only the default production home migrates: an explicit base dir, worktree state, or a dev
// URL is a deliberate installation, and the marker keeps the merge to one attempt. Startup skips
// the database entirely once a terminal block is recorded, so only `done` proceeds to settings.
export const mergeOldForkHome = Effect.fn("config.mergeOldForkHome")(function* (input: {
  readonly baseDir: string;
  readonly devUrl: URL | undefined;
  readonly explicitBaseDir: Option.Option<string>;
}) {
  if (input.devUrl !== undefined || Option.isSome(input.explicitBaseDir)) return;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  if (input.baseDir !== path.join(homeDirectory, ".t3")) return;
  const sourceHome = path.join(homeDirectory, ".t3-fork");
  const markerPath = path.join(input.baseDir, "userdata", "old-fork-import-plus-plus-v1.json");
  const sourceExists = yield* fs.exists(sourceHome).pipe(Effect.orElseSucceed(() => false));
  const markerExists = yield* fs.exists(markerPath).pipe(Effect.orElseSucceed(() => false));
  if (!sourceExists || markerExists) return;
  // Loaded on demand: a static import pulls the ++ persistence graph into cli/config.ts and,
  // through it, an import cycle that leaves bundled CLI flags uninitialized at startup.
  const { mergeOldForkDatabase } = yield* Effect.promise(
    () => import("../persistence/importOldFork.ts"),
  );
  const outcome = yield* mergeOldForkDatabase({
    sourceHome,
    destinationHome: input.baseDir,
    markerPath,
  }).pipe(
    Effect.catchTags({
      OldForkImportError: (error) =>
        Effect.as(
          Effect.logWarning("Old fork database merge failed; continuing startup.").pipe(
            Effect.annotateLogs("cause", error.message),
          ),
          undefined,
        ),
    }),
  );
  if (outcome === undefined) return;
  if (outcome.status === "busy") {
    return yield* new CliError.UserError({
      cause:
        "The old fork database import is still running in another process. Wait for it to finish, then start this server again.",
    });
  }
  if (outcome.status === "blocked") {
    yield* Effect.logWarning("Old fork database merge is blocked; continuing startup.").pipe(
      Effect.annotateLogs("reason", outcome.reason),
    );
  }
});
