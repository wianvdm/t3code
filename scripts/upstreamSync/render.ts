import * as Schema from "effect/Schema";

import { SeamState, SeamMechanism, SyncRates, GateHalt, SyncSignals } from "../seamRegistry.ts";
import { DryRunConflictEntry, parseUpstreamTagKind } from "./parsers.ts";
import { stopMark } from "./events.ts";

const SUMMARY_SECTION_PATH_LIMIT = 200;

export const DRY_RUN_REPORT_SCHEMA_VERSION = 4;

export const DryRunStatus = Schema.Literals([
  "already_integrated",
  "clean",
  "conflict",
  "merge_verification_failed",
  "error",
]);
export type DryRunStatus = typeof DryRunStatus.Type;

const NullableHex = Schema.NullOr(Schema.String);

const RegionImpact = {
  state: SeamState,
  conflict: Schema.Boolean,
  diff: Schema.NullOr(Schema.String),
};

// Which ++ features an upstream ref touches: per seam and sibling, the state of
// the anchored region and whether a merge conflicts on its path.
export const ImpactReport = Schema.Struct({
  upstreamRef: Schema.String,
  targetRef: Schema.String,
  features: Schema.Array(
    Schema.Struct({
      feature: Schema.String,
      title: Schema.String,
      issue: Schema.NullOr(Schema.Number),
      seams: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          path: Schema.String,
          mechanism: SeamMechanism,
          ...RegionImpact,
        }),
      ),
      siblings: Schema.Array(
        Schema.Struct({ upstream: Schema.String, plusplus: Schema.String, ...RegionImpact }),
      ),
    }),
  ),
  legacyTouched: Schema.Array(Schema.Struct({ path: Schema.String, conflict: Schema.Boolean })),
  unregisteredConflicts: Schema.Array(Schema.Struct({ path: Schema.String, hunks: Schema.Number })),
  unregisteredDeltas: Schema.Array(Schema.String),
});
export type ImpactReport = typeof ImpactReport.Type;

// What the merge resolver decided per upstream-touched path, and what it left to a person.
export const ResolverReport = Schema.Struct({
  paths: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      class: Schema.String,
      rule: Schema.String,
      flags: Schema.optionalKey(Schema.Array(Schema.Number)),
    }),
  ),
  stops: Schema.Array(
    Schema.Struct({
      stop: Schema.Number,
      path: Schema.optionalKey(Schema.String),
      paths: Schema.optionalKey(Schema.Array(Schema.String)),
      reason: Schema.String,
    }),
  ),
});
export type ResolverReport = typeof ResolverReport.Type;

// Versioned so the protected sync PR automation (#50) can consume it blindly.
export const DryRunReport = Schema.Struct({
  schemaVersion: Schema.Literal(DRY_RUN_REPORT_SCHEMA_VERSION),
  requestedTag: Schema.String,
  tag: NullableHex,
  baseSha: NullableHex,
  mergeBaseSha: NullableHex,
  upstreamSha: NullableHex,
  mergeCommit: NullableHex,
  tree: NullableHex,
  status: DryRunStatus,
  incomingPaths: Schema.Array(Schema.String),
  impact: Schema.NullOr(ImpactReport),
  conflicts: Schema.Array(DryRunConflictEntry),
  seamRefreshProblems: Schema.Array(Schema.String),
  windowsPackages: Schema.Array(Schema.String),
  // Optional so reports from before these fields existed still decode.
  legacyEntries: Schema.optionalKey(Schema.Struct({ before: Schema.Int, after: Schema.Int })),
  workflowGate: Schema.optionalKey(Schema.Array(Schema.String)),
  resolver: Schema.optionalKey(ResolverReport),
  rates: Schema.optionalKey(SyncRates),
  gateHalts: Schema.optionalKey(Schema.Array(GateHalt)),
  signals: Schema.optionalKey(SyncSignals),
});
export type DryRunReport = typeof DryRunReport.Type;

const DryRunReportJson = Schema.fromJsonString(DryRunReport);
export const decodeDryRunReport = Schema.decodeEffect(DryRunReportJson);
export const encodeDryRunReport = Schema.encodeEffect(DryRunReportJson);

export const summaryList = (lines: ReadonlyArray<string>): Array<string> =>
  lines.length <= SUMMARY_SECTION_PATH_LIMIT
    ? [...lines]
    : [
        ...lines.slice(0, SUMMARY_SECTION_PATH_LIMIT),
        `- …and ${lines.length - SUMMARY_SECTION_PATH_LIMIT} more (full list in the JSON report)`,
      ];

const ADAPT_PROMPT = "Adapt the ++ change, or drop it if upstream now does the same.";

// Table cells and fences carry upstream text, so neither may be broken out of.
const codeCell = (text: string): string => `\`${text.replace(/[`|\r\n]/g, " ")}\``;

function fenceFor(text: string): string {
  const longestRun = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  return "`".repeat(Math.max(3, longestRun + 1));
}

const stateCells = (entry: { state: SeamState; conflict: boolean }): string =>
  `${entry.state} | ${entry.conflict ? "conflict" : "-"}`;

function renderFeatureImpact(feature: ImpactReport["features"][number]): Array<string> {
  const issue = feature.issue === null ? "" : ` (#${feature.issue})`;
  const rows = [
    ...feature.seams.map(
      (seam) =>
        `| ${codeCell(seam.id)} | ${codeCell(seam.path)} | ${seam.mechanism} | ${stateCells(seam)} |`,
    ),
    ...feature.siblings.map(
      (sibling) =>
        `| sibling | ${codeCell(sibling.upstream)} | ${codeCell(sibling.plusplus)} | ${stateCells(sibling)} |`,
    ),
  ];
  const changed = [
    ...feature.seams.map((seam) => ({ label: seam.id, diff: seam.diff, state: seam.state })),
    ...feature.siblings.map((sibling) => ({
      label: `sibling ${sibling.upstream}`,
      diff: sibling.diff,
      state: sibling.state,
    })),
  ];
  const details = changed.flatMap(({ label, diff, state }) => {
    if (state !== "changed" || diff === null) return [];
    const fence = fenceFor(diff);
    return [
      "",
      `<details><summary>${label.replace(/[<>&]/g, " ")}: upstream changed this region</summary>`,
      "",
      ADAPT_PROMPT,
      "",
      `${fence}diff`,
      diff,
      fence,
      "",
      "</details>",
    ];
  });
  return [
    `### ${feature.feature}: ${feature.title}${issue}`,
    "",
    "| Seam | Path | Mechanism or ++ file | State | Conflict |",
    "| :-- | :-- | :-- | :-- | :-- |",
    ...rows,
    ...details,
  ];
}

export function renderImpactReport(report: ImpactReport): Array<string> {
  const list = (title: string, items: ReadonlyArray<string>): Array<string> => [
    "",
    `### ${title} (${items.length})`,
    "",
    ...(items.length === 0 ? ["(none)"] : summaryList(items)),
  ];
  return [
    "## ++ impact",
    "",
    `Registry ref \`${report.upstreamRef}\` against \`${report.targetRef}\`.`,
    ...report.features.flatMap((feature) => ["", ...renderFeatureImpact(feature)]),
    ...list(
      "Legacy files upstream touches",
      report.legacyTouched.map(
        (entry) => `- ${JSON.stringify(entry.path)}${entry.conflict ? " (conflict)" : ""}`,
      ),
    ),
    ...list(
      "Unregistered conflicts",
      report.unregisteredConflicts.map(
        (entry) => `- ${JSON.stringify(entry.path)} (${entry.hunks} hunks)`,
      ),
    ),
    ...list(
      "Unregistered fork deltas (should be none)",
      report.unregisteredDeltas.map((path) => `- ${JSON.stringify(path)}`),
    ),
  ];
}

const renderImpactSection = (impact: ImpactReport | null): Array<string> =>
  impact === null ? ["## ++ impact", "", "(not computed)"] : renderImpactReport(impact);

export const renderResolverSection = (report: DryRunReport): Array<string> => {
  const { resolver } = report;
  if (resolver === undefined) {
    return report.status === "error"
      ? ["", "## Merge resolver", "", "The merge resolver did not run (dry-run status: error)."]
      : [];
  }
  return [
    "",
    `## Merge resolver (${resolver.paths.length} paths, ${resolver.stops.length} stops)`,
    "",
    `### Stops (${resolver.stops.length})`,
    "",
    ...(resolver.stops.length === 0
      ? ["(none)"]
      : resolver.stops.map(
          (entry) =>
            `- ${stopMark(entry.stop)} ${codeCell(entry.path ?? entry.paths?.join(", ") ?? "(no path)")}: ${codeCell(entry.reason)}`,
        )),
  ];
};

export const renderResolverPathRules = (resolver: ResolverReport | undefined): Array<string> => {
  if (resolver === undefined) return [];
  return [
    "",
    "### Path rules",
    "",
    ...(resolver.paths.length === 0
      ? ["(none)"]
      : resolver.paths.map((entry) => `- ${codeCell(entry.path)}: ${codeCell(entry.rule)}`)),
  ];
};

export const renderSeamRefreshSection = (problems: ReadonlyArray<string>): Array<string> =>
  problems.length === 0
    ? []
    : [
        "",
        `## Seam registry refresh (${problems.length})`,
        "",
        "The registry cannot be refreshed against the merged tag; verify refuses until each is fixed.",
        "",
        ...summaryList(problems.map((problem) => `- ${codeCell(JSON.stringify(problem))}`)),
      ];

const renderWorkflowGateSection = (issues: ReadonlyArray<string>): Array<string> =>
  issues.length === 0
    ? []
    : [
        "",
        `## Workflow gate (${issues.length})`,
        "",
        "Upstream workflows that could run on the fork; prepare halts until each is listed in workflows.disabled or workflows.allowed.",
        "",
        ...summaryList(issues.map((issue) => `- ${codeCell(JSON.stringify(issue))}`)),
      ];

const RATES_LEGEND =
  "Rate per unit: conflicted or stopped upstream-touched files over upstream-touched files the fork also changed (registry files). Rate per upstream event: events with a conflict or stop over events; an event is one seam group (or a seam with no group) upstream touched, deduplicated by its set of paths, or one upstream commit touching no seam path, counted once. Rate per sync: 1 if the sync had any conflict or stop, else 0. A ++-owned file is a registry file or a sibling ++ file. An export-name signal compares upstream's new exports with the exports of files the fork added (absent at the registry's upstream ref). Signals are flags, never stops.";

const percentOf = (hit: number, total: number): string =>
  total === 0 ? "n/a" : `${Math.round((hit / total) * 100)}%`;

export const renderRates = (rates: SyncRates): Array<string> =>
  (
    [
      ["Rate per unit", rates.unit],
      ["Rate per upstream event", rates.event],
      ["Rate per sync", rates.sync],
    ] as const
  ).map(
    ([label, rate]) => `- ${label}: ${rate.hit}/${rate.total} (${percentOf(rate.hit, rate.total)})`,
  );

export const renderGateHaltsSection = (halts: ReadonlyArray<GateHalt>): Array<string> => [
  "",
  `## Gate halts in ++ files (${halts.length})`,
  "",
  ...(halts.length === 0
    ? ["(none)"]
    : summaryList(
        halts.map(
          (halt) => `- ${stopMark(halt.stop)} ${codeCell(halt.path)}: ${codeCell(halt.reason)}`,
        ),
      )),
];

export const renderSignalsSection = (signals: SyncSignals): Array<string> => [
  "",
  "## Signals",
  "",
  `Legend: ${RATES_LEGEND}`,
  "",
  `### Convergence (5) (${signals.convergence.length})`,
  "",
  ...(signals.convergence.length === 0
    ? ["(none)"]
    : summaryList(
        signals.convergence.map((signal) => {
          const where = [signal.feature, signal.path].filter((part) => part !== undefined);
          return `- ${signal.kind}${where.length === 0 ? "" : ` ${where.map(codeCell).join(" ")}`}: ${signal.detail.replace(/[\r\n]/g, " ")}`;
        }),
      )),
  "",
  `### Sibling drift (6) (${signals.drift.length})`,
  "",
  ...(signals.drift.length === 0
    ? ["(none)"]
    : summaryList(
        signals.drift.map(
          (entry) => `- ${codeCell(entry.upstream)} -> ${codeCell(entry.plusplus)}: ${entry.state}`,
        ),
      )),
];

export function renderDryRunSummary(report: DryRunReport, detail: string | null): string {
  const value = (label: string, text: string | null): string =>
    `- ${label}: ${text === null ? "(unresolved)" : `\`${text}\``}`;
  const lines: Array<string> = [
    "# Upstream sync dry run",
    "",
    `- Status: **${report.status}**`,
    `- Requested tag: ${JSON.stringify(report.requestedTag)}`,
    value("Resolved tag", report.tag),
    value("Fork base", report.baseSha),
    value("Merge base", report.mergeBaseSha),
    value("Upstream commit", report.upstreamSha),
    value("Dry-run merge commit", report.mergeCommit),
    value("Merged tree", report.tree),
    `- Incoming paths: ${report.incomingPaths.length}`,
    `- Windows packages: ${
      report.windowsPackages.length === 0
        ? "(none)"
        : report.windowsPackages.map((dir) => `\`${dir}\``).join(" ")
    }`,
  ];
  if (report.legacyEntries !== undefined) {
    const { before, after } = report.legacyEntries;
    const delta = after - before;
    const trend = delta === 0 ? "unchanged" : `${delta > 0 ? "+" : ""}${delta}`;
    lines.push(`- Legacy entries: ${before} -> ${after} (${trend})`);
  }
  if (report.rates !== undefined) lines.push(...renderRates(report.rates));
  if (detail !== null) {
    lines.push("", `> ${detail.split(/\r?\n/).join("\n> ")}`);
  }
  if (report.conflicts.length > 0) {
    lines.push("", `## Conflicts (${report.conflicts.length})`, "");
    lines.push(
      ...summaryList(
        report.conflicts.map(
          (conflict) => `- ${JSON.stringify(conflict.path)} (stages ${conflict.stages.join(", ")})`,
        ),
      ),
    );
  }
  lines.push(...renderResolverSection(report));
  if (report.gateHalts !== undefined) lines.push(...renderGateHaltsSection(report.gateHalts));
  if (report.signals !== undefined) lines.push(...renderSignalsSection(report.signals));
  lines.push("", ...renderImpactSection(report.impact));
  lines.push(
    ...renderSeamRefreshSection(report.seamRefreshProblems),
    ...renderWorkflowGateSection(report.workflowGate ?? []),
    "",
    "## Verification lanes",
    "",
    "Linux and Windows lane states are appended by the report job.",
  );
  if (
    report.status === "conflict" &&
    report.tag !== null &&
    parseUpstreamTagKind(report.tag) === "stable"
  ) {
    lines.push(
      "",
      "## Conflict recovery",
      "",
      "Resolve in the real sync flow:",
      "",
      "```sh",
      `node scripts/upstream-sync.ts prepare --tag ${report.tag}`,
      "```",
    );
  }
  lines.push(...renderResolverPathRules(report.resolver));
  return `${lines.join("\n")}\n`;
}
