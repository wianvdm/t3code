import * as Layer from "effect/Layer";

import { ProjectionStore } from "../facade.ts";
import * as UpstreamMergeService from "./UpstreamMergeService.ts";

export const layer = UpstreamMergeService.layer.pipe(Layer.provide(ProjectionStore.layer));
