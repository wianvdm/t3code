import * as Layer from "effect/Layer";

import { ShipModule, notBuilt } from "./modules.ts";

export const layer = Layer.succeed(ShipModule, {
  push: notBuilt,
  openPullRequest: notBuilt,
  merge: notBuilt,
  refresh: notBuilt,
});
