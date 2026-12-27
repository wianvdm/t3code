import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { ProjectionStoreV2, ServerConfig } from "../facade.ts";
import { GitManager, GitVcsDriver, ProcessRunner, PullRequestService } from "../facade.server.ts";
import { UpstreamMergeAccess } from "../UpstreamMergeAccess.ts";

export class UpstreamMergeService extends Context.Service<
  UpstreamMergeService,
  { readonly runsDirectory: string }
>()("t3/plusplus/upstreamMerge/UpstreamMergeService") {}

// The orchestration runtime is built on top of this service, so requiring a thread service here is a
// cycle. Handlers that need both take the thread services from their own context.
const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  yield* FileSystem.FileSystem;
  yield* UpstreamMergeAccess;
  yield* ProcessRunner.ProcessRunner;
  yield* GitVcsDriver.GitVcsDriver;
  yield* GitManager.GitManager;
  yield* PullRequestService.PullRequestService;
  yield* ProjectionStoreV2;

  return UpstreamMergeService.of({
    runsDirectory: path.join(config.stateDir, "plusplus", "upstream-merge", "runs"),
  });
});

export const layer = Layer.effect(UpstreamMergeService, make);
