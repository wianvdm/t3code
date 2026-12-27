import * as Layer from "effect/Layer";

import { ChecksModule, notBuilt } from "./modules.ts";

export const layer = Layer.succeed(ChecksModule, {
  install: notBuilt,
  run: notBuilt,
  saveFix: notBuilt,
  commit: notBuilt,
});
