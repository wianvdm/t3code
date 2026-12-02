import type { UpstreamSyncStop } from "@t3tools/contracts/plusplus/upstreamSync";

export interface UpstreamSyncHandoffInput {
  readonly tag: string;
  /** Absolute path of the sync worktree the agent works in. */
  readonly worktreePath: string;
  readonly stops: ReadonlyArray<UpstreamSyncStop>;
}

const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

const stopLines = (worktreePath: string, stop: UpstreamSyncStop): ReadonlyArray<string> => {
  if (stop.path === undefined) return [`- Stop ${stop.stop}: ${stop.reason}`];
  return [
    `- ${stop.path} (stop ${stop.stop}: ${stop.reason})`,
    `  Inspect: git -C ${shellQuote(worktreePath)} diff -- ${shellQuote(stop.path)}`,
  ];
};

/** Names where to look and what to leave alone; the diffs themselves stay in the worktree. */
export const buildUpstreamSyncHandoffPrompt = (input: UpstreamSyncHandoffInput): string =>
  [
    `Resolve the stops of the upstream sync for ${input.tag}.`,
    "",
    `Worktree: ${input.worktreePath}`,
    "",
    "Stops:",
    ...input.stops.flatMap((stop) => stopLines(input.worktreePath, stop)),
    "",
    "Rules:",
    "- Work only in the worktree above.",
    "- Resolve only the paths listed.",
    "- Record seam changes in plusplus/seams.json.",
    `- When done, ask the app to re-run, or run \`node scripts/upstream-sync.ts --tag ${input.tag} verify\`.`,
    "- Never run finish, push, tag or open a PR.",
    "- Report how you resolved each path.",
  ].join("\n");
