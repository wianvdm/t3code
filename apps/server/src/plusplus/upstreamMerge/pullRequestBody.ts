import type { Item, ItemKind, MergeCommit, Run } from "@t3tools/contracts/plusplus/upstreamMerge";

// GitHub refuses a body over 65,536 characters.
const MAX_BODY_CHARACTERS = 60_000;
const MAX_GITHUB_CHARACTERS = 65_536;
const RECORD_START = "<!-- t3code:upstream-merge-record:start -->";
const RECORD_END = "<!-- t3code:upstream-merge-record:end -->";
const FORGE_CHECK_ID = "workflow-forge";

const KIND_LABELS: Readonly<Record<ItemKind, string>> = {
  "both-changed": "Both sides changed",
  "needs-place": "Your change needs a new place",
  "upstream-deleted": "Upstream deleted this file",
  "fork-test": "Your own test edit",
  generated: "Generated file",
};

const SKIPPED_HEADING = "## Skipped upstream changes";
const NOTHING_SKIPPED = "No upstream change was skipped.";

const longestBackticks = (text: string) =>
  Math.max(0, ...Array.from(text.matchAll(/`+/g), ([run]) => run.length));

// Names come from the repository. In a code span GitHub makes no mention, link, tag or closing
// keyword of them, and without line breaks none can end the list item that holds it.
const code = (text: string) => {
  const line = text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ") || " ";
  const fence = "`".repeat(longestBackticks(line) + 1);
  const padded = /^`|`$|^ .* $/.test(line) ? ` ${line} ` : line;
  return `${fence}${padded}${fence}`;
};

const row = (cells: ReadonlyArray<string | number>) => `| ${cells.join(" | ")} |`;

const countsOf = (label: string, items: ReadonlyArray<Item>) => {
  const decidedBy = (by: "you" | "ai" | "rule") =>
    items.filter((item) => item.decision?.by === by).length;
  const you = decidedBy("you");
  const ai = decidedBy("ai");
  return row([label, you, ai, you + ai, decidedBy("rule")]);
};

const countsTable = (items: ReadonlyArray<Item>) =>
  [
    "## Who decided",
    "",
    row(["Kind", "You", "AI", "Total", "By rule (not in the total)"]),
    row(["---", "---:", "---:", "---:", "---:"]),
    ...Object.entries(KIND_LABELS).map(([kind, label]) =>
      countsOf(
        label,
        items.filter((item) => item.kind === kind),
      ),
    ),
    countsOf("Total", items),
  ].join("\n");

const skippedRows = (items: ReadonlyArray<Item>) =>
  items.flatMap(({ path, decision }) => {
    if (decision?.skipped === undefined) return [];
    const { whole, labels } = decision.skipped;
    const what = whole ? "whole file" : labels.map(code).join(", ");
    const mark = decision.by === "ai" ? " (AI)" : "";
    return [`- ${code(path)}: ${what}${mark}`];
  });

const leftOut = (count: number) =>
  count === 1 ? "1 more row is left out." : `${count} more rows are left out.`;

const fittingRows = (rows: ReadonlyArray<string>, room: number) => {
  let used = 0;
  const end = rows.findIndex((each) => (used += each.length + 1) > room);
  return end === -1 ? rows : rows.slice(0, end);
};

const skippedSection = (rows: ReadonlyArray<string>, room: number) => {
  if (rows.length === 0) return `${SKIPPED_HEADING}\n\n${NOTHING_SKIPPED}`;
  const whole = [SKIPPED_HEADING, "", ...rows].join("\n");
  if (whole.length <= room) return whole;
  const frame = [SKIPPED_HEADING, "", "", leftOut(rows.length)].join("\n");
  const kept = fittingRows(rows, room - frame.length);
  return [SKIPPED_HEADING, "", ...kept, "", leftOut(rows.length - kept.length)].join("\n");
};

const commitSection = ({ sha, parents: [base, release] }: MergeCommit) =>
  [
    "## Merge commit",
    "",
    `- Commit: ${code(sha)}`,
    `- First parent (base): ${code(base)}`,
    `- Second parent (release): ${code(release)}`,
  ].join("\n");

const commandsSection = (run: Run) => {
  const findings = run.checks.results
    .filter((check) => check.id === FORGE_CHECK_ID)
    .flatMap((check) => check.findings)
    .filter((finding) => finding.userOnly === true && (finding.commands?.length ?? 0) > 0);
  if (findings.length === 0) return [];
  const commands = [...new Set(findings.flatMap((finding) => finding.commands ?? []))].join("\n");
  const fence = "`".repeat(Math.max(3, longestBackticks(commands) + 1));
  const section = [
    "## Run right after the first push",
    "",
    ...findings.map((finding) => `- ${code(finding.message)}`),
    "",
    `${fence}sh`,
    commands,
    fence,
  ].join("\n");
  return [section];
};

export const pullRequestTitle = (run: Run) => `chore(sync): merge upstream ${run.tag}`;

export const pullRequestBody = (run: Run & { readonly commit: MergeCommit }) => {
  const before = [
    `Merges upstream release ${code(run.tag)} as one merge commit, so git records the whole release as merged and does not offer a skipped change again.`,
    countsTable(run.items),
  ];
  const after = [commitSection(run.commit), ...commandsSection(run)];
  const compose = (skipped: string) =>
    [RECORD_START, ...before, skipped, ...after, RECORD_END].join("\n\n");
  const room = MAX_BODY_CHARACTERS - compose("").length;
  return compose(skippedSection(skippedRows(run.items), room));
};

/** The body with a new merge record and all other text kept, or null when that is not safe. */
export const replaceMergeRecord = (body: string, run: Run & { readonly commit: MergeCommit }) => {
  // Whole lines only: a path in the record can hold a marker's text.
  const lines = body.split("\n");
  const linesOf = (marker: string) =>
    lines.flatMap((line, index) => (line.trimEnd() === marker ? [index] : []));
  const [start, secondStart] = linesOf(RECORD_START);
  const [end, secondEnd] = linesOf(RECORD_END);
  if (start === undefined || end === undefined || start > end) return null;
  if (secondStart !== undefined || secondEnd !== undefined) return null;
  const next = [...lines.slice(0, start), pullRequestBody(run), ...lines.slice(end + 1)].join("\n");
  return next.length > MAX_GITHUB_CHARACTERS ? null : next;
};
