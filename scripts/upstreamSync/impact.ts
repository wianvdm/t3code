import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import {
  type RegionLookup,
  type SeamAnchor,
  locateRegion,
  normalizeRegion,
  type SeamRegistry,
  type Seam,
  readFileAt,
  compareText,
} from "../seamRegistry.ts";
import { asSyncError, runGit, GitCommandError, git } from "./core.ts";
import { parseNullSeparated } from "./parsers.ts";
import { mergeTreeConflicts } from "./trial.ts";
import type { ImpactReport } from "./render.ts";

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

export const countLegacyEntries = (registry: SeamRegistry): number =>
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

export const featuresOf = (registry: SeamRegistry, path: string): Array<string> => {
  const entry = registry.files[path];
  if (entry === undefined || "legacy" in entry) return [];
  return [...new Set(entry.seams.map((seam) => seam.feature))].sort();
};
