import type { ProjectId } from "@t3tools/contracts";
import type {
  Access,
  MergeFailure,
  Release,
  Run,
  RunId,
  Step,
  StopOutput,
  SubscriptionEvent,
  UnreadableFile,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../facade.ts";
import { LegacyRuns } from "./legacyRuns.ts";
import { notBuilt, RunStore } from "./modules.ts";

/** How the store looks at and ends processes it did not start, such as those from before a restart. */
export class ChildProcesses extends Context.Service<
  ChildProcesses,
  {
    readonly isAlive: (pid: number) => Effect.Effect<boolean>;
    /** The operating system's creation time in Unix ms, null when it cannot be read. */
    readonly processStartedAt: (pid: number) => Effect.Effect<number | null>;
    /** Ends the process and its children, and returns once it is gone. */
    readonly end: (pid: number) => Effect.Effect<void, MergeFailure>;
  }
>()("t3/plusplus/upstreamMerge/runStore/ChildProcesses") {}

/** The saved state that only the service uses. Modules get `RunStore`. */
export class MergeState extends Context.Service<
  MergeState,
  {
    /** Every readable run that is not closed. */
    readonly runs: Effect.Effect<ReadonlyArray<Run>>;
    readonly release: Effect.Effect<Release>;
    /** Saves, then publishes to every project. `f` gets the saved release. */
    readonly changeRelease: (
      f: (release: Release) => Release,
    ) => Effect.Effect<Release, MergeFailure>;
    /** Published to every project and not saved. */
    readonly showRelease: (release: Release) => Effect.Effect<void>;
    readonly showAccess: (access: Access) => Effect.Effect<void>;
    /** The snapshot, then every later event of the project, with none lost or repeated between. */
    readonly subscribe: (projectId: ProjectId, access: Access) => Stream.Stream<SubscriptionEvent>;
    /** Bad files of both flows. */
    readonly unreadable: Effect.Effect<ReadonlyArray<UnreadableFile>>;
    readonly readOutput: (runId: RunId, step: Step) => Effect.Effect<StopOutput, MergeFailure>;
    /** Before a step runs again, so its output does not hold an earlier attempt. */
    readonly clearOutput: (runId: RunId, step: Step) => Effect.Effect<void>;
    /**
     * Ends every recorded child that still runs with the same start time. Fails with
     * `invalid_state` when one is alive and its start time cannot be read, or does not end.
     */
    readonly endChildren: (runId: RunId) => Effect.Effect<void, MergeFailure>;
  }
>()("t3/plusplus/upstreamMerge/runStore/MergeState") {}

const die = Effect.fn("RunStore.notBuilt")(function* () {
  return yield* notBuilt();
}, Effect.orDie);

const make = Effect.gen(function* () {
  yield* FileSystem.FileSystem;
  yield* Path.Path;
  yield* ServerConfig.ServerConfig;
  yield* ChildProcesses;
  yield* LegacyRuns;

  const store = RunStore.of({
    get: notBuilt,
    current: die,
    create: notBuilt,
    change: notBuilt,
    report: die,
    putBlob: die,
    getBlob: die,
    appendOutput: die,
    trackChild: die,
    changes: () => Stream.fromEffect(die()),
  });
  const state = MergeState.of({
    runs: die(),
    release: die(),
    changeRelease: notBuilt,
    showRelease: die,
    showAccess: die,
    subscribe: () => Stream.fromEffect(die()),
    unreadable: die(),
    readOutput: notBuilt,
    clearOutput: die,
    endChildren: notBuilt,
  });
  return Context.make(RunStore, store).pipe(Context.add(MergeState, state));
});

/** One instance backs both services. */
export const layer = Layer.effectContext(make);
