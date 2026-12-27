import * as Layer from "effect/Layer";

import { FactsModule, notBuilt } from "./modules.ts";

export const layer = Layer.succeed(FactsModule, {
  read: notBuilt,
});
