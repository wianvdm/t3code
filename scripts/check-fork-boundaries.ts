// oxlint-disable effecttsgo/node-builtin-import -- reports violations through process.exitCode like check-changed.
// ++ fork-boundary checker: holds a PR to the seam registry (plusplus/ARCHITECTURE.md,
// "PR guard"). Policy comes from the trusted base registry, the PR's claims from the
// head registry, and anchors are only judged against upstream text at the base
// upstreamRef, which a PR cannot move. Any Git, JSON, or policy error fails closed.
// Local: `node scripts/check-fork-boundaries.ts [base-ref]` checks the working tree
// against origin/main by default; CI adds `--head <sha> --summary <file>`.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodePath from "node:path";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  addedAllowListEntries,
  identityAllowedPaths,
  scanText,
  upstreamMentioningPaths,
} from "./identityScan.ts";
import {
  SEAM_REGISTRY_PATH,
  collectStreamAsString,
  compareText,
  fingerprintOf,
  forkDeltas,
  locateRegion,
  opRequiredIssues,
  parseSeamRegistry,
  readFileAt,
  registryProblems,
  seamFingerprint,
  snapshotWorkingTree,
  type Delta,
  type RegistryFile,
  type SeamRegistry,
  type SeamRegistryError,
  type Seam,
  type Sibling,
} from "./seamRegistry.ts";
import { replayIdentity, type IdentityInput } from "./seamReplay.ts";

export const DEFAULT_BASE_REF = "origin/main";

const FULL_SHA = /^[0-9a-f]{40}$/;
const WORKING_TREE_LABEL = "working tree";
const SYNC_DESIGNATION_ISSUE = 50;
const MIGRATION_REGISTRY_PATH = "apps/server/src/persistence/Migrations.ts";
const MIGRATION_DIRECTORY_PREFIX = "apps/server/src/persistence/Migrations/";
const TEST_FILE_SUFFIX = ".test.ts";

export type ChangeStatus = "A" | "D" | "M";

export type BoundaryChange = { readonly status: ChangeStatus; readonly path: string };

export type BoundaryVerdict =
  | "ALLOW_OWNED"
  | "ALLOW_UPSTREAM_EQUAL"
  | "ALLOW_REGISTERED"
  | "ZERO_DELTA_FORK_LINES"
  | "REGISTRY_INVALID"
  | "UPSTREAM_REF_MOVED"
  | "UNREGISTERED"
  | "STALE_ENTRY"
  | "DELTA_EXCEEDED"
  | "DELTA_MISMATCH"
  | "UPSTREAM_DELETED"
  | "MIGRATION_FORK"
  | "LEGACY_ADDED"
  | "OVERRIDE_LIFETIME"
  | "GROUP_SPLIT"
  | "LEGACY_GREW"
  | "ANCHOR_BROKEN"
  | "REPLAY_MISSING"
  | "REPLAY_MISMATCH"
  | "SYNC_REGISTRY_INCONSISTENT"
  | "IDENTITY_UPSTREAM"
  | "FACADE_BYPASS";

export interface BoundaryFinding {
  readonly path: string;
  readonly verdict: BoundaryVerdict;
  readonly detail: string;
}

export const ALLOWED_VERDICTS: ReadonlySet<BoundaryVerdict> = new Set([
  "ALLOW_OWNED",
  "ALLOW_UPSTREAM_EQUAL",
  "ALLOW_REGISTERED",
]);

export const isViolation = (finding: BoundaryFinding): boolean =>
  !ALLOWED_VERDICTS.has(finding.verdict);

const ZERO_DELTA_CLASSES = ["docs", "i18n", "workflows", "tests"] as const;

type ZeroDeltaClass = (typeof ZERO_DELTA_CLASSES)[number];
export type ZeroDeltaTotals = Record<ZeroDeltaClass, { files: number; added: number }>;

const MARKDOWN_PATH = /\.mdx?$/;
const I18N_CATALOG_PATH = /^apps\/(?:web|mobile)\/src\/i18n\/translations\/[^/]+\.json$/;
const WORKFLOW_PATH = /^\.github\/workflows\//;
const TEST_FILE_PATH = /(?:^|\/)__tests__\/|\.test\.[^/]+$/;

export function zeroDeltaClassOf(path: string): ZeroDeltaClass | undefined {
  if (MARKDOWN_PATH.test(path)) return "docs";
  if (I18N_CATALOG_PATH.test(path)) return "i18n";
  if (WORKFLOW_PATH.test(path)) return "workflows";
  if (TEST_FILE_PATH.test(path)) return "tests";
  return undefined;
}

export function zeroDeltaTotals(registry: SeamRegistry): ZeroDeltaTotals {
  const totals: ZeroDeltaTotals = {
    docs: { files: 0, added: 0 },
    i18n: { files: 0, added: 0 },
    workflows: { files: 0, added: 0 },
    tests: { files: 0, added: 0 },
  };
  for (const [path, entry] of Object.entries(registry.files)) {
    const className = zeroDeltaClassOf(path);
    if (className === undefined) continue;
    const current = totals[className];
    totals[className] = {
      files: current.files + 1,
      added: current.added + entry.delta[0],
    };
  }
  return totals;
}

const ZERO_DELTA_RESIDUAL_PREFIXES = [
  "++ service fixture:",
  "++ type changes:",
  "Non-vitest test:",
  "Platform skip:",
  "Windows Tests runs this file:",
] as const;

const zeroDeltaForkLineFindings = (
  registry: SeamRegistry,
  upstreamPaths: ReadonlySet<string>,
): Array<BoundaryFinding> =>
  Object.entries(registry.files).flatMap(([path, entry]) => {
    const className = zeroDeltaClassOf(path);
    if (className === undefined || !upstreamPaths.has(path) || entry.delta[0] === 0) return [];
    if (
      className === "tests" &&
      "legacy" in entry &&
      ZERO_DELTA_RESIDUAL_PREFIXES.some((prefix) => entry.reason?.startsWith(prefix))
    ) {
      return [];
    }
    if (
      !("legacy" in entry) &&
      entry.seams.every((seam) => seam.mechanism === "override" && seam.reason !== undefined)
    ) {
      return [];
    }
    return [
      {
        path,
        verdict: "ZERO_DELTA_FORK_LINES" as const,
        detail: `${className}: recorded delta ${deltaText(entry.delta)}; fork lines in an upstream zero-delta file need a reasoned override or a named residual`,
      },
    ];
  });

const git = Effect.fn("forkBoundaries.git")(function* (cwd: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner
    .spawn(
      ChildProcess.make("git", ["-c", "core.quotePath=false", ...args], {
        cwd,
        stdin: "ignore",
        env: { GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
        extendEnv: true,
      }),
    )
    .pipe(
      Effect.mapError(
        (cause) => `fork-boundaries: failed to start git ${args.join(" ")}: ${String(cause)}`,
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
      (cause) => `fork-boundaries: failed while reading git ${args.join(" ")}: ${String(cause)}`,
    ),
  );
  if (exitCode !== 0) {
    return yield* Effect.fail(
      `fork-boundaries: git ${args.join(" ")} exited with code ${exitCode}: ${stderr.trim()}`,
    );
  }
  return stdout;
}, Effect.scoped);

const registryError = (error: SeamRegistryError): string => `fork-boundaries: ${error.message}`;

export interface NameStatusRecord {
  readonly status: "A" | "D" | "M" | "R" | "T";
  readonly path: string;
  readonly upstreamPath?: string;
}

// `git diff --name-status -z` output: NUL-separated, a rename record carries two
// paths (the checker diffs with --no-renames, so R is defence). Any other status
// letter (copy, unmerged) is rejected: skipping it would misread the path tokens
// that follow as further statuses.
export function parseNameStatusZ(output: string): NameStatusRecord[] {
  const tokens = output.split("\0").filter((token) => token.length > 0);
  const records: NameStatusRecord[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token === undefined) break;
    const letter = token[0];
    if (letter === "R") {
      const upstreamPath = tokens[++index];
      const path = tokens[++index];
      if (upstreamPath === undefined || path === undefined) break;
      records.push({ status: "R", path, upstreamPath });
    } else if (letter === "A" || letter === "D" || letter === "M" || letter === "T") {
      const path = tokens[++index];
      if (path === undefined) break;
      records.push({ status: letter, path });
    } else {
      throw new Error(
        `parseNameStatusZ: unsupported git name-status "${token}" at token ${index}; only A, D, M, R, and T records are supported`,
      );
    }
  }
  return records;
}

// --no-renames reports a rename as its old and new path; an R record is still
// flattened so a rename of an upstream path fails on both of its halves. A
// typechange replaces the file, so it counts as a deletion of the path.
export function collectChanges(diffOutput: string): BoundaryChange[] {
  const changes: BoundaryChange[] = [];
  const seen = new Set<string>();
  const add = (status: ChangeStatus, path: string) => {
    if (seen.has(path)) return;
    seen.add(path);
    changes.push({ status, path });
  };
  for (const record of parseNameStatusZ(diffOutput)) {
    if (record.status === "R") {
      add("D", record.upstreamPath ?? record.path);
      add("A", record.path);
    } else {
      add(record.status === "T" ? "D" : record.status, record.path);
    }
  }
  return changes;
}

const entryOf = (registry: SeamRegistry, path: string): RegistryFile | undefined =>
  Object.hasOwn(registry.files, path) ? registry.files[path] : undefined;

const legacyEntryCount = (registry: SeamRegistry): number =>
  Object.values(registry.files).filter((entry) => "legacy" in entry).length;

const migrationFindings = (
  changes: ReadonlyArray<BoundaryChange>,
  headRegistry: SeamRegistry,
  paths: {
    readonly base: ReadonlySet<string>;
    readonly upstream?: {
      readonly base: ReadonlySet<string>;
      readonly head: ReadonlySet<string>;
    };
  },
): Array<BoundaryFinding> => {
  const findings: Array<BoundaryFinding> = [];
  if (entryOf(headRegistry, MIGRATION_REGISTRY_PATH) !== undefined) {
    findings.push({
      path: MIGRATION_REGISTRY_PATH,
      verdict: "MIGRATION_FORK",
      detail: "the migration registry may not carry a ++ registry entry",
    });
  }
  const upstream = paths.upstream;
  for (const { path, status } of changes) {
    const upstreamRemoved =
      upstream !== undefined && upstream.base.has(path) && !upstream.head.has(path);
    if (
      status !== "D" ||
      !path.startsWith(MIGRATION_DIRECTORY_PREFIX) ||
      path.endsWith(TEST_FILE_SUFFIX) ||
      !paths.base.has(path) ||
      upstreamRemoved
    ) {
      continue;
    }
    findings.push({
      path,
      verdict: "MIGRATION_FORK",
      detail: "an applied migration may not be deleted or renamed",
    });
  }
  return findings;
};

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

// A path is touched when the PR changes it or when its registry entry differs
// between base and head (added, removed, or edited).
export function touchedPaths(
  changes: ReadonlyArray<BoundaryChange>,
  baseRegistry: SeamRegistry,
  headRegistry: SeamRegistry,
): Map<string, ChangeStatus | undefined> {
  const touched = new Map<string, ChangeStatus | undefined>(
    changes.map(({ path, status }) => [path, status]),
  );
  const keys = new Set([...Object.keys(baseRegistry.files), ...Object.keys(headRegistry.files)]);
  for (const path of keys) {
    if (touched.has(path)) continue;
    if (!sameJson(entryOf(baseRegistry, path), entryOf(headRegistry, path))) {
      touched.set(path, undefined);
    }
  }
  return touched;
}

// Siblings whose record is new or changed in head, matched by upstream path.
export function touchedSiblings(
  baseRegistry: SeamRegistry,
  headRegistry: SeamRegistry,
): Array<Sibling> {
  const baseByUpstream = new Map(
    baseRegistry.siblings.map((sibling) => [sibling.upstream, sibling]),
  );
  return headRegistry.siblings.filter(
    (sibling) => !sameJson(baseByUpstream.get(sibling.upstream), sibling),
  );
}

const seamLabel = (seam: Seam): string => `${seam.id} ${JSON.stringify(seam.anchor)}`;

export function seamAnchorProblems(
  path: string,
  upstreamText: string | undefined,
  seams: ReadonlyArray<Seam>,
): Array<string> {
  if (upstreamText === undefined) {
    return seams.map((seam) => `${seamLabel(seam)}: ${path} is absent at the upstream ref`);
  }
  return seams.flatMap((seam) => {
    const lookup = locateRegion(path, upstreamText, seam.anchor);
    if (lookup._tag === "Missing") return [`${seamLabel(seam)}: anchor is missing`];
    if (lookup._tag === "Ambiguous") {
      return [`${seamLabel(seam)}: anchor is ambiguous (${lookup.matches} matches)`];
    }
    const actual = seamFingerprint(path, seam, lookup.text);
    return actual === seam.fingerprint
      ? []
      : [`${seamLabel(seam)}: fingerprint ${seam.fingerprint} does not match upstream ${actual}`];
  });
}

const STOP_MARKS = ["①", "②", "③"] as const;

export function replayIdentityProblems(input: IdentityInput): Array<string> {
  const result = replayIdentity(input);
  if (result._tag === "Halted") {
    return result.results
      .filter((seam) => seam.outcome === "halted")
      .map(
        (seam) =>
          `replay identity: ${seam.seamId} halted ${STOP_MARKS[(seam.stop ?? 1) - 1]}: ${seam.reason}`,
      );
  }
  if (result._tag !== "Differs") return [];
  return [
    `replay identity: line ${result.line} is not produced by any op: fork \`${result.fork}\`, replay \`${result.replayed}\``,
  ];
}

export function siblingAnchorProblem(
  sibling: Sibling,
  upstreamText: string | undefined,
): string | undefined {
  if (upstreamText === undefined)
    return `sibling ${sibling.upstream} is absent at the upstream ref`;
  const actual = fingerprintOf(upstreamText);
  return actual === sibling.fingerprint
    ? undefined
    : `sibling fingerprint ${sibling.fingerprint} does not match upstream ${actual}`;
}

const grew = (before: Delta, after: Delta): boolean => after[0] > before[0] || after[1] > before[1];

const sameDelta = (a: Delta, b: Delta): boolean => a[0] === b[0] && a[1] === b[1];

const recordedDeltaProblems = (
  registry: SeamRegistry,
  deltas: ReadonlyMap<string, Delta>,
): Array<string> =>
  Object.entries(registry.files).flatMap(([path, entry]) => {
    const actual = deltas.get(path);
    return actual === undefined || sameDelta(actual, entry.delta)
      ? []
      : [
          `${path}: recorded delta ${deltaText(entry.delta)} does not match actual ${deltaText(actual)}`,
        ];
  });

export interface PathFacts {
  readonly path: string;
  readonly change: ChangeStatus | undefined;
  readonly upstreamOwned: boolean;
  readonly entry: RegistryFile | undefined;
  readonly baseEntry: RegistryFile | undefined;
  readonly forkPointEntry: RegistryFile | undefined;
  readonly delta: Delta | undefined;
  readonly anchorProblems: ReadonlyArray<string>;
  readonly replayProblems: ReadonlyArray<string>;
}

const deltaText = ([added, removed]: Delta): string => `+${added} -${removed}`;

const seamsOf = (entry: RegistryFile | undefined): ReadonlyArray<Seam> =>
  entry === undefined || "legacy" in entry ? [] : entry.seams;

const legacyShapeProblem = (baseEntry: RegistryFile | undefined): string | undefined => {
  if (baseEntry === undefined) {
    return "a new entry must record seams: legacy entries are bootstrap-only";
  }
  return "legacy" in baseEntry
    ? undefined
    : "an entry with seams may not convert to legacy: that drops its anchors";
};

// An entry the branch never edited differs from the base only because the base moved on.
const legacyAddedProblem = (
  entry: RegistryFile | undefined,
  baseEntry: RegistryFile | undefined,
  forkPointEntry: RegistryFile | undefined,
): string | undefined => {
  if (entry === undefined || !("legacy" in entry)) return undefined;
  const problem = legacyShapeProblem(baseEntry);
  if (problem !== undefined && sameJson(entry, forkPointEntry)) {
    return "the base changed this entry after this branch forked; rebase onto the base";
  }
  return problem;
};

// Checks 1-4 for one touched path; a path collects every failure it earns.
export function classifyPath(facts: PathFacts): Array<BoundaryFinding> {
  const { path, change, upstreamOwned, entry, baseEntry, forkPointEntry, delta } = facts;
  if (!upstreamOwned && entry === undefined) {
    return [{ path, verdict: "ALLOW_OWNED", detail: "absent at upstreamRef: ++ owned" }];
  }
  const failures: Array<BoundaryFinding> = [];
  const fail = (verdict: BoundaryVerdict, detail: string) =>
    failures.push({ path, verdict, detail });

  if (upstreamOwned && change === "D") {
    fail("UPSTREAM_DELETED", "an upstream-owned file may not be deleted or renamed");
  }
  if (delta !== undefined && entry === undefined) {
    fail("UNREGISTERED", `fork delta ${deltaText(delta)} has no registry entry`);
  }
  if (delta === undefined && entry !== undefined) {
    fail("STALE_ENTRY", "the file no longer differs from upstream; remove the registry entry");
  }
  if (delta !== undefined && entry !== undefined) {
    const [recordedAdded, recordedRemoved] = entry.delta;
    if (delta[0] > recordedAdded || delta[1] > recordedRemoved) {
      fail(
        "DELTA_EXCEEDED",
        `delta ${deltaText(delta)} exceeds the recorded ${deltaText(entry.delta)}; raise the entry to accept it`,
      );
    } else if (!sameDelta(delta, entry.delta)) {
      fail(
        "DELTA_MISMATCH",
        `delta ${deltaText(delta)} is below the recorded ${deltaText(entry.delta)}; set the entry to the actual delta`,
      );
    }
  }
  const legacyProblem = legacyAddedProblem(entry, baseEntry, forkPointEntry);
  if (legacyProblem !== undefined) fail("LEGACY_ADDED", legacyProblem);
  const baseSeams = new Map(seamsOf(baseEntry).map((seam) => [seam.id, seam]));
  const forkPointSeams = new Map(seamsOf(forkPointEntry).map((seam) => [seam.id, seam]));
  for (const seam of seamsOf(entry)) {
    if (seam.mechanism !== "override") continue;
    const previous = baseSeams.get(seam.id);
    if (previous !== undefined && sameJson(previous, seam)) continue;
    if (seam.issue !== undefined && (seam.expires !== undefined || seam.permanent === true)) {
      continue;
    }
    const detail = sameJson(seam, forkPointSeams.get(seam.id))
      ? "the base changed this entry after this branch forked; rebase onto the base"
      : `override ${seam.id} needs issue plus expires or permanent: true`;
    fail("OVERRIDE_LIFETIME", detail);
  }
  for (const problem of facts.anchorProblems) fail("ANCHOR_BROKEN", problem);
  for (const problem of facts.replayProblems) fail("REPLAY_MISMATCH", problem);

  if (failures.length > 0) return failures;
  return entry === undefined
    ? [{ path, verdict: "ALLOW_UPSTREAM_EQUAL", detail: "identical to upstreamRef" }]
    : [
        {
          path,
          verdict: "ALLOW_REGISTERED",
          detail: `matches the recorded ${deltaText(entry.delta)}`,
        },
      ];
}

export type RegistryChangeKind =
  | "added"
  | "raised"
  | "new seam"
  | "new sibling"
  | "changed"
  | "allow-list";

export interface RegistryChange {
  readonly path: string;
  readonly kind: RegistryChangeKind;
  readonly detail: string;
}

export function expiredOverrides(registry: SeamRegistry, today: string) {
  return Object.entries(registry.files).flatMap(([path, entry]) =>
    seamsOf(entry).flatMap((seam) =>
      seam.mechanism === "override" && seam.expires !== undefined && seam.expires < today
        ? [{ path, id: seam.id, expires: seam.expires }]
        : [],
    ),
  );
}

export function sharedModuleGroupFindings(registry: SeamRegistry): Array<BoundaryFinding> {
  const byModule = new Map<
    string,
    {
      readonly from: string;
      readonly rows: Array<{ readonly path: string; readonly seam: Seam }>;
    }
  >();
  for (const [path, entry] of Object.entries(registry.files)) {
    for (const seam of seamsOf(entry)) {
      if (seam.mechanism !== "override" || !("import" in seam.anchor)) continue;
      if (seam.anchor.import.specifier === undefined) continue;
      const { from } = seam.anchor.import;
      const module = from.startsWith(".")
        ? NodePath.posix.normalize(NodePath.posix.join(NodePath.posix.dirname(path), from))
        : from;
      const shared = byModule.get(module) ?? { from: module, rows: [] };
      shared.rows.push({ path, seam });
      byModule.set(module, shared);
    }
  }
  return [...byModule.values()]
    .sort((a, b) => compareText(a.from, b.from))
    .flatMap(({ from, rows }) => {
      if (rows.length < 2) return [];
      const groups = new Set(rows.map(({ seam }) => seam.group));
      if (groups.size === 1 && !groups.has(undefined)) return [];
      const consumers = rows
        .map(({ path, seam }) => `${path} (${seam.id}: ${seam.group ?? "missing"})`)
        .join(", ");
      return [
        {
          path: SEAM_REGISTRY_PATH,
          verdict: "GROUP_SPLIT" as const,
          detail: `${from}: ${consumers}; consumer overrides of one upstream module must share one group id`,
        },
      ];
    });
}

const SEAM_REVIEWED_FIELDS = [
  "feature",
  "group",
  "mechanism",
  "op",
  "anchor",
  "reason",
  "target",
  "issue",
  "expires",
  "permanent",
] as const;

// The fingerprint is left out: check 4 holds it to the upstream text.
const changedSeamFields = (before: Seam, after: Seam): Array<string> =>
  SEAM_REVIEWED_FIELDS.filter((field) => !sameJson(before[field], after[field]));

function seamChanges(
  path: string,
  before: ReadonlyArray<Seam>,
  after: ReadonlyArray<Seam>,
): Array<RegistryChange> {
  const changes: Array<RegistryChange> = [];
  const beforeById = new Map(before.map((seam) => [seam.id, seam]));
  for (const seam of after) {
    const previous = beforeById.get(seam.id);
    if (previous === undefined) {
      changes.push({ path, kind: "new seam", detail: `${seam.id} (${seam.mechanism})` });
      continue;
    }
    const fields = changedSeamFields(previous, seam);
    if (fields.length === 0) continue;
    changes.push({ path, kind: "changed", detail: `${seam.id}: ${fields.join(", ")} changed` });
  }
  const afterIds = new Set(after.map((seam) => seam.id));
  for (const seam of before.filter(({ id }) => !afterIds.has(id))) {
    changes.push({ path, kind: "changed", detail: `${seam.id}: removed` });
  }
  return changes;
}

// Rows show the file's actual delta: a recorded figure that differs fails check 2.
function entryChanges(
  path: string,
  before: RegistryFile | undefined,
  after: RegistryFile,
  actualDelta: Delta | undefined,
): Array<RegistryChange> {
  const changes: Array<RegistryChange> = [];
  const shown = actualDelta ?? after.delta;
  if (before === undefined) {
    const shape = "legacy" in after ? "legacy" : "seams";
    changes.push({ path, kind: "added", detail: `${shape}, delta ${deltaText(shown)}` });
  } else if (grew(before.delta, shown)) {
    changes.push({
      path,
      kind: "raised",
      detail: `${deltaText(before.delta)} -> ${deltaText(shown)}`,
    });
  }
  if ("legacy" in after) {
    if (seamsOf(before).length > 0) {
      changes.push({ path, kind: "changed", detail: "seams -> legacy" });
    }
    return changes;
  }
  return [...changes, ...seamChanges(path, seamsOf(before), after.seams)];
}

const KIND_ORDER: Record<RegistryChangeKind, number> = {
  added: 0,
  raised: 1,
  "new seam": 2,
  "new sibling": 3,
  changed: 4,
  "allow-list": 5,
};

function siblingChanges(
  baseSiblings: ReadonlyArray<Sibling>,
  headSiblings: ReadonlyArray<Sibling>,
): Array<RegistryChange> {
  const baseByUpstream = new Map(baseSiblings.map((sibling) => [sibling.upstream, sibling]));
  const changed = headSiblings.flatMap((sibling): Array<RegistryChange> => {
    const known = baseByUpstream.get(sibling.upstream);
    if (known === undefined) {
      const detail = `${sibling.plusplus} (${sibling.feature})`;
      return [{ path: sibling.upstream, kind: "new sibling", detail }];
    }
    if (sameJson(known, sibling)) return [];
    const detail = `${sibling.plusplus} (${sibling.feature}): record changed`;
    return [{ path: sibling.upstream, kind: "changed", detail }];
  });
  const headUpstreams = new Set(headSiblings.map((sibling) => sibling.upstream));
  const removed = baseSiblings
    .filter((sibling) => !headUpstreams.has(sibling.upstream))
    .map((sibling): RegistryChange => {
      const detail = `${sibling.plusplus} (${sibling.feature}): removed`;
      return { path: sibling.upstream, kind: "changed", detail };
    });
  return [...changed, ...removed];
}

// Check 5: every entry a PR adds, raises, removes or edits is a maintainer decision.
// Unchanged and lowered entries are not listed.
export function summarizeRegistryChanges(
  baseRegistry: SeamRegistry,
  headRegistry: SeamRegistry,
  actualDeltas: ReadonlyMap<string, Delta>,
): Array<RegistryChange> {
  const paths = new Set([...Object.keys(baseRegistry.files), ...Object.keys(headRegistry.files)]);
  const changes = [
    ...[...paths].flatMap((path) => {
      const after = entryOf(headRegistry, path);
      if (after === undefined) {
        return [{ path, kind: "changed" as const, detail: "entry removed" }];
      }
      return entryChanges(path, entryOf(baseRegistry, path), after, actualDeltas.get(path));
    }),
    ...siblingChanges(baseRegistry.siblings, headRegistry.siblings),
  ];
  return changes.sort(
    (a, b) => compareText(a.path, b.path) || KIND_ORDER[a.kind] - KIND_ORDER[b.kind],
  );
}

export interface SyncDesignation {
  readonly upstreamSync: string | undefined;
  readonly designationError: string | undefined;
  readonly syncMerge: string | undefined;
}

// Exempt only for a verified designation (#50) whose merge validation passed.
export const isDesignatedSyncPr = ({
  upstreamSync,
  designationError,
  syncMerge,
}: SyncDesignation): boolean =>
  upstreamSync === "true" && designationError === "false" && syncMerge === "success";

// The decision reads these three variables and nothing else: labels, title,
// branch name and the event payload are PR-author controlled.
export const designationFromEnv = (
  env: Readonly<Record<string, string | undefined>>,
): SyncDesignation => ({
  upstreamSync: env["UPSTREAM_SYNC"],
  designationError: env["SYNC_DESIGNATION_ERROR"],
  syncMerge: env["SYNC_MERGE_RESULT"],
});

// Only CI (--head) runs the sync job whose results the designation reads; a local
// run has none, so it never exempts.
export const isExemptRun = (
  headSha: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): boolean => headSha !== undefined && isDesignatedSyncPr(designationFromEnv(env));

// The sync's Finish sets UPSTREAM_SYNC_FINISH_TAG before the sync commit exists. Only a
// working-tree run reads it, so CI (always --head) never does; the run still has to prove
// the move with MERGE_HEAD (proveLocalSync).
export const localSyncTagFromEnv = (
  headSha: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined =>
  headSha === undefined ? env["UPSTREAM_SYNC_FINISH_TAG"] || undefined : undefined;

export interface BoundaryRun {
  readonly base: string;
  readonly head: string;
  readonly forkPoint: string;
  readonly upstreamRef: string;
  readonly mode: "checked" | "exempt" | "local-sync";
  readonly localSync?: LocalSync;
  readonly zeroDelta:
    | { readonly base: ZeroDeltaTotals; readonly head: ZeroDeltaTotals }
    | undefined;
  readonly registryChanges: ReadonlyArray<RegistryChange>;
  readonly expiredOverrides: ReadonlyArray<ReturnType<typeof expiredOverrides>[number]>;
  readonly findings: ReadonlyArray<BoundaryFinding>;
}

const codeSpan = (text: string): string => `\`${text.replace(/[`|\r\n]/g, " ")}\``;

export function renderReport(run: BoundaryRun): string {
  const violations = run.findings.filter(isViolation);
  const allowed = run.findings.filter((finding) => !isViolation(finding));
  const mode = {
    checked: "checked",
    exempt: `exempt (designated upstream-sync PR, #${SYNC_DESIGNATION_ISSUE} designation)`,
    "local-sync": `local sync of ${codeSpan(run.localSync?.tag ?? "")} (MERGE_HEAD ${run.localSync?.mergeHead})`,
  }[run.mode];
  const lines = [
    "## Fork boundaries",
    "",
    `- base ${codeSpan(run.base)}, head ${codeSpan(run.head)}, fork point ${codeSpan(run.forkPoint)}`,
    `- upstreamRef ${codeSpan(run.upstreamRef)}`,
    `- mode: ${mode}`,
    "",
  ];
  if (run.zeroDelta !== undefined) {
    lines.push(
      "### Zero-delta classes (base -> head)",
      "",
      "| Class | Files | Added |",
      "| :-- | --: | --: |",
    );
    for (const className of ZERO_DELTA_CLASSES) {
      const before = run.zeroDelta.base[className];
      const after = run.zeroDelta.head[className];
      lines.push(
        `| ${className} | ${before.files} -> ${after.files} | +${before.added} -> +${after.added} |`,
      );
    }
    lines.push("");
  }
  if (run.expiredOverrides.length > 0) {
    lines.push("### Expired overrides", "");
    for (const { path, id, expires } of run.expiredOverrides) {
      lines.push(`- ${codeSpan(id)} (${codeSpan(path)}) expired ${codeSpan(expires)}`);
    }
    lines.push("");
  }
  lines.push(
    `### Registry entries this PR adds, raises or changes (${run.registryChanges.length})`,
    "",
  );
  if (run.registryChanges.length === 0) {
    lines.push(
      {
        checked: "(none)",
        exempt: "(skipped for a designated sync PR)",
        "local-sync": "(skipped for a local sync)",
      }[run.mode],
    );
  } else {
    lines.push("| Change | Path | Detail |", "| :-- | :-- | :-- |");
    for (const { kind, path, detail } of run.registryChanges) {
      lines.push(`| ${kind} | ${codeSpan(path)} | ${codeSpan(detail)} |`);
    }
  }
  lines.push("", `### Violations (${violations.length})`, "");
  if (violations.length === 0) {
    lines.push("(none)");
  } else {
    lines.push("| Verdict | Path | Detail |", "| :-- | :-- | :-- |");
    for (const { verdict, path, detail } of violations) {
      lines.push(`| ${verdict} | ${codeSpan(path)} | ${codeSpan(detail)} |`);
    }
  }
  lines.push(
    "",
    `### Allowed (${allowed.length})`,
    "",
    "<details>",
    "<summary>Paths</summary>",
    "",
  );
  for (const { verdict, path, detail } of allowed) {
    lines.push(`- ${verdict} ${codeSpan(path)}: ${codeSpan(detail)}`);
  }
  lines.push("", "</details>");
  return lines.join("\n");
}

const treePaths = Effect.fn("forkBoundaries.treePaths")(function* (cwd: string, ref: string) {
  const output = yield* git(cwd, ["ls-tree", "-r", "--name-only", "-z", ref]).pipe(
    Effect.mapError(
      (error) =>
        `fork-boundaries: cannot list the tree of ${ref}; refusing to guess ownership: ${error}`,
    ),
  );
  return new Set(output.split("\0").filter((path) => path.length > 0));
});

const resolveCommit = Effect.fn("forkBoundaries.resolveCommit")(function* (
  cwd: string,
  ref: string,
) {
  const resolved = (yield* git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).pipe(
    Effect.orElseSucceed(() => ""),
  )).trim();
  return FULL_SHA.test(resolved) ? resolved : undefined;
});

const loadBaseRegistry = Effect.fn("forkBoundaries.loadBaseRegistry")(function* (
  cwd: string,
  base: string,
) {
  const text = yield* git(cwd, ["show", `${base}:${SEAM_REGISTRY_PATH}`]).pipe(
    Effect.mapError(
      (error) =>
        `fork-boundaries: cannot read the trusted policy ${SEAM_REGISTRY_PATH} at base ${base}: ${error}`,
    ),
  );
  return yield* parseSeamRegistry(text).pipe(
    Effect.mapError(
      (error) =>
        `fork-boundaries: the trusted policy at base ${base} is not valid: ${error.message}`,
    ),
  );
});

// A bad head registry is a finding, not a crash, so the report still says why.
const loadHeadRegistry = Effect.fn("forkBoundaries.loadHeadRegistry")(function* (
  cwd: string,
  headTree: string,
) {
  return yield* git(cwd, ["show", `${headTree}:${SEAM_REGISTRY_PATH}`]).pipe(
    Effect.flatMap((text) =>
      parseSeamRegistry(text).pipe(Effect.mapError((error) => error.message)),
    ),
    Effect.map((registry) => ({ registry, problem: undefined })),
    Effect.catch((problem) => Effect.succeed({ registry: undefined, problem })),
  );
});

// The registry at a commit; undefined when it cannot be read.
const registryAt = Effect.fn("forkBoundaries.registryAt")(function* (cwd: string, commit: string) {
  return yield* git(cwd, ["show", `${commit}:${SEAM_REGISTRY_PATH}`]).pipe(
    Effect.mapError(String),
    Effect.flatMap((text) => parseSeamRegistry(text).pipe(Effect.mapError(String))),
    Effect.orElseSucceed(() => undefined),
  );
});

// A sync merge's second parent is the upstream commit the registry must name.
const syncParentProblems = Effect.fn("forkBoundaries.syncParentProblems")(function* (
  cwd: string,
  headRef: string,
  registry: SeamRegistry,
) {
  const parent = (yield* git(cwd, ["rev-parse", "--verify", "--quiet", `${headRef}^2`]).pipe(
    Effect.orElseSucceed(() => ""),
  )).trim();
  if (parent === "") return [`${headRef} is not a merge commit, so it cannot be an upstream sync`];
  return parent === registry.upstreamRef
    ? []
    : [`upstreamRef ${registry.upstreamRef} is not the merge's upstream parent ${parent}`];
});

export interface LocalSync {
  readonly tag: string;
  readonly mergeHead: string;
}

// Where the sync's prepare fetches a release (scripts/upstream-sync.ts). A plain tag of the
// same name is fork-controlled, so only this namespace can designate a sync.
const UPSTREAM_RELEASE_REF_PREFIX = "refs/upstream-sync/";

// The uncommitted counterpart of syncParentProblems: the merge in progress must have exactly
// one MERGE_HEAD, the tag's commit, and the head registry must name it. Returns a refusal
// reason, or the proven sync.
const proveLocalSync = Effect.fn("forkBoundaries.proveLocalSync")(function* (
  cwd: string,
  tag: string,
  upstreamRef: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const mergeHeadPath = path.resolve(
    cwd,
    (yield* git(cwd, ["rev-parse", "--git-path", "MERGE_HEAD"])).trim(),
  );
  const entries = (yield* fs.readFileString(mergeHeadPath).pipe(Effect.orElseSucceed(() => "")))
    .split(/\r?\n/)
    .filter((line) => line !== "");
  if (entries.length !== 1) {
    return `MERGE_HEAD has ${entries.length} entries, not exactly one`;
  }
  const mergeHead = entries[0]!;
  const tagCommit = yield* resolveCommit(cwd, `${UPSTREAM_RELEASE_REF_PREFIX}${tag}`);
  if (tagCommit !== mergeHead) {
    return `MERGE_HEAD ${mergeHead} is not ${tag} (${tagCommit ?? "unresolved"})`;
  }
  if (upstreamRef !== mergeHead) {
    return `the registry's upstreamRef ${upstreamRef} is not MERGE_HEAD ${mergeHead}`;
  }
  return { tag, mergeHead } satisfies LocalSync;
});

// Check 6: a changed file, or a file whose allow-list entry the PR removes, may not point at
// upstream unless it is allowed. Every allow-list entry the PR adds is listed for review but
// does not fail. A base without the list is the bootstrap that introduces it, so nothing
// counts as added.
const identityCheck = Effect.fn("forkBoundaries.identityCheck")(function* (input: {
  readonly cwd: string;
  readonly headTree: string;
  readonly changes: ReadonlyArray<BoundaryChange>;
  readonly registries: { readonly base: SeamRegistry; readonly head: SeamRegistry };
}) {
  const { cwd, headTree, changes, registries } = input;
  const allowed = identityAllowedPaths(registries.head);
  const headList = registries.head.identityAllowList ?? [];
  const baseList = registries.base.identityAllowList ?? [];
  const removedEntries = baseList.filter((path) => !headList.includes(path));
  const candidates = new Set([
    ...changes.filter(({ status }) => status !== "D").map(({ path }) => path),
    ...removedEntries,
  ]);
  const findings: Array<BoundaryFinding> = [];
  // One tree-wide grep keeps a sync PR with thousands of changed files from reading each one.
  const mentioning = new Set(yield* upstreamMentioningPaths(cwd, headTree));
  for (const path of [...candidates].sort(compareText)) {
    if (allowed.has(path) || !mentioning.has(path)) continue;
    const text = yield* git(cwd, ["show", `${headTree}:${path}`]);
    for (const hit of scanText(path, text)) {
      findings.push({
        path,
        verdict: "IDENTITY_UPSTREAM",
        detail: `line ${hit.line} [${hit.pattern}] ${hit.text}; fix it or add the path to identityAllowList`,
      });
    }
  }
  const additions: Array<RegistryChange> =
    registries.base.identityAllowList === undefined
      ? []
      : addedAllowListEntries(baseList, headList).map((path) => ({
          path,
          kind: "allow-list",
          detail: "new identityAllowList entry; the allow-list only shrinks without review",
        }));
  return { findings, additions };
});

const FACADE_WORKSPACE = /^((?:apps|packages)\/[^/]+)\/src\//;
const SOURCE_EXTENSION = /\.[cm]?tsx?$/;
const TEST_PATH = /\.(?:test|browser|setup)\.|(?:^|\/)__tests__\/|\/(?:test|testUtils)\//;
const COMMENT_LINE = /^\s*(?:\/\/|\*|\/\*)/;
const IMPORT_SPECIFIER = /(?:\bfrom\s*|\b(?:import|require)\s*\(?\s*)(["'])([^"']+)\1/g;
// The formatter wraps a long `import(` or `require(` so its specifier sits alone on the next line.
const WRAPPED_SPECIFIER = /^\s*(["'])((?:\.\.?\/|~\/)[^"']*)\1\s*,?\s*\)?/;
const JS_SUFFIX = /\.jsx?$/;
const FACADE_GREP_PATTERN =
  "(from|import|require)[[:space:]]*\\(?[[:space:]]*[\"']|^[[:space:]]*[\"'](\\.\\.?/|~/)";
const FACADE_GREP_PATHSPECS = ["apps", "packages"].flatMap((root) =>
  ["ts", "tsx", "mts", "cts"].map((extension) => `${root}/*/src/*.${extension}`),
);
// git grep exits 1 for "no match"; the colon keeps "exited with code 128:" from matching.
const GREP_NO_MATCH = "exited with code 1:";

export const isGrepNoMatch = (error: string): boolean => error.includes(GREP_NO_MATCH);

export interface ImportLine {
  readonly path: string;
  readonly line: number;
  readonly text: string;
}

const FACADE_FILE =
  /^(?:apps|packages)\/[^/]+\/src\/plusplus\/facade(?:\.[a-z][a-zA-Z0-9]*)?\.[cm]?tsx?$/;

const facadePathOf = (workspace: string): string => `${workspace}/src/plusplus/facade.ts`;

const resolutionCandidates = (target: string): Array<string> => {
  const withoutJsSuffix = target.replace(JS_SUFFIX, "");
  const swapped =
    withoutJsSuffix === target ? [] : [`${withoutJsSuffix}.ts`, `${withoutJsSuffix}.tsx`];
  return [
    target,
    `${target}.ts`,
    `${target}.tsx`,
    ...swapped,
    `${target}/index.ts`,
    `${target}/index.tsx`,
  ];
};

// Relative and `~/` specifiers only; a package name never points into an app.
const specifierTarget = (workspace: string, path: string, specifier: string) => {
  if (specifier.startsWith("~/")) return NodePath.posix.join(workspace, "src", specifier.slice(2));
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) return undefined;
  return NodePath.posix.join(NodePath.posix.dirname(path), specifier);
};

// Check 7: a ++ owned file (absent at upstreamRef) reaches its workspace's upstream-owned files
// only through `<workspace>/src/plusplus/facade.ts` or `facade.<area>.ts`. `lines` are the import-looking lines of the
// head tree; the first candidate present in the head tree is the module a bundler would load.
export function facadeBypassFindings(input: {
  readonly lines: ReadonlyArray<ImportLine>;
  readonly headPaths: ReadonlySet<string>;
  readonly upstreamPaths: ReadonlySet<string>;
}): Array<BoundaryFinding> {
  const { lines, headPaths, upstreamPaths } = input;
  const findings: Array<BoundaryFinding> = [];
  for (const { path, line, text } of lines) {
    const workspace = FACADE_WORKSPACE.exec(path)?.[1];
    if (workspace === undefined || upstreamPaths.has(path) || COMMENT_LINE.test(text)) continue;
    if (!SOURCE_EXTENSION.test(path) || TEST_PATH.test(path) || FACADE_FILE.test(path)) {
      continue;
    }
    const specifiers = [...text.matchAll(IMPORT_SPECIFIER)].map((match) => match[2]!);
    const wrapped = WRAPPED_SPECIFIER.exec(text)?.[2];
    if (wrapped !== undefined) specifiers.push(wrapped);
    for (const specifier of specifiers) {
      const target = specifierTarget(workspace, path, specifier);
      if (target === undefined) continue;
      if (!target.startsWith(`${workspace}/src/`)) continue;
      const resolved = resolutionCandidates(target).find((candidate) => headPaths.has(candidate));
      if (resolved === undefined || !upstreamPaths.has(resolved)) continue;
      findings.push({
        path,
        verdict: "FACADE_BYPASS",
        detail: `line ${line} imports "${specifier}" (upstream-owned ${resolved}); import it through ${facadePathOf(workspace)} or facade.<area>.ts`,
      });
    }
  }
  return findings;
}

// `git grep -n -z <tree>` prints `<tree>:<path>\0<line>\0<text>` per hit.
export const parseGrepHit = (record: string, headTree: string): Array<ImportLine> => {
  const [prefixedPath, lineNumber, ...text] = record.split("\0");
  if (prefixedPath === undefined || lineNumber === undefined) return [];
  return [
    {
      path: prefixedPath.slice(`${headTree}:`.length),
      line: Number(lineNumber),
      text: text.join("\0"),
    },
  ];
};

const facadeCheck = Effect.fn("forkBoundaries.facadeCheck")(function* (input: {
  readonly cwd: string;
  readonly headTree: string;
  readonly upstreamPaths: ReadonlySet<string>;
}) {
  const { cwd, headTree, upstreamPaths } = input;
  const headPaths = yield* treePaths(cwd, headTree);
  const grepArgs = ["grep", "-I", "-n", "-z", "-E", "-e", FACADE_GREP_PATTERN, headTree, "--"];
  const output = yield* git(cwd, [...grepArgs, ...FACADE_GREP_PATHSPECS]).pipe(
    Effect.catchIf(isGrepNoMatch, () => Effect.succeed("")),
  );
  const lines = output
    .split("\n")
    .filter((record) => record.length > 0)
    .flatMap((record) => parseGrepHit(record, headTree));
  return facadeBypassFindings({ lines, headPaths, upstreamPaths });
});

const upstreamTextOf = (cwd: string, upstreamRef: string, path: string) =>
  readFileAt(cwd, upstreamRef, path).pipe(
    Effect.map(Option.getOrUndefined),
    Effect.mapError(registryError),
  );

interface RegistryContext {
  readonly cwd: string;
  readonly headTree: string;
  readonly upstreamRef: string;
  readonly upstreamPaths: ReadonlySet<string>;
  readonly deltas: ReadonlyMap<string, Delta>;
  readonly baseRegistry: SeamRegistry;
  readonly forkPointRegistry: SeamRegistry | undefined;
  readonly headRegistry: SeamRegistry;
}

const replayProblemsOf = Effect.fn("forkBoundaries.replayProblemsOf")(function* (
  context: RegistryContext,
  file: {
    readonly path: string;
    readonly seams: ReadonlyArray<Seam>;
    readonly upstream: string | undefined;
  },
) {
  const { path, seams, upstream } = file;
  const replayable = seams.filter((seam) => seam.mechanism !== "generated");
  if (
    upstream === undefined ||
    replayable.length === 0 ||
    replayable.some((seam) => seam.op === undefined)
  ) {
    return [];
  }
  const fork = yield* readFileAt(context.cwd, context.headTree, path).pipe(
    Effect.map(Option.getOrUndefined),
    Effect.mapError(registryError),
  );
  return fork === undefined
    ? []
    : replayIdentityProblems({ path, upstream, fork, seams: replayable });
});

const classifyTouched = Effect.fn("forkBoundaries.classifyTouched")(function* (
  context: RegistryContext,
  changes: ReadonlyArray<BoundaryChange>,
) {
  const { cwd, upstreamRef, upstreamPaths, deltas, baseRegistry, forkPointRegistry, headRegistry } =
    context;
  const findings: Array<BoundaryFinding> = [];
  for (const [path, change] of touchedPaths(changes, baseRegistry, headRegistry)) {
    const entry = entryOf(headRegistry, path);
    const seams = entry === undefined || "legacy" in entry ? [] : entry.seams;
    const upstreamText =
      seams.length === 0 ? undefined : yield* upstreamTextOf(cwd, upstreamRef, path);
    findings.push(
      ...classifyPath({
        path,
        change,
        upstreamOwned: upstreamPaths.has(path),
        entry,
        baseEntry: entryOf(baseRegistry, path),
        forkPointEntry: forkPointRegistry && entryOf(forkPointRegistry, path),
        delta: deltas.get(path),
        anchorProblems: seams.length === 0 ? [] : seamAnchorProblems(path, upstreamText, seams),
        replayProblems:
          change === "D"
            ? []
            : yield* replayProblemsOf(context, { path, seams, upstream: upstreamText }),
      }),
    );
  }
  for (const sibling of touchedSiblings(baseRegistry, headRegistry)) {
    const problem = siblingAnchorProblem(
      sibling,
      yield* upstreamTextOf(cwd, upstreamRef, sibling.upstream),
    );
    if (problem !== undefined) {
      findings.push({ path: sibling.upstream, verdict: "ANCHOR_BROKEN", detail: problem });
    }
  }
  return findings;
});

// Array.sort is stable, so a path keeps the order its failures were collected in.
const sortFindings = (findings: ReadonlyArray<BoundaryFinding>): Array<BoundaryFinding> =>
  [...findings].sort((a, b) => compareText(a.path, b.path));

export interface CheckOptions {
  readonly baseRef: string;
  readonly headSha: string | undefined;
  readonly exempt: boolean;
  // Ignored with headSha: only a working-tree run can be a local sync.
  readonly localSyncTag: string | undefined;
}

export const checkForkBoundaries = Effect.fn("forkBoundaries.check")(function* (
  cwd: string,
  options: CheckOptions,
) {
  const { baseRef, headSha, exempt, localSyncTag } = options;
  const base = yield* resolveCommit(cwd, baseRef);
  if (base === undefined) {
    return yield* Effect.fail(
      `fork-boundaries: cannot resolve base ref ${baseRef} to a commit; refusing to guess a policy`,
    );
  }
  if (headSha !== undefined && !FULL_SHA.test(headSha)) {
    return yield* Effect.fail(
      `fork-boundaries: --head must be a full 40-hex commit sha, got "${headSha}"`,
    );
  }
  const headTree =
    headSha === undefined
      ? yield* snapshotWorkingTree(cwd).pipe(Effect.mapError(registryError))
      : (yield* git(cwd, ["rev-parse", "--verify", `${headSha}^{tree}`])).trim();
  const forkPoint = (yield* git(cwd, ["merge-base", base, headSha ?? "HEAD"]).pipe(
    Effect.orElseSucceed(() => ""),
  )).trim();
  if (!FULL_SHA.test(forkPoint)) {
    return yield* Effect.fail(
      `fork-boundaries: no merge base between ${baseRef} and ${headSha ?? "HEAD"}; refusing to guess a policy`,
    );
  }

  const baseRegistry = yield* loadBaseRegistry(cwd, base);
  const run = {
    base,
    head: headSha ?? WORKING_TREE_LABEL,
    forkPoint,
    upstreamRef: baseRegistry.upstreamRef,
    mode: exempt ? "exempt" : "checked",
    zeroDelta: undefined,
    registryChanges: [],
    expiredOverrides: [],
  } as const;

  const headLoad = yield* loadHeadRegistry(cwd, headTree);
  if (headLoad.registry === undefined) {
    const detail = `the head registry cannot be used: ${headLoad.problem}`;
    return {
      ...run,
      findings: [{ path: SEAM_REGISTRY_PATH, verdict: "REGISTRY_INVALID", detail }],
    } satisfies BoundaryRun;
  }
  const headRegistry = headLoad.registry;
  const moduleGroups = sharedModuleGroupFindings(headRegistry);
  const checkedRun = {
    ...run,
    zeroDelta: { base: zeroDeltaTotals(baseRegistry), head: zeroDeltaTotals(headRegistry) },
    expiredOverrides: expiredOverrides(
      headRegistry,
      DateTime.formatIso(yield* DateTime.now).slice(0, 10),
    ),
  } as const;

  const localSyncProof =
    localSyncTag === undefined || headSha !== undefined
      ? undefined
      : yield* proveLocalSync(cwd, localSyncTag, headRegistry.upstreamRef);
  const localSync = typeof localSyncProof === "object" ? localSyncProof : undefined;

  if (exempt || localSync !== undefined) {
    const deltas = yield* forkDeltas(cwd, headRegistry.upstreamRef, headTree).pipe(
      Effect.mapError(registryError),
    );
    const changes = collectChanges(
      yield* git(cwd, ["diff", "--name-status", "--no-renames", "-z", forkPoint, headTree]),
    );
    const upstreamPaths = {
      base: yield* treePaths(cwd, baseRegistry.upstreamRef),
      head: yield* treePaths(cwd, headRegistry.upstreamRef),
    };
    // Only files the base still has count; the base may have deleted one after the fork point.
    const migrations = migrationFindings(changes, headRegistry, {
      base: yield* treePaths(cwd, base),
      upstream: upstreamPaths,
    });
    const problems = [
      // proveLocalSync already tied MERGE_HEAD to the registry.
      ...(localSync === undefined
        ? yield* syncParentProblems(cwd, headSha ?? "HEAD", headRegistry)
        : []),
      ...(yield* registryProblems({ cwd, registry: headRegistry, forkTree: headTree }).pipe(
        Effect.mapError(registryError),
      )),
      ...recordedDeltaProblems(headRegistry, deltas),
    ];
    const inconsistent = problems.map((detail) => ({
      path: SEAM_REGISTRY_PATH,
      verdict: "SYNC_REGISTRY_INCONSISTENT" as const,
      detail,
    }));
    // Upstream files only ever arrive through a sync PR, so check 6 cannot be skipped here.
    const identity = yield* identityCheck({
      cwd,
      headTree,
      changes,
      registries: { base: baseRegistry, head: headRegistry },
    });
    const facade = yield* facadeCheck({ cwd, headTree, upstreamPaths: upstreamPaths.head });
    const before = legacyEntryCount(baseRegistry);
    const after = legacyEntryCount(headRegistry);
    const legacyGrowth: Array<BoundaryFinding> =
      after > before
        ? [
            {
              path: SEAM_REGISTRY_PATH,
              verdict: "LEGACY_GREW",
              detail: `legacy entries ${before} -> ${after}: the legacy count may only fall`,
            },
          ]
        : [];
    return {
      ...checkedRun,
      ...(localSync === undefined ? {} : { mode: "local-sync" as const, localSync }),
      registryChanges: identity.additions,
      findings: sortFindings([
        ...inconsistent,
        ...moduleGroups,
        ...migrations,
        ...identity.findings,
        ...facade,
        ...legacyGrowth,
        ...zeroDeltaForkLineFindings(headRegistry, upstreamPaths.head),
      ]),
    } satisfies BoundaryRun;
  }

  const opRequired = opRequiredIssues(headRegistry).map((detail) => ({
    path: / \((.+)\): /.exec(detail)?.[1] ?? SEAM_REGISTRY_PATH,
    verdict: "REPLAY_MISSING" as const,
    detail,
  }));
  const opRequiredPaths = new Set(opRequired.map(({ path }) => path));

  if (headRegistry.upstreamRef !== baseRegistry.upstreamRef) {
    const forkPointRef = (yield* registryAt(cwd, forkPoint))?.upstreamRef;
    const refusal =
      typeof localSyncProof === "string"
        ? `; local sync of ${localSyncTag} refused: ${localSyncProof}`
        : "";
    const detail =
      (forkPointRef === headRegistry.upstreamRef
        ? `the base moved upstreamRef ${forkPointRef} -> ${baseRegistry.upstreamRef} after this branch forked; rebase onto the base`
        : `upstreamRef moves ${baseRegistry.upstreamRef} -> ${headRegistry.upstreamRef}; only a designated sync PR may move it`) +
      refusal;
    return {
      ...checkedRun,
      findings: [
        ...opRequired,
        ...moduleGroups,
        { path: SEAM_REGISTRY_PATH, verdict: "UPSTREAM_REF_MOVED", detail },
      ],
    } satisfies BoundaryRun;
  }

  const changes = collectChanges(
    yield* git(cwd, ["diff", "--name-status", "--no-renames", "-z", forkPoint, headTree]),
  );
  const upstreamPaths = yield* treePaths(cwd, baseRegistry.upstreamRef);
  // Only files the base still has count; the base may have deleted one after the fork point.
  const migrations = migrationFindings(changes, headRegistry, {
    base: yield* treePaths(cwd, base),
  });
  const deltas = yield* forkDeltas(cwd, baseRegistry.upstreamRef, headTree).pipe(
    Effect.mapError(registryError),
  );
  const findings = yield* classifyTouched(
    {
      cwd,
      headTree,
      upstreamRef: baseRegistry.upstreamRef,
      upstreamPaths,
      deltas,
      baseRegistry,
      forkPointRegistry: yield* registryAt(cwd, forkPoint),
      headRegistry,
    },
    changes,
  );
  const identity = yield* identityCheck({
    cwd,
    headTree,
    changes,
    registries: { base: baseRegistry, head: headRegistry },
  });
  const facade = yield* facadeCheck({ cwd, headTree, upstreamPaths });
  return {
    ...checkedRun,
    registryChanges: [
      ...summarizeRegistryChanges(baseRegistry, headRegistry, deltas),
      ...identity.additions,
    ],
    findings: sortFindings([
      ...opRequired,
      ...moduleGroups,
      ...findings.filter((finding) => isViolation(finding) || !opRequiredPaths.has(finding.path)),
      ...migrations,
      ...identity.findings,
      ...facade,
      ...zeroDeltaForkLineFindings(headRegistry, upstreamPaths),
    ]),
  } satisfies BoundaryRun;
});

export interface ParsedArguments {
  readonly baseRef: string;
  readonly headSha: string | undefined;
  readonly summaryPath: string | undefined;
}

// `[base-ref] [--head <sha>] [--summary <file>]`; anything else is rejected so a
// typo cannot silently weaken a CI invocation.
export function parseArguments(argv: ReadonlyArray<string>): ParsedArguments {
  let baseRef: string | undefined;
  let headSha: string | undefined;
  let summaryPath: string | undefined;
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]!;
    if (argument === "--head" || argument === "--summary") {
      const value = argv[++index];
      if (value === undefined) throw new Error(`${argument} needs a value`);
      if (argument === "--head") headSha = value;
      else summaryPath = value;
    } else if (argument.startsWith("--") || baseRef !== undefined) {
      throw new Error(`unexpected argument ${argument}`);
    } else {
      baseRef = argument;
    }
  }
  return { baseRef: baseRef ?? DEFAULT_BASE_REF, headSha, summaryPath };
}

if (import.meta.main) {
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* path.fromFileUrl(new URL("..", import.meta.url));
    const parsed = yield* Effect.try({
      try: () => parseArguments(process.argv.slice(2)),
      catch: (error) => `fork-boundaries: ${(error as Error).message}`,
    });
    const run = yield* checkForkBoundaries(cwd, {
      baseRef: parsed.baseRef,
      headSha: parsed.headSha,
      exempt: isExemptRun(parsed.headSha, process.env),
      localSyncTag: localSyncTagFromEnv(parsed.headSha, process.env),
    });
    const report = renderReport(run);
    yield* Console.log(report);
    if (parsed.summaryPath !== undefined) {
      yield* fs
        .writeFileString(parsed.summaryPath, `${report}\n`, { flag: "a" })
        .pipe(Effect.mapError((cause) => `fork-boundaries: cannot write the summary: ${cause}`));
    }
    return !run.findings.some(isViolation);
  }).pipe(
    Effect.catch((message) => Console.error(message).pipe(Effect.as(false))),
    // exitCode, not a failed exit: runMain calls process.exit() on failure and
    // piped stdout is asynchronous, which would cut off the report.
    Effect.flatMap((ok) =>
      Effect.sync(() => {
        if (!ok) process.exitCode = 1;
      }),
    ),
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
