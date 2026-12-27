import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { Command, Flag } from "effect/cli";

import { prepareFactsOf, recordResolution } from "./apply.ts";
import {
  asSyncError,
  gitBytes,
  LOCKFILE_PATH,
  upstreamSyncRootCommand,
  UpstreamSyncError,
} from "./core.ts";
import { regenerateLockfile } from "./lockfile.ts";
import { readResolverRecordIfPresent } from "./records.ts";
import { commitOf } from "./trial.ts";

const rebuildGenerated = Effect.fn("upstream-sync.rebuild")(function* (input: {
  readonly cwd: string;
  readonly targetRef: string;
}) {
  const record = yield* readResolverRecordIfPresent(input.cwd, "the pending merge");
  if (record?.conflicts !== undefined && record.stops === undefined) {
    return yield* new UpstreamSyncError({
      message:
        "The resolver record is incomplete. Rebuild the merge with prepare before rebuilding the lockfile.",
    });
  }
  const targetRef = yield* commitOf(input.cwd, input.targetRef);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const bytes = yield* gitBytes(input.cwd, ["show", `${targetRef}:${LOCKFILE_PATH}`], "");
  yield* fs
    .writeFile(path.join(input.cwd, LOCKFILE_PATH), bytes)
    .pipe(Effect.mapError(asSyncError));
  const stops = yield* regenerateLockfile(input.cwd, { targetRef });
  if (stops.length > 0) {
    return yield* new UpstreamSyncError({
      message: stops.map((entry) => entry.reason).join("\n"),
    });
  }
  if (record === undefined) return;
  yield* recordResolution(input.cwd, {
    entries: [{ path: LOCKFILE_PATH, halted: false }],
    kept: record.paths,
    carried: prepareFactsOf(record),
  });
});

export const rebuildCommand = Command.make("rebuild", {
  targetRef: Flag.String("target-ref").pipe(
    Flag.withDescription("Upstream ref the regenerated lockfile is compared with."),
  ),
}).pipe(
  Command.withDescription("Regenerate the lockfile of a pending upstream merge and stage it."),
  Command.withHandler((config) =>
    Effect.gen(function* () {
      const { cwd } = yield* upstreamSyncRootCommand;
      yield* rebuildGenerated({ cwd, targetRef: config.targetRef });
    }),
  ),
);
