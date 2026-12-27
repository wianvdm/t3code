import * as Layer from "effect/Layer";

import { RulesModule, notBuilt } from "./modules.ts";

export const layer = Layer.succeed(RulesModule, {
  run: notBuilt,
  rebuild: notBuilt,
});
