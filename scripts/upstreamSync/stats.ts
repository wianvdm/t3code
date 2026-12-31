import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  type SeamState,
  type SeamRegistry,
  type SyncRates,
  type GateHalt,
  type SyncSignals,
  compareText,
  SyncStatsEntry,
  SEAM_REGISTRY_PATH,
  fingerprintOf,
} from "../seamRegistry.ts";
import serverPackage from "../../apps/server/package.json" with { type: "json" };
import { mergeStops } from "../upstreamResolver.ts";
import {
  GATE_FAILED_STOP,
  git,
  COMMIT_RECORD_START,
  WORKFLOWS_DIRECTORY,
  asSyncError,
  canonicalJson,
} from "./core.ts";
import {
  type DryRunConflictEntry,
  type UpstreamCommit,
  type ExportedName,
  parseCommitPaths,
  parseAddedExports,
  parseNullSeparated,
  exportedNamesOf,
} from "./parsers.ts";
import { type ResolverRecord, readResolverRecordIfPresent } from "./records.ts";
import { treeBlobs } from "./lockfile.ts";
import { readBlobTexts, classifyUpstreamPaths, resolverReportOf } from "./apply.ts";
import { type WorkflowGateIssue, workflowGateIssues } from "./gates.ts";
import type { ImpactReport, ResolverReport } from "./render.ts";
import { buildImpactReport } from "./impact.ts";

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
const SAVED_STATS_NAME = "upstream-sync.stats.json";
const CONVERGENCE_KIND_ORDER = ["add-add", "override-anchor", "export-name", "registry-commits"];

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
export const syncStatsOf = Effect.fn("upstream-sync.syncStatsOf")(function* (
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

interface SyncStatsEntryInput {
  readonly registry: SeamRegistry;
  readonly tag: string;
  // Given, not read from HEAD: once the merge is committed, HEAD is the merge itself.
  readonly baseSha: string;
  readonly upstreamSha: string;
}

// The sidecar records the stops and conflicts prepare raised, read back from the resolver record;
// a record without them (older prepare) falls back to the stops a fresh classification raises.
const computeSyncStatsEntry = Effect.fn("upstream-sync.computeSyncStatsEntry")(function* (
  cwd: string,
  input: SyncStatsEntryInput,
  recorded: ResolverRecord | undefined,
) {
  const { registry, tag, baseSha, upstreamSha } = input;
  const mergeBaseSha = (yield* git(cwd, ["merge-base", baseSha, upstreamSha])).trim();
  const decisions = yield* classifyUpstreamPaths(cwd, {
    registry,
    targetRef: upstreamSha,
    forkRef: baseSha,
  });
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

const SavedStats = Schema.fromJsonString(
  Schema.Struct({ key: Schema.String, entry: SyncStatsEntry }),
);
const encodeSavedStats = Schema.encodeEffect(SavedStats);
const decodeSavedStats = Schema.decodeEffect(SavedStats);

// Everything a saved entry depends on; a change to any of it computes the entry again.
const savedStatsKeyOf = Effect.fn("upstream-sync.savedStatsKeyOf")(function* (
  cwd: string,
  input: SyncStatsEntryInput,
  recorded: ResolverRecord | undefined,
) {
  const { tag, baseSha, upstreamSha } = input;
  return canonicalJson({
    tag,
    baseSha,
    upstreamSha,
    registry: yield* git(cwd, ["ls-tree", baseSha, "--", SEAM_REGISTRY_PATH]),
    resolver: fingerprintOf(
      canonicalJson({ stops: recorded?.stops, conflicts: recorded?.conflicts }),
    ),
    scriptVersion: serverPackage.version,
  });
});

// Computing an entry costs a classification and an impact report, so a repeated verify reuses it.
export const syncStatsEntryOf = Effect.fn("upstream-sync.syncStatsEntryOf")(function* (
  cwd: string,
  input: SyncStatsEntryInput,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const recorded = yield* readResolverRecordIfPresent(cwd, input.tag);
  const key = yield* savedStatsKeyOf(cwd, input, recorded);
  const gitDir = (yield* git(cwd, ["rev-parse", "--absolute-git-dir"])).trim();
  const savedPath = path.join(gitDir, SAVED_STATS_NAME);
  // An absent, unreadable or half-written file only means the entry is computed again.
  const saved = yield* fs
    .readFileString(savedPath)
    .pipe(Effect.flatMap(decodeSavedStats), Effect.option);
  if (Option.isSome(saved) && saved.value.key === key) return saved.value.entry;
  const entry = yield* computeSyncStatsEntry(cwd, input, recorded);
  const text = yield* encodeSavedStats({ key, entry }).pipe(Effect.mapError(asSyncError));
  const temporaryPath = `${savedPath}.tmp`;
  yield* fs.writeFileString(temporaryPath, `${text}\n`).pipe(Effect.mapError(asSyncError));
  yield* fs.rename(temporaryPath, savedPath).pipe(Effect.mapError(asSyncError));
  return entry;
});
