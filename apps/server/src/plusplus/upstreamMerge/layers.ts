import type * as FileSystem from "effect/FileSystem";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Path from "effect/Path";

import { isProcessAlive, ProjectionStore, type ProjectionStoreV2 } from "../facade.ts";
import type {
  GitManager,
  GitVcsDriver,
  ProcessRunner,
  PullRequestService,
} from "../facade.server.ts";
import * as Ai from "./ai.ts";
import * as Checks from "./checks.ts";
import * as Cleanup from "./cleanup.ts";
import * as Decisions from "./decisions.ts";
import * as Facts from "./facts.ts";
import * as Folder from "./folder.ts";
import * as LegacyRuns from "./legacyRuns.ts";
import * as MergeConfig from "./mergeConfig.ts";
import { notBuilt, type RunStore, Script, ScriptFailed } from "./modules.ts";
import * as Release from "./release.ts";
import * as Rules from "./rules.ts";
import * as Store from "./runStore.ts";
import * as Ship from "./ship.ts";
import * as UpstreamMergeService from "./UpstreamMergeService.ts";

/** Everything a module may require, besides other modules. */
type ModuleServices =
  | RunStore
  | Script
  | MergeConfig.MergeConfig
  | LegacyRuns.LegacyRuns
  | ProcessRunner.ProcessRunner
  | GitVcsDriver.GitVcsDriver
  | GitManager.GitManager
  | PullRequestService.PullRequestService
  | ProjectionStoreV2
  | FileSystem.FileSystem
  | Path.Path;

const layerScript = Layer.succeed(Script, {
  run: Effect.fn("Script.notBuilt")(function* () {
    return yield* new ScriptFailed({ code: "tool", lines: ["not built yet"] });
  }),
});

// Without a start time a recorded child that is alive blocks continue and removal.
const layerChildProcesses = Layer.succeed(Store.ChildProcesses, {
  isAlive: Effect.fn("ChildProcesses.isAlive")(function* (pid) {
    return yield* Effect.sync(() => isProcessAlive(pid));
  }),
  processStartedAt: Effect.fn("ChildProcesses.processStartedAt")(function* () {
    return yield* Effect.succeed(null);
  }),
  end: notBuilt,
});

const layerState = Store.layer.pipe(
  Layer.provide(layerChildProcesses),
  Layer.provideMerge(LegacyRuns.layer),
);

// Each row may require the rows below it.
const layerModules = Layer.mergeAll(Ai.layer).pipe(
  Layer.provideMerge(Layer.mergeAll(Release.layer, Rules.layer, Checks.layer, Ship.layer)),
  Layer.provideMerge(Layer.mergeAll(Cleanup.layer, Decisions.layer, Facts.layer, Folder.layer)),
);

// The wider requirement keeps the server wiring complete while modules are still stubs.
const layerWiredModules: Layer.Layer<
  Layer.Success<typeof layerModules>,
  never,
  ModuleServices
> = layerModules;

/** The RPC and MCP handlers also need `AiModule`, for its thread calls. */
export const layer = UpstreamMergeService.layer.pipe(
  Layer.provideMerge(layerWiredModules),
  Layer.provide(Layer.mergeAll(layerState, layerScript, MergeConfig.layer, ProjectionStore.layer)),
);
