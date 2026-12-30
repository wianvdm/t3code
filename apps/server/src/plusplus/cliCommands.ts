import type { importOldForkCommand, retryOldForkMergeCommand } from "../cli/importOldFork.ts";
import type { deleteSetAsideFolderCommand } from "./upstreamMerge/folderDelete.ts";
import type { upstreamMergeScriptCommand } from "./upstreamMerge/scriptCommand.ts";

export type PlusPlusSubcommand =
  | typeof importOldForkCommand
  | typeof retryOldForkMergeCommand
  | typeof deleteSetAsideFolderCommand
  | typeof upstreamMergeScriptCommand;

// Mirrors binCli.ts's LazySubcommandDescriptor, optional keys included: TypeScript only narrows an
// entry out of the stub branch when it is a strict subtype of that descriptor.
interface PlusPlusSubcommandEntry {
  readonly name: string;
  readonly description?: string;
  readonly shortDescription?: string;
  readonly unlisted?: boolean;
  readonly load: () => Promise<PlusPlusSubcommand>;
}

// Keep this module free of runtime imports: binCli.ts imports it for every command, and the
// persistence stack behind importOldFork.ts must load only when one of these commands runs.
export const plusPlusSubcommandEntries: ReadonlyArray<PlusPlusSubcommandEntry> = [
  {
    name: "import-old-fork",
    description:
      "Import an old fork's statev2.sqlite as this installation's history. Existing databases are never overwritten, and running turns are not resumed.",
    load: () => import("../cli/importOldFork.ts").then((m) => m.importOldForkCommand),
  },
  {
    name: "retry-old-fork-merge",
    description:
      "Retry the one-time old fork merge for this installation's home. Re-runs merge steps that can safely be repeated; live servers are refused and running turns are never resumed or deleted.",
    load: () => import("../cli/importOldFork.ts").then((m) => m.retryOldForkMergeCommand),
  },
  {
    name: "upstream-merge-script",
    description: "Synchronize an upstream release into the fork in explicit phases.",
    unlisted: true,
    load: () =>
      import("./upstreamMerge/scriptCommand.ts").then((m) => m.upstreamMergeScriptCommand),
  },
  {
    name: "__delete-set-aside-merge-folder",
    unlisted: true,
    load: () =>
      import("./upstreamMerge/folderDelete.ts").then((m) => m.deleteSetAsideFolderCommand),
  },
];
