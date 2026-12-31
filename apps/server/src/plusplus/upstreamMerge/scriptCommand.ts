import * as References from "effect/References";
import { Command } from "effect/cli";

import { upstreamSyncCommand } from "../../../../../scripts/upstreamSync/cli.ts";

const logToStderrCommand = upstreamSyncCommand.pipe(
  Command.provideSync(References.LogToStderr, true),
);

// Effect has no rename combinator, and a command made under a new name gets a new context key, so
// the subcommands would lose the shared flags. A renamed copy keeps the key; `unlisted` rebuilds it.
export const upstreamMergeScriptCommand = Command.unlisted(
  Object.assign({}, logToStderrCommand, { name: "upstream-merge-script" }),
);
