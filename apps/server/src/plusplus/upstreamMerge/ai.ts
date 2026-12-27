import * as Layer from "effect/Layer";

import { AiModule, notBuilt } from "./modules.ts";

export const layer = Layer.succeed(AiModule, {
  start: notBuilt,
  resume: notBuilt,
  answer: notBuilt,
  takeBack: notBuilt,
  stop: notBuilt,
  archive: notBuilt,
  watch: notBuilt,
  agent: { item: notBuilt, resolved: notBuilt, ask: notBuilt },
});
