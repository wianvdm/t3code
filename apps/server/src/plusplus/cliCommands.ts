import { importOldForkCommand, retryOldForkMergeCommand } from "../cli/importOldFork.ts";

export const plusPlusCommands = [importOldForkCommand, retryOldForkMergeCommand] as const;
