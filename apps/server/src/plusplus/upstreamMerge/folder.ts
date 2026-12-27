import * as Layer from "effect/Layer";

import { FolderModule, notBuilt } from "./modules.ts";

export const layer = Layer.succeed(FolderModule, {
  validate: notBuilt,
});
