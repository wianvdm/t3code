import * as Layer from "effect/Layer";

import * as UpstreamMergeAccess from "./UpstreamMergeAccess.ts";
import { ProjectionStore } from "./facade.ts";
import { layerProjectService, SourceControlProviderRegistry } from "./facade.server.ts";
import * as ProjectInstructions from "./tokenEfficiency/ProjectInstructions.ts";
import * as TokenEfficiencySnapshotService from "./tokenEfficiency/TokenEfficiencySnapshotService.ts";
import * as UpstreamSyncService from "./upstreamSync/UpstreamSyncService.ts";

export const provideVcsPlusPlus = <E, R>(
  layerSourceControlProviderRegistry: Layer.Layer<
    SourceControlProviderRegistry.SourceControlProviderRegistry,
    E,
    R
  >,
) => {
  const layerPlusPlus = Layer.empty.pipe(
    Layer.provideMerge(
      UpstreamSyncService.layer.pipe(
        Layer.provide(ProjectionStore.layer),
        Layer.provide(layerProjectService),
      ),
    ),
    Layer.provideMerge(
      UpstreamMergeAccess.layer.pipe(Layer.provide(layerSourceControlProviderRegistry)),
    ),
    ProjectInstructions.provideResolver,
    Layer.provideMerge(TokenEfficiencySnapshotService.layerLive),
  );
  return Layer.provideMerge(layerPlusPlus);
};
