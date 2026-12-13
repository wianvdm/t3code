import type { UpstreamSyncStop } from "@t3tools/contracts/plusplus/upstreamSync";

type UpstreamSyncHandoffStop = UpstreamSyncStop & { readonly seamId?: string };

export interface UpstreamSyncHandoffInput {
  readonly tag: string;
  /** Absolute path of the sync worktree the agent works in. */
  readonly worktreePath: string;
  readonly stops: ReadonlyArray<UpstreamSyncHandoffStop>;
}

const GATE_STOP = 4;
const STOP_DETAILS: Readonly<Record<number, readonly [string, string]>> = {
  1: ["①", "anchor lost"],
  2: ["②", "genuine overlap"],
  3: ["③", "no ops to replay"],
  4: ["④", "gate failed"],
  5: ["⑤", "convergence"],
  6: ["⑥", "sibling drift"],
};

const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

const stopLabel = (stop: number): string => {
  const details = STOP_DETAILS[stop];
  if (details === undefined) return `stop ${stop}`;
  return `stop ${details[0]} (${stop}, ${details[1]})`;
};

const resolutionLine = (stop: UpstreamSyncHandoffStop) => {
  if (stop.stop === GATE_STOP) {
    return "  Resolve: fix the failing gate in code; edit plusplus/seams.json only when the stop's reason says to fix an anchor or register a fork delta.";
  }
  if (stop.seamId !== undefined) {
    return "  Resolve: adapt the seam's op to replay against the new upstream, or drop the seam if upstream now ships the behaviour; record either change in plusplus/seams.json.";
  }
  return undefined;
};

const stopLines = (worktreePath: string, stop: UpstreamSyncHandoffStop): ReadonlyArray<string> => {
  const resolution = resolutionLine(stop);
  const resolutionLines = resolution === undefined ? [] : [resolution];
  if (stop.path === undefined) {
    return [`- ${stopLabel(stop.stop)}: ${stop.reason}`, ...resolutionLines];
  }
  const seam = stop.seamId === undefined ? "" : ` (seam ${stop.seamId})`;
  return [
    `- ${stop.path}${seam}: ${stopLabel(stop.stop)}; ${stop.reason}`,
    `  Inspect: git -C ${shellQuote(worktreePath)} diff -- ${shellQuote(stop.path)}`,
    ...resolutionLines,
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
    ...input.stops
      .filter((stop) => stop.action?.kind !== "user")
      .flatMap((stop) => stopLines(input.worktreePath, stop)),
    "",
    "Rules:",
    "- Work only in the worktree above.",
    "- Resolve only the paths listed.",
    "- Record seam changes in plusplus/seams.json.",
    `- When done, ask the app to re-run, or run \`node scripts/upstream-sync.ts --tag ${input.tag} resolve\` then \`node scripts/upstream-sync.ts --tag ${input.tag} verify\`.`,
    "- Never run finish, push, tag or open a PR.",
    "- Report how you resolved each path.",
  ].join("\n");
