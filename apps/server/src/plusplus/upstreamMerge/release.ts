import * as Layer from "effect/Layer";

import { ReleaseModule, notBuilt } from "./modules.ts";

export const layer = Layer.succeed(ReleaseModule, {
  check: notBuilt,
  setOffer: notBuilt,
  fixBlocker: notBuilt,
  cancelFix: notBuilt,
});
