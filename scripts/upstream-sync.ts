#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  UpstreamSyncAction,
  UpstreamSyncEvent,
  UpstreamSyncStop,
} from "@t3tools/contracts/plusplus/upstreamSync";

import { decide, readWorkspace } from "../.github/scripts/ci-changes.cjs";
import {
  identityAllowedPaths,
  renderIdentityHits,
  scanTrackedSource,
  unallowedIdentityHits,
} from "./identityScan.ts";
import {
  SEAM_REGISTRY_PATH,
  SYNC_HISTORY_PATH,
  SYNC_STATS_PATH,
  GateHalt,
  SeamMechanism,
  SeamState,
  SyncRates,
  SyncSignals,
  collectStreamAsString,
  compareText,
  fingerprintOf,
  keyPathSegments,
  locateRegion,
  normalizeRegion,
  parseSeamRegistry,
  parseSyncHistory,
  parseSyncStats,
  readFileAt,
  refreshRegistry,
  serializeRegistry,
  serializeSyncHistory,
  serializeSyncStats,
  upsertSyncEntry,
  upsertSyncStatsEntry,
  type RegionLookup,
  type RegistryWorkflows,
  type Seam,
  type SeamAnchor,
  type SeamRegistry,
  type SyncHistory,
  type SyncHistoryEntry,
  type SyncStatsEntry,
} from "./seamRegistry.ts";
import projectionTables from "../plusplus/projection-tables.json" with { type: "json" };
import { replayIdentity } from "./seamReplay.ts";
import {
  haltOrReadyEvent,
  lockfileScopeBreaches,
  lockfileStops,
  mergeStops,
  pathEvents,
  resolveUpstreamPaths,
  rewriteImporterSpecifiers,
  syncStartedEvent,
  type PathDecision,
  type PathFacts,
  type ResolverStop,
} from "./upstreamResolver.ts";

export const EXPECTED_REMOTES = {
  origin: "WianVDM/t3code",
} as const;
// Tags are read by URL: no `upstream` remote, no git config write.
export const UPSTREAM_URL = "https://github.com/pingdotgg/t3code.git";

const TAG_REF_PREFIX = "refs/tags/";
// Namespaced so a same-named fork tag is never clobbered by the upstream release.
const UPSTREAM_RELEASE_REF_PREFIX = "refs/upstream-sync/";
const UPSTREAM_TAG_PATTERN = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const NIGHTLY_TAG_PATTERN =
  /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-nightly\.((?:19|20)\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\.(0|[1-9]\d*)$/;
const FORK_SEQUENCE_PATTERN = /^(0|[1-9]\d*)$/;
const DEFAULT_BASE_REF = "origin/main";
const MONTH_LENGTHS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;
// Only the schedule may ask for it; a dispatched tag must stay strict.
const LATEST_TAG_KEYWORD = "latest";
const FULL_OBJECT_SHA_PATTERN = /^[0-9a-f]{40}$/;
const SUMMARY_SECTION_PATH_LIMIT = 200;
const CONFLICT_MARKER_PATTERN = /^(?:<{7,}|={7,}|>{7,}|\|{7,})(?:[\t ].*)?$/;
const VERIFIED_MERGE_RECORD_NAME = "upstream-sync.verified.json";

// Finish re-checks this record and commits only the parents and tree verify approved.
export const VerifiedMergeRecord = Schema.Struct({
  head: Schema.String,
  mergeHead: Schema.String,
  tree: Schema.String,
});
export type VerifiedMergeRecord = typeof VerifiedMergeRecord.Type;

const VerifiedMergeRecordJson = Schema.fromJsonString(VerifiedMergeRecord);
const encodeVerifiedMergeRecord = Schema.encodeEffect(VerifiedMergeRecordJson);
const decodeVerifiedMergeRecord = Schema.decodeEffect(VerifiedMergeRecordJson);

export const DRY_RUN_REPORT_SCHEMA_VERSION = 4;

export const DryRunStatus = Schema.Literals([
  "already_integrated",
  "clean",
  "conflict",
  "merge_verification_failed",
  "error",
]);
export type DryRunStatus = typeof DryRunStatus.Type;

export const DryRunConflictEntry = Schema.Struct({
  path: Schema.String,
  stages: Schema.Array(Schema.Number),
});
export type DryRunConflictEntry = typeof DryRunConflictEntry.Type;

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
const encodeDryRunReport = Schema.encodeEffect(DryRunReportJson);

// The effect diagnostics forbid JSON.stringify inside Effect generators, so
// every stringification goes through these pure helpers.
const jsonText = (value: unknown): string => JSON.stringify(value);
const prettyJsonText = (value: unknown): string => JSON.stringify(value, null, 2);

// Key order never decides equality between a decoded artifact and a recomputation.
const canonicalJson = (value: unknown): string =>
  JSON.stringify(value, (_key, child: unknown) =>
    child !== null && typeof child === "object" && !Array.isArray(child)
      ? Object.fromEntries(Object.entries(child).sort(([a], [b]) => compareText(a, b)))
      : child,
  );

export class UpstreamSyncError extends Schema.TaggedError<UpstreamSyncError>()(
  "UpstreamSyncError",
  {
    message: Schema.String,
    stops: Schema.optionalKey(Schema.Array(UpstreamSyncStop)),
    // A gate's event carries these in place of the message's truncated first line.
    detail: Schema.optionalKey(Schema.String),
    action: Schema.optionalKey(UpstreamSyncAction),
  },
) {}

// A stop only the user can clear, whose steps are in the stop's own text.
const USER_ACTION_WITHOUT_COMMANDS: UpstreamSyncAction = { kind: "user", commands: [] };

const SHELL_SAFE_WORD = /^[\w./:@%+=,-]+$/;

const shellQuote = (word: string): string =>
  SHELL_SAFE_WORD.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;

export class GitCommandError extends Schema.TaggedError<GitCommandError>()("GitCommandError", {
  args: Schema.Array(Schema.String),
  exitCode: Schema.Number,
  stdout: Schema.String,
  stderr: Schema.String,
}) {
  override get message(): string {
    const details = [this.stderr.trim(), this.stdout.trim()]
      .filter((output) => output.length > 0)
      .join("\n");
    return `git ${this.args.join(" ")} exited with code ${this.exitCode}.${details ? `\n${details}` : ""}`;
  }
}

export interface UpstreamSyncOptions {
  readonly tag: string;
  readonly cwd: string;
  // `jsonl` prints one UpstreamSyncEvent per line on stdout and nothing else there.
  readonly events?: "jsonl" | undefined;
}

export function parseUpstreamTag(tag: string): string | undefined {
  return UPSTREAM_TAG_PATTERN.test(tag) ? tag.slice(1) : undefined;
}

export type UpstreamTagKind = "stable" | "nightly";

// Nightly tags are valid for disposable dry runs; maintainer phases stay stable-only.
export function parseUpstreamTagKind(tag: string): UpstreamTagKind | undefined {
  if (UPSTREAM_TAG_PATTERN.test(tag)) return "stable";
  const match = NIGHTLY_TAG_PATTERN.exec(tag);
  if (match === null) return undefined;
  const year = Number(match[4]);
  const month = Number(match[5]);
  const day = Number(match[6]);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = month === 2 && leapYear ? 29 : MONTH_LENGTHS[month - 1]!;
  return day <= daysInMonth ? "nightly" : undefined;
}

export function parseGitHubRepository(remote: string): string | undefined {
  const match =
    /^(?:(?:https?|git):\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/]+)\/([^/]+?)\/?$/i.exec(
      remote.trim(),
    );
  const owner = match?.[1];
  const repository = match?.[2]?.replace(/\.git$/i, "");
  if (
    !owner ||
    !repository ||
    !/^[A-Za-z0-9-]+$/.test(owner) ||
    !/^[A-Za-z0-9_.-]+$/.test(repository)
  ) {
    return undefined;
  }
  return `${owner}/${repository}`.toLowerCase();
}

export function parseNullSeparated(output: string): string[] {
  return output.split("\0").filter((value) => value.length > 0);
}

export function parseLines(output: string): string[] {
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function parseLsRemoteTags(output: string): string[] {
  return parseLines(output).flatMap((line) => {
    const fields = line.split(/\s+/);
    const ref = fields.length === 2 ? fields[1] : undefined;
    if (!ref?.startsWith(TAG_REF_PREFIX) || ref.endsWith("^{}")) return [];
    return [ref.slice(TAG_REF_PREFIX.length)];
  });
}

export function nextForkTag(tag: string, tags: Iterable<string>): string {
  if (parseUpstreamTag(tag) === undefined) {
    throw new Error(`Invalid upstream tag "${tag}". Expected vX.Y.Z.`);
  }

  const prefix = `${tag}-fork.`;
  let highest = 0n;
  for (const candidate of tags) {
    if (!candidate.startsWith(prefix)) continue;
    const sequence = candidate.slice(prefix.length);
    if (!FORK_SEQUENCE_PATTERN.test(sequence)) continue;
    const value = BigInt(sequence);
    if (value > highest) highest = value;
  }
  return `${prefix}${highest + 1n}`;
}

export function findConflictMarkers(text: string): string[] {
  return text.split(/\r?\n/).filter((line) => CONFLICT_MARKER_PATTERN.test(line));
}

// One entry per diff section, so a path git quoted (path undefined) never shares an entry with another file.
export const addedConflictMarkerFiles = (patch: string) => {
  const sections: Array<{ path: string | undefined; markers: Array<string> }> = [];
  let section: (typeof sections)[number] | undefined;
  let inFileHeader = false;
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("diff ")) {
      section = { path: undefined, markers: [] };
      sections.push(section);
      inFileHeader = true;
      continue;
    }
    if (inFileHeader && line.startsWith("+++ ")) {
      const header = line.slice(4);
      if (section !== undefined)
        section.path = header.startsWith("b/") ? header.slice(2) : undefined;
      inFileHeader = false;
      continue;
    }
    if (line.startsWith("@@")) inFileHeader = false;
    if (!line.startsWith("+") || line.startsWith("+++")) continue;
    const markers = findConflictMarkers(line.slice(1));
    if (markers.length === 0) continue;
    if (section === undefined) {
      section = { path: undefined, markers: [] };
      sections.push(section);
    }
    section.markers.push(...markers);
  }
  return sections.filter((entry) => entry.markers.length > 0);
};

// Same shapes as CONFLICT_MARKER_PATTERN, in git's order.
const MARKER_SEQUENCE = [/^<{7,}(?:[\t ]|$)/, /^={7,}(?:[\t ]|$)/, /^>{7,}(?:[\t ]|$)/] as const;

const hasFullMarkerSet = (markers: ReadonlyArray<string>) => {
  let next = 0;
  for (const marker of markers) {
    if (MARKER_SEQUENCE[next]!.test(marker)) next += 1;
    if (next === MARKER_SEQUENCE.length) return true;
  }
  return false;
};

// A full ordered marker set halts whichever parent supplied it. Any other marker line is
// ordinary text (a license rule line) unless it is new against the merge head as well.
// A path git quoted cannot be matched across diffs, so its markers always halt.
export const haltingConflictMarkerFiles = (headPatch: string, mergeHeadPatch: string) => {
  const againstMergeHead = new Map<string, Set<string>>();
  for (const { path, markers } of addedConflictMarkerFiles(mergeHeadPatch)) {
    if (path === undefined) continue;
    againstMergeHead.set(path, new Set([...(againstMergeHead.get(path) ?? []), ...markers]));
  }
  return addedConflictMarkerFiles(headPatch).flatMap(({ path, markers }) => {
    if (path === undefined || hasFullMarkerSet(markers)) return [{ path, markers }];
    const known = againstMergeHead.get(path);
    const halting = markers.filter((marker) => known?.has(marker) === true);
    return halting.length > 0 ? [{ path, markers: halting }] : [];
  });
};

export function findAddedConflictMarkers(patch: string): string[] {
  return addedConflictMarkerFiles(patch).flatMap((file) => file.markers);
}

const compareVersionParts = (a: ReadonlyArray<bigint>, b: ReadonlyArray<bigint>): number => {
  for (let index = 0; index < 3; index++) {
    if (a[index] !== b[index]) return a[index]! < b[index]! ? -1 : 1;
  }
  return 0;
};

// Greatest strict stable tag; prereleases, fork tags, and malformed names never win.
export function selectLatestUpstreamTag(tags: Iterable<string>): string | undefined {
  let best: string | undefined;
  let bestParts: ReadonlyArray<bigint> | undefined;
  for (const candidate of tags) {
    const version = parseUpstreamTag(candidate);
    if (version === undefined) continue;
    const parts = version.split(".").map((part) => BigInt(part));
    if (bestParts !== undefined && compareVersionParts(parts, bestParts) <= 0) continue;
    best = candidate;
    bestParts = parts;
  }
  return best;
}

// `git ls-files -u -s -z` entries look like `<mode> <sha> <stage>\t<path>\0`.
export function parseConflictStages(
  paths: ReadonlyArray<string>,
  lsFilesUnmergedOutput: string,
): Array<DryRunConflictEntry> {
  const stagesByPath = new Map<string, Array<number>>();
  for (const entry of lsFilesUnmergedOutput.split("\0")) {
    if (entry.length === 0) continue;
    const tabIndex = entry.indexOf("\t");
    if (tabIndex < 0) continue;
    const stage = Number(entry.slice(0, tabIndex).split(/\s+/)[2]);
    if (!Number.isInteger(stage)) continue;
    const entryPath = entry.slice(tabIndex + 1);
    const stages = stagesByPath.get(entryPath) ?? [];
    stages.push(stage);
    stagesByPath.set(entryPath, stages);
  }
  return paths.map((path) => ({
    path,
    stages: [...(stagesByPath.get(path) ?? [])].sort((a, b) => a - b),
  }));
}

const summaryList = (lines: ReadonlyArray<string>): Array<string> =>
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

const renderResolverSection = (report: DryRunReport): Array<string> => {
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

const renderResolverPathRules = (resolver: ResolverReport | undefined): Array<string> => {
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

const renderSeamRefreshSection = (problems: ReadonlyArray<string>): Array<string> =>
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

const renderRates = (rates: SyncRates): Array<string> =>
  (
    [
      ["Rate per unit", rates.unit],
      ["Rate per upstream event", rates.event],
      ["Rate per sync", rates.sync],
    ] as const
  ).map(
    ([label, rate]) => `- ${label}: ${rate.hit}/${rate.total} (${percentOf(rate.hit, rate.total)})`,
  );

const renderGateHaltsSection = (halts: ReadonlyArray<GateHalt>): Array<string> => [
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

const renderSignalsSection = (signals: SyncSignals): Array<string> => [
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

export type DryRunLaneState = "passed" | "verification_failed" | "error" | "skipped";
export type DryRunOverallOutcome =
  | "passed"
  | "already_integrated"
  | "conflict"
  | "merge_verification_failed"
  | "verification_failed"
  | "error";

export interface LaneOutcomeInput {
  readonly result: string;
  readonly verification: string | null;
}

export interface DryRunOutcomeInput {
  readonly mergeStatus: string | null;
  readonly mergeResult: string;
  readonly reportPresent: boolean;
  readonly linux: LaneOutcomeInput;
  readonly windows: LaneOutcomeInput;
}

export interface DryRunOutcome {
  readonly outcome: DryRunOverallOutcome;
  readonly success: boolean;
  readonly problems: ReadonlyArray<string>;
  readonly lanes: { readonly linux: DryRunLaneState; readonly windows: DryRunLaneState };
}

// Fail-closed reporting policy: missing outputs, missing diagnostics,
// cancellation, lanes in the wrong state, and surprises are infrastructure
// errors, and an infrastructure error outranks a verification failure.
export function resolveDryRunOutcome(input: DryRunOutcomeInput): DryRunOutcome {
  const problems: Array<string> = [];
  const laneState = (lane: string, { result, verification }: LaneOutcomeInput): DryRunLaneState => {
    switch (result) {
      case "success":
        // A lane's verify step is continue-on-error, so a failing check still
        // concludes the job as success; its verification_result tells the truth.
        if (verification === "passed" || verification === "verification_failed") {
          return verification;
        }
        problems.push(
          `${lane}: succeeded without a usable verification_result (${JSON.stringify(verification)})`,
        );
        return "error";
      case "failure":
        if (verification === "verification_failed" || verification === "error") {
          return verification;
        }
        problems.push(
          `${lane}: failed without a usable verification_result (${JSON.stringify(verification)})`,
        );
        return "error";
      case "skipped":
        return "skipped";
      case "cancelled":
        problems.push(`${lane}: cancelled`);
        return "error";
      default:
        problems.push(`${lane}: unexpected job result ${JSON.stringify(result)}`);
        return "error";
    }
  };
  const lanes = {
    linux: laneState("linux", input.linux),
    windows: laneState("windows", input.windows),
  };

  const decideOutcome = (): DryRunOverallOutcome => {
    if (input.mergeResult === "cancelled") {
      problems.push("the merge job was cancelled");
      return "error";
    }
    if (input.mergeResult === "") {
      problems.push("the merge job reported no result");
      return "error";
    }
    const status = input.mergeStatus;
    if (status === null || status === "") {
      problems.push("the merge job produced no status output");
      return "error";
    }
    if (!input.reportPresent) {
      problems.push("the diagnostics report artifact is missing");
      return "error";
    }
    const requireSkippedLanes = (because: string) => {
      for (const [lane, entry] of [
        ["linux", input.linux],
        ["windows", input.windows],
      ] as const) {
        if (entry.result !== "skipped") {
          problems.push(`${lane} verification ran despite ${because}`);
        }
      }
    };
    switch (status) {
      case "already_integrated": {
        requireSkippedLanes("an already integrated tag");
        return "already_integrated";
      }
      case "conflict":
      case "merge_verification_failed": {
        if (input.mergeResult !== "success") {
          problems.push(
            `the merge job result is ${JSON.stringify(input.mergeResult)} despite ${JSON.stringify(
              status,
            )}`,
          );
        }
        requireSkippedLanes(status === "conflict" ? "a conflict" : "a failed merge verification");
        return status;
      }
      case "error": {
        requireSkippedLanes("an infrastructure error");
        return "error";
      }
      case "clean": {
        if (input.mergeResult !== "success") {
          problems.push(
            `the merge job result is ${JSON.stringify(input.mergeResult)} despite a clean merge`,
          );
        }
        for (const [lane, state] of [
          ["linux", lanes.linux],
          ["windows", lanes.windows],
        ] as const) {
          if (state === "skipped") {
            problems.push(`${lane} verification skipped despite a clean merge`);
          }
        }
        if (lanes.linux === "error" || lanes.windows === "error") return "error";
        if (lanes.linux === "verification_failed" || lanes.windows === "verification_failed") {
          return "verification_failed";
        }
        return "passed";
      }
      default:
        problems.push(`unexpected merge status ${JSON.stringify(status)}`);
        return "error";
    }
  };

  const outcome = decideOutcome();
  return {
    outcome: problems.length > 0 ? "error" : outcome,
    success: problems.length === 0 && outcome !== "error",
    problems,
    lanes,
  };
}

export function renderDryRunOutcomeSummary(
  input: DryRunOutcomeInput,
  outcome: DryRunOutcome,
): string {
  const lane = (label: string, entry: LaneOutcomeInput, state: DryRunLaneState): string =>
    `- ${label}: ${state} (job result ${JSON.stringify(entry.result)}, verification ${JSON.stringify(
      entry.verification,
    )})`;
  const lines = [
    "## Final lane states",
    "",
    `- Merge: status ${JSON.stringify(input.mergeStatus)}, job result ${JSON.stringify(
      input.mergeResult,
    )}, diagnostics report ${input.reportPresent ? "present" : "missing"}`,
    lane("Linux verification", input.linux, outcome.lanes.linux),
    lane("Windows verification", input.windows, outcome.lanes.windows),
    `- Overall outcome: **${outcome.outcome}**`,
  ];
  if (outcome.problems.length > 0) {
    lines.push("", "Problems:", "");
    for (const problem of outcome.problems) lines.push(`- ${problem}`);
  }
  return `${lines.join("\n")}\n`;
}

const indentLines = (lines: ReadonlyArray<string>): string =>
  lines.map((line) => `  ${line}`).join("\n");

const upstreamReleaseRef = (tag: string): string => `${UPSTREAM_RELEASE_REF_PREFIX}${tag}`;

const runProcess = Effect.fn("upstream-sync.runProcess")(function* (
  cwd: string,
  invocation: { readonly command: string; readonly args: ReadonlyArray<string> },
) {
  const { args } = invocation;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const command = ChildProcess.make(invocation.command, args, {
    cwd,
    stdin: "ignore",
    env: { GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
    extendEnv: true,
  });
  const child = yield* spawner.spawn(command).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamSyncError({
          message: `Failed to start ${invocation.command} ${args.join(" ")}: ${String(cause)}`,
        }),
    ),
  );
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      collectStreamAsString(child.stdout),
      collectStreamAsString(child.stderr),
      child.exitCode.pipe(Effect.map(Number)),
    ],
    { concurrency: "unbounded" },
  ).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamSyncError({
          message: `Failed while reading ${invocation.command} ${args.join(" ")}: ${String(cause)}`,
        }),
    ),
  );
  return { stdout, stderr, exitCode };
}, Effect.scoped);

const runGit = (cwd: string, args: ReadonlyArray<string>) =>
  runProcess(cwd, { command: "git", args });

const git = Effect.fn("upstream-sync.git")(function* (cwd: string, args: ReadonlyArray<string>) {
  const result = yield* runGit(cwd, args);
  if (result.exitCode !== 0) {
    return yield* new GitCommandError({ args: [...args], ...result });
  }
  return result.stdout;
});

const resolveRecordPath = Effect.fn("upstream-sync.resolveRecordPath")(function* (cwd: string) {
  const path = yield* Path.Path;
  const gitDir = (yield* git(cwd, ["rev-parse", "--absolute-git-dir"])).trim();
  return path.join(gitDir, VERIFIED_MERGE_RECORD_NAME);
});

const clearVerifiedMergeRecord = Effect.fn("upstream-sync.clearVerifiedMergeRecord")(function* (
  cwd: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const recordPath = yield* resolveRecordPath(cwd);
  yield* fs.remove(recordPath, { force: true }).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamSyncError({
          message: `Failed to clear the verified merge record at ${recordPath}: ${cause.message}`,
        }),
    ),
  );
});

const writeVerifiedMergeRecord = Effect.fn("upstream-sync.writeVerifiedMergeRecord")(function* (
  cwd: string,
  record: VerifiedMergeRecord,
) {
  const fs = yield* FileSystem.FileSystem;
  const recordPath = yield* resolveRecordPath(cwd);
  const text = yield* encodeVerifiedMergeRecord(record).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamSyncError({
          message: `Failed to encode the verified merge record: ${cause.message}`,
        }),
    ),
  );
  yield* fs.writeFileString(recordPath, `${text}\n`).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamSyncError({
          message: `Failed to write the verified merge record at ${recordPath}: ${cause.message}`,
        }),
    ),
  );
});

const readVerifiedMergeRecord = Effect.fn("upstream-sync.readVerifiedMergeRecord")(function* (
  cwd: string,
  tag: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const recordPath = yield* resolveRecordPath(cwd);
  const rerunHint = `Run verify --tag ${tag} again before finish.`;
  const text = yield* fs.readFileString(recordPath).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamSyncError({
          message:
            cause.reason._tag === "NotFound"
              ? `No verified merge record was found at ${recordPath}. ${rerunHint}`
              : `Failed to read the verified merge record at ${recordPath}: ${cause.message}`,
        }),
    ),
  );
  return yield* decodeVerifiedMergeRecord(text).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamSyncError({
          message: `The verified merge record at ${recordPath} is invalid: ${cause.message}. ${rerunHint}`,
        }),
    ),
  );
});

const requireExpectedRemotes = Effect.fn("upstream-sync.requireExpectedRemotes")(function* (
  cwd: string,
) {
  const url = (yield* git(cwd, ["remote", "get-url", "origin"])).trim();
  if (parseGitHubRepository(url) !== EXPECTED_REMOTES.origin.toLowerCase()) {
    return yield* new UpstreamSyncError({
      message: `Wrong origin remote "${url}". Expected ${EXPECTED_REMOTES.origin}.`,
    });
  }
});

const resolveContext = Effect.fn("upstream-sync.resolveContext")(function* (
  options: UpstreamSyncOptions,
) {
  if (parseUpstreamTag(options.tag) === undefined) {
    return yield* new UpstreamSyncError({
      message: `Invalid upstream tag "${options.tag}". Expected vX.Y.Z (for example, v1.2.3).`,
    });
  }

  const path = yield* Path.Path;
  const cwd = path.resolve(options.cwd);
  yield* requireExpectedRemotes(cwd);
  return { cwd, tag: options.tag };
});

const requireNoLeftoverPaths = Effect.fn("upstream-sync.requireNoLeftoverPaths")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
  options: { readonly message: string; readonly instruction: string },
) {
  const paths = parseNullSeparated(yield* git(cwd, args));
  if (paths.length > 0) {
    const message = `${options.message}:\n${indentLines(paths)}`;
    return yield* new UpstreamSyncError({
      message,
      detail: message,
      stops: paths.map((path) => ({
        stop: GATE_FAILED_STOP,
        path,
        reason: `${options.instruction}, then Re-run: ${path}`,
      })),
    });
  }
});

const requirePendingMerge = Effect.fn("upstream-sync.requirePendingMerge")(function* (
  cwd: string,
  tag: string,
) {
  // MERGE_HEAD can hold several entries (octopus merge) and rev-parse does not surface extras
  // reliably, so read the file directly.
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const noPendingMerge = new UpstreamSyncError({
    message: `No pending merge was found. Run prepare --tag ${tag} before verify or finish.`,
  });
  const gitPathResult = yield* runGit(cwd, ["rev-parse", "--git-path", "MERGE_HEAD"]);
  if (gitPathResult.exitCode !== 0) {
    return yield* noPendingMerge;
  }
  const mergeHeadPathRaw = gitPathResult.stdout.trim();
  const mergeHeadPath = path.isAbsolute(mergeHeadPathRaw)
    ? mergeHeadPathRaw
    : path.resolve(cwd, mergeHeadPathRaw);
  const mergeHeadText = yield* fs.readFileString(mergeHeadPath).pipe(
    Effect.mapError((cause) =>
      cause.reason._tag === "NotFound"
        ? noPendingMerge
        : new UpstreamSyncError({
            message: `Failed to read MERGE_HEAD at ${mergeHeadPath}: ${cause.message}`,
          }),
    ),
  );

  const mergeHeadEntries = parseLines(mergeHeadText);
  const tagHead = (yield* git(cwd, [
    "rev-parse",
    "--verify",
    `${upstreamReleaseRef(tag)}^{commit}`,
  ])).trim();
  if (mergeHeadEntries.length !== 1 || mergeHeadEntries[0] !== tagHead) {
    return yield* new UpstreamSyncError({
      message: `MERGE_HEAD (${mergeHeadEntries.join(", ")}) must contain exactly ${tag} (${tagHead}) and no other entries.`,
    });
  }
  return tagHead;
});

const verifyMergeState = Effect.fn("upstream-sync.verifyMergeState")(function* (
  cwd: string,
  tag: string,
) {
  const mergeHead = yield* requirePendingMerge(cwd, tag);

  yield* requireNoLeftoverPaths(cwd, ["diff", "--name-only", "--diff-filter=U", "-z", "--"], {
    message: "Unmerged paths remain. Resolve and stage them before continuing",
    instruction: "Resolve and stage this path",
  });

  const seamProblems = yield* stageSeamRefresh(cwd, tag, mergeHead);

  yield* requireNoLeftoverPaths(cwd, ["diff", "--name-only", "-z", "--"], {
    message:
      "Tracked working-tree changes are not staged for the merge. Stage or revert these paths so the commit matches the verified tree",
    instruction: "Stage or revert this path",
  });

  yield* requireNoLeftoverPaths(cwd, ["ls-files", "--others", "--exclude-standard", "-z", "--"], {
    message:
      "Untracked files would not be part of the merge commit. Remove, stage, or ignore these paths so the working tree matches the verified tree",
    instruction: "Remove, stage, or ignore this path",
  });

  for (const target of [
    { label: "staged merge", diffArgs: ["--cached"] },
    { label: "working tree", diffArgs: [] },
  ] as const) {
    const diffAgainst = (parent: string) =>
      git(cwd, [
        "-c",
        "core.quotePath=false",
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        "--unified=0",
        ...target.diffArgs,
        parent,
        "--",
      ]);
    const patch = yield* diffAgainst("HEAD");
    const mergeHeadPatch = yield* diffAgainst(mergeHead);
    const markerFiles = haltingConflictMarkerFiles(patch, mergeHeadPatch).map(
      ({ path, markers }) => ({
        path,
        detail: `${path === undefined ? "" : `${path}: `}${markers.join("; ")}`,
      }),
    );
    if (markerFiles.length > 0) {
      const message = `Conflict markers remain in the ${target.label}. Remove them and stage the fixes:\n${indentLines(markerFiles.map((file) => file.detail))}`;
      return yield* new UpstreamSyncError({
        message,
        detail: message,
        stops: markerFiles.map(({ path, detail }) => ({
          stop: GATE_FAILED_STOP,
          ...(path === undefined ? {} : { path }),
          reason: `Remove the conflict markers and stage the fix, then Re-run: ${detail}`,
        })),
      });
    }

    // Against the upstream side, so upstream's own vendored whitespace doesn't block every sync.
    const diffCheckArgs = ["diff", "--no-color", "--check", ...target.diffArgs, mergeHead, "--"];
    const diffCheck = yield* runGit(cwd, diffCheckArgs);
    if (diffCheck.exitCode !== 0) {
      const output = [diffCheck.stdout, diffCheck.stderr]
        .filter((text) => text.length > 0)
        .join("\n");
      const problems = parseLines(output).flatMap((detail) => {
        const match = /^(.*?):(\d+): .+$/.exec(detail);
        return match === null ? [] : [{ path: match[1]!, detail }];
      });
      if (problems.length === 0) {
        return yield* new GitCommandError({ args: diffCheckArgs, ...diffCheck });
      }
      const message = `Whitespace errors remain in the ${target.label}. Fix them and stage the fixes:\n${indentLines(problems.map((problem) => problem.detail))}`;
      return yield* new UpstreamSyncError({
        message,
        detail: message,
        stops: problems.map(({ path, detail }) => ({
          stop: GATE_FAILED_STOP,
          path,
          reason: `Fix the whitespace error and stage the fix, then Re-run: ${detail}`,
        })),
      });
    }
  }

  const head = (yield* git(cwd, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  const tree = (yield* git(cwd, ["write-tree"])).trim();
  return { head, mergeHead, tree, seamProblems };
});

export const seamProblemPath = (problem: string): string | undefined => {
  for (const prefix of ["unregistered fork delta: ", "registry entry without a fork delta: "]) {
    if (problem.startsWith(prefix)) return problem.slice(prefix.length);
  }
  const sibling =
    /^sibling (.*?): (?:file is absent at the upstream ref|stored fingerprint \S+ is stale)$/.exec(
      problem,
    );
  if (sibling !== null) return sibling[1];
  return /^[^ ]+ \((.*?)\)(?: \{|:)/.exec(problem)?.[1];
};

const requireSeamRefresh = Effect.fn("upstream-sync.requireSeamRefresh")(function* (
  tag: string,
  seamProblems: ReadonlyArray<string>,
) {
  if (seamProblems.length === 0) return;
  const message = `The seam registry cannot be refreshed for ${tag}. Fix each anchor, or register each fork delta, then run verify again:\n${indentLines(seamProblems)}`;
  return yield* new UpstreamSyncError({
    message,
    detail: message,
    stops: seamProblems.map((problem) => {
      const path = seamProblemPath(problem);
      return {
        stop: GATE_FAILED_STOP,
        ...(path === undefined ? {} : { path }),
        reason: `Fix the anchor, or register the fork delta in ${SEAM_REGISTRY_PATH}; stage the edit, then Re-run: ${problem}`,
      };
    }),
  });
});

const WORKFLOWS_DIRECTORY = ".github/workflows";
const WORKFLOW_FILE_PATTERN = /\.ya?ml$/;
const RISKY_WORKFLOW_TRIGGERS = ["pull_request_target", "workflow_run"] as const;
const LOCAL_WORKFLOW_USE_PATTERN = /uses:\s*["']?\.\/\.github\/workflows\/([^"'\s@#]+)/g;
const NO_REGISTRY_WORKFLOWS: RegistryWorkflows = { disabled: [], allowed: [] };

export interface WorkflowGateIssue {
  // The workflow to disable or list to clear the issue.
  readonly file: string;
  readonly reason: string;
}

export interface WorkflowGateInput {
  // Workflow file name to text, at the registry's upstreamRef and at the new tag.
  readonly before: ReadonlyMap<string, string>;
  readonly after: ReadonlyMap<string, string>;
  readonly workflows: RegistryWorkflows;
}

// Matches before any `#`, so a commented-out trigger does not count.
const riskyTriggersOf = (text: string): Array<string> =>
  RISKY_WORKFLOW_TRIGGERS.filter((trigger) =>
    new RegExp(`^[^#\\n]*\\b${trigger}\\b`, "m").test(text),
  );

const localWorkflowUsesOf = (text: string): Set<string> =>
  new Set([...text.matchAll(LOCAL_WORKFLOW_USE_PATTERN)].map((match) => match[1]!));

// Halts whichever list the file is on: an allowed workflow runs with the fork's
// secrets, so only moving it to workflows.disabled clears a gained trigger.
function gainedTriggerIssue(
  file: string,
  text: string,
  previous: string | undefined,
): WorkflowGateIssue | undefined {
  const previousTriggers = new Set(previous === undefined ? [] : riskyTriggersOf(previous));
  const gained = riskyTriggersOf(text).filter((trigger) => !previousTriggers.has(trigger));
  if (gained.length === 0) return undefined;
  return {
    file,
    reason: `${file} gained the ${gained.join(", ")} trigger; only moving it to workflows.disabled clears this`,
  };
}

// A called workflow runs even when it is disabled, so only an allowed callee clears.
function newCallIssues(
  file: string,
  text: string,
  previous: string | undefined,
  allowed: ReadonlySet<string>,
): Array<WorkflowGateIssue> {
  const previousCalls = previous === undefined ? new Set<string>() : localWorkflowUsesOf(previous);
  return [...localWorkflowUsesOf(text)]
    .filter((callee) => !previousCalls.has(callee) && !allowed.has(callee))
    .map((callee) => ({
      file,
      reason: `${file} newly calls ${callee}, which is not in workflows.allowed`,
    }));
}

export function findWorkflowGateIssues(input: WorkflowGateInput): Array<WorkflowGateIssue> {
  const disabled = new Set(input.workflows.disabled);
  const allowed = new Set(input.workflows.allowed);
  const issues: Array<WorkflowGateIssue> = [];
  for (const [file, text] of [...input.after].sort(([a], [b]) => compareText(a, b))) {
    if (disabled.has(file)) continue;
    const previous = input.before.get(file);
    if (previous === undefined && !allowed.has(file)) {
      issues.push({ file, reason: `new workflow ${file}` });
    }
    const gained = gainedTriggerIssue(file, text, previous);
    if (gained !== undefined) issues.push(gained);
    issues.push(...newCallIssues(file, text, previous, allowed));
  }
  return issues;
}

export function renderWorkflowGateHalt(tag: string, issues: ReadonlyArray<WorkflowGateIssue>) {
  const files = [...new Set(issues.map((issue) => issue.file))];
  return [
    `Workflow gate (halt ④): upstream workflows in ${tag} could run on the fork.`,
    ...issues.map((issue) => `  - ${issue.reason}`),
    `Clear each in ${SEAM_REGISTRY_PATH} on this branch: add the file to workflows.allowed (never enough for a gained trigger), or to workflows.disabled and disable it on GitHub (for a file GitHub has not seen yet, right after the first push). Then run verify --tag ${tag}. Disable commands:`,
    ...files.map((file) => `  gh workflow disable ${file} -R ${EXPECTED_REMOTES.origin}`),
  ].join("\n");
}

const readWorkflowsAt = Effect.fn("upstream-sync.readWorkflowsAt")(function* (
  cwd: string,
  ref: string,
) {
  const paths = parseNullSeparated(
    yield* git(cwd, ["ls-tree", "-z", "--name-only", ref, "--", `${WORKFLOWS_DIRECTORY}/`]),
  );
  const workflows = new Map<string, string>();
  for (const path of paths.filter((candidate) => WORKFLOW_FILE_PATTERN.test(candidate))) {
    const file = path.slice(WORKFLOWS_DIRECTORY.length + 1);
    workflows.set(file, yield* git(cwd, ["show", `${ref}:${path}`]));
  }
  return workflows;
});

const workflowGateIssues = Effect.fn("upstream-sync.workflowGateIssues")(function* (
  cwd: string,
  range: { readonly upstreamRef: string; readonly targetRef: string },
  workflows: RegistryWorkflows | undefined,
) {
  return findWorkflowGateIssues({
    before: yield* readWorkflowsAt(cwd, range.upstreamRef),
    after: yield* readWorkflowsAt(cwd, range.targetRef),
    workflows: workflows ?? NO_REGISTRY_WORKFLOWS,
  });
});

const requireWorkflowGate = Effect.fn("upstream-sync.requireWorkflowGate")(function* (
  tag: string,
  issues: ReadonlyArray<WorkflowGateIssue>,
) {
  if (issues.length === 0) return;
  const message = renderWorkflowGateHalt(tag, issues);
  return yield* new UpstreamSyncError({
    message,
    detail: message,
    action: USER_ACTION_WITHOUT_COMMANDS,
  });
});

const requireIdentityGate = Effect.fn("upstream-sync.requireIdentityGate")(function* (input: {
  readonly cwd: string;
  readonly tag: string;
  readonly stagedTree: string;
  readonly registry: SeamRegistry;
}) {
  const { cwd, tag, stagedTree, registry } = input;
  const hits = unallowedIdentityHits(
    yield* scanTrackedSource(cwd, stagedTree).pipe(
      Effect.mapError((message) => new UpstreamSyncError({ message })),
    ),
    identityAllowedPaths(registry),
  );
  if (hits.length === 0) return;
  return yield* new UpstreamSyncError({
    message: [
      `Identity gate (halt ④): the merge of ${tag} points the fork at upstream.`,
      indentLines(renderIdentityHits(hits).split("\n")),
      `Clear each on this branch: replace the upstream reference with the fork's, or list the path in identityAllowList in ${SEAM_REGISTRY_PATH} (a file with an override seam is already allowed). Then run verify --tag ${tag}.`,
    ].join("\n"),
  });
});

const PROJECTION_MIGRATIONS_DIRECTORY = "apps/server/src/persistence/Migrations";
const PROJECTION_TABLE_SET_PATH = "plusplus/projection-tables.json";
const EXPECTED_PROJECTION_TABLES = [...projectionTables.deleted, ...projectionTables.kept];
const CREATE_PROJECTION_TABLE_PATTERN =
  /\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(orchestration_v2_projection_[a-z0-9_]+|orchestration_v2_turn_item_positions)\b/gi;

function compareProjectionTableSet(migrationSources: ReadonlyArray<string>) {
  const upstreamTables = new Set<string>();
  for (const source of migrationSources) {
    for (const match of source.matchAll(CREATE_PROJECTION_TABLE_PATTERN)) {
      if (match[1] !== undefined) upstreamTables.add(match[1]);
    }
  }

  const expectedTables = new Set<string>(EXPECTED_PROJECTION_TABLES);
  const sortedTables = Array.from(upstreamTables).sort();
  return {
    added: sortedTables.filter((table) => !expectedTables.has(table)),
    removed: EXPECTED_PROJECTION_TABLES.filter((table) => !upstreamTables.has(table)),
    fingerprint: fingerprintOf(sortedTables.join("\n")),
  };
}

export const requireProjectionTableSet = Effect.fn("upstream-sync.requireProjectionTableSet")(
  function* (input: { readonly cwd: string; readonly tag: string }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.join(input.cwd, PROJECTION_MIGRATIONS_DIRECTORY);
    const hasMigrations = yield* fs.exists(directory).pipe(Effect.mapError(asSyncError));
    if (!hasMigrations) return;
    const entries = yield* fs
      .readDirectory(directory, { recursive: true })
      .pipe(Effect.mapError(asSyncError));
    const migrationPaths = entries
      .filter((entry) => entry.endsWith(".ts") && !entry.endsWith(".test.ts"))
      .map((entry) => path.join(directory, entry));
    const sources = yield* Effect.forEach(migrationPaths, (migrationPath) =>
      fs.readFileString(migrationPath).pipe(Effect.mapError(asSyncError)),
    );
    const difference = compareProjectionTableSet(sources);
    if (difference.added.length === 0 && difference.removed.length === 0) return;

    const added = difference.added.join(", ") || "none";
    const removed = difference.removed.join(", ") || "none";
    const reason = `added: ${added}; removed: ${removed}; fingerprint: ${difference.fingerprint}`;
    return yield* new UpstreamSyncError({
      message: [
        `Projection table-set gate (halt ④): the merge of ${input.tag} changes upstream projection tables (${difference.fingerprint}).`,
        `Added upstream tables: ${added}`,
        `Removed upstream tables: ${removed}`,
        `Adapt ${PROJECTION_TABLE_SET_PATH}, including rebuild deletes and deliberately kept tables, then run verify --tag ${input.tag}.`,
      ].join("\n"),
      stops: [{ stop: GATE_FAILED_STOP, path: PROJECTION_TABLE_SET_PATH, reason }],
    });
  },
);

const I18N_OVERLAY_SCRIPT = "scripts/plusplus-i18n.ts";

export const requireI18nOverlay = Effect.fn("upstream-sync.requireI18nOverlay")(function* (
  cwd: string,
  tag: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hasOverlayScript = yield* fs
    .exists(path.join(cwd, I18N_OVERLAY_SCRIPT))
    .pipe(Effect.orElseSucceed(() => false));
  if (!hasOverlayScript) return;
  const result = yield* runProcess(cwd, {
    command: process.execPath,
    args: [I18N_OVERLAY_SCRIPT, "check"],
  });
  if (result.exitCode === 0) return;
  return yield* new UpstreamSyncError({
    message: [
      `i18n overlay gate (halt ④): the merge of ${tag} leaves the ++ i18n overlay out of step with the source.`,
      indentLines((result.stderr || result.stdout).trim().split("\n")),
      `Run \`vp run i18n:plusplus:generate\`, translate new overlay keys in every locale, then run verify --tag ${tag}.`,
    ].join("\n"),
  });
});

const FORGE_WORKFLOW_STATES_JQ = '.workflows[] | "\\(.path)\\t\\(.state)"';
const ACTIVE_WORKFLOW_STATE = "active";

const GH_AUTH_COMMANDS = ["gh auth login", "gh auth status"];

const forgeReadError = (cwd: string, detail: string) => {
  const message = `Workflow gate (halt ④): cannot read workflow state for ${EXPECTED_REMOTES.origin} from GitHub, so no disabled workflow can be proven off. Authenticate gh (gh auth login, or set GH_TOKEN) and run verify again.\n${detail}`;
  return new UpstreamSyncError({
    message,
    detail: message,
    action: { kind: "user", commands: GH_AUTH_COMMANDS, cwd },
  });
};

// The forge read is an external input: any failure halts, it never passes.
const readForgeWorkflowStates = Effect.fn("upstream-sync.readForgeWorkflowStates")(function* (
  cwd: string,
) {
  const args = [
    "api",
    "--paginate",
    `repos/${EXPECTED_REMOTES.origin}/actions/workflows`,
    "--jq",
    FORGE_WORKFLOW_STATES_JQ,
  ];
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner
    .spawn(ChildProcess.make("gh", args, { cwd, stdin: "ignore", extendEnv: true }))
    .pipe(Effect.mapError((cause) => forgeReadError(cwd, `Failed to start gh: ${String(cause)}`)));
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      collectStreamAsString(child.stdout),
      collectStreamAsString(child.stderr),
      child.exitCode.pipe(Effect.map(Number)),
    ],
    { concurrency: "unbounded" },
  ).pipe(
    Effect.mapError((cause) => forgeReadError(cwd, `Failed while reading gh: ${String(cause)}`)),
  );
  if (exitCode !== 0) {
    return yield* forgeReadError(cwd, `gh api exited with code ${exitCode}: ${stderr.trim()}`);
  }
  return new Map(
    parseLines(stdout).map((line) => {
      const [path = "", state = ""] = line.split("\t");
      return [path, state] as const;
    }),
  );
}, Effect.scoped);

export function findActiveDisabledWorkflows(
  states: ReadonlyMap<string, string>,
  disabled: ReadonlyArray<string>,
): Array<string> {
  return disabled.filter(
    (file) => states.get(`${WORKFLOWS_DIRECTORY}/${file}`) === ACTIVE_WORKFLOW_STATE,
  );
}

// GitHub lists a workflow only once a pushed ref carries it, so a new upstream file
// cannot be disabled before the sync branch is pushed.
export function findUnknownDisabledWorkflows(
  states: ReadonlyMap<string, string>,
  disabled: ReadonlyArray<string>,
): Array<string> {
  return disabled.filter((file) => !states.has(`${WORKFLOWS_DIRECTORY}/${file}`));
}

const disableCommandsOf = (files: ReadonlyArray<string>): Array<string> =>
  files.map((file) => `gh workflow disable ${shellQuote(file)} -R ${EXPECTED_REMOTES.origin}`);

const disableCommands = (files: ReadonlyArray<string>): string =>
  indentLines(disableCommandsOf(files));

export const requireForgeWorkflowsDisabled = Effect.fn(
  "upstream-sync.requireForgeWorkflowsDisabled",
)(function* (
  cwd: string,
  workflows: RegistryWorkflows,
  options: { readonly events?: "jsonl" | undefined },
) {
  const states = yield* readForgeWorkflowStates(cwd);
  const active = findActiveDisabledWorkflows(states, workflows.disabled);
  if (active.length > 0) {
    const message = `Workflow gate (halt ④): workflows listed in workflows.disabled are active on ${EXPECTED_REMOTES.origin}. Disable them, then run verify again:\n${disableCommands(active)}`;
    return yield* new UpstreamSyncError({
      message,
      detail: message,
      action: { kind: "user", commands: disableCommandsOf(active), cwd },
    });
  }
  const unknown = findUnknownDisabledWorkflows(states, workflows.disabled);
  if (unknown.length === 0) return;
  const note = `Workflow gate: GitHub does not list these workflows.disabled entries yet, so they are not proven off. Disable each right after the first push of this branch:\n${disableCommands(unknown)}`;
  // jsonl stdout carries events only, so the note goes to stderr instead of being dropped.
  yield* options.events === "jsonl" ? Console.error(note) : Console.log(note);
});

// Merge resolver integration: classify every upstream-touched path, apply its class's rule to the
// pending merge and record what is left to a person. The rules live in upstreamResolver.ts.

const DEFAULT_RENAME_SIMILARITY = 50;
const PATH_CHUNK_SIZE = 100;
const SHORT_REASON_LIMIT = 300;
const RESOLVER_RECORD_NAME = "upstream-sync.resolver.json";
const INDEX_ABSENT = "absent";
const INDEX_UNMERGED = "unmerged";
const BINARY_BLOB_MARKER = "\0binary:";
const NEWLINE_BYTE = 0x0a;
const UNREGISTERED_FORK_DELTA_STOP = 3 as const;
const GATE_FAILED_STOP = 4;
const STOP_MARKS = ["①", "②", "③", "④"] as const;
const STRAY_CONFLICT_REASON = "git left a conflict the resolver has no rule for";
const EDITED_UNSTAGED_REASON =
  "edited in the working tree but not staged; stage it, then run resolve";
const HAND_STAGED_RULE = "kept: staged by hand after a stop";

const encodeSyncEvent = Schema.encodeEffect(Schema.fromJsonString(UpstreamSyncEvent));

const shortReason = (text: string): string =>
  text.replace(/\s+/g, " ").trim().slice(0, SHORT_REASON_LIMIT);

const stopMark = (stop: number): string => STOP_MARKS[stop - 1] ?? String(stop);

const renderStops = (stops: ReadonlyArray<UpstreamSyncStop>): string =>
  stops
    .map(
      (entry) =>
        `  ${stopMark(entry.stop)} ${entry.path ?? entry.paths?.join(", ") ?? "(no path)"}: ${entry.reason}`,
    )
    .join("\n");

// Events carry paths and short reasons, never file contents.
function boundedEvent(event: UpstreamSyncEvent): UpstreamSyncEvent {
  if (event._tag === "seamOutcome" && event.reason !== undefined) {
    return { ...event, reason: shortReason(event.reason) };
  }
  if (event._tag === "syncHalted") {
    return {
      ...event,
      stops: event.stops.map((entry) => ({ ...entry, reason: shortReason(entry.reason) })),
    };
  }
  return event;
}

function humanLines(event: UpstreamSyncEvent): Array<string> {
  switch (event._tag) {
    case "syncStarted":
      return [
        `Resolving ${event.pathCount} paths upstream touched between ${event.upstreamRef} and ${event.tag}.`,
      ];
    case "pathResolved":
      return event.flags === undefined
        ? []
        : [`  flag ${event.flags.join(", ")} on ${event.path}: ${event.rule}`];
    case "seamOutcome":
      return event.outcome === "applied"
        ? []
        : [`  seam ${event.seamId} ${event.outcome} in ${event.path}: ${event.reason ?? ""}`];
    case "gateResult":
      return [
        `Gate ${event.gate}: ${event.status}${event.detail === undefined ? "" : ` (${event.detail})`}`,
      ];
    case "syncHalted":
      return [`Stops (${event.stops.length}):`, renderStops(event.stops)];
    case "syncReady":
      return ["Every upstream-touched path is resolved."];
    case "syncAlreadyIntegrated":
      return [`${event.tag} is already integrated into ${event.baseRef}; no merge is needed.`];
    default:
      return [];
  }
}

// In jsonl mode stdout carries only events; human text goes through `say` and stays silent there.
const say = (options: { readonly events?: "jsonl" | undefined }, text: string) =>
  options.events === "jsonl" ? Effect.void : Console.log(text);

const emitEvent = Effect.fn("upstream-sync.emitEvent")(function* (
  options: { readonly events?: "jsonl" | undefined },
  event: UpstreamSyncEvent,
) {
  if (options.events !== "jsonl") {
    for (const line of humanLines(event)) yield* Console.log(line);
    return;
  }
  const line = yield* encodeSyncEvent(event).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamSyncError({ message: `Failed to encode a sync event: ${String(cause)}` }),
    ),
  );
  yield* Console.log(line);
});

const emitEvents = Effect.fn("upstream-sync.emitEvents")(function* (
  options: { readonly events?: "jsonl" | undefined },
  events: ReadonlyArray<UpstreamSyncEvent>,
) {
  for (const event of events.map(boundedEvent)) yield* emitEvent(options, event);
});

// Runs a gate, emitting its result whether it passes or halts.
const runGate = <
  A,
  E extends {
    readonly message: string;
    readonly detail?: string;
    readonly action?: UpstreamSyncAction;
  },
  R,
>(
  options: { readonly events?: "jsonl" | undefined },
  gate: string,
  check: Effect.Effect<A, E, R>,
) =>
  check.pipe(
    Effect.tap(() => emitEvents(options, [{ _tag: "gateResult", gate, status: "passed" }])),
    Effect.tapError((error) =>
      emitEvents(options, [
        {
          _tag: "gateResult",
          gate,
          status: "failed",
          detail: error.detail ?? shortReason(error.message.split("\n")[0] ?? ""),
          ...(error.action === undefined ? {} : { action: error.action }),
        },
      ]),
    ),
  );

const collectBytes = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(
    Stream.runFold(
      () => [] as Array<Uint8Array>,
      (chunks, chunk) => {
        chunks.push(chunk);
        return chunks;
      },
    ),
    Effect.map((chunks) => Buffer.concat(chunks)),
  );

// Binary-safe git read with stdin; `git` decodes stdout as text, which loses blob bytes.
const gitBytes = Effect.fn("upstream-sync.gitBytes")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
  input: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner
    .spawn(
      ChildProcess.make("git", args, {
        cwd,
        stdin: Stream.make(new TextEncoder().encode(input)),
        env: { GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
        extendEnv: true,
      }),
    )
    .pipe(
      Effect.mapError(
        (cause) =>
          new UpstreamSyncError({
            message: `Failed to start git ${args.join(" ")}: ${String(cause)}`,
          }),
      ),
    );
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      collectBytes(child.stdout),
      collectStreamAsString(child.stderr),
      child.exitCode.pipe(Effect.map(Number)),
    ],
    { concurrency: "unbounded" },
  ).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamSyncError({
          message: `Failed while reading git ${args.join(" ")}: ${String(cause)}`,
        }),
    ),
  );
  if (exitCode !== 0) {
    return yield* new GitCommandError({ args: [...args], exitCode, stdout: "", stderr });
  }
  return stdout;
}, Effect.scoped);

function chunked<Item>(items: ReadonlyArray<Item>): Array<Array<Item>> {
  const chunks: Array<Array<Item>> = [];
  for (let start = 0; start < items.length; start += PATH_CHUNK_SIZE) {
    chunks.push(items.slice(start, start + PATH_CHUNK_SIZE));
  }
  return chunks;
}

// Chunked so a release with hundreds of paths stays under the Windows command line limit.
const gitPaths = Effect.fn("upstream-sync.gitPaths")(function* (
  cwd: string,
  command: ReadonlyArray<string>,
  paths: ReadonlyArray<string>,
) {
  for (const chunk of chunked(paths)) {
    yield* git(cwd, ["--literal-pathspecs", ...command, "--", ...chunk]);
  }
});

export interface UpstreamChange {
  readonly path: string;
  readonly renamedFrom?: string;
}

// `git diff --name-status -z`: `M\0path\0` entries, and `R<score>\0old\0new\0` for renames.
export function parseNameStatus(output: string): Array<UpstreamChange> {
  const fields = parseNullSeparated(output);
  const changes: Array<UpstreamChange> = [];
  let index = 0;
  while (index < fields.length) {
    const isRename = /^[RC]/.test(fields[index]!);
    const [from, to] = isRename
      ? [fields[index + 1], fields[index + 2]]
      : [undefined, fields[index + 1]];
    if (to === undefined) break;
    changes.push(from === undefined ? { path: to } : { path: to, renamedFrom: from });
    index += isRename ? 3 : 2;
  }
  return changes;
}

// `git ls-tree -r -z`: `<mode> <type> <sha>\t<path>\0`. Submodules are not blobs and are skipped.
export function parseTreeBlobs(output: string): Map<string, string> {
  const blobs = new Map<string, string>();
  for (const record of parseNullSeparated(output)) {
    const tab = record.indexOf("\t");
    const [, type, sha] = record.slice(0, tab).split(" ");
    if (type === "blob" && sha !== undefined) blobs.set(record.slice(tab + 1), sha);
  }
  return blobs;
}

const treeBlobs = Effect.fn("upstream-sync.treeBlobs")(function* (cwd: string, ref: string) {
  return parseTreeBlobs(yield* git(cwd, ["ls-tree", "-r", "-z", ref]));
});

const LOCKFILE_PATH = "pnpm-lock.yaml";
const NULL_SHA = "0".repeat(40);
const LOCKFILE_REGENERATION_ARGS = ["install", "--offline", "--lockfile-only"] as const;
const LOCKFILE_ENTRY_KEY = /^ {2}(\S.*?):(?:\s.*)?$/;
const LOCKFILE_DEPENDENCY_NAME = /^ {6}'?([^'\s]+?)'?:/;
const LOCKFILE_DEPENDENCY_SECTION = /^ {4}(\S+):$/;
const LOCKFILE_WORKSPACE_SPECIFIER = /^ {8}specifier: workspace:\*$/;
const LOCKFILE_LINK_VERSION = /^ {8}version: link:(.*)$/;
const LOCKFILE_DEPENDENCY_INDENT = " ".repeat(6);
const LOCKFILE_PROPERTY_INDENT = " ".repeat(8);
const LOCKFILE_LINK_BLOCK_PROPERTIES = 2;
const SEAM_WORKSPACE_LINK_VALUE = "workspace:*";
const MISSING_PACKAGE_ERROR = /ERR_PNPM_NO_OFFLINE_(?:TARBALL|META)\b/;
const MISSING_PACKAGE_NAME =
  /Failed to resolve ((?!dependency(?:\s|$))[^\s,)]+)|ERR_PNPM_NO_OFFLINE_TARBALL\b[^\r\n]*?(\S+@[^\s,)]+)/g;
const SECTION_HEADER = /^(\S[^:]*):/;
const LOCKFILE_SECTIONS_WITH_PACKAGES = ["packages", "snapshots"] as const;

// pnpm-lock.yaml entries keyed `<section>/<key>`: the 2-space-indented keys of each top-level
// section with their indented body. Enough structure to diff without a YAML parser.
export function lockfileEntries(text: string): Map<string, string> {
  const entries = new Map<string, string>();
  let section = "";
  let key: string | undefined;
  let body: Array<string> = [];
  const flush = () => {
    if (key !== undefined) entries.set(`${section}/${key}`, body.join("\n"));
    key = undefined;
    body = [];
  };
  for (const line of text.split(/\r?\n/)) {
    const header = SECTION_HEADER.exec(line);
    if (header !== null) {
      flush();
      section = header[1]!;
      continue;
    }
    const entry = LOCKFILE_ENTRY_KEY.exec(line);
    if (entry !== null) {
      flush();
      key = entry[1]!.replace(/^'|'$/g, "");
      continue;
    }
    body.push(line);
  }
  flush();
  return entries;
}

export function changedLockfileEntries(input: {
  readonly before: string;
  readonly after: string;
}): Array<string> {
  const before = lockfileEntries(input.before);
  const after = lockfileEntries(input.after);
  return [...new Set([...before.keys(), ...after.keys()])]
    .filter((entry) => before.get(entry) !== after.get(entry))
    .sort(compareText);
}

const packageNameOf = (entry: string): string => {
  const key = entry.slice(entry.indexOf("/") + 1);
  const versionAt = key.indexOf("@", 1);
  return versionAt === -1 ? key : key.slice(0, versionAt);
};

const dependencyNamesOf = (body: string): Array<string> =>
  body.split("\n").flatMap((line) => LOCKFILE_DEPENDENCY_NAME.exec(line)?.[1] ?? []);

function addTransitiveNames(
  names: Set<string>,
  input: {
    readonly entries: ReadonlyMap<string, string>;
    readonly packageEntries: ReadonlyArray<string>;
  },
): void {
  for (const entry of input.packageEntries) {
    if (!names.has(packageNameOf(entry))) continue;
    for (const name of dependencyNamesOf(input.entries.get(entry) ?? "")) names.add(name);
  }
}

// Entries the fork's own workspace packages explain: their importers, the packages they depend on
// and those packages' dependencies, whatever the version.
export function plusplusLockfileEntries(input: {
  readonly lockfile: string;
  readonly plusplusImporters: ReadonlyArray<string>;
}): Set<string> {
  const entries = lockfileEntries(input.lockfile);
  const importerEntries = input.plusplusImporters.map((dir) => `importers/${dir}`);
  const names = new Set(
    importerEntries.flatMap((entry) => dependencyNamesOf(entries.get(entry) ?? "")),
  );
  const packageEntries = [...entries.keys()].filter((entry) =>
    LOCKFILE_SECTIONS_WITH_PACKAGES.some((section) => entry.startsWith(`${section}/`)),
  );
  let size = -1;
  while (size !== names.size) {
    size = names.size;
    addTransitiveNames(names, { entries, packageEntries });
  }
  return new Set([
    ...importerEntries,
    ...packageEntries.filter((entry) => names.has(packageNameOf(entry))),
  ]);
}

const missingPackagesOf = (stderr: string): Array<string> => {
  if (!MISSING_PACKAGE_ERROR.test(stderr)) return [];
  return [
    ...new Set([...stderr.matchAll(MISSING_PACKAGE_NAME)].map((match) => match[1] ?? match[2]!)),
  ];
};

const lockfileImporters = (lockfile: string): Array<string> =>
  [...lockfileEntries(lockfile).keys()]
    .filter((entry) => entry.startsWith("importers/"))
    .map((entry) => entry.slice("importers/".length));

// Importers (workspace packages) the new tag does not have are the fork's own.
const plusplusImportersOf = (lockfile: string, targetBlobs: ReadonlyMap<string, string>) =>
  lockfileImporters(lockfile).filter((dir) => !targetBlobs.has(`${dir}/package.json`));

const seamWorkspaceLinksOf = (registry: SeamRegistry, importerDir: string) => {
  const row = registry.files[importerDir === "." ? "package.json" : `${importerDir}/package.json`];
  if (row === undefined || "legacy" in row) return [];
  return row.seams.flatMap(({ op }) => {
    if (op?.kind !== "setKey" || op.value !== SEAM_WORKSPACE_LINK_VALUE) return [];
    const [section, name, ...rest] = keyPathSegments(op.path);
    return section === undefined || name === undefined || rest.length > 0
      ? []
      : [{ section, name }];
  });
};

const workspaceLinkTarget = (lines: ReadonlyArray<string>, at: number): string | undefined => {
  const isLinkBlock =
    LOCKFILE_WORKSPACE_SPECIFIER.test(lines[at + 1] ?? "") &&
    !(lines[at + 3] ?? "").startsWith(LOCKFILE_PROPERTY_INDENT);
  return isLinkBlock ? LOCKFILE_LINK_VERSION.exec(lines[at + 2] ?? "")?.[1] : undefined;
};

// Undefined when the target climbs out of the workspace.
const resolveWorkspaceLink = (importerDir: string, target: string): string | undefined => {
  const resolved: Array<string> = [];
  for (const segment of [...importerDir.split("/"), ...target.split("/")]) {
    if (segment === "" || segment === ".") continue;
    if (segment !== "..") resolved.push(segment);
    else if (resolved.pop() === undefined) return undefined;
  }
  return resolved.join("/");
};

// An importer body minus the link blocks of the given dependencies that point at a ++ importer.
// A section the stripping emptied loses its header too, as pnpm writes none for an empty section.
const withoutWorkspaceLinks = (
  body: string,
  links: ReadonlyArray<{ readonly section: string; readonly name: string }>,
  isPlusplusTarget: (target: string) => boolean,
): string => {
  const lines = body.split("\n");
  const kept: Array<string> = [];
  const emptiedSections = new Set<string>();
  let section = "";
  for (let at = 0; at < lines.length; at++) {
    const line = lines[at]!;
    section = LOCKFILE_DEPENDENCY_SECTION.exec(line)?.[1] ?? section;
    const name = LOCKFILE_DEPENDENCY_NAME.exec(line)?.[1];
    const target = name === undefined ? undefined : workspaceLinkTarget(lines, at);
    const isSeamLink =
      target !== undefined &&
      isPlusplusTarget(target) &&
      links.some((link) => link.section === section && link.name === name);
    if (!isSeamLink) {
      kept.push(line);
      continue;
    }
    emptiedSections.add(section);
    at += LOCKFILE_LINK_BLOCK_PROPERTIES;
  }
  return kept
    .filter((line, at) => {
      const header = LOCKFILE_DEPENDENCY_SECTION.exec(line)?.[1];
      const isEmptied =
        header !== undefined &&
        emptiedSections.has(header) &&
        !(kept[at + 1] ?? "").startsWith(LOCKFILE_DEPENDENCY_INDENT);
      return !isEmptied;
    })
    .join("\n");
};

// Upstream importers whose only change is the workspace links the ++ package.json seams add.
function seamLinkedImporterEntries(input: {
  readonly before: string;
  readonly after: string;
  readonly registry: SeamRegistry;
  readonly plusplusImporters: ReadonlyArray<string>;
}): Array<string> {
  const before = lockfileEntries(input.before);
  const after = lockfileEntries(input.after);
  return lockfileImporters(input.after).flatMap((dir) => {
    const entry = `importers/${dir}`;
    const links = seamWorkspaceLinksOf(input.registry, dir);
    const beforeBody = before.get(entry);
    const afterBody = after.get(entry);
    if (links.length === 0 || beforeBody === undefined || afterBody === undefined) return [];
    const isPlusplusTarget = (target: string) => {
      const resolved = resolveWorkspaceLink(dir, target);
      return resolved !== undefined && input.plusplusImporters.includes(resolved);
    };
    const isExplained =
      withoutWorkspaceLinks(beforeBody, links, isPlusplusTarget) ===
      withoutWorkspaceLinks(afterBody, links, isPlusplusTarget);
    return isExplained ? [entry] : [];
  });
}

export function allowedLockfileEntries(input: {
  readonly before: string;
  readonly after: string;
  readonly registry: SeamRegistry;
  readonly plusplusImporters: ReadonlyArray<string>;
}): Set<string> {
  return new Set([
    ...plusplusLockfileEntries({
      lockfile: input.after,
      plusplusImporters: input.plusplusImporters,
    }),
    ...seamLinkedImporterEntries(input),
  ]);
}

const lockfileScopeBreachesOf = Effect.fn("upstream-sync.lockfileScopeBreaches")(function* (
  cwd: string,
  input: {
    readonly targetRef: string;
    readonly lockfile: string;
    readonly registry: SeamRegistry;
  },
) {
  const before = yield* git(cwd, ["show", `${input.targetRef}:${LOCKFILE_PATH}`]);
  const targetBlobs = yield* treeBlobs(cwd, input.targetRef);
  return lockfileScopeBreaches({
    changedEntries: changedLockfileEntries({ before, after: input.lockfile }),
    allowedEntries: allowedLockfileEntries({
      before,
      after: input.lockfile,
      registry: input.registry,
      plusplusImporters: plusplusImportersOf(input.lockfile, targetBlobs),
    }),
  });
});

// A resolver stop that already names who acts. mergeStops would fold it into its path's other
// reasons and drop the action, so mergeRoutedStops keeps it as its own stop.
export type RoutedStop = ResolverStop & { readonly action?: UpstreamSyncAction };

export function mergeRoutedStops(stops: ReadonlyArray<RoutedStop>): Array<UpstreamSyncStop> {
  const routed = stops.filter((entry) => entry.action !== undefined);
  return [
    ...mergeStops(stops.filter((entry) => entry.action === undefined)),
    ...routed.map(({ stop, path, reason, action }): UpstreamSyncStop => ({
      stop,
      path,
      reason,
      ...(action === undefined ? {} : { action }),
    })),
  ];
}

// Upstream's lockfile plus an offline, non-frozen install: the diff may only add what the ++
// workspace packages need. Anything else, or a package the local store lacks, is halt ④.
export const regenerateLockfile = Effect.fn("upstream-sync.regenerateLockfile")(function* (
  cwd: string,
  input: { readonly targetRef: string },
) {
  const fs = yield* FileSystem.FileSystem;
  const nodePath = yield* Path.Path;
  const install = yield* runProcess(cwd, { command: "pnpm", args: LOCKFILE_REGENERATION_ARGS });
  if (install.exitCode !== 0) {
    const missing = missingPackagesOf(install.stderr);
    if (missing.length > 0) {
      // Only the user can fetch what the offline store lacks.
      return lockfileStops({
        path: LOCKFILE_PATH,
        breaches: [],
        missingFromStore: missing,
      }).map((entry): RoutedStop => ({ ...entry, action: USER_ACTION_WITHOUT_COMMANDS }));
    }
    const reason = `pnpm install exited with code ${install.exitCode}: ${shortReason(install.stderr)}`;
    return [{ stop: GATE_FAILED_STOP, path: LOCKFILE_PATH, reason } satisfies RoutedStop];
  }
  const lockfile = yield* fs
    .readFileString(nodePath.join(cwd, LOCKFILE_PATH))
    .pipe(Effect.mapError(asSyncError));
  const registry = yield* readStagedRegistry(cwd);
  const breaches = yield* lockfileScopeBreachesOf(cwd, {
    targetRef: input.targetRef,
    lockfile,
    registry,
  });
  yield* gitPaths(cwd, ["add"], [LOCKFILE_PATH]);
  return lockfileStops({ path: LOCKFILE_PATH, breaches, missingFromStore: [] });
});

// A blob with a NUL byte is binary: its text is a marker keyed by sha, so equal blobs compare equal
// and nothing lossy ever reaches a replay.
const readBlobTexts = Effect.fn("upstream-sync.readBlobTexts")(function* (
  cwd: string,
  shas: ReadonlyArray<string>,
) {
  const texts = new Map<string, string>();
  if (shas.length === 0) return texts;
  const output = yield* gitBytes(cwd, ["cat-file", "--batch"], `${shas.join("\n")}\n`);
  let offset = 0;
  for (const sha of shas) {
    const headerEnd = output.indexOf(NEWLINE_BYTE, offset);
    const [, type, size] = output.toString("utf8", offset, headerEnd).split(" ");
    if (type !== "blob" || size === undefined) {
      return yield* new UpstreamSyncError({ message: `git cat-file could not read blob ${sha}.` });
    }
    const bodyStart = headerEnd + 1;
    const body = output.subarray(bodyStart, bodyStart + Number(size));
    texts.set(sha, body.includes(0) ? `${BINARY_BLOB_MARKER}${sha}` : body.toString("utf8"));
    offset = bodyStart + body.length + 1;
  }
  return texts;
});

const renameSimilarityOf = (registry: SeamRegistry): number =>
  registry.renameSimilarity ?? DEFAULT_RENAME_SIMILARITY;

// Facts for every path upstream touched between the registry's upstreamRef and the target. A
// renamed path is read at its old name at the base and on the fork.
const gatherPathFacts = Effect.fn("upstream-sync.gatherPathFacts")(function* (
  cwd: string,
  input: { readonly registry: SeamRegistry; readonly targetRef: string },
) {
  const { registry, targetRef } = input;
  const changes = parseNameStatus(
    yield* git(cwd, [
      "diff",
      "--name-status",
      `-M${renameSimilarityOf(registry)}%`,
      "-z",
      registry.upstreamRef,
      targetRef,
      "--",
    ]),
  );
  const baseTree = yield* treeBlobs(cwd, registry.upstreamRef);
  const theirTree = yield* treeBlobs(cwd, targetRef);
  const forkTree = yield* treeBlobs(cwd, "HEAD");
  const shaFacts = changes.map((change) => {
    const baseKey = change.renamedFrom ?? change.path;
    return {
      change,
      base: baseTree.get(baseKey),
      theirs: theirTree.get(change.path),
      fork: forkTree.get(baseKey),
    };
  });
  const texts = yield* readBlobTexts(cwd, [
    ...new Set(
      shaFacts
        .flatMap(({ base, theirs, fork }) => [base, theirs, fork])
        .filter((sha) => sha !== undefined),
    ),
  ]);
  const textOf = (sha: string | undefined) => (sha === undefined ? undefined : texts.get(sha));
  return shaFacts.map(({ change, base, theirs, fork }): PathFacts => ({
    path: change.path,
    ...(change.renamedFrom === undefined ? {} : { renamedFrom: change.renamedFrom }),
    base: textOf(base),
    theirs: textOf(theirs),
    fork: textOf(fork),
  }));
});

export const classifyUpstreamPaths = Effect.fn("upstream-sync.classifyUpstreamPaths")(function* (
  cwd: string,
  input: { readonly registry: SeamRegistry; readonly targetRef: string },
) {
  const paths = yield* gatherPathFacts(cwd, input);
  return resolveUpstreamPaths({ registry: input.registry, paths });
});

const pathsOfAction = (
  decisions: ReadonlyArray<PathDecision>,
  matches: (action: PathDecision["action"]) => boolean,
): Array<string> => decisions.filter((entry) => matches(entry.action)).map((entry) => entry.path);

const writeWorkingFile = Effect.fn("upstream-sync.writeWorkingFile")(function* (
  cwd: string,
  path: string,
  text: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const nodePath = yield* Path.Path;
  const target = nodePath.join(cwd, path);
  yield* fs
    .makeDirectory(nodePath.dirname(target), { recursive: true })
    .pipe(Effect.mapError(asSyncError));
  yield* fs.writeFileString(target, text).pipe(Effect.mapError(asSyncError));
});

// Tracked files the fork owns (absent at the target) that name the renamed module. Upstream's own
// importers keep importing upstream's file.
const rewriteImporters = Effect.fn("upstream-sync.rewriteImporters")(function* (
  cwd: string,
  input: { readonly path: string; readonly targetBlobs: ReadonlyMap<string, string> },
) {
  const fs = yield* FileSystem.FileSystem;
  const nodePath = yield* Path.Path;
  const needle = nodePath.basename(input.path).split(".")[0] ?? input.path;
  const search = yield* runGit(cwd, ["grep", "--cached", "-l", "-z", "-F", "-e", needle, "--"]);
  const importers = parseNullSeparated(search.stdout).filter(
    (candidate) => candidate !== input.path && !input.targetBlobs.has(candidate),
  );
  for (const importerPath of importers) {
    const importerText = yield* fs
      .readFileString(nodePath.join(cwd, importerPath))
      .pipe(Effect.mapError(asSyncError));
    const rewritten = rewriteImporterSpecifiers({
      renamedPath: input.path,
      importerPath,
      importerText,
    });
    if (rewritten === importerText) continue;
    yield* writeWorkingFile(cwd, importerPath, rewritten);
    yield* gitPaths(cwd, ["add"], [importerPath]);
  }
});

// Moves the fork's file aside at `renamedPath` and takes upstream's at the original path.
const renameForkFile = Effect.fn("upstream-sync.renameForkFile")(function* (
  cwd: string,
  input: {
    readonly path: string;
    readonly renamedPath: string;
    readonly targetRef: string;
    readonly targetBlobs: ReadonlyMap<string, string>;
  },
) {
  const listing =
    (yield* git(cwd, ["ls-tree", "-z", "HEAD", "--", input.path])).split("\0")[0] ?? "";
  const [mode, , sha] = listing.slice(0, listing.indexOf("\t")).split(" ");
  yield* git(cwd, ["update-index", "--add", "--cacheinfo", `${mode},${sha},${input.renamedPath}`]);
  yield* gitPaths(cwd, ["checkout", input.targetRef], [input.path]);
  yield* git(cwd, ["checkout-index", "-f", "--", input.renamedPath]);
  yield* rewriteImporters(cwd, { path: input.path, targetBlobs: input.targetBlobs });
});

const blobEntryAt = Effect.fn("upstream-sync.blobEntryAt")(function* (
  cwd: string,
  input: { readonly ref: string | undefined; readonly path: string },
) {
  if (input.ref === undefined) return undefined;
  const listing =
    (yield* git(cwd, ["ls-tree", "-z", input.ref, "--", input.path])).split("\0")[0] ?? "";
  const [mode, , sha] = listing.slice(0, listing.indexOf("\t")).split(" ");
  return mode === undefined || sha === undefined ? undefined : { mode, sha };
});

const mergeBaseOf = Effect.fn("upstream-sync.mergeBaseOf")(function* (
  cwd: string,
  targetRef: string,
) {
  const result = yield* runGit(cwd, ["merge-base", "HEAD", targetRef]);
  return result.exitCode === 0 ? result.stdout.trim() : undefined;
});

// A stop leaves the path unmerged so the sync service lists it as a conflict and `resolve` reads a
// staged entry as a person's work. A conflict git left stays as it is. A path git merged clean gets
// the base, fork and upstream blobs as stages 1, 2 and 3. Its working tree keeps git's merged text, which
// has no markers, so a person reviews it against upstream's diff before staging.
const leaveStopsUnmerged = Effect.fn("upstream-sync.leaveStopsUnmerged")(function* (
  cwd: string,
  input: { readonly paths: ReadonlyArray<string>; readonly targetRef: string },
) {
  const unmerged = new Set(yield* unmergedPathsOf(cwd));
  const mergedPaths = input.paths.filter((path) => !unmerged.has(path));
  if (mergedPaths.length === 0) return;
  const baseRef = yield* mergeBaseOf(cwd, input.targetRef);
  for (const path of mergedPaths) {
    const stages = [
      yield* blobEntryAt(cwd, { ref: baseRef, path }),
      yield* blobEntryAt(cwd, { ref: "HEAD", path }),
      yield* blobEntryAt(cwd, { ref: input.targetRef, path }),
    ];
    const stageLines = stages.flatMap((entry, index) =>
      entry === undefined ? [] : [`${entry.mode} ${entry.sha} ${index + 1}\t${path}\0`],
    );
    yield* gitBytes(
      cwd,
      ["update-index", "-z", "--index-info"],
      [`0 ${NULL_SHA}\t${path}\0`, ...stageLines].join(""),
    );
  }
});

// Applies each decision to the pending merge.
export const applyResolution = Effect.fn("upstream-sync.applyResolution")(function* (
  cwd: string,
  input: { readonly decisions: ReadonlyArray<PathDecision>; readonly targetRef: string },
) {
  const { decisions, targetRef } = input;
  yield* gitPaths(
    cwd,
    ["checkout", "HEAD"],
    pathsOfAction(decisions, (action) => action._tag === "KeepOurs"),
  );
  yield* gitPaths(
    cwd,
    ["checkout", targetRef],
    pathsOfAction(
      decisions,
      (action) => action._tag === "TakeUpstream" && action.text !== undefined,
    ),
  );
  const rekeyedPaths = decisions.flatMap((entry) =>
    entry.action._tag === "Replay" && entry.action.rekeyedFrom !== undefined
      ? [entry.action.rekeyedFrom]
      : [],
  );
  yield* gitPaths(
    cwd,
    ["rm", "-f", "-q", "--ignore-unmatch"],
    [
      ...pathsOfAction(
        decisions,
        (action) => action._tag === "TakeUpstream" && action.text === undefined,
      ),
      ...rekeyedPaths,
    ],
  );
  const replays = decisions.flatMap((entry) =>
    entry.action._tag === "Replay" ? [{ path: entry.path, text: entry.action.text }] : [],
  );
  for (const replay of replays) yield* writeWorkingFile(cwd, replay.path, replay.text);
  yield* gitPaths(
    cwd,
    ["add"],
    replays.map((replay) => replay.path),
  );

  const renames = decisions.flatMap((entry) =>
    entry.action._tag === "RenameForkFile"
      ? [{ path: entry.path, renamedPath: entry.action.renamedPath }]
      : [],
  );
  const targetBlobs =
    renames.length === 0 ? new Map<string, string>() : yield* treeBlobs(cwd, targetRef);
  for (const rename of renames) yield* renameForkFile(cwd, { ...rename, targetRef, targetBlobs });
  yield* leaveStopsUnmerged(cwd, {
    paths: pathsOfAction(decisions, (action) => action._tag === "Stop"),
    targetRef,
  });
  const regeneratesLockfile = decisions.some(
    (entry) => entry.class === "generated" && entry.path === LOCKFILE_PATH,
  );
  return regeneratesLockfile ? yield* regenerateLockfile(cwd, { targetRef }) : [];
});

// Conflicts git left on paths no decision accounts for: no rule covers them, so a person must.
const strayConflictStops = Effect.fn("upstream-sync.strayConflictStops")(function* (
  cwd: string,
  accounted: ReadonlySet<string>,
) {
  return (yield* unmergedPathsOf(cwd))
    .filter((path) => !accounted.has(path))
    .map((path): ResolverStop => ({
      stop: UNREGISTERED_FORK_DELTA_STOP,
      path,
      reason: STRAY_CONFLICT_REASON,
    }));
});

const lowestStopOf = (entry: PathDecision): number =>
  entry.stops.length === 0
    ? UNREGISTERED_FORK_DELTA_STOP
    : Math.min(...entry.stops.map((stop) => stop.stop));

const haltedPathsOf = (decisions: ReadonlyArray<PathDecision>): Set<string> =>
  new Set(decisions.filter((entry) => entry.stops.length > 0).map((entry) => entry.path));

const resolutionStops = Effect.fn("upstream-sync.resolutionStops")(function* (
  cwd: string,
  input: {
    readonly decisions: ReadonlyArray<PathDecision>;
    readonly regenerationStops: ReadonlyArray<RoutedStop>;
  },
) {
  const strays = yield* strayConflictStops(cwd, haltedPathsOf(input.decisions));
  return mergeRoutedStops([
    ...input.decisions.flatMap((entry) => entry.stops),
    ...input.regenerationStops,
    ...strays,
  ]);
});

// What the resolver left in the index and working tree. `resolve` compares against it to tell a
// path a person staged from one still waiting.
const ResolverRecord = Schema.Struct({
  paths: Schema.Record(
    Schema.String,
    Schema.Struct({
      index: Schema.String,
      halted: Schema.Boolean,
      worktree: Schema.optionalKey(Schema.String),
    }),
  ),
  // Prepare's full stop list and conflicted paths, kept for the sync-stats sidecar. Absent in
  // records written by older versions.
  stops: Schema.optionalKey(Schema.Array(UpstreamSyncStop)),
  conflicts: Schema.optionalKey(Schema.Array(DryRunConflictEntry)),
});
type ResolverRecord = typeof ResolverRecord.Type;

const ResolverRecordJson = Schema.fromJsonString(ResolverRecord);
const encodeResolverRecord = Schema.encodeEffect(ResolverRecordJson);
const decodeResolverRecord = Schema.decodeEffect(ResolverRecordJson);

const resolverRecordPath = Effect.fn("upstream-sync.resolverRecordPath")(function* (cwd: string) {
  const path = yield* Path.Path;
  const gitDir = (yield* git(cwd, ["rev-parse", "--absolute-git-dir"])).trim();
  return path.join(gitDir, RESOLVER_RECORD_NAME);
});

const clearResolverRecord = Effect.fn("upstream-sync.clearResolverRecord")(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs
    .remove(yield* resolverRecordPath(cwd), { force: true })
    .pipe(Effect.mapError(asSyncError));
});

const writeResolverRecord = Effect.fn("upstream-sync.writeResolverRecord")(function* (
  cwd: string,
  record: ResolverRecord,
) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* encodeResolverRecord(record).pipe(Effect.mapError(asSyncError));
  yield* fs
    .writeFileString(yield* resolverRecordPath(cwd), `${text}\n`)
    .pipe(Effect.mapError(asSyncError));
});

const readResolverRecord = Effect.fn("upstream-sync.readResolverRecord")(function* (
  cwd: string,
  tag: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString(yield* resolverRecordPath(cwd)).pipe(
    Effect.tapError((cause) => Effect.logDebug("Reading the resolver record failed.", { cause })),
    Effect.mapError(
      () =>
        new UpstreamSyncError({
          message: `No resolver record was found. Run prepare --tag ${tag} first.`,
        }),
    ),
  );
  return yield* decodeResolverRecord(text).pipe(Effect.mapError(asSyncError));
});

const readResolverRecordIfPresent = Effect.fn("upstream-sync.readResolverRecordIfPresent")(
  function* (cwd: string, tag: string) {
    const fs = yield* FileSystem.FileSystem;
    const recordPath = yield* resolverRecordPath(cwd);
    const exists = yield* fs.exists(recordPath).pipe(Effect.mapError(asSyncError));
    return exists ? yield* readResolverRecord(cwd, tag) : undefined;
  },
);

const indexStates = Effect.fn("upstream-sync.indexStates")(function* (cwd: string) {
  const states = new Map<string, string>();
  for (const entry of parseNullSeparated(yield* git(cwd, ["ls-files", "-s", "-z"]))) {
    const tab = entry.indexOf("\t");
    const [mode, sha, stage] = entry.slice(0, tab).split(" ");
    states.set(entry.slice(tab + 1), stage === "0" ? `${mode} ${sha}` : INDEX_UNMERGED);
  }
  return states;
});

const worktreeHash = Effect.fn("upstream-sync.worktreeHash")(function* (cwd: string, path: string) {
  const fs = yield* FileSystem.FileSystem;
  const nodePath = yield* Path.Path;
  const exists = yield* fs.exists(nodePath.join(cwd, path)).pipe(Effect.mapError(asSyncError));
  if (!exists) return INDEX_ABSENT;
  return (yield* git(cwd, ["hash-object", "--", path])).trim();
});

const prepareFactsOf = ({ paths: _paths, ...facts }: ResolverRecord) => facts;

// Records the index and working tree of each decided path; `kept` carries over earlier entries.
const recordResolution = Effect.fn("upstream-sync.recordResolution")(function* (
  cwd: string,
  input: {
    readonly entries: ReadonlyArray<{ readonly path: string; readonly halted: boolean }>;
    readonly kept: ResolverRecord["paths"];
    readonly carried?: Omit<ResolverRecord, "paths">;
  },
) {
  const states = yield* indexStates(cwd);
  const paths: Record<string, ResolverRecord["paths"][string]> = { ...input.kept };
  for (const { path, halted } of input.entries) {
    const index = states.get(path) ?? INDEX_ABSENT;
    paths[path] = halted
      ? { index, halted, worktree: yield* worktreeHash(cwd, path) }
      : { index, halted };
  }
  yield* writeResolverRecord(cwd, { paths, ...input.carried });
});

const recordedEntries = (decisions: ReadonlyArray<PathDecision>) =>
  decisions.map((entry) => ({ path: entry.path, halted: entry.action._tag === "Stop" }));

const workflowStopReason = (issue: WorkflowGateIssue) =>
  issue.reason === `new workflow ${issue.file}`
    ? `${issue.reason}. Stage the workflows.allowed or workflows.disabled edit in ${SEAM_REGISTRY_PATH}, then Re-run. For a newly disabled workflow, disable it on GitHub after the first push.`
    : issue.reason;

const workflowStops = (issues: ReadonlyArray<WorkflowGateIssue>): Array<UpstreamSyncStop> =>
  issues.map((issue) => ({
    stop: GATE_FAILED_STOP,
    path: `${WORKFLOWS_DIRECTORY}/${issue.file}`,
    reason: workflowStopReason(issue),
    action: USER_ACTION_WITHOUT_COMMANDS,
  }));

const haltedError = (stops: ReadonlyArray<UpstreamSyncStop>, extra: ReadonlyArray<string>) =>
  new UpstreamSyncError({
    message: [
      `The resolver halted with ${stops.length} stop(s):`,
      renderStops(stops),
      ...extra,
    ].join("\n"),
    stops: [...stops],
  });

const resolutionEvents = (
  decisions: ReadonlyArray<PathDecision>,
  stops: ReadonlyArray<UpstreamSyncStop>,
): Array<UpstreamSyncEvent> => [...decisions.flatMap(pathEvents), haltOrReadyEvent(stops)];

function resolverReportOf(
  decisions: ReadonlyArray<PathDecision>,
  stops: ReadonlyArray<UpstreamSyncStop>,
): ResolverReport {
  return {
    paths: decisions.map((entry) => ({
      path: entry.path,
      class: entry.class,
      rule: entry.rule,
      ...(entry.flags.length === 0 ? {} : { flags: entry.flags.map((flag) => flag.flag) }),
    })),
    stops: stops.map((entry) => ({ ...entry })),
  };
}

export const prepareUpstreamSync = Effect.fn("upstream-sync.prepare")(function* (
  options: UpstreamSyncOptions,
) {
  const { cwd, tag } = yield* resolveContext(options);
  yield* clearVerifiedMergeRecord(cwd);
  yield* clearResolverRecord(cwd);
  const status = yield* git(cwd, ["status", "--porcelain=v1", "--untracked-files=all"]);
  if (status.length > 0) {
    return yield* new UpstreamSyncError({
      message: `The working tree must be clean before prepare:\n${status.trimEnd()}`,
    });
  }

  const releaseRef = upstreamReleaseRef(tag);
  // --no-tags everywhere: auto-followed tags, not just the explicit refspec, are what clobber a fork tag.
  yield* git(cwd, ["fetch", "--no-recurse-submodules", "--no-tags", "origin"]);
  // Explicit refspec into our namespace: proves the tag exists upstream without touching refs/tags.
  yield* git(cwd, [
    "fetch",
    "--no-recurse-submodules",
    "--no-tags",
    UPSTREAM_URL,
    `+${TAG_REF_PREFIX}${tag}:${releaseRef}`,
  ]);
  yield* git(cwd, ["rev-parse", "--verify", `${releaseRef}^{commit}`]);

  const ancestryArgs = ["merge-base", "--is-ancestor", releaseRef, "origin/main"];
  const ancestry = yield* runGit(cwd, ancestryArgs);
  if (ancestry.exitCode === 0) {
    yield* emitEvents(options, [{ _tag: "syncAlreadyIntegrated", tag, baseRef: DEFAULT_BASE_REF }]);
    return { branch: null };
  }
  if (ancestry.exitCode !== 1) {
    return yield* new GitCommandError({ args: ancestryArgs, ...ancestry });
  }

  const branch = `sync/upstream-${tag}`;
  yield* git(cwd, ["switch", "--no-track", "--create", branch, "origin/main"]);
  const forkOnly = yield* git(cwd, [
    "log",
    "--no-color",
    "--no-decorate",
    "--oneline",
    `${releaseRef}..HEAD`,
    "--",
  ]);
  yield* say(options, `Fork-only commits relative to ${tag}:\n${forkOnly.trimEnd() || "(none)"}`);
  const registry = yield* readRegistryAt(cwd, "HEAD");
  const workflowIssues = yield* workflowGateIssues(
    cwd,
    { upstreamRef: registry.upstreamRef, targetRef: releaseRef },
    registry.workflows,
  );

  // -m keeps the fork's "Merge tag '<tag>'" history now that the tag ref is namespaced.
  const mergeArgs = [
    "merge",
    "--no-commit",
    "--no-ff",
    "--no-edit",
    "-m",
    `Merge tag '${tag}' into ${branch}`,
    releaseRef,
  ];
  const merge = yield* runGit(cwd, mergeArgs);
  if (merge.exitCode !== 0 && (yield* unmergedPathsOf(cwd)).length === 0) {
    return yield* new GitCommandError({ args: mergeArgs, ...merge });
  }
  const mergeOutput = merge.stdout.trim();
  if (mergeOutput) yield* say(options, mergeOutput);

  const decisions = yield* classifyUpstreamPaths(cwd, { registry, targetRef: releaseRef });
  yield* emitEvents(options, [
    syncStartedEvent({ tag, upstreamRef: registry.upstreamRef, pathCount: decisions.length }),
  ]);
  const conflicts = parseConflictStages(
    yield* unmergedPathsOf(cwd),
    yield* git(cwd, ["ls-files", "-u", "-s", "-z", "--"]),
  );
  const regenerationStops = yield* applyResolution(cwd, { decisions, targetRef: releaseRef });
  const resolverStops = yield* resolutionStops(cwd, { decisions, regenerationStops });
  yield* recordResolution(cwd, {
    entries: recordedEntries(decisions),
    kept: {},
    carried: { stops: resolverStops, conflicts },
  });
  const stops = [...resolverStops, ...workflowStops(workflowIssues)];
  yield* emitEvents(options, resolutionEvents(decisions, stops));
  if (stops.length > 0) {
    const gateText = workflowIssues.length > 0 ? [renderWorkflowGateHalt(tag, workflowIssues)] : [];
    return yield* haltedError(stops, gateText);
  }
  yield* say(
    options,
    `Prepared ${branch}; the merge is not committed. Run verify --tag ${tag}, then finish --tag ${tag}.`,
  );
  return { branch };
});

interface WaitingPaths {
  readonly stagedByHand: Array<PathDecision>;
  readonly editedUnstaged: Array<PathDecision>;
  readonly retry: Array<PathDecision>;
}

// A halted path whose index entry moved was staged by a person or agent and is never touched. One
// whose working file moved without staging is left alone too, and stays a stop.
const partitionWaiting = Effect.fn("upstream-sync.partitionWaiting")(function* (
  cwd: string,
  input: { readonly decisions: ReadonlyArray<PathDecision>; readonly record: ResolverRecord },
) {
  const states = yield* indexStates(cwd);
  const waiting: WaitingPaths = { stagedByHand: [], editedUnstaged: [], retry: [] };
  for (const entry of input.decisions) {
    const recorded = input.record.paths[entry.path];
    if (recorded === undefined || !recorded.halted) continue;
    if ((states.get(entry.path) ?? INDEX_ABSENT) !== recorded.index) {
      waiting.stagedByHand.push(entry);
      continue;
    }
    if ((yield* worktreeHash(cwd, entry.path)) !== recorded.worktree) {
      waiting.editedUnstaged.push(entry);
      continue;
    }
    waiting.retry.push(entry);
  }
  return waiting;
});

const readStagedRegistry = Effect.fn("upstream-sync.readStagedRegistry")(function* (cwd: string) {
  return yield* git(cwd, ["show", `:${SEAM_REGISTRY_PATH}`]).pipe(
    Effect.flatMap(parseSeamRegistry),
    Effect.mapError(asSyncError),
  );
});

// The staged registry carries a person's row edits, but once verify has staged the refresh its
// rows are re-keyed and its upstreamRef is the tag, which would diff the tag against itself. From
// then on the paths are classified against the fork's committed registry, as verify does.
const readResolveRegistry = Effect.fn("upstream-sync.readResolveRegistry")(function* (cwd: string) {
  const committed = yield* readRegistryAt(cwd, "HEAD");
  const staged = yield* readStagedRegistry(cwd);
  return staged.upstreamRef === committed.upstreamRef ? staged : committed;
});

// Re-runs the resolver on the stops a person or agent has worked on.
export const resolveUpstreamSync = Effect.fn("upstream-sync.resolve")(function* (
  options: UpstreamSyncOptions,
) {
  const { cwd, tag } = yield* resolveContext(options);
  yield* requirePendingMerge(cwd, tag);
  const record = yield* readResolverRecord(cwd, tag);
  const registry = yield* readResolveRegistry(cwd);
  const releaseRef = upstreamReleaseRef(tag);
  const decisions = yield* classifyUpstreamPaths(cwd, { registry, targetRef: releaseRef });
  const waiting = yield* partitionWaiting(cwd, { decisions, record });
  const waitingCount =
    waiting.stagedByHand.length + waiting.editedUnstaged.length + waiting.retry.length;
  yield* emitEvents(options, [
    syncStartedEvent({ tag, upstreamRef: registry.upstreamRef, pathCount: waitingCount }),
  ]);

  const regenerationStops = yield* applyResolution(cwd, {
    decisions: waiting.retry,
    targetRef: releaseRef,
  });
  const stillHalted = [...waiting.retry, ...waiting.editedUnstaged];
  const editedStops = waiting.editedUnstaged.map((entry) => ({
    stop: lowestStopOf(entry),
    path: entry.path,
    reason: EDITED_UNSTAGED_REASON,
  }));
  const strays = yield* strayConflictStops(cwd, haltedPathsOf(stillHalted));
  const workflowIssues = yield* workflowGateIssues(
    cwd,
    { upstreamRef: registry.upstreamRef, targetRef: releaseRef },
    registry.workflows,
  );
  const stops = [
    ...mergeRoutedStops([
      ...waiting.retry.flatMap((entry) => entry.stops),
      ...regenerationStops,
      ...strays,
    ]),
    ...editedStops,
    ...workflowStops(workflowIssues),
  ];
  yield* recordResolution(cwd, {
    entries: [
      ...recordedEntries(waiting.retry),
      ...waiting.stagedByHand.map((entry) => ({ path: entry.path, halted: false })),
    ],
    kept: record.paths,
    carried: prepareFactsOf(record),
  });
  yield* emitEvents(options, [
    ...waiting.stagedByHand.map((entry): UpstreamSyncEvent => ({
      _tag: "pathResolved",
      path: entry.path,
      class: entry.class,
      rule: HAND_STAGED_RULE,
    })),
    ...resolutionEvents(waiting.retry, stops),
  ]);
  if (stops.length > 0) return yield* haltedError(stops, []);
  yield* say(options, `Resolved every stop of ${tag}. Run verify --tag ${tag}.`);
});

const identityProblemsOf = (
  path: string,
  result: ReturnType<typeof replayIdentity>,
): Array<string> => {
  if (result._tag === "Differs") {
    return [`${path}:${result.line}: the staged text differs from the replay of its ops`];
  }
  if (result._tag !== "Halted") return [];
  return result.results
    .filter((entry) => entry.outcome === "halted")
    .map((entry) => `${path}: ${entry.seamId} halts the replay: ${entry.reason}`);
};

// Every file whose seams all carry ops must equal the replay of those ops over upstream's text at
// the registry's upstreamRef. A file with a seam that has no op is skipped.
const requireReplayIdentity = Effect.fn("upstream-sync.requireReplayIdentity")(function* (input: {
  readonly cwd: string;
  readonly tag: string;
  readonly registry: SeamRegistry;
}) {
  const { cwd, tag, registry } = input;
  const problems: Array<string> = [];
  for (const [path, row] of Object.entries(registry.files)) {
    if (!("seams" in row) || row.seams.some((seam) => seam.op === undefined)) continue;
    const upstream = yield* readFileAt(cwd, registry.upstreamRef, path).pipe(
      Effect.mapError(asSyncError),
    );
    const staged = yield* runGit(cwd, ["show", `:${path}`]);
    if (Option.isNone(upstream) || staged.exitCode !== 0) {
      problems.push(`${path}: absent at upstreamRef or in the staged tree`);
      continue;
    }
    problems.push(
      ...identityProblemsOf(
        path,
        replayIdentity({ path, upstream: upstream.value, fork: staged.stdout, seams: row.seams }),
      ),
    );
  }
  if (problems.length === 0) return;
  return yield* new UpstreamSyncError({
    message: [
      `Replay identity gate (halt ④): the staged tree of ${tag} does not equal the replay of the registry's ops over upstream at ${registry.upstreamRef}.`,
      indentLines(problems),
      `Fix the op in ${SEAM_REGISTRY_PATH} or the file, stage it, then run verify --tag ${tag}.`,
    ].join("\n"),
  });
});

// Only a lockfile the registry marks generated is held to the ++ scope; otherwise it is a legacy
// delta a person owns.
const requireLockfileScope = Effect.fn("upstream-sync.requireLockfileScope")(function* (input: {
  readonly cwd: string;
  readonly tag: string;
  readonly registry: SeamRegistry;
  readonly targetRef: string;
}) {
  const row = input.registry.files[LOCKFILE_PATH];
  const isGenerated =
    row !== undefined &&
    "seams" in row &&
    row.seams.every((seam) => seam.mechanism === "generated");
  if (!isGenerated) return;
  const lockfile = yield* git(input.cwd, ["show", `:${LOCKFILE_PATH}`]);
  const breaches = yield* lockfileScopeBreachesOf(input.cwd, {
    targetRef: input.targetRef,
    lockfile,
    registry: input.registry,
  });
  if (breaches.length === 0) return;
  return yield* new UpstreamSyncError({
    message: [
      `Lockfile scope gate (halt ④): the staged ${LOCKFILE_PATH} of ${input.tag} changes entries no ++ workspace package explains.`,
      indentLines(breaches),
    ].join("\n"),
  });
});

export const verifyUpstreamSync = Effect.fn("upstream-sync.verify")(function* (
  options: UpstreamSyncOptions,
) {
  const { cwd, tag } = yield* resolveContext(options);
  const state = yield* Effect.gen(function* () {
    const mergeState = yield* verifyMergeState(cwd, tag);
    yield* requireSeamRefresh(tag, mergeState.seamProblems);
    return mergeState;
  }).pipe(
    Effect.catchTags({
      UpstreamSyncError: (error) => {
        if (error.stops === undefined || options.events === undefined) return Effect.fail(error);
        return emitEvents(options, [haltOrReadyEvent(error.stops)]).pipe(
          Effect.flatMap(() => Effect.fail(error)),
        );
      },
    }),
  );
  yield* runGate(options, "projection-table-set", requireProjectionTableSet({ cwd, tag }));
  // The base registry pins the diff; the staged one carries the maintainer's clearing.
  const baseRegistry = yield* readRegistryAt(cwd, "HEAD");
  const stagedRegistry = yield* readStagedRegistry(cwd);
  const workflows = stagedRegistry.workflows ?? NO_REGISTRY_WORKFLOWS;
  yield* runGate(
    options,
    "replay-identity",
    requireReplayIdentity({ cwd, tag, registry: stagedRegistry }),
  );
  yield* runGate(
    options,
    "workflow",
    requireWorkflowGate(
      tag,
      yield* workflowGateIssues(
        cwd,
        { upstreamRef: baseRegistry.upstreamRef, targetRef: state.mergeHead },
        workflows,
      ),
    ),
  );
  yield* runGate(
    options,
    "identity-scan",
    requireIdentityGate({ cwd, tag, stagedTree: state.tree, registry: stagedRegistry }),
  );
  yield* runGate(
    options,
    "lockfile-scope",
    requireLockfileScope({ cwd, tag, registry: stagedRegistry, targetRef: state.mergeHead }),
  );
  yield* runGate(options, "i18n-overlay", requireI18nOverlay(cwd, tag));
  yield* runGate(options, "workflow-forge", requireForgeWorkflowsDisabled(cwd, workflows, options));
  yield* writeVerifiedMergeRecord(cwd, state);
  yield* emitEvents(options, [{ _tag: "syncReady" }]);
  yield* say(options, `Verified pending merge of ${tag} at ${state.mergeHead}.`);
  return { mergeHead: state.mergeHead };
});

// finish prints no gate lines, so only the machine reader gets gate results.
const finishGate = <A, E extends { readonly message: string; readonly detail?: string }, R>(
  options: UpstreamSyncOptions,
  gate: string,
  check: Effect.Effect<A, E, R>,
) => (options.events === "jsonl" ? runGate(options, gate, check) : check);

const requireVerifiedState = Effect.fn("upstream-sync.requireVerifiedState")(function* (input: {
  readonly tag: string;
  readonly record: Pick<VerifiedMergeRecord, "head" | "mergeHead" | "tree">;
  readonly state: Pick<VerifiedMergeRecord, "head" | "mergeHead" | "tree">;
}) {
  const { tag, record, state } = input;
  const drift: string[] = [];
  if (record.head !== state.head) drift.push(`HEAD moved from ${record.head} to ${state.head}`);
  if (record.mergeHead !== state.mergeHead)
    drift.push(`MERGE_HEAD changed from ${record.mergeHead} to ${state.mergeHead}`);
  if (record.tree !== state.tree)
    drift.push(`the staged tree changed from ${record.tree} to ${state.tree}`);
  if (drift.length === 0) return;
  const message = `The pending merge no longer matches the verified resolution: ${drift.join("; ")}. Run verify --tag ${tag} again before finish.`;
  return yield* new UpstreamSyncError({ message, detail: message });
});

export const finishUpstreamSync = Effect.fn("upstream-sync.finish")(function* (
  options: UpstreamSyncOptions,
) {
  const { cwd, tag } = yield* resolveContext(options);
  const state = yield* verifyMergeState(cwd, tag);
  yield* requireSeamRefresh(tag, state.seamProblems);
  const record = yield* readVerifiedMergeRecord(cwd, tag);

  yield* finishGate(options, "finish-state", requireVerifiedState({ tag, record, state }));

  yield* requireReplayIdentity({ cwd, tag, registry: yield* readStagedRegistry(cwd) });
  // Hooks off through an empty hooksPath: the commit must be the verified merge, not what a clone's hooks make of it.
  const commitOutput = yield* git(cwd, ["-c", "core.hooksPath=", "commit", "--no-edit"]);

  // On mismatch the record stays, so a later finish cannot hide the drift. rev-list lists every
  // parent, rejecting octopus merges that a HEAD^1/HEAD^2-only check would pass.
  const parentsLine = (yield* git(cwd, ["rev-list", "--parents", "-n", "1", "HEAD"])).trim();
  const [commitHead, ...commitParents] = parentsLine.split(/\s+/);
  const commitTree = (yield* git(cwd, ["rev-parse", "--verify", "HEAD^{tree}"])).trim();
  const isVerifiedCommit =
    commitParents.length === 2 &&
    commitParents[0] === record.head &&
    commitParents[1] === record.mergeHead &&
    commitTree === record.tree;
  const mismatchMessage = `The commit ${commitHead} is not the verified merge of ${tag} (expected parents ${record.head} and ${record.mergeHead} with tree ${record.tree}). Inspect the repository before retrying.`;
  const commitMismatch = isVerifiedCommit
    ? Effect.void
    : Effect.fail(new UpstreamSyncError({ message: mismatchMessage, detail: mismatchMessage }));
  yield* finishGate(options, "finish-commit", commitMismatch);

  yield* clearVerifiedMergeRecord(cwd);
  yield* clearResolverRecord(cwd);
  yield* say(options, commitOutput.trimEnd() || `Created merge commit for ${tag}.`);
});

// Additive real-merge validation for designated sync PRs (#50). Metadata is
// validated before any git work; the head must be the exact two-parent merge
// of the current PR base and the namespaced upstream tag commit.
const SYNC_BRANCH_PREFIX = "sync/upstream-";

export function parseSyncBranchTag(headRef: string): string | undefined {
  if (!headRef.startsWith(SYNC_BRANCH_PREFIX)) return undefined;
  const tag = headRef.slice(SYNC_BRANCH_PREFIX.length);
  return parseUpstreamTag(tag) === undefined ? undefined : tag;
}

export interface SyncPullRequestMetadata {
  readonly prNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly baseRepo: string;
  readonly baseRef: string;
  readonly headRepo: string;
  readonly headRef: string;
}

export function validateSyncPullRequestMetadata(metadata: SyncPullRequestMetadata): {
  tag: string | undefined;
  problems: Array<string>;
} {
  const problems: Array<string> = [];
  if (!Number.isInteger(metadata.prNumber) || metadata.prNumber <= 0) {
    problems.push("the PR number must be a positive integer");
  }
  for (const [label, value] of [
    ["head SHA", metadata.headSha],
    ["base SHA", metadata.baseSha],
  ] as const) {
    if (!FULL_OBJECT_SHA_PATTERN.test(value)) {
      problems.push(`the ${label} ${jsonText(value)} must be a full lowercase hex object SHA`);
    }
  }
  if (metadata.baseRepo.toLowerCase() !== EXPECTED_REMOTES.origin.toLowerCase()) {
    problems.push(
      `the base repository must be ${EXPECTED_REMOTES.origin}, got ${jsonText(metadata.baseRepo)}`,
    );
  }
  if (metadata.baseRef !== "main") {
    problems.push(`the base branch must be main, got ${jsonText(metadata.baseRef)}`);
  }
  if (metadata.headRepo.toLowerCase() !== metadata.baseRepo.toLowerCase()) {
    problems.push(`a fork head (${jsonText(metadata.headRepo)}) can never be a designated sync PR`);
  }
  const tag = parseSyncBranchTag(metadata.headRef);
  if (tag === undefined) {
    problems.push(
      `the head branch ${jsonText(metadata.headRef)} is not exactly ${SYNC_BRANCH_PREFIX}vX.Y.Z`,
    );
  }
  return problems.length > 0 ? { tag: undefined, problems } : { tag, problems };
}

export interface ValidateMergeOptions extends SyncPullRequestMetadata {
  readonly cwd: string;
}

export const validateUpstreamSyncMerge = Effect.fn("upstream-sync.validateMerge")(function* (
  options: ValidateMergeOptions,
) {
  const path = yield* Path.Path;
  const cwd = path.resolve(options.cwd);
  const { tag, problems } = validateSyncPullRequestMetadata(options);
  if (problems.length > 0 || tag === undefined) {
    return yield* new UpstreamSyncError({
      message: `The sync PR metadata is invalid:\n${indentLines(problems)}`,
    });
  }
  yield* requireExpectedRemotes(cwd);

  const prRef = `${UPSTREAM_RELEASE_REF_PREFIX}pr/${options.prNumber}`;
  yield* git(cwd, [
    "fetch",
    "--no-recurse-submodules",
    "--no-tags",
    "origin",
    `+refs/pull/${options.prNumber}/head:${prRef}`,
  ]);
  const identity = yield* readCommitIdentity(cwd, prRef);
  if (identity.commit !== options.headSha) {
    return yield* new UpstreamSyncError({
      message: `The fetched PR head ${identity.commit} does not match the payload SHA ${options.headSha}.`,
    });
  }

  const upstreamSha = yield* fetchUpstreamTagNamespaced(cwd, tag);
  if (
    identity.parents.length !== 2 ||
    identity.parents[0] !== options.baseSha ||
    identity.parents[1] !== upstreamSha
  ) {
    return yield* new UpstreamSyncError({
      message: `The PR head ${identity.commit} has parents [${identity.parents.join(
        ", ",
      )}], expected exactly the current PR base ${options.baseSha} first and ${tag} (${upstreamSha}) second. Squash, single-parent, swapped, octopus, stale-base, and moved-tag merges are rejected.`,
    });
  }

  // Upstream parent only, as verify does: the fork parent's diff includes upstream's
  // own vendored whitespace and marker-like lines.
  const patch = yield* git(cwd, [
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--unified=0",
    upstreamSha,
    identity.commit,
    "--",
  ]);
  const markers = findAddedConflictMarkers(patch);
  if (markers.length > 0) {
    return yield* new UpstreamSyncError({
      message: `Conflict markers were added against ${tag} (${upstreamSha}):\n${indentLines(markers)}`,
    });
  }
  const checkArgs = ["diff", "--no-color", "--check", upstreamSha, identity.commit, "--"];
  const check = yield* runGit(cwd, checkArgs);
  if (check.exitCode !== 0) {
    return yield* new GitCommandError({ args: checkArgs, ...check });
  }

  yield* Console.log(
    `Validated the sync merge ${identity.commit} of ${tag} (${upstreamSha}) onto ${options.baseSha}.`,
  );
  return { headSha: identity.commit, tag, upstreamSha };
});

export const nextUpstreamForkTag = Effect.fn("upstream-sync.nextTag")(function* (
  options: UpstreamSyncOptions,
) {
  const { cwd, tag } = yield* resolveContext(options);
  const localTags = parseLines(yield* git(cwd, ["tag", "--list", `${tag}-fork.*`]));
  const originTags = parseLsRemoteTags(
    yield* git(cwd, ["ls-remote", "--tags", "--refs", "origin"]),
  );
  const next = nextForkTag(tag, [...localTags, ...originTags]);
  yield* Console.log(next);
  return next;
});

export interface DryRunOptions {
  readonly tag: string;
  readonly cwd: string;
  readonly baseRef?: string | undefined;
  readonly reportPath?: string | undefined;
  readonly summaryPath?: string | undefined;
  readonly githubOutput: boolean;
  // Test seam; production always computes the surface with the trusted detector.
  readonly windowsPackages?: ReadonlyArray<string> | undefined;
  readonly events?: "jsonl" | undefined;
}

export interface ReplayDryRunOptions {
  readonly tag: string;
  readonly cwd: string;
  readonly baseSha: string;
  readonly upstreamSha: string;
  readonly expectedTree: string;
}

interface DryRunDraft {
  requestedTag: string;
  tag: string | null;
  baseSha: string | null;
  mergeBaseSha: string | null;
  upstreamSha: string | null;
  mergeCommit: string | null;
  tree: string | null;
  // The merge commit's tree the lanes replay; unlike `tree` it is never withheld.
  replayTree: string | null;
  status: DryRunStatus;
  incomingPaths: Array<string>;
  impact: ImpactReport | null;
  conflicts: Array<DryRunConflictEntry>;
  seamRefreshProblems: Array<string>;
  windowsPackages: Array<string>;
  legacyEntries: { before: number; after: number } | undefined;
  workflowGate: Array<string>;
  resolver: ResolverReport | undefined;
  stats: SyncStatsResult | undefined;
}

const emptyDryRunDraft = (requestedTag: string): DryRunDraft => ({
  requestedTag,
  tag: null,
  baseSha: null,
  mergeBaseSha: null,
  upstreamSha: null,
  mergeCommit: null,
  tree: null,
  replayTree: null,
  status: "error",
  incomingPaths: [],
  impact: null,
  conflicts: [],
  seamRefreshProblems: [],
  windowsPackages: [],
  legacyEntries: undefined,
  workflowGate: [],
  resolver: undefined,
  stats: undefined,
});

const draftReport = (draft: DryRunDraft): DryRunReport => ({
  schemaVersion: DRY_RUN_REPORT_SCHEMA_VERSION,
  requestedTag: draft.requestedTag,
  tag: draft.tag,
  baseSha: draft.baseSha,
  mergeBaseSha: draft.mergeBaseSha,
  upstreamSha: draft.upstreamSha,
  mergeCommit: draft.mergeCommit,
  tree: draft.tree,
  status: draft.status,
  incomingPaths: [...draft.incomingPaths],
  impact: draft.impact,
  conflicts: draft.conflicts.map((conflict) => ({ ...conflict, stages: [...conflict.stages] })),
  seamRefreshProblems: [...draft.seamRefreshProblems],
  windowsPackages: [...draft.windowsPackages],
  ...(draft.legacyEntries === undefined ? {} : { legacyEntries: draft.legacyEntries }),
  workflowGate: [...draft.workflowGate],
  ...(draft.resolver === undefined ? {} : { resolver: draft.resolver }),
  ...(draft.stats === undefined
    ? {}
    : { rates: draft.stats.rates, gateHalts: draft.stats.gateHalts, signals: draft.stats.signals }),
});

const resolveDryRunContext = Effect.fn("upstream-sync.resolveDryRunContext")(function* (
  cwdOption: string,
) {
  const path = yield* Path.Path;
  const cwd = path.resolve(cwdOption);
  yield* requireExpectedRemotes(cwd);
  const status = yield* git(cwd, ["status", "--porcelain=v1", "--untracked-files=all"]);
  if (status.length > 0) {
    return yield* new UpstreamSyncError({
      message: `The working tree must be clean before a dry run:\n${status.trimEnd()}`,
    });
  }
  return cwd;
});

const fetchUpstreamTagNamespaced = Effect.fn("upstream-sync.fetchUpstreamTagNamespaced")(function* (
  cwd: string,
  tag: string,
) {
  const releaseRef = upstreamReleaseRef(tag);
  // --no-tags and a namespaced refspec: a dry run must never write refs/tags/*.
  yield* git(cwd, [
    "fetch",
    "--no-recurse-submodules",
    "--no-tags",
    UPSTREAM_URL,
    `+${TAG_REF_PREFIX}${tag}:${releaseRef}`,
  ]);
  return (yield* git(cwd, ["rev-parse", "--verify", `${releaseRef}^{commit}`])).trim();
});

// Hooks off through an empty hooksPath; the merge target is always an immutable SHA.
const detachedMergeArgs = (message: string, upstreamSha: string): Array<string> => [
  "-c",
  "core.hooksPath=",
  "merge",
  "--no-commit",
  "--no-ff",
  "--no-edit",
  "-m",
  message,
  upstreamSha,
];

const unmergedPathsOf = Effect.fn("upstream-sync.unmergedPathsOf")(function* (cwd: string) {
  return parseNullSeparated(
    yield* git(cwd, ["diff", "--name-only", "--diff-filter=U", "-z", "--"]),
  );
});

const commitDetachedMerge = Effect.fn("upstream-sync.commitDetachedMerge")(function* (cwd: string) {
  yield* git(cwd, ["-c", "core.hooksPath=", "commit", "--no-gpg-sign", "--no-edit"]);
});

const readCommitIdentity = Effect.fn("upstream-sync.readCommitIdentity")(function* (
  cwd: string,
  ref = "HEAD",
) {
  const parentsLine = (yield* git(cwd, ["rev-list", "--parents", "-n", "1", ref])).trim();
  const [commit, ...parents] = parentsLine.split(/\s+/);
  const tree = (yield* git(cwd, ["rev-parse", "--verify", `${ref}^{tree}`])).trim();
  return { commit: commit ?? "", parents, tree };
});

const validateWindowsPackageDirs = Effect.fn("upstream-sync.validateWindowsPackageDirs")(function* (
  cwd: string,
  dirs: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const dir of dirs) {
    const info = yield* fs.stat(path.join(cwd, dir)).pipe(
      Effect.mapError(
        (cause) =>
          new UpstreamSyncError({
            message: `Windows package directory ${dir} is missing from the merged tree: ${cause.message}`,
          }),
      ),
    );
    if (info.type !== "Directory") {
      return yield* new UpstreamSyncError({
        message: `Windows package path ${dir} is not a directory in the merged tree.`,
      });
    }
  }
  return [...dirs];
});

export const computeFullWindowsPackages = Effect.fn("upstream-sync.computeFullWindowsPackages")(
  function* (cwd: string) {
    // ci-changes resolves the workspace from its own repository root, so the
    // result is only trustworthy when cwd is that root; the directory check enforces it.
    const selected = yield* Effect.try({
      try: () => decide([], readWorkspace(), true).outputs.windows_packages,
      catch: (cause) =>
        new UpstreamSyncError({
          message: `Failed to compute the Windows package surface: ${String(cause)}`,
        }),
    });
    const dirs = selected.split(/\s+/).filter((dir) => dir.length > 0);
    if (dirs.length === 0) {
      return yield* new UpstreamSyncError({
        message: "The trusted change detector selected no Windows packages.",
      });
    }
    return yield* validateWindowsPackageDirs(cwd, dirs);
  },
);

const asSyncError = (cause: { readonly message: string }): UpstreamSyncError =>
  new UpstreamSyncError({ message: cause.message });

const readRegistryAt = Effect.fn("upstream-sync.readRegistryAt")(function* (
  cwd: string,
  ref: string,
) {
  const text = yield* readFileAt(cwd, ref, SEAM_REGISTRY_PATH).pipe(Effect.mapError(asSyncError));
  if (Option.isNone(text)) {
    return yield* new UpstreamSyncError({
      message: `${SEAM_REGISTRY_PATH} does not exist at ${ref}; the impact report needs the registry of the fork base.`,
    });
  }
  return yield* parseSeamRegistry(text.value).pipe(Effect.mapError(asSyncError));
});

const CONFLICT_HUNK_START = /^<{7}(?:[\t ].*)?$/;

// Conflicted paths of a trial merge with the hunk count of each. A
// modify/delete conflict leaves no markers and counts 0 hunks.
const mergeTreeConflicts = Effect.fn("upstream-sync.mergeTreeConflicts")(function* (
  cwd: string,
  forkSha: string,
  targetSha: string,
) {
  const args = ["merge-tree", "--write-tree", "--name-only", "-z", forkSha, targetSha];
  const result = yield* runGit(cwd, args);
  if (result.exitCode > 1) return yield* new GitCommandError({ args, ...result });
  const conflicts = new Map<string, number>();
  if (result.exitCode === 0) return conflicts;

  const [tree = "", ...rest] = result.stdout.split("\0");
  const end = rest.indexOf("");
  for (const path of end === -1 ? rest : rest.slice(0, end)) {
    const merged = yield* runGit(cwd, ["show", `${tree}:${path}`]);
    const hunks =
      merged.exitCode === 0
        ? merged.stdout.split(/\r?\n/).filter((line) => CONFLICT_HUNK_START.test(line)).length
        : 0;
    conflicts.set(path, hunks);
  }
  return conflicts;
});

type RegionComparison =
  | { readonly state: "same" | "missing" | "ambiguous" | "file-deleted" }
  | { readonly state: "changed"; readonly before: string; readonly after: string };

const regionProblem = (
  lookups: ReadonlyArray<RegionLookup>,
): "missing" | "ambiguous" | undefined => {
  if (lookups.some((lookup) => lookup._tag === "Missing")) return "missing";
  if (lookups.some((lookup) => lookup._tag === "Ambiguous")) return "ambiguous";
  return undefined;
};

function compareRegion(
  path: string,
  anchor: SeamAnchor,
  atRef: Option.Option<string>,
  atTarget: Option.Option<string>,
): RegionComparison {
  if (Option.isNone(atTarget)) return { state: "file-deleted" };
  if (Option.isNone(atRef)) return { state: "missing" };
  const before = locateRegion(path, atRef.value, anchor);
  const after = locateRegion(path, atTarget.value, anchor);
  if (before._tag !== "Found" || after._tag !== "Found") {
    return { state: regionProblem([before, after]) ?? "missing" };
  }
  const normalizedBefore = normalizeRegion(before.text);
  const normalizedAfter = normalizeRegion(after.text);
  if (normalizedBefore === normalizedAfter) return { state: "same" };
  return { state: "changed", before: normalizedBefore, after: normalizedAfter };
}

const MAX_REGION_DIFF_LINES = 80;

// Upstream's diff of one region, via temp files so nothing enters the object database.
const diffRegions = Effect.fn("upstream-sync.diffRegions")(function* (
  before: string,
  after: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs
    .makeTempDirectoryScoped({ prefix: "upstream-sync-region-" })
    .pipe(Effect.mapError(asSyncError));
  yield* fs
    .writeFileString(path.join(dir, "before"), `${before}\n`)
    .pipe(Effect.mapError(asSyncError));
  yield* fs
    .writeFileString(path.join(dir, "after"), `${after}\n`)
    .pipe(Effect.mapError(asSyncError));
  const args = ["diff", "--no-index", "--no-color", "--no-ext-diff", "--", "before", "after"];
  const result = yield* runGit(dir, args);
  if (result.exitCode > 1) return yield* new GitCommandError({ args, ...result });
  const lines = result.stdout.split(/\r?\n/);
  const hunks = lines.slice(
    Math.max(
      0,
      lines.findIndex((line) => line.startsWith("@@")),
    ),
  );
  while (hunks.at(-1) === "") hunks.pop();
  if (hunks.length <= MAX_REGION_DIFF_LINES) return hunks.join("\n");
  const omitted = hunks.length - MAX_REGION_DIFF_LINES;
  return [...hunks.slice(0, MAX_REGION_DIFF_LINES), `… ${omitted} more lines`].join("\n");
}, Effect.scoped);

const ANCHOR_LOST_STATES: ReadonlySet<SeamState> = new Set(["changed", "missing", "ambiguous"]);
const COMMIT_SHA_DISPLAY_LENGTH = 7;
const COMMIT_LIST_LIMIT = 5;
const ADD_ADD_BASE_STAGE = 1;
const ADD_ADD_RENAME_FLAG = 5;
const SIBLING_CHANGED_FLAG = 6;
const EXPORT_SOURCE_PATHSPECS = [
  "*.ts",
  "*.tsx",
  "*.mts",
  "*.cts",
  "*.js",
  "*.jsx",
  "*.mjs",
  "*.cjs",
];
const EXPORT_SOURCE_PATH = /\.[cm]?[jt]sx?$/;
const EXPORT_DECLARATION_SOURCE =
  "export (?:default )?(?:async )?(?:function|const|let|class|interface|type|enum) ([A-Za-z_$][\\w$]*)";
const ADDED_EXPORT_LINE = new RegExp(`^\\+${EXPORT_DECLARATION_SOURCE}`);
const EXPORT_LINE = new RegExp(`^${EXPORT_DECLARATION_SOURCE}`, "gm");
const COMMIT_RECORD_START = "\u0001";
const CONVERGENCE_KIND_ORDER = ["add-add", "override-anchor", "export-name", "registry-commits"];

export interface UpstreamCommit {
  readonly sha: string;
  readonly paths: ReadonlyArray<string>;
}

export interface ExportedName {
  readonly name: string;
  readonly path: string;
}

export interface SyncStatsFacts {
  readonly registry: SeamRegistry;
  readonly incomingPaths: ReadonlyArray<string>;
  readonly impact: ImpactReport | null;
  readonly conflicts: ReadonlyArray<DryRunConflictEntry>;
  readonly resolver: ResolverReport | undefined;
  readonly workflowHalts: ReadonlyArray<{ readonly path: string; readonly reason: string }>;
  readonly commits: ReadonlyArray<UpstreamCommit>;
  readonly upstreamExports: ReadonlyArray<ExportedName>;
  readonly plusplusExports: ReadonlyArray<ExportedName>;
}

export interface SyncStatsResult {
  readonly rates: SyncRates;
  readonly gateHalts: Array<GateHalt>;
  readonly signals: SyncSignals;
}

// A ++-owned path is one the registry lists (seam, legacy row or sibling ++ file).
function plusplusOwnedPaths(registry: SeamRegistry): Set<string> {
  return new Set([
    ...Object.keys(registry.files),
    ...registry.siblings.map((sibling) => sibling.plusplus),
  ]);
}

const stopPaths = (stop: ResolverReport["stops"][number]): ReadonlyArray<string> =>
  stop.paths ?? (stop.path === undefined ? [] : [stop.path]);

const featureConflictPathsOf = (feature: ImpactReport["features"][number]): Array<string> => [
  ...feature.seams.filter((seam) => seam.conflict).map((seam) => seam.path),
  ...feature.siblings.filter((sibling) => sibling.conflict).map((sibling) => sibling.upstream),
];

function conflictedPathsOf(facts: SyncStatsFacts): Set<string> {
  return new Set([
    ...facts.conflicts.map((conflict) => conflict.path),
    ...(facts.impact?.features ?? []).flatMap(featureConflictPathsOf),
    ...(facts.impact?.legacyTouched ?? []).filter((entry) => entry.conflict).map((e) => e.path),
    ...(facts.impact?.unregisteredConflicts ?? []).map((entry) => entry.path),
  ]);
}

function stoppedPathsOf(facts: SyncStatsFacts): Set<string> {
  return new Set([
    ...(facts.resolver?.stops ?? []).flatMap(stopPaths),
    ...facts.workflowHalts.map((halt) => halt.path),
  ]);
}

const ratePair = (hit: number, total: number) => ({ hit, total });

const seamEntriesOf = (registry: SeamRegistry) =>
  Object.entries(registry.files).flatMap(([path, entry]) =>
    "legacy" in entry ? [] : entry.seams.map((seam) => ({ path, seam })),
  );

// An event is one seam group (or a seam without a group alone) upstream touched, deduplicated by
// its path set, or one upstream commit touching no seam path; each counts once, as a hit when any
// of its paths conflicted or stopped.
function eventPaths(facts: SyncStatsFacts): Array<ReadonlyArray<string>> {
  const incoming = new Set(facts.incomingPaths);
  const seamEntries = seamEntriesOf(facts.registry);
  const seamPaths = new Set(seamEntries.map((entry) => entry.path));
  const pathsByEvent = new Map<string, Set<string>>();
  for (const { path, seam } of seamEntries.filter((entry) => incoming.has(entry.path))) {
    const key = seam.group === undefined ? `seam:${path}#${seam.id}` : `group:${seam.group}`;
    pathsByEvent.set(key, (pathsByEvent.get(key) ?? new Set<string>()).add(path));
  }
  const seamEvents = new Map<string, ReadonlyArray<string>>();
  for (const paths of pathsByEvent.values()) {
    const sorted = [...paths].sort(compareText);
    seamEvents.set(sorted.join("\0"), sorted);
  }
  const commitEvents = facts.commits
    .filter((commit) => !commit.paths.some((path) => seamPaths.has(path)))
    .map((commit) => commit.paths);
  return [...seamEvents.values(), ...commitEvents];
}

function ratesOf(facts: SyncStatsFacts): SyncRates {
  const problemPaths = new Set([...conflictedPathsOf(facts), ...stoppedPathsOf(facts)]);
  const touchedFiles = facts.incomingPaths.filter((path) =>
    Object.hasOwn(facts.registry.files, path),
  );
  const events = eventPaths(facts);
  const hadStop = (facts.resolver?.stops.length ?? 0) > 0 || facts.workflowHalts.length > 0;
  const syncHit = problemPaths.size > 0 || facts.conflicts.length > 0 || hadStop ? 1 : 0;
  return {
    unit: ratePair(
      touchedFiles.filter((path) => problemPaths.has(path)).length,
      touchedFiles.length,
    ),
    event: ratePair(
      events.filter((paths) => paths.some((path) => problemPaths.has(path))).length,
      events.length,
    ),
    sync: ratePair(syncHit, 1),
  };
}

function gateHaltsOf(facts: SyncStatsFacts): Array<GateHalt> {
  const owned = plusplusOwnedPaths(facts.registry);
  const resolverHalts = (facts.resolver?.stops ?? []).flatMap((stop) =>
    stopPaths(stop).map((path) => ({ stop: stop.stop, path, reason: stop.reason })),
  );
  const workflowHalts = facts.workflowHalts.map((halt) => ({
    stop: GATE_FAILED_STOP,
    path: halt.path,
    reason: halt.reason,
  }));
  return [...resolverHalts, ...workflowHalts].filter((halt) => owned.has(halt.path));
}

type ConvergenceSignal = SyncSignals["convergence"][number];

function addAddSignals(facts: SyncStatsFacts): Array<ConvergenceSignal> {
  const owned = plusplusOwnedPaths(facts.registry);
  const fromStages = facts.conflicts
    .filter((conflict) => owned.has(conflict.path) && !conflict.stages.includes(ADD_ADD_BASE_STAGE))
    .map((conflict) => ({
      kind: "add-add" as const,
      path: conflict.path,
      detail: "add/add conflict: upstream added a file at a ++ path",
    }));
  const fromFlags = (facts.resolver?.paths ?? [])
    .filter((entry) => entry.flags?.includes(ADD_ADD_RENAME_FLAG) === true)
    .map((entry) => ({
      kind: "add-add" as const,
      path: entry.path,
      detail: "add/add: the ++ file was moved aside for upstream's file",
    }));
  return [...fromStages, ...fromFlags].filter(
    (signal, index, all) => all.findIndex((other) => other.path === signal.path) === index,
  );
}

function overrideAnchorSignals(facts: SyncStatsFacts): Array<ConvergenceSignal> {
  return (facts.impact?.features ?? []).flatMap((feature) =>
    feature.seams
      .filter((seam) => seam.mechanism === "override" && ANCHOR_LOST_STATES.has(seam.state))
      .map((seam) => ({
        kind: "override-anchor" as const,
        path: seam.path,
        feature: feature.feature,
        detail: `override ${seam.id}: anchor ${seam.state}`,
      })),
  );
}

function exportNameSignals(facts: SyncStatsFacts): Array<ConvergenceSignal> {
  const owners = new Map<string, Array<string>>();
  for (const { name, path } of facts.plusplusExports) {
    owners.set(name, [...(owners.get(name) ?? []), path]);
  }
  const signals = new Map<string, ConvergenceSignal>();
  for (const { name, path } of facts.upstreamExports) {
    const owner = owners.get(name)?.find((candidate) => candidate !== path);
    if (owner === undefined) continue;
    signals.set(`${name}\0${path}`, {
      kind: "export-name",
      path,
      detail: `upstream adds export ${name}; ++ already exports it from ${owner}`,
    });
  }
  return [...signals.values()];
}

function registryCommitSignals(facts: SyncStatsFacts): Array<ConvergenceSignal> {
  const pathsByFeature = new Map<string, Set<string>>();
  const listed = (feature: string, path: string) =>
    pathsByFeature.set(feature, (pathsByFeature.get(feature) ?? new Set<string>()).add(path));
  for (const [path, entry] of Object.entries(facts.registry.files)) {
    if ("legacy" in entry) continue;
    for (const seam of entry.seams) listed(seam.feature, path);
  }
  for (const sibling of facts.registry.siblings) listed(sibling.feature, sibling.upstream);
  return [...pathsByFeature].flatMap(([feature, paths]) => {
    const shas = facts.commits
      .filter((commit) => commit.paths.some((path) => paths.has(path)))
      .map((commit) => commit.sha.slice(0, COMMIT_SHA_DISPLAY_LENGTH));
    if (shas.length === 0) return [];
    const more = shas.length > COMMIT_LIST_LIMIT ? ` +${shas.length - COMMIT_LIST_LIMIT} more` : "";
    return [
      {
        kind: "registry-commits" as const,
        feature,
        detail: `${shas.length} upstream commit(s) touch its files: ${shas.slice(0, COMMIT_LIST_LIMIT).join(" ")}${more}`,
      },
    ];
  });
}

const convergenceOrder = (signal: ConvergenceSignal): string =>
  [
    String(CONVERGENCE_KIND_ORDER.indexOf(signal.kind)),
    signal.feature ?? "",
    signal.path ?? "",
    signal.detail,
  ].join("\0");

type DriftEntry = SyncSignals["drift"][number];

const siblingDriftOf = (facts: SyncStatsFacts): Array<DriftEntry> =>
  (facts.impact?.features ?? [])
    .flatMap((feature) => feature.siblings)
    .filter((sibling) => sibling.state !== "same")
    .map((sibling) => ({
      upstream: sibling.upstream,
      plusplus: sibling.plusplus,
      state: sibling.state,
    }));

const flaggedDriftOf = (facts: SyncStatsFacts): Array<DriftEntry> => {
  const flagged = new Set(
    (facts.resolver?.paths ?? [])
      .filter((entry) => entry.flags?.includes(SIBLING_CHANGED_FLAG) === true)
      .map((entry) => entry.path),
  );
  return facts.registry.siblings
    .filter((sibling) => flagged.has(sibling.upstream))
    .map((sibling) => ({
      upstream: sibling.upstream,
      plusplus: sibling.plusplus,
      state: "changed" as const,
    }));
};

function driftOf(facts: SyncStatsFacts): SyncSignals["drift"] {
  const drift = new Map<string, DriftEntry>();
  for (const entry of [...flaggedDriftOf(facts), ...siblingDriftOf(facts)]) {
    drift.set(`${entry.upstream}\0${entry.plusplus}`, entry);
  }
  return [...drift.values()].sort((a, b) =>
    compareText(`${a.upstream}\0${a.plusplus}`, `${b.upstream}\0${b.plusplus}`),
  );
}

export function computeSyncStats(facts: SyncStatsFacts): SyncStatsResult {
  const convergence = [
    ...addAddSignals(facts),
    ...overrideAnchorSignals(facts),
    ...exportNameSignals(facts),
    ...registryCommitSignals(facts),
  ].sort((a, b) => compareText(convergenceOrder(a), convergenceOrder(b)));
  return {
    rates: ratesOf(facts),
    gateHalts: gateHaltsOf(facts),
    signals: { convergence, drift: driftOf(facts) },
  };
}

export function parseCommitPaths(output: string): Array<UpstreamCommit> {
  return output
    .split(COMMIT_RECORD_START)
    .filter((record) => record.length > 0)
    .map((record) => {
      const [sha = "", ...rest] = record.split("\0");
      return {
        sha,
        paths: rest.map((path) => path.replace(/^\n/, "")).filter((path) => path.length > 0),
      };
    });
}

export function parseAddedExports(diff: string): Array<ExportedName> {
  const added: Array<ExportedName> = [];
  let path: string | undefined;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("+++ ")) {
      const target = line.slice("+++ ".length).replace(/\t.*$/, "");
      path = target.startsWith("b/") ? target.slice("b/".length) : undefined;
      continue;
    }
    const name = ADDED_EXPORT_LINE.exec(line)?.[1];
    if (name !== undefined && path !== undefined) added.push({ name, path });
  }
  return added;
}

export const exportedNamesOf = (path: string, text: string): Array<ExportedName> =>
  [...text.matchAll(EXPORT_LINE)].flatMap((match) =>
    match[1] === undefined ? [] : [{ name: match[1], path }],
  );

const upstreamCommitsOf = Effect.fn("upstream-sync.upstreamCommitsOf")(function* (
  cwd: string,
  range: { readonly mergeBaseSha: string; readonly upstreamSha: string },
) {
  return parseCommitPaths(
    yield* git(cwd, [
      "log",
      "--no-merges",
      "--no-renames",
      "--name-only",
      "-z",
      `--format=${COMMIT_RECORD_START}%H`,
      `${range.mergeBaseSha}..${range.upstreamSha}`,
      "--",
    ]),
  );
});

const upstreamAddedExports = Effect.fn("upstream-sync.upstreamAddedExports")(function* (
  cwd: string,
  range: { readonly mergeBaseSha: string; readonly upstreamSha: string },
) {
  return parseAddedExports(
    yield* git(cwd, [
      "-c",
      "core.quotePath=false",
      "diff",
      "-U0",
      "--no-color",
      "--no-ext-diff",
      "--no-renames",
      range.mergeBaseSha,
      range.upstreamSha,
      "--",
      ...EXPORT_SOURCE_PATHSPECS,
    ]),
  );
});

const plusplusExportsAt = Effect.fn("upstream-sync.plusplusExportsAt")(function* (
  cwd: string,
  input: { readonly registry: SeamRegistry; readonly baseSha: string },
) {
  const blobs = yield* treeBlobs(cwd, input.baseSha);
  const forkAdded = parseNullSeparated(
    yield* git(cwd, [
      "diff",
      "--name-only",
      "--no-renames",
      "--diff-filter=A",
      "-z",
      input.registry.upstreamRef,
      input.baseSha,
      "--",
    ]),
  );
  const owned = forkAdded.filter((path) => EXPORT_SOURCE_PATH.test(path) && blobs.has(path));
  const texts = yield* readBlobTexts(cwd, [
    ...new Set(owned.map((path) => blobs.get(path)).filter((sha) => sha !== undefined)),
  ]);
  return owned.flatMap((path) => exportedNamesOf(path, texts.get(blobs.get(path) ?? "") ?? ""));
});

export interface SyncStatsInput {
  readonly registry: SeamRegistry;
  readonly baseSha: string;
  readonly mergeBaseSha: string;
  readonly upstreamSha: string;
  readonly incomingPaths: ReadonlyArray<string>;
  readonly impact: ImpactReport | null;
  readonly conflicts: ReadonlyArray<DryRunConflictEntry>;
  readonly resolver: ResolverReport | undefined;
  readonly workflowIssues: ReadonlyArray<WorkflowGateIssue>;
}

// The one place the dry-run report and the sync-stats sidecar get their numbers from.
const syncStatsOf = Effect.fn("upstream-sync.syncStatsOf")(function* (
  cwd: string,
  input: SyncStatsInput,
) {
  const range = { mergeBaseSha: input.mergeBaseSha, upstreamSha: input.upstreamSha };
  return computeSyncStats({
    registry: input.registry,
    incomingPaths: input.incomingPaths,
    impact: input.impact,
    conflicts: input.conflicts,
    resolver: input.resolver,
    workflowHalts: input.workflowIssues.map((issue) => ({
      path: `${WORKFLOWS_DIRECTORY}/${issue.file}`,
      reason: issue.reason,
    })),
    commits: yield* upstreamCommitsOf(cwd, range),
    upstreamExports: yield* upstreamAddedExports(cwd, range),
    plusplusExports: yield* plusplusExportsAt(cwd, input),
  });
});

// The sidecar records the stops and conflicts prepare raised, read back from the resolver record;
// a record without them (older prepare) falls back to the stops a fresh classification raises.
const syncStatsEntryOf = Effect.fn("upstream-sync.syncStatsEntryOf")(function* (
  cwd: string,
  input: { readonly registry: SeamRegistry; readonly tag: string; readonly upstreamSha: string },
) {
  const { registry, tag, upstreamSha } = input;
  const baseSha = (yield* git(cwd, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  const mergeBaseSha = (yield* git(cwd, ["merge-base", baseSha, upstreamSha])).trim();
  const decisions = yield* classifyUpstreamPaths(cwd, { registry, targetRef: upstreamSha });
  const recorded = yield* readResolverRecordIfPresent(cwd, tag);
  const stops = recorded?.stops ?? mergeStops(decisions.flatMap((entry) => entry.stops));
  const workflowIssues = yield* workflowGateIssues(
    cwd,
    { upstreamRef: registry.upstreamRef, targetRef: upstreamSha },
    registry.workflows,
  );
  const stats = yield* syncStatsOf(cwd, {
    registry,
    baseSha,
    mergeBaseSha,
    upstreamSha,
    incomingPaths: parseNullSeparated(
      yield* git(cwd, [
        "diff",
        "--name-only",
        "--no-renames",
        "-z",
        `${mergeBaseSha}...${upstreamSha}`,
        "--",
      ]),
    ),
    impact: yield* buildImpactReport({ cwd, registry, forkSha: baseSha, targetSha: upstreamSha }),
    conflicts: recorded?.conflicts ?? [],
    resolver: resolverReportOf(decisions, stops),
    workflowIssues,
  });
  const entry: SyncStatsEntry = {
    tag,
    upstreamRef: upstreamSha,
    rates: stats.rates,
    stops: [
      ...stops.flatMap((stop) => {
        const paths = stopPaths(stop);
        if (paths.length === 0) return [{ stop: stop.stop, reason: stop.reason }];
        return paths.map((path) => ({ stop: stop.stop, path, reason: stop.reason }));
      }),
      ...workflowIssues.map((issue) => ({
        stop: GATE_FAILED_STOP,
        path: `${WORKFLOWS_DIRECTORY}/${issue.file}`,
        reason: issue.reason,
      })),
    ],
    gateHalts: stats.gateHalts,
    signals: stats.signals,
  };
  return entry;
});

const countLegacyEntries = (registry: SeamRegistry): number =>
  Object.values(registry.files).filter((entry) => "legacy" in entry).length;

const seamsOfFeature = (
  registry: SeamRegistry,
  featureId: string,
): Array<{ path: string; seam: Seam }> =>
  Object.entries(registry.files).flatMap(([path, entry]) =>
    "legacy" in entry
      ? []
      : entry.seams.filter((seam) => seam.feature === featureId).map((seam) => ({ path, seam })),
  );

export const buildImpactReport = Effect.fn("upstream-sync.buildImpactReport")(function* (input: {
  readonly cwd: string;
  readonly registry: SeamRegistry;
  readonly forkSha: string;
  readonly targetSha: string;
}) {
  const { cwd, registry, forkSha, targetSha } = input;
  const conflicts = yield* mergeTreeConflicts(cwd, forkSha, targetSha);

  const sources = new Map<string, readonly [Option.Option<string>, Option.Option<string>]>();
  const sourcesOf = Effect.fn("upstream-sync.impactSources")(function* (path: string) {
    const cached = sources.get(path);
    if (cached !== undefined) return cached;
    const atRef = yield* readFileAt(cwd, registry.upstreamRef, path);
    const atTarget = yield* readFileAt(cwd, targetSha, path);
    sources.set(path, [atRef, atTarget]);
    return [atRef, atTarget] as const;
  }, Effect.mapError(asSyncError));
  const impactOf = Effect.fn("upstream-sync.regionImpact")(function* (
    path: string,
    anchor: SeamAnchor,
  ) {
    const [atRef, atTarget] = yield* sourcesOf(path);
    const comparison = compareRegion(path, anchor, atRef, atTarget);
    const diff =
      comparison.state === "changed"
        ? yield* diffRegions(comparison.before, comparison.after)
        : null;
    return { state: comparison.state, conflict: conflicts.has(path), diff };
  });

  const features: ImpactReport["features"][number][] = [];
  for (const featureId of Object.keys(registry.features).sort()) {
    const feature = registry.features[featureId]!;
    const seams: Array<ImpactReport["features"][number]["seams"][number]> = [];
    for (const { path, seam } of seamsOfFeature(registry, featureId)) {
      seams.push({
        id: seam.id,
        path,
        mechanism: seam.mechanism,
        ...(yield* impactOf(path, seam.anchor)),
      });
    }
    const siblings: Array<ImpactReport["features"][number]["siblings"][number]> = [];
    for (const sibling of registry.siblings.filter(
      (candidate) => candidate.feature === featureId,
    )) {
      siblings.push({
        upstream: sibling.upstream,
        plusplus: sibling.plusplus,
        ...(yield* impactOf(sibling.upstream, { file: true })),
      });
    }
    if (seams.length === 0 && siblings.length === 0) continue;
    features.push({
      feature: featureId,
      title: feature.title,
      issue: feature.issue ?? null,
      seams,
      siblings,
    });
  }

  const touchedUpstream = parseNullSeparated(
    yield* git(cwd, [
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      `${registry.upstreamRef}...${targetSha}`,
      "--",
    ]),
  );
  const isRegistered = (path: string) => Object.hasOwn(registry.files, path);
  const forkDelta = parseNullSeparated(
    yield* git(cwd, [
      "diff",
      "--name-only",
      "--no-renames",
      "--diff-filter=MD",
      "-z",
      registry.upstreamRef,
      forkSha,
      "--",
    ]),
  );
  return {
    upstreamRef: registry.upstreamRef,
    targetRef: targetSha,
    features,
    legacyTouched: touchedUpstream
      .filter((path) => {
        const entry = registry.files[path];
        return entry !== undefined && "legacy" in entry;
      })
      .sort()
      .map((path) => ({ path, conflict: conflicts.has(path) })),
    unregisteredConflicts: [...conflicts]
      .filter(([path]) => !isRegistered(path))
      .map(([path, hunks]) => ({ path, hunks }))
      .sort((a, b) => compareText(a.path, b.path)),
    unregisteredDeltas: forkDelta.filter((path) => !isRegistered(path)).sort(),
  } satisfies ImpactReport;
});

const featuresOf = (registry: SeamRegistry, path: string): Array<string> => {
  const entry = registry.files[path];
  if (entry === undefined || "legacy" in entry) return [];
  return [...new Set(entry.seams.map((seam) => seam.feature))].sort();
};

// Moves the registry rows (and sibling sources) of paths upstream renamed since `upstreamRef` to
// their new names, so the refresh anchors them where the file now lives.
const rekeyRenamedRows = Effect.fn("upstream-sync.rekeyRenamedRows")(function* (
  cwd: string,
  input: { readonly registry: SeamRegistry; readonly mergeHead: string },
) {
  const { registry, mergeHead } = input;
  if (registry.upstreamRef === mergeHead) return registry;
  const renames = parseNameStatus(
    yield* git(cwd, [
      "diff",
      "--name-status",
      `-M${renameSimilarityOf(registry)}%`,
      "-z",
      registry.upstreamRef,
      mergeHead,
      "--",
    ]),
  ).filter((change) => change.renamedFrom !== undefined);
  const renamedTo = new Map(renames.map((change) => [change.renamedFrom!, change.path]));
  return {
    ...registry,
    files: Object.fromEntries(
      Object.entries(registry.files).map(([path, row]) => [renamedTo.get(path) ?? path, row]),
    ),
    siblings: registry.siblings.map((sibling) => ({
      ...sibling,
      upstream: renamedTo.get(sibling.upstream) ?? sibling.upstream,
    })),
  };
});

// Stages the registry and history refresh into the pending merge; idempotent.
// Returns the problems that blocked it (nothing is staged then) so callers
// decide whether to refuse or only report.
const stageSeamRefresh = Effect.fn("upstream-sync.stageSeamRefresh")(function* (
  cwd: string,
  tag: string,
  mergeHead: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stagedRegistry = yield* readStagedRegistry(cwd);
  const registry = yield* rekeyRenamedRows(cwd, { registry: stagedRegistry, mergeHead });
  const forkTree = (yield* git(cwd, ["write-tree"])).trim();
  const refreshed = yield* refreshRegistry({
    cwd,
    registry,
    upstreamRef: mergeHead,
    forkTree,
  }).pipe(Effect.mapError(asSyncError));
  const problems = [
    ...refreshed.broken,
    ...refreshed.unregistered.map((unregistered) => `unregistered fork delta: ${unregistered}`),
  ];
  if (problems.length > 0) return problems;

  const head = (yield* git(cwd, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  const historyText = Option.getOrElse(
    yield* readFileAt(cwd, forkTree, SYNC_HISTORY_PATH).pipe(Effect.mapError(asSyncError)),
    () => jsonText({ version: 1, syncs: [] }),
  );
  const history = yield* parseSyncHistory(historyText).pipe(Effect.mapError(asSyncError));
  const statsText = Option.getOrElse(
    yield* readFileAt(cwd, forkTree, SYNC_STATS_PATH).pipe(Effect.mapError(asSyncError)),
    () => jsonText({ version: 1, syncs: [] }),
  );
  const stats = yield* parseSyncStats(statsText).pipe(Effect.mapError(asSyncError));
  const statsEntry = yield* syncStatsEntryOf(cwd, {
    registry: yield* readRegistryAt(cwd, "HEAD"),
    tag,
    upstreamSha: mergeHead,
  });
  const existing = history.syncs.find((sync) => sync.upstreamRef === mergeHead);
  const conflicts = existing === undefined ? yield* mergeTreeConflicts(cwd, head, mergeHead) : null;
  const entry: SyncHistoryEntry = existing ?? {
    tag,
    upstreamRef: mergeHead,
    previousUpstreamRef: registry.upstreamRef,
    conflicts: [...(conflicts ?? [])].map(([conflictPath, hunks]) => ({
      path: conflictPath,
      hunks,
      features: featuresOf(registry, conflictPath),
    })),
    dropped: refreshed.dropped,
  };
  const nextHistory: SyncHistory = upsertSyncEntry(history, entry);

  // The refresh overwrites these files, so an unstaged or untracked copy would be lost.
  for (const listing of [
    ["diff", "--name-only"],
    ["ls-files", "--others", "--exclude-standard"],
  ]) {
    yield* requireNoLeftoverPaths(
      cwd,
      [...listing, "-z", "--", SEAM_REGISTRY_PATH, SYNC_HISTORY_PATH, SYNC_STATS_PATH],
      {
        message:
          "The seam registry refresh would overwrite unstaged edits. Stage or revert these paths",
        instruction: "Stage or revert this path",
      },
    );
  }

  const writes = [
    [SEAM_REGISTRY_PATH, serializeRegistry(refreshed.registry)],
    [SYNC_HISTORY_PATH, serializeSyncHistory(nextHistory)],
    [SYNC_STATS_PATH, serializeSyncStats(upsertSyncStatsEntry(stats, statsEntry))],
  ] as const;
  for (const [target, contents] of writes) {
    yield* fs.writeFileString(path.join(cwd, target), contents).pipe(Effect.mapError(asSyncError));
  }
  yield* git(cwd, ["add", "--", SEAM_REGISTRY_PATH, SYNC_HISTORY_PATH, SYNC_STATS_PATH]);
  return [];
});

const performDryRun = Effect.fn("upstream-sync.performDryRun")(function* (
  cwd: string,
  options: DryRunOptions,
  draft: DryRunDraft,
) {
  // Validate the requested form before touching the repository.
  const baseRef = options.baseRef ?? DEFAULT_BASE_REF;
  if (baseRef.startsWith("-")) {
    return yield* new UpstreamSyncError({ message: "The base ref must not start with '-'." });
  }
  if (options.tag !== LATEST_TAG_KEYWORD && parseUpstreamTagKind(options.tag) === undefined) {
    return yield* new UpstreamSyncError({
      message: `Invalid upstream tag ${jsonText(options.tag)}. Expected vX.Y.Z, vX.Y.Z-nightly.YYYYMMDD.N, or "${LATEST_TAG_KEYWORD}".`,
    });
  }

  // --no-tags everywhere: auto-followed tags are what clobber a same-named fork tag.
  yield* git(cwd, [
    "fetch",
    "--no-recurse-submodules",
    "--no-tags",
    "origin",
    "+refs/heads/main:refs/remotes/origin/main",
  ]);
  const baseSha = (yield* git(cwd, ["rev-parse", "--verify", `${baseRef}^{commit}`])).trim();
  draft.baseSha = baseSha;
  yield* git(cwd, ["switch", "--detach", baseSha]);

  let tag = options.tag;
  if (tag === LATEST_TAG_KEYWORD) {
    const remoteTags = parseLsRemoteTags(
      yield* git(cwd, ["ls-remote", "--tags", "--refs", UPSTREAM_URL, "refs/tags/v*"]),
    );
    const latest = selectLatestUpstreamTag(remoteTags);
    if (latest === undefined) {
      return yield* new UpstreamSyncError({
        message: `No valid upstream stable tag (vX.Y.Z) among ${remoteTags.length} remote tags.`,
      });
    }
    tag = latest;
  }
  draft.tag = tag;
  const upstreamSha = yield* fetchUpstreamTagNamespaced(cwd, tag);
  draft.upstreamSha = upstreamSha;

  const ancestryArgs = ["merge-base", "--is-ancestor", upstreamSha, baseSha];
  const ancestry = yield* runGit(cwd, ancestryArgs);
  if (ancestry.exitCode === 0) {
    draft.status = "already_integrated";
    yield* say(
      options,
      `${tag} (${upstreamSha}) is already integrated into ${baseSha}; nothing to verify.`,
    );
    return;
  }
  if (ancestry.exitCode !== 1) {
    return yield* new GitCommandError({ args: ancestryArgs, ...ancestry });
  }

  // merge-base...upstream so fork-only files are not reported as deletions, and
  // --no-renames so a rename surfaces as the two paths the merge actually touches.
  const mergeBaseSha = (yield* git(cwd, ["merge-base", baseSha, upstreamSha])).trim();
  draft.mergeBaseSha = mergeBaseSha;
  draft.incomingPaths = parseNullSeparated(
    yield* git(cwd, [
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      `${mergeBaseSha}...${upstreamSha}`,
      "--",
    ]),
  );
  const registry = yield* readRegistryAt(cwd, baseSha);
  draft.impact = yield* buildImpactReport({
    cwd,
    registry,
    forkSha: baseSha,
    targetSha: upstreamSha,
  });
  const workflowIssues = yield* workflowGateIssues(
    cwd,
    { upstreamRef: registry.upstreamRef, targetRef: upstreamSha },
    registry.workflows,
  );
  draft.workflowGate = workflowIssues.map((issue) => issue.reason);
  if (workflowIssues.length > 0) yield* say(options, renderWorkflowGateHalt(tag, workflowIssues));

  const mergeArgs = detachedMergeArgs(`Dry-run merge tag '${tag}'`, upstreamSha);
  const merge = yield* runGit(cwd, mergeArgs);
  if (merge.exitCode !== 0 && (yield* unmergedPathsOf(cwd)).length === 0) {
    return yield* new GitCommandError({ args: mergeArgs, ...merge });
  }

  // Report-only: the resolver rewrites this disposable detached worktree, never the fork's branch.
  const decisions = yield* classifyUpstreamPaths(cwd, { registry, targetRef: upstreamSha });
  // Captured before resolution, as prepare does, so the sidecar stats match the real sync.
  const preResolutionConflicts = parseConflictStages(
    yield* unmergedPathsOf(cwd),
    yield* git(cwd, ["ls-files", "-u", "-s", "-z", "--"]),
  );
  const regenerationStops = yield* applyResolution(cwd, { decisions, targetRef: upstreamSha });
  const stops = yield* resolutionStops(cwd, { decisions, regenerationStops });
  draft.resolver = resolverReportOf(decisions, stops);
  const statsInput: SyncStatsInput = {
    registry,
    baseSha,
    mergeBaseSha,
    upstreamSha,
    incomingPaths: draft.incomingPaths,
    impact: draft.impact,
    conflicts: preResolutionConflicts,
    resolver: draft.resolver,
    workflowIssues,
  };
  yield* emitEvents(options, [
    syncStartedEvent({ tag, upstreamRef: registry.upstreamRef, pathCount: decisions.length }),
    ...resolutionEvents(decisions, stops),
  ]);
  if (stops.length > 0) {
    const conflicts = yield* unmergedPathsOf(cwd);
    draft.conflicts = parseConflictStages(
      conflicts,
      yield* git(cwd, ["ls-files", "-u", "-s", "-z", "--"]),
    );
    draft.stats = yield* syncStatsOf(cwd, { ...statsInput, conflicts: draft.conflicts });
    draft.status = "conflict";
    const recovery =
      parseUpstreamTagKind(tag) === "stable"
        ? `\nResolve through the real sync flow: node scripts/upstream-sync.ts prepare --tag ${tag}`
        : "";
    return yield* new UpstreamSyncError({
      message: `Merging ${tag} into the fork base halts the resolver:\n${renderStops(stops)}${recovery}`,
      stops,
    });
  }

  draft.stats = yield* syncStatsOf(cwd, statsInput);

  const verification = yield* verifyMergeState(cwd, tag).pipe(
    Effect.map((state) => ({ state }) as const),
    Effect.catch((error) => Effect.succeed({ error } as const)),
  );
  if ("error" in verification) {
    draft.status = "merge_verification_failed";
    return yield* new UpstreamSyncError({
      message: `The clean merge of ${tag} failed integrity verification: ${verification.error.message}`,
    });
  }
  // A registry that cannot follow the tag is a finding, not a reason to skip the test lanes.
  draft.seamRefreshProblems = [...verification.state.seamProblems];
  if (verification.state.seamProblems.length === 0) {
    draft.legacyEntries = {
      before: countLegacyEntries(registry),
      after: countLegacyEntries(yield* readStagedRegistry(cwd)),
    };
  }

  yield* commitDetachedMerge(cwd);
  const identity = yield* readCommitIdentity(cwd);
  if (
    identity.parents.length !== 2 ||
    identity.parents[0] !== baseSha ||
    identity.parents[1] !== upstreamSha
  ) {
    return yield* new UpstreamSyncError({
      message: `The dry-run merge commit ${identity.commit} has parents [${identity.parents.join(
        ", ",
      )}], expected exactly [${baseSha}, ${upstreamSha}].`,
    });
  }
  draft.mergeCommit = identity.commit;
  // The real sync stages the registry refresh this tree lacks, so its tree cannot be pinned.
  draft.tree = draft.seamRefreshProblems.length > 0 ? null : identity.tree;
  draft.replayTree = identity.tree;

  draft.windowsPackages =
    options.windowsPackages === undefined
      ? yield* computeFullWindowsPackages(cwd)
      : yield* validateWindowsPackageDirs(cwd, options.windowsPackages);
  draft.status = "clean";
});

const writeDryRunArtifacts = Effect.fn("upstream-sync.writeDryRunArtifacts")(function* (
  options: DryRunOptions,
  report: DryRunReport,
  outcome: { readonly detail: string | null; readonly replayTree: string | null },
) {
  const fs = yield* FileSystem.FileSystem;
  const writeFile = (target: string, contents: string, label: string) =>
    fs.writeFileString(target, contents).pipe(
      Effect.mapError(
        (cause) =>
          new UpstreamSyncError({
            message: `Failed to write the ${label} at ${target}: ${cause.message}`,
          }),
      ),
    );

  if (options.reportPath !== undefined) {
    // Encoding through the versioned schema validates before anything consumes the file.
    const json = yield* encodeDryRunReport(report).pipe(
      Effect.mapError(
        (cause) =>
          new UpstreamSyncError({
            message: `Failed to encode the dry-run report: ${String(cause)}`,
          }),
      ),
    );
    yield* writeFile(options.reportPath, `${json}\n`, "JSON report");
  }
  if (options.summaryPath !== undefined) {
    yield* writeFile(
      options.summaryPath,
      renderDryRunSummary(report, outcome.detail),
      "Markdown summary",
    );
  }
  if (options.githubOutput) {
    const outputPath = yield* Config.NonEmptyString("GITHUB_OUTPUT").pipe(
      Effect.mapError(
        (cause) =>
          new UpstreamSyncError({ message: `Failed to resolve GITHUB_OUTPUT: ${String(cause)}` }),
      ),
    );
    const entries = [
      ["status", report.status],
      ["requested_tag", report.requestedTag],
      ["tag", report.tag ?? ""],
      ["base_sha", report.baseSha ?? ""],
      ["merge_base_sha", report.mergeBaseSha ?? ""],
      ["upstream_sha", report.upstreamSha ?? ""],
      ["merge_commit", report.mergeCommit ?? ""],
      ["merge_tree", outcome.replayTree ?? ""],
      ["windows_packages", report.windowsPackages.join(" ")],
    ] as const;
    for (const [key, value] of entries) {
      if (/[\r\n]/.test(value)) {
        return yield* new UpstreamSyncError({
          message: `Refusing to write a multiline ${key} value to GITHUB_OUTPUT.`,
        });
      }
    }
    yield* writeFile(
      outputPath,
      entries.map(([key, value]) => `${key}=${value}\n`).join(""),
      "GitHub outputs",
    );
  }
});

export const dryRunUpstreamSync = Effect.fn("upstream-sync.dryRun")(function* (
  options: DryRunOptions,
) {
  const draft = emptyDryRunDraft(options.tag);
  const failure: { error?: UpstreamSyncError | GitCommandError } = {};
  yield* resolveDryRunContext(options.cwd).pipe(
    Effect.flatMap((cwd) => performDryRun(cwd, options, draft)),
    Effect.catch((error) =>
      Effect.sync(() => {
        failure.error = error;
      }),
    ),
  );
  const report = draftReport(draft);
  yield* writeDryRunArtifacts(options, report, {
    detail: failure.error?.message ?? null,
    replayTree: draft.replayTree,
  });
  yield* say(
    options,
    `Dry-run status: ${report.status}${report.tag === null ? "" : ` for ${report.tag}`}: ` +
      `${report.incomingPaths.length} incoming paths, ${report.conflicts.length} conflicts, ` +
      `${report.resolver?.stops.length ?? 0} resolver stops, ` +
      `${report.windowsPackages.length} Windows packages.`,
  );
  for (const conflict of report.conflicts.slice(0, 10)) {
    yield* say(options, `  conflict: ${conflict.path} (stages ${conflict.stages.join(", ")})`);
  }
  // Report-only: conflicts and failed merge verification are findings, not failures.
  if (failure.error !== undefined && report.status === "error") return yield* failure.error;
  return report;
});

export const replayDryRun = Effect.fn("upstream-sync.replayDryRun")(function* (
  options: ReplayDryRunOptions,
) {
  if (parseUpstreamTagKind(options.tag) === undefined) {
    return yield* new UpstreamSyncError({
      message: `Invalid upstream tag ${jsonText(options.tag)}. Expected vX.Y.Z or vX.Y.Z-nightly.YYYYMMDD.N.`,
    });
  }
  for (const [label, value] of [
    ["base SHA", options.baseSha],
    ["upstream SHA", options.upstreamSha],
    ["expected tree", options.expectedTree],
  ] as const) {
    if (!FULL_OBJECT_SHA_PATTERN.test(value)) {
      return yield* new UpstreamSyncError({
        message: `The ${label} ${jsonText(value)} must be a full lowercase hex object SHA.`,
      });
    }
  }

  const cwd = yield* resolveDryRunContext(options.cwd);

  // Never replay on a branch: the commit must not be able to move a source ref.
  const symbolicRef = yield* runGit(cwd, ["symbolic-ref", "-q", "HEAD"]);
  if (symbolicRef.exitCode === 0) {
    return yield* new UpstreamSyncError({
      message: `Replay requires a detached HEAD, but ${symbolicRef.stdout.trim()} is checked out. Refusing to move a branch.`,
    });
  }
  const head = (yield* git(cwd, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  if (head !== options.baseSha) {
    return yield* new UpstreamSyncError({
      message: `The checked-out base ${head} does not match the dry-run base ${options.baseSha}.`,
    });
  }

  const upstreamSha = yield* fetchUpstreamTagNamespaced(cwd, options.tag);
  if (upstreamSha !== options.upstreamSha) {
    return yield* new UpstreamSyncError({
      message: `Tag ${options.tag} now resolves to ${upstreamSha}, not the merged ${options.upstreamSha}. The tag moved since the dry run.`,
    });
  }

  const mergeArgs = detachedMergeArgs(`Dry-run replay merge tag '${options.tag}'`, upstreamSha);
  const merge = yield* runGit(cwd, mergeArgs);
  if (merge.exitCode !== 0 && (yield* unmergedPathsOf(cwd)).length === 0) {
    return yield* new GitCommandError({ args: mergeArgs, ...merge });
  }
  const decisions = yield* classifyUpstreamPaths(cwd, {
    registry: yield* readRegistryAt(cwd, options.baseSha),
    targetRef: upstreamSha,
  });
  const regenerationStops = yield* applyResolution(cwd, { decisions, targetRef: upstreamSha });
  const stops = yield* resolutionStops(cwd, { decisions, regenerationStops });
  if (stops.length > 0) {
    return yield* new UpstreamSyncError({
      message: `Replaying the merge of ${options.tag} onto ${options.baseSha} halted the resolver even though the dry run resolved it:\n${renderStops(stops)}`,
      stops,
    });
  }

  yield* verifyMergeState(cwd, options.tag);
  yield* commitDetachedMerge(cwd);
  const identity = yield* readCommitIdentity(cwd);
  if (
    identity.parents.length !== 2 ||
    identity.parents[0] !== options.baseSha ||
    identity.parents[1] !== options.upstreamSha
  ) {
    return yield* new UpstreamSyncError({
      message: `The replay merge commit ${identity.commit} has parents [${identity.parents.join(
        ", ",
      )}], expected exactly [${options.baseSha}, ${options.upstreamSha}].`,
    });
  }
  if (identity.tree !== options.expectedTree) {
    return yield* new UpstreamSyncError({
      message: `The replay produced tree ${identity.tree}, expected ${options.expectedTree}.`,
    });
  }

  yield* Console.log(
    `Replayed the clean merge of ${options.tag} at ${identity.commit} (tree ${identity.tree}).`,
  );
  return { mergeCommit: identity.commit, tree: identity.tree };
});

// Trusted report for designated sync PRs (#50). The artifact is passive data:
// decoded through the versioned schema and validated against the real merge or a
// recomputation, never republished. Only seamRefreshProblems is trusted through
// default-branch run provenance (rankDryRunArtifactRuns); it waives just the tree pin.
export const HOTSPOT_COMMENT_MARKER = "<!-- upstream-sync-hotspot-report -->";
export const HOTSPOT_ARTIFACT_NAME = "upstream-sync-dry-run-report";

export interface HotspotRealMerge {
  readonly tag: string;
  readonly baseSha: string;
  readonly upstreamSha: string;
  readonly headSha: string;
  readonly headTree: string;
  readonly mergeBaseSha: string;
  readonly incomingPaths: ReadonlyArray<string>;
  // Recomputed from the base registry and the real merge parents.
  readonly impact: ImpactReport;
}

const HOTSPOT_SHA_FIELDS = [
  "baseSha",
  "mergeBaseSha",
  "upstreamSha",
  "mergeCommit",
  "tree",
] as const;
type HotspotShaField = (typeof HOTSPOT_SHA_FIELDS)[number] | "tag";

const STATUS_REQUIRED_NON_NULL: Readonly<Record<DryRunStatus, ReadonlyArray<HotspotShaField>>> = {
  clean: ["tag", "baseSha", "mergeBaseSha", "upstreamSha", "mergeCommit", "tree"],
  conflict: ["tag", "baseSha", "mergeBaseSha", "upstreamSha"],
  merge_verification_failed: ["tag", "baseSha", "mergeBaseSha", "upstreamSha"],
  already_integrated: ["tag", "baseSha", "upstreamSha"],
  error: [],
};
const STATUS_REQUIRED_NULL: Readonly<Record<DryRunStatus, ReadonlyArray<HotspotShaField>>> = {
  clean: [],
  conflict: ["mergeCommit", "tree"],
  merge_verification_failed: ["mergeCommit", "tree"],
  already_integrated: ["mergeBaseSha", "mergeCommit", "tree"],
  error: [],
};
const LEGAL_CONFLICT_STAGES = new Set([1, 2, 3]);

export function validateHotspotReport(report: DryRunReport, real: HotspotRealMerge): Array<string> {
  const problems: Array<string> = [];
  if (report.schemaVersion !== DRY_RUN_REPORT_SCHEMA_VERSION) {
    problems.push(`unsupported schemaVersion ${report.schemaVersion}`);
  }
  if (report.tag === null || parseUpstreamTag(report.tag) === undefined) {
    problems.push(`tag ${jsonText(report.tag)} is not a strict upstream release tag`);
  }
  for (const field of HOTSPOT_SHA_FIELDS) {
    const value = report[field];
    if (value !== null && !FULL_OBJECT_SHA_PATTERN.test(value)) {
      problems.push(`${field} ${jsonText(value)} is not a full object SHA`);
    }
  }
  // A registry the real sync must still fix has no tree to pin.
  const pinsTree = report.seamRefreshProblems.length === 0;
  if (!pinsTree && report.tree !== null) {
    problems.push("tree must be null while the seam registry refresh has problems");
  }
  for (const field of STATUS_REQUIRED_NON_NULL[report.status]) {
    if (report[field] === null && (field !== "tree" || pinsTree)) {
      problems.push(`${field} must be set for status ${jsonText(report.status)}`);
    }
  }
  for (const field of STATUS_REQUIRED_NULL[report.status]) {
    if (report[field] !== null) {
      problems.push(`${field} must be null for status ${jsonText(report.status)}`);
    }
  }
  if (
    report.resolver === undefined &&
    (report.status === "clean" ||
      report.status === "conflict" ||
      report.status === "merge_verification_failed")
  ) {
    problems.push(`resolver must be set for status ${jsonText(report.status)}`);
  }
  const resolverStopCount = report.resolver?.stops.length ?? 0;
  if (report.status === "conflict" && report.conflicts.length === 0 && resolverStopCount === 0) {
    problems.push("a conflict status requires conflict entries or resolver stops");
  }
  if (report.status !== "conflict" && resolverStopCount > 0) {
    problems.push(`status ${jsonText(report.status)} must not carry resolver stops`);
  }
  if (report.status !== "conflict" && report.conflicts.length > 0) {
    problems.push(`status ${jsonText(report.status)} must not carry conflict entries`);
  }
  for (const conflict of report.conflicts) {
    if (
      conflict.stages.length === 0 ||
      conflict.stages.some((stage) => !LEGAL_CONFLICT_STAGES.has(stage))
    ) {
      problems.push(
        `conflict ${jsonText(conflict.path)} has illegal stages [${conflict.stages.join(", ")}]`,
      );
    }
  }
  if (
    (report.status === "clean" || report.status === "conflict") &&
    report.incomingPaths.length === 0
  ) {
    problems.push(`status ${jsonText(report.status)} requires incoming paths`);
  }
  if (report.tag !== real.tag) {
    problems.push(
      `report tag ${jsonText(report.tag)} does not match the real merge tag ${jsonText(real.tag)}`,
    );
  }
  if (report.baseSha !== real.baseSha) {
    problems.push(
      `report base ${jsonText(report.baseSha)} does not match the real merge base ${jsonText(
        real.baseSha,
      )}`,
    );
  }
  if (report.upstreamSha !== real.upstreamSha) {
    problems.push(
      `report upstream ${jsonText(report.upstreamSha)} does not match the real merged upstream ${jsonText(
        real.upstreamSha,
      )}`,
    );
  }
  if (report.mergeBaseSha !== real.mergeBaseSha) {
    problems.push(
      `report merge base ${jsonText(report.mergeBaseSha)} does not match the recomputed ${jsonText(
        real.mergeBaseSha,
      )}`,
    );
  }
  if (report.status === "clean" && pinsTree && report.tree !== real.headTree) {
    problems.push("the clean report tree does not equal the real merged tree");
  }
  const reportIncoming = [...report.incomingPaths].sort();
  const realIncoming = [...real.incomingPaths].sort();
  if (jsonText(reportIncoming) !== jsonText(realIncoming)) {
    problems.push(
      "the report incoming paths do not match the recomputed mergeBase...upstream diff",
    );
  }
  if (report.impact === null) {
    problems.push("the report carries no impact section");
  } else if (canonicalJson(report.impact) !== canonicalJson(real.impact)) {
    problems.push("the report impact does not match the impact recomputed from the base registry");
  }
  return problems;
}

export interface HotspotReportView {
  readonly report: DryRunReport;
  readonly real: HotspotRealMerge;
  readonly sourceRun: string;
  readonly artifactName: string;
}

export function renderHotspotReport(view: HotspotReportView): string {
  const { report, real } = view;
  const value = (label: string, text: string | null): string =>
    `- ${label}: ${text === null ? "(unresolved)" : `\`${text}\``}`;
  const lines: Array<string> = [
    HOTSPOT_COMMENT_MARKER,
    "",
    "## Upstream sync hotspot report",
    "",
    "Generated by the trusted sync-PR automation from validated dry-run data; the artifact's own Markdown is never republished.",
    "",
    `- Source: ${view.sourceRun} (artifact \`${view.artifactName}\`)`,
    value("Upstream tag", report.tag),
    value("Fork base", real.baseSha),
    value("Upstream commit", real.upstreamSha),
    value("PR head (real merge)", real.headSha),
    `- Dry-run status: **${report.status}**`,
    "",
    "### Real merge validation",
    "",
    `- Head parents: exactly two, \`${real.baseSha}\` (current PR base) then \`${real.upstreamSha}\` (${report.tag}).`,
    "- Incoming paths and the ++ impact report were recomputed from the real merge and match the report.",
  ];
  if (report.tree !== null) {
    lines.push(`- Merged tree matches the dry-run tree (${report.tree}).`);
  } else {
    lines.push(
      `- The resolved tree may differ from the dry run (status: ${report.status}); only a clean dry run with a refreshable registry pins the tree.`,
    );
  }
  lines.push("", `- Incoming paths: ${report.incomingPaths.length}`);
  if (report.conflicts.length > 0) {
    lines.push("", `### Conflicts (${report.conflicts.length})`, "");
    lines.push(
      ...summaryList(
        report.conflicts.map(
          (conflict) => `- ${jsonText(conflict.path)} (stages ${conflict.stages.join(", ")})`,
        ),
      ),
    );
  }
  lines.push(...renderResolverSection(report));
  if (report.rates !== undefined) lines.push("", ...renderRates(report.rates));
  if (report.gateHalts !== undefined) lines.push(...renderGateHaltsSection(report.gateHalts));
  if (report.signals !== undefined) lines.push(...renderSignalsSection(report.signals));
  lines.push("", ...renderImpactReport(real.impact));
  lines.push(...renderSeamRefreshSection(report.seamRefreshProblems));
  lines.push(...renderResolverPathRules(report.resolver));
  return `${lines.join("\n")}\n`;
}

export interface HotspotReportOptions {
  readonly cwd: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly reportPath: string;
  readonly sourceRun: string;
  readonly outputPath: string;
  readonly artifactName?: string | undefined;
}

export const generateHotspotReport = Effect.fn("upstream-sync.hotspotReport")(function* (
  options: HotspotReportOptions,
) {
  if (!Number.isInteger(options.prNumber) || options.prNumber <= 0) {
    return yield* new UpstreamSyncError({ message: "The PR number must be a positive integer." });
  }
  if (!FULL_OBJECT_SHA_PATTERN.test(options.headSha)) {
    return yield* new UpstreamSyncError({
      message: `The head SHA ${jsonText(options.headSha)} must be a full lowercase hex object SHA.`,
    });
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd = path.resolve(options.cwd);

  const text = yield* fs.readFileString(options.reportPath).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamSyncError({
          message:
            cause.reason._tag === "NotFound"
              ? `The dry-run report JSON is missing at ${options.reportPath}.`
              : `Failed to read the dry-run report at ${options.reportPath}: ${cause.message}`,
        }),
    ),
  );
  const report = yield* decodeDryRunReport(text).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamSyncError({ message: `The dry-run report JSON is invalid: ${cause.message}` }),
    ),
  );
  if (report.tag === null || parseUpstreamTag(report.tag) === undefined) {
    return yield* new UpstreamSyncError({
      message: `The dry-run report does not name a strict upstream tag: ${jsonText(report.tag)}.`,
    });
  }

  yield* requireExpectedRemotes(cwd);
  const prRef = `${UPSTREAM_RELEASE_REF_PREFIX}pr/${options.prNumber}`;
  yield* git(cwd, [
    "fetch",
    "--no-recurse-submodules",
    "--no-tags",
    "origin",
    `+refs/pull/${options.prNumber}/head:${prRef}`,
  ]);
  const identity = yield* readCommitIdentity(cwd, prRef);
  if (identity.commit !== options.headSha) {
    return yield* new UpstreamSyncError({
      message: `The fetched PR head ${identity.commit} does not match the payload SHA ${options.headSha}; aborting the stale report.`,
    });
  }
  if (identity.parents.length !== 2) {
    return yield* new UpstreamSyncError({
      message: `The PR head has ${identity.parents.length} parents; a designated sync PR must be an exact two-parent merge.`,
    });
  }
  const baseSha = identity.parents[0]!;
  const upstreamSha = identity.parents[1]!;

  const upstreamTagSha = yield* fetchUpstreamTagNamespaced(cwd, report.tag);
  if (upstreamTagSha !== upstreamSha) {
    return yield* new UpstreamSyncError({
      message: `Tag ${report.tag} now resolves to ${upstreamTagSha}, not the merged ${upstreamSha}. The tag moved since the dry run.`,
    });
  }

  const mergeBaseSha = (yield* git(cwd, ["merge-base", baseSha, upstreamSha])).trim();
  const incomingPaths = parseNullSeparated(
    yield* git(cwd, [
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      `${mergeBaseSha}...${upstreamSha}`,
      "--",
    ]),
  );
  const real: HotspotRealMerge = {
    tag: report.tag,
    baseSha,
    upstreamSha,
    headSha: identity.commit,
    headTree: identity.tree,
    mergeBaseSha,
    incomingPaths,
    impact: yield* buildImpactReport({
      cwd,
      registry: yield* readRegistryAt(cwd, baseSha),
      forkSha: baseSha,
      targetSha: upstreamSha,
    }),
  };

  // Validation completes before any rendering or output write.
  const problems = validateHotspotReport(report, real);
  if (problems.length > 0) {
    return yield* new UpstreamSyncError({
      message: `The dry-run report does not survive validation against the real merge:\n${indentLines(
        problems,
      )}`,
    });
  }

  const markdown = renderHotspotReport({
    report,
    real,
    sourceRun: options.sourceRun,
    artifactName: options.artifactName ?? HOTSPOT_ARTIFACT_NAME,
  });
  yield* fs.writeFileString(options.outputPath, markdown).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamSyncError({
          message: `Failed to write the hotspot report at ${options.outputPath}: ${cause.message}`,
        }),
    ),
  );
  yield* Console.log(
    `Hotspot report for PR #${options.prNumber} (${report.tag}): ${incomingPaths.length} incoming paths, ${report.conflicts.length} conflicts, ${real.impact.unregisteredConflicts.length} unregistered conflicts.`,
  );
  return { headSha: identity.commit, tag: report.tag };
});

const resolveDryRunOutcomeCommand = Effect.fn("upstream-sync.resolveOutcome")(function* (
  githubOutput: boolean,
  lanesPath: string | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const readEnv = (name: string) =>
    Config.String(name).pipe(
      Config.withDefault(""),
      Effect.mapError(
        (cause) => new UpstreamSyncError({ message: `Failed to read ${name}: ${String(cause)}` }),
      ),
    );
  const nullWhenEmpty = (value: string): string | null => (value === "" ? null : value);
  const input: DryRunOutcomeInput = {
    mergeStatus: nullWhenEmpty(yield* readEnv("DRY_RUN_MERGE_STATUS")),
    mergeResult: yield* readEnv("DRY_RUN_MERGE_RESULT"),
    reportPresent: (yield* readEnv("DRY_RUN_REPORT_PRESENT")) === "true",
    linux: {
      result: yield* readEnv("DRY_RUN_LINUX_RESULT"),
      verification: nullWhenEmpty(yield* readEnv("DRY_RUN_LINUX_VERIFICATION")),
    },
    windows: {
      result: yield* readEnv("DRY_RUN_WINDOWS_RESULT"),
      verification: nullWhenEmpty(yield* readEnv("DRY_RUN_WINDOWS_VERIFICATION")),
    },
  };
  const outcome = resolveDryRunOutcome(input);

  if (lanesPath !== undefined) {
    yield* fs.writeFileString(lanesPath, renderDryRunOutcomeSummary(input, outcome)).pipe(
      Effect.mapError(
        (cause) =>
          new UpstreamSyncError({
            message: `Failed to write the lane states at ${lanesPath}: ${cause.message}`,
          }),
      ),
    );
  }
  if (githubOutput) {
    const outputPath = yield* Config.NonEmptyString("GITHUB_OUTPUT").pipe(
      Effect.mapError(
        (cause) =>
          new UpstreamSyncError({ message: `Failed to resolve GITHUB_OUTPUT: ${String(cause)}` }),
      ),
    );
    const serialized = `outcome=${outcome.outcome}\noutcome_json=${jsonText(outcome).replace(
      /[\r\n]/g,
      " ",
    )}\n`;
    yield* fs.writeFileString(outputPath, serialized, { flag: "a" }).pipe(
      Effect.mapError(
        (cause) =>
          new UpstreamSyncError({
            message: `Failed to append the outcome to ${outputPath}: ${cause.message}`,
          }),
      ),
    );
  }

  yield* Console.log(prettyJsonText(outcome));
  for (const problem of outcome.problems) {
    yield* Console.error(`::error::${problem}`);
  }
  if (!outcome.success) {
    return yield* new UpstreamSyncError({
      message: `Dry-run outcome: ${outcome.outcome}`,
    });
  }
});

const sharedFlags = {
  tag: Flag.String("tag").pipe(
    Flag.withDescription(
      'Upstream tag in vX.Y.Z form; dry-run also accepts vX.Y.Z-nightly.YYYYMMDD.N or "latest".',
    ),
    // Optional at the parser level so resolve-outcome needs no tag; every
    // tag-taking command rejects a missing value with the error below.
    Flag.optional,
  ),
  cwd: Flag.String("cwd").pipe(
    Flag.withDescription("Repository directory."),
    Flag.withDefault("."),
  ),
  events: Flag.Literals("events", ["jsonl"]).pipe(
    Flag.withDescription("Print one JSON event per line on stdout instead of text."),
    Flag.optional,
  ),
};

const upstreamSyncRootCommand = Command.make("upstream-sync").pipe(
  Command.withSharedFlags(sharedFlags),
);

const missingTagError = () => new UpstreamSyncError({ message: "Missing required flag --tag." });

const runWithSharedOptions = Effect.fn("upstream-sync.runWithSharedOptions")(function* <A, E, R>(
  operation: (options: UpstreamSyncOptions) => Effect.Effect<A, E, R>,
) {
  const options = yield* upstreamSyncRootCommand;
  const tag = Option.getOrUndefined(options.tag);
  if (tag === undefined) return yield* missingTagError();
  yield* operation({ tag, cwd: options.cwd, events: Option.getOrUndefined(options.events) });
});

export const prepareCommand = Command.make("prepare").pipe(
  Command.withDescription("Create a branch and stage an upstream merge without committing it."),
  Command.withHandler(() => runWithSharedOptions(prepareUpstreamSync)),
);

export const resolveCommand = Command.make("resolve").pipe(
  Command.withDescription("Re-run the resolver on the stops of a pending merge."),
  Command.withHandler(() => runWithSharedOptions(resolveUpstreamSync)),
);

export const verifyCommand = Command.make("verify").pipe(
  Command.withDescription("Check the pending upstream merge without committing it."),
  Command.withHandler(() => runWithSharedOptions(verifyUpstreamSync)),
);

export const finishCommand = Command.make("finish").pipe(
  Command.withDescription("Verify and explicitly commit the pending upstream merge."),
  Command.withHandler(() => runWithSharedOptions(finishUpstreamSync)),
);

export const nextTagCommand = Command.make("next-tag").pipe(
  Command.withDescription("Print the next fork release tag for an upstream release."),
  Command.withHandler(() => runWithSharedOptions(nextUpstreamForkTag)),
);

export const dryRunCommand = Command.make("dry-run", {
  report: Flag.String("report").pipe(
    Flag.withDescription("Write the versioned JSON report to this path."),
    Flag.optional,
  ),
  summary: Flag.String("summary").pipe(
    Flag.withDescription("Write the Markdown summary to this path."),
    Flag.optional,
  ),
  githubOutput: Flag.Boolean("github-output").pipe(
    Flag.withDescription("Append the dry-run values to GITHUB_OUTPUT."),
    Flag.withDefault(false),
  ),
  baseRef: Flag.String("base-ref").pipe(
    Flag.withDescription("Base ref the dry run stacks on."),
    Flag.withDefault(DEFAULT_BASE_REF),
  ),
}).pipe(
  Command.withDescription(
    "Merge an upstream tag into the fork base on a detached ref, read-only, and report the outcome.",
  ),
  Command.withHandler((config) =>
    Effect.gen(function* () {
      const shared = yield* upstreamSyncRootCommand;
      const tag = Option.getOrUndefined(shared.tag);
      if (tag === undefined) return yield* missingTagError();
      yield* dryRunUpstreamSync({
        tag,
        cwd: shared.cwd,
        events: Option.getOrUndefined(shared.events),
        baseRef: config.baseRef,
        reportPath: Option.getOrUndefined(config.report),
        summaryPath: Option.getOrUndefined(config.summary),
        githubOutput: config.githubOutput,
      });
    }),
  ),
);

export const replayDryRunCommand = Command.make("replay-dry-run", {
  baseSha: Flag.String("base-sha").pipe(
    Flag.withDescription("Full fork base SHA the dry run merged."),
  ),
  upstreamSha: Flag.String("upstream-sha").pipe(
    Flag.withDescription("Full upstream commit SHA the dry run merged."),
  ),
  expectedTree: Flag.String("expected-tree").pipe(
    Flag.withDescription("Full tree SHA the verified dry-run merge produced."),
  ),
}).pipe(
  Command.withDescription(
    "Reproduce a verified dry-run merge from scratch and fail on any identity mismatch.",
  ),
  Command.withHandler((config) =>
    Effect.gen(function* () {
      const shared = yield* upstreamSyncRootCommand;
      const tag = Option.getOrUndefined(shared.tag);
      if (tag === undefined) return yield* missingTagError();
      yield* replayDryRun({
        tag,
        cwd: shared.cwd,
        baseSha: config.baseSha,
        upstreamSha: config.upstreamSha,
        expectedTree: config.expectedTree,
      });
    }),
  ),
);

export const resolveOutcomeCommand = Command.make("resolve-outcome", {
  githubOutput: Flag.Boolean("github-output").pipe(
    Flag.withDescription("Append the overall outcome to GITHUB_OUTPUT."),
    Flag.withDefault(false),
  ),
  lanes: Flag.String("lanes").pipe(
    Flag.withDescription("Write the final lane states Markdown to this path."),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription(
    "Apply the fail-closed outcome matrix to the DRY_RUN_* lane environment values.",
  ),
  Command.withHandler((config) =>
    resolveDryRunOutcomeCommand(config.githubOutput, Option.getOrUndefined(config.lanes)),
  ),
);

export const validateMergeCommand = Command.make("validate-merge", {
  prNumber: Flag.Int("pr-number").pipe(Flag.withDescription("The designated sync PR number.")),
  headSha: Flag.String("head-sha").pipe(
    Flag.withDescription("Full PR head SHA from the trusted event payload."),
  ),
  baseSha: Flag.String("base-sha").pipe(
    Flag.withDescription("Full PR base SHA from the trusted event payload."),
  ),
  baseRepo: Flag.String("base-repo").pipe(
    Flag.withDescription("Base repository full name from the payload."),
  ),
  baseRef: Flag.String("base-ref").pipe(Flag.withDescription("Base branch from the payload.")),
  headRepo: Flag.String("head-repo").pipe(
    Flag.withDescription("Head repository full name from the payload."),
  ),
  headRef: Flag.String("head-ref").pipe(Flag.withDescription("Head branch from the payload.")),
}).pipe(
  Command.withDescription(
    "Validate a designated sync PR head as the exact two-parent merge of the current base and the upstream tag.",
  ),
  Command.withHandler((config) =>
    Effect.gen(function* () {
      const shared = yield* upstreamSyncRootCommand;
      yield* validateUpstreamSyncMerge({
        cwd: shared.cwd,
        prNumber: config.prNumber,
        headSha: config.headSha,
        baseSha: config.baseSha,
        baseRepo: config.baseRepo,
        baseRef: config.baseRef,
        headRepo: config.headRepo,
        headRef: config.headRef,
      });
    }),
  ),
);

export const hotspotReportCommand = Command.make("hotspot-report", {
  prNumber: Flag.Int("pr-number").pipe(Flag.withDescription("The designated sync PR number.")),
  headSha: Flag.String("head-sha").pipe(
    Flag.withDescription("Full PR head SHA from the trusted event payload."),
  ),
  report: Flag.String("report").pipe(
    Flag.withDescription("Path to the downloaded dry-run report JSON artifact."),
  ),
  sourceRun: Flag.String("source-run").pipe(
    Flag.withDescription("URL of the dry-run workflow run the artifact came from."),
  ),
  output: Flag.String("output").pipe(
    Flag.withDescription("Write the hotspot report Markdown to this path."),
  ),
  artifactName: Flag.String("artifact-name").pipe(
    Flag.withDescription("Artifact name cited in the report source line."),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription(
    "Validate a trusted dry-run artifact against the real merge and render the hotspot report.",
  ),
  Command.withHandler((config) =>
    Effect.gen(function* () {
      const shared = yield* upstreamSyncRootCommand;
      yield* generateHotspotReport({
        cwd: shared.cwd,
        prNumber: config.prNumber,
        headSha: config.headSha,
        reportPath: config.report,
        sourceRun: config.sourceRun,
        outputPath: config.output,
        artifactName: Option.getOrUndefined(config.artifactName),
      });
    }),
  ),
);

export const upstreamSyncCommand = upstreamSyncRootCommand.pipe(
  Command.withDescription("Synchronize an upstream release into the fork in explicit phases."),
  Command.withSubcommands([
    prepareCommand,
    resolveCommand,
    verifyCommand,
    finishCommand,
    nextTagCommand,
    dryRunCommand,
    replayDryRunCommand,
    resolveOutcomeCommand,
    validateMergeCommand,
    hotspotReportCommand,
  ]),
);

if (import.meta.main) {
  // The server decodes every stdout line as an UpstreamSyncEvent, so jsonl mode must keep the failure report off stdout.
  const eventsAsJsonl = process.argv.join(" ").includes("--events jsonl");
  const program = Command.run(upstreamSyncCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
  );
  NodeRuntime.runMain(
    eventsAsJsonl
      ? program.pipe(Effect.tapCause((cause) => Console.error(Cause.pretty(cause))))
      : program,
    { disableErrorReporting: eventsAsJsonl },
  );
}
