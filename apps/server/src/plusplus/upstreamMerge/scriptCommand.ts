import * as References from "effect/References";
import { Command } from "effect/cli";

import { upstreamSyncCommand } from "../../../../../scripts/upstreamSync/cli.ts";

export const upstreamMergeScriptCommand = upstreamSyncCommand.pipe(
  Command.provideSync(References.LogToStderr, true),
  Command.withAlias("upstream-merge-script"),
  Command.unlisted,
);
