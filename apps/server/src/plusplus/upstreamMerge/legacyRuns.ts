import type { UnreadableFile } from "@t3tools/contracts/plusplus/upstreamMerge";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { ServerConfig } from "../facade.ts";
import { notBuilt } from "./modules.ts";

export interface LegacyRun {
  readonly runId: string;
  readonly tag: string;
  readonly status: string;
  readonly worktreePath: string;
  readonly branch: string;
}

/** Runs of the old flow, read from `<stateDir>/plusplus/upstream-sync` and never written. */
export class LegacyRuns extends Context.Service<
  LegacyRuns,
  {
    /** Reads the folder on every call. Bad files are logged and listed. */
    readonly read: Effect.Effect<{
      readonly runs: ReadonlyArray<LegacyRun>;
      readonly unreadable: ReadonlyArray<UnreadableFile>;
    }>;
  }
>()("t3/plusplus/upstreamMerge/legacyRuns") {}

const make = Effect.gen(function* () {
  yield* FileSystem.FileSystem;
  yield* Path.Path;
  yield* ServerConfig.ServerConfig;

  return LegacyRuns.of({ read: Effect.orDie(notBuilt()) });
});

export const layer = Layer.effect(LegacyRuns, make);
