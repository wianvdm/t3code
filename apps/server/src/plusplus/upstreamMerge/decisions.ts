import * as Layer from "effect/Layer";

import { DecisionsModule, notBuilt } from "./modules.ts";

export const layer = Layer.succeed(DecisionsModule, {
  content: notBuilt,
  decide: notBuilt,
  decideMany: notBuilt,
  lock: notBuilt,
  reopenForAi: notBuilt,
  reopenForUser: notBuilt,
  reapply: notBuilt,
  settleFromFolder: notBuilt,
});
