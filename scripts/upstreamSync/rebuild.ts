import * as Effect from "effect/Effect";
import { Command, Flag } from "effect/cli";

import { upstreamSyncRootCommand, UpstreamSyncError } from "./core.ts";
import { regenerateLockfile } from "./lockfile.ts";
import { commitOf } from "./trial.ts";

const rebuildGenerated = Effect.fn("upstream-sync.rebuild")(function* (input: {
  readonly cwd: string;
  readonly targetRef: string;
}) {
  const targetRef = yield* commitOf(input.cwd, input.targetRef);
  const stops = yield* regenerateLockfile(input.cwd, { targetRef });
  if (stops.length === 0) return;
  return yield* new UpstreamSyncError({
    message: stops.map((entry) => entry.reason).join("\n"),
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
