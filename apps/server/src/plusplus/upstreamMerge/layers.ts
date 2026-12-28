import { MergeFailure } from "@t3tools/contracts/plusplus/upstreamMerge";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import type * as FileSystem from "effect/FileSystem";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";

import {
  isProcessAlive,
  ProjectService,
  ProjectionStore,
  type ProjectionStoreV2,
  ServerSettings,
} from "../facade.ts";
import type {
  GitManager,
  GitVcsDriver,
  ProcessRunner,
  PullRequestService,
  SourceControlProviderRegistry,
} from "../facade.server.ts";
import * as Ai from "./ai.ts";
import * as Checks from "./checks.ts";
import * as Cleanup from "./cleanup.ts";
import * as Decisions from "./decisions.ts";
import * as Facts from "./facts.ts";
import * as Folder from "./folder.ts";
import * as LegacyRuns from "./legacyRuns.ts";
import * as MergeConfig from "./mergeConfig.ts";
import type { RunStore, Script } from "./modules.ts";
import * as Process from "./process.ts";
import * as Release from "./release.ts";
import * as Rules from "./rules.ts";
import * as ScriptRunner from "./script.ts";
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
  | Process.ProcessRunner
  | GitVcsDriver.GitVcsDriver
  | GitManager.GitManager
  | PullRequestService.PullRequestService
  | SourceControlProviderRegistry.SourceControlProviderRegistry
  | ProjectService.ProjectService
  | ProjectionStoreV2
  | ServerSettings.ServerSettingsService
  | FileSystem.FileSystem
  | Path.Path;

const TASKKILL_LIMIT = "10 seconds";
const END_WAIT_LIMIT = "5 seconds";
const END_POLL_INTERVAL = "50 millis";

const signalKill = (pid: number) => {
  try {
    process.kill(pid, "SIGKILL");
    return true;
  } catch {
    return false;
  }
};

const waitUntilGone = (pid: number) =>
  Effect.sync(() => isProcessAlive(pid)).pipe(
    Effect.repeat({ schedule: Schedule.spaced(END_POLL_INTERVAL), while: (alive) => alive }),
    Effect.timeoutOption(END_WAIT_LIMIT),
    Effect.asVoid,
  );

/** @public */
export const layerChildProcesses = Layer.effect(
  Store.ChildProcesses,
  Effect.gen(function* () {
    const runner = yield* Process.ProcessRunner;
    const platform = yield* HostProcess.Platform;
    const environment = yield* HostProcess.Environment;
    const cwd = yield* HostProcess.WorkingDirectory;

    // A failure here shows as the process still being alive afterwards.
    const taskkill = (pid: number) =>
      runner
        .run<never, never>({
          command: windowsSystem32Path(environment, "taskkill.exe"),
          args: ["/PID", String(pid), "/T", "/F"],
          cwd,
          totalLimit: TASKKILL_LIMIT,
        })
        .pipe(Effect.ignore);

    // A recorded child leads its own group on POSIX.
    const killGroup = (pid: number) =>
      Effect.sync(() => {
        if (!signalKill(-pid)) signalKill(pid);
      });

    const end = Effect.fn("ChildProcesses.end")(function* (pid: number) {
      // Signals to pid 0 or 1 reach far more than one child.
      const isChildPid = pid > 1;
      if (isChildPid) {
        yield* platform === "win32" ? taskkill(pid) : killGroup(pid);
        yield* waitUntilGone(pid);
      }
      if (!isChildPid || isProcessAlive(pid)) {
        return yield* new MergeFailure({
          code: "operation_failed",
          message: `Could not end process ${pid}.`,
        });
      }
    });

    return Store.ChildProcesses.of({
      isAlive: Effect.fn("ChildProcesses.isAlive")(function* (pid) {
        return yield* Effect.sync(() => isProcessAlive(pid));
      }),
      processStartedAt: Process.processStartedAt,
      end,
    });
  }),
);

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
  Layer.provide(
    Layer.mergeAll(layerState, ScriptRunner.layer, MergeConfig.layer, ProjectionStore.layer),
  ),
  Layer.provide(Process.layer),
);
