import * as Layer from "effect/Layer";

import { CleanupModule, notBuilt } from "./modules.ts";

export const layer = Layer.succeed(CleanupModule, {
  inspect: notBuilt,
  remove: notBuilt,
  clear: notBuilt,
  resumeDeletes: notBuilt,
});
