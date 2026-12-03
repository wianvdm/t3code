// @effect-diagnostics nodeBuiltinImport:off - posix path arithmetic only, no filesystem access.
// ++ upstream merge resolver: classifies every upstream-touched path, applies its class's
// rule and says what is left to a person. Pure: callers gather blobs from git and write the
// outcome back. Rules: the path-class table in #164 and plusplus/ARCHITECTURE.md.
import * as NodePath from "node:path";
import ts from "typescript-legacy";

import type { UpstreamSyncEvent, UpstreamSyncStop } from "@t3tools/contracts/plusplus/upstreamSync";

import {
  fingerprintOf,
  parseScript,
  type RegistryFile,
  type SeamRegistry,
} from "./seamRegistry.ts";
import { replaySeams, type SeamResult } from "./seamReplay.ts";

export type PathClass =
  | "plusplus-owned"
  | "add-add"
  | "new-upstream"
  | "upstream-no-row"
  | "generated"
  | "sibling-source"
  | "seamed"
  | "seamed-renamed"
  | "seamed-deleted"
  | "legacy";

export type ResolverStopNumber = 1 | 2 | 3 | 4;

/** Halt 1 and 2 come from seam replay, 3 is an unregistered fork delta, 4 a migration or lockfile breach. */
export interface ResolverStop {
  readonly stop: ResolverStopNumber;
  readonly path: string;
  readonly reason: string;
  readonly group?: string;
  /** Every registry path that carries a seam of `group`. */
  readonly groupPaths?: ReadonlyArray<string>;
}

/** Flags never block: 5 is an add/add rename, 6 a changed sibling source. */
export interface ResolverFlag {
  readonly flag: 5 | 6;
  readonly reason: string;
}

/** Blobs for one upstream-touched path. `undefined` means absent. */
export interface PathFacts {
  /** Path at the new tag, or on the fork when upstream deleted it. */
  readonly path: string;
  /** Git rename detection: the path upstream had at `upstreamRef`. `base` and `fork` are read there. */
  readonly renamedFrom?: string;
  readonly base: string | undefined;
  readonly theirs: string | undefined;
  readonly fork: string | undefined;
}

export type PathAction =
  | { readonly _tag: "KeepOurs" }
  /** `text` undefined: upstream deleted the path. */
  | { readonly _tag: "TakeUpstream"; readonly text: string | undefined }
  /** Take upstream's text at `path` and move the ++ file to `renamedPath`. */
  | { readonly _tag: "RenameForkFile"; readonly renamedPath: string; readonly text: string }
  /** `text` is upstream's text with every seam replayed; `rekeyedFrom` is the old registry key. */
  | { readonly _tag: "Replay"; readonly text: string; readonly rekeyedFrom: string | undefined }
  | { readonly _tag: "Stop" };

export interface PathDecision {
  readonly path: string;
  readonly class: PathClass;
  readonly rule: string;
  readonly action: PathAction;
  readonly seamResults: ReadonlyArray<SeamResult>;
  readonly stops: ReadonlyArray<ResolverStop>;
  readonly flags: ReadonlyArray<ResolverFlag>;
}

export interface ResolverRegistry {
  readonly files: SeamRegistry["files"];
  readonly siblings: SeamRegistry["siblings"];
}

export interface SeamMemberRef {
  readonly path: string;
  readonly seamId: string;
}

const MIGRATIONS_DIRECTORY = "apps/server/src/persistence/Migrations/";
const PLUSPLUS_INFIX = ".plusplus";
const SCRIPT_EXTENSION = /\.[cm]?[jt]sx?$/;
const RELATIVE_SPECIFIER = /^\.\.?\//;
const REASON_SEPARATOR = "; ";
const SEAMED_RULE = "take upstream's text, replay the ++ ops in registry order";

type SeamedRow = Extract<RegistryFile, { readonly seams: unknown }>;

const decision = (
  facts: PathFacts,
  fields: Pick<PathDecision, "class" | "rule" | "action"> &
    Partial<Pick<PathDecision, "seamResults" | "stops" | "flags">>,
): PathDecision => ({
  path: facts.path,
  seamResults: [],
  stops: [],
  flags: [],
  ...fields,
});

const haltDecision = (
  facts: PathFacts,
  fields: Pick<PathDecision, "class" | "rule"> & { readonly stop: ResolverStop },
): PathDecision =>
  decision(facts, {
    class: fields.class,
    rule: fields.rule,
    action: { _tag: "Stop" },
    stops: [fields.stop],
  });

/** `<stem>.plusplus.<rest>`, split at the first dot of the basename after any leading dot. */
export function plusplusRenamedPath(path: string): string {
  const basenameStart = path.lastIndexOf("/") + 1;
  const firstDot = path.indexOf(".", basenameStart + 1);
  const splitAt = firstDot === -1 ? path.length : firstDot;
  return `${path.slice(0, splitAt)}${PLUSPLUS_INFIX}${path.slice(splitAt)}`;
}

const isMigration = (path: string): boolean => path.startsWith(MIGRATIONS_DIRECTORY);

function isGeneratedRow(row: SeamedRow): boolean {
  return row.seams.every((seam) => seam.mechanism === "generated");
}

function replayedDecision(input: {
  readonly facts: PathFacts;
  readonly row: SeamedRow;
  readonly base: string;
  readonly theirs: string;
}) {
  const { facts, row } = input;
  const rekeyedFrom = facts.renamedFrom;
  const isRenamed = rekeyedFrom !== undefined;
  const replay = replaySeams({
    path: facts.path,
    base: input.base,
    theirs: input.theirs,
    seams: row.seams,
  });
  const stops = replay.results.flatMap((result): ReadonlyArray<ResolverStop> => {
    if (result.outcome !== "halted") return [];
    const group = row.seams.find((seam) => seam.id === result.seamId)?.group;
    return [
      {
        stop: result.stop ?? 1,
        path: facts.path,
        reason: `${result.seamId}: ${result.reason}`,
        ...(group === undefined ? {} : { group }),
      },
    ];
  });
  return decision(facts, {
    class: isRenamed ? "seamed-renamed" : "seamed",
    rule: isRenamed ? `re-key from ${rekeyedFrom}, ${SEAMED_RULE}` : SEAMED_RULE,
    action:
      replay.text === undefined
        ? { _tag: "Stop" }
        : { _tag: "Replay", text: replay.text, rekeyedFrom },
    seamResults: replay.results,
    stops,
  });
}

function seamedDecision(facts: PathFacts, row: SeamedRow): PathDecision {
  if (facts.theirs === undefined) {
    return haltDecision(facts, {
      class: "seamed-deleted",
      rule: "none: upstream deleted a seamed file",
      stop: { stop: 1, path: facts.path, reason: "upstream deleted a file that carries seams" },
    });
  }
  if (isGeneratedRow(row)) {
    return decision(facts, {
      class: "generated",
      rule: "take upstream, regenerate",
      action: { _tag: "TakeUpstream", text: facts.theirs },
    });
  }
  if (facts.base === undefined) {
    return haltDecision(facts, {
      class: "seamed",
      rule: SEAMED_RULE,
      stop: {
        stop: 1,
        path: facts.path,
        reason: "file is absent at upstreamRef, seams have no base",
      },
    });
  }
  return replayedDecision({ facts, row, base: facts.base, theirs: facts.theirs });
}

function legacyDecision(facts: PathFacts, row: RegistryFile): PathDecision {
  const reason = "reason" in row && row.reason !== undefined ? row.reason : "legacy fork delta";
  return haltDecision(facts, {
    class: "legacy",
    rule: "none: the fork delta has no seam",
    stop: { stop: 3, path: facts.path, reason },
  });
}

function addAddDecision(facts: PathFacts, theirs: string): PathDecision {
  if (isMigration(facts.path)) {
    return haltDecision(facts, {
      class: "add-add",
      rule: "a migration is never renamed",
      stop: {
        stop: 4,
        path: facts.path,
        reason: "migration added on both sides; renumber the ++ migration after upstream's",
      },
    });
  }
  const renamedPath = plusplusRenamedPath(facts.path);
  return decision(facts, {
    class: "add-add",
    rule: `rename the ++ file to ${renamedPath}, rewrite importers, take upstream`,
    action: { _tag: "RenameForkFile", renamedPath, text: theirs },
    flags: [{ flag: 5, reason: `++ file moved to ${renamedPath}` }],
  });
}

function newPathDecision(facts: PathFacts, theirs: string): PathDecision {
  if (facts.fork !== undefined) return addAddDecision(facts, theirs);
  return decision(facts, {
    class: "new-upstream",
    rule: "take upstream",
    action: { _tag: "TakeUpstream", text: theirs },
  });
}

function unregisteredDecision(facts: PathFacts): PathDecision {
  if (facts.base === undefined) {
    return facts.theirs === undefined
      ? decision(facts, {
          class: "plusplus-owned",
          rule: "keep ours",
          action: { _tag: "KeepOurs" },
        })
      : newPathDecision(facts, facts.theirs);
  }
  if (facts.fork === facts.base || facts.fork === facts.theirs) {
    return decision(facts, {
      class: "upstream-no-row",
      rule: "take upstream: the fork has no delta to lose",
      action: { _tag: "TakeUpstream", text: facts.theirs },
    });
  }
  return haltDecision(facts, {
    class: "upstream-no-row",
    rule: "none: the fork changed a path with no registry row",
    stop: { stop: 3, path: facts.path, reason: "fork delta is not in the registry" },
  });
}

function siblingFlag(registry: ResolverRegistry, facts: PathFacts): ResolverFlag | undefined {
  const sibling = registry.siblings.find((entry) => entry.upstream === facts.path);
  if (sibling === undefined) return undefined;
  const isChanged =
    facts.theirs === undefined || fingerprintOf(facts.theirs) !== sibling.fingerprint;
  return isChanged
    ? { flag: 6, reason: `sibling source of ${sibling.plusplus} changed` }
    : undefined;
}

function classify(registry: ResolverRegistry, facts: PathFacts): PathDecision {
  const row = registry.files[facts.renamedFrom ?? facts.path];
  if (row !== undefined) {
    return "legacy" in row ? legacyDecision(facts, row) : seamedDecision(facts, row);
  }
  const isSibling = registry.siblings.some((entry) => entry.upstream === facts.path);
  if (isSibling) {
    return decision(facts, {
      class: "sibling-source",
      rule: "take upstream",
      action: { _tag: "TakeUpstream", text: facts.theirs },
    });
  }
  return unregisteredDecision(facts);
}

function withGroupPaths(registry: ResolverRegistry, entry: ResolverStop): ResolverStop {
  const { group } = entry;
  if (group === undefined) return entry;
  const groupPaths = Object.entries(registry.files)
    .filter(([, row]) => "seams" in row && row.seams.some((seam) => seam.group === group))
    .map(([path]) => path);
  return { ...entry, groupPaths };
}

export function resolvePath(input: {
  readonly registry: ResolverRegistry;
  readonly facts: PathFacts;
}): PathDecision {
  const classified = classify(input.registry, input.facts);
  const resolved = {
    ...classified,
    stops: classified.stops.map((entry) => withGroupPaths(input.registry, entry)),
  };
  const flag = siblingFlag(input.registry, input.facts);
  return flag === undefined ? resolved : { ...resolved, flags: [...resolved.flags, flag] };
}

export function resolveUpstreamPaths(input: {
  readonly registry: ResolverRegistry;
  readonly paths: ReadonlyArray<PathFacts>;
}): ReadonlyArray<PathDecision> {
  return input.paths.map((facts) => resolvePath({ registry: input.registry, facts }));
}

function lowestStop(stops: ReadonlyArray<ResolverStop>): ResolverStopNumber {
  return Math.min(...stops.map((entry) => entry.stop)) as ResolverStopNumber;
}

const distinct = (values: ReadonlyArray<string>): Array<string> => [...new Set(values)];

function groupByKey<Item>(
  items: ReadonlyArray<Item>,
  keyOf: (item: Item) => string,
): Map<string, Array<Item>> {
  const groups = new Map<string, Array<Item>>();
  for (const item of items) {
    const key = keyOf(item);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return groups;
}

function pathStop(path: string, stops: ReadonlyArray<ResolverStop>): UpstreamSyncStop {
  return {
    stop: lowestStop(stops),
    path,
    reason: stops.map((entry) => entry.reason).join(REASON_SEPARATOR),
  };
}

function groupStop(group: string, stops: ReadonlyArray<ResolverStop>): UpstreamSyncStop {
  const paths = distinct(stops.map((entry) => entry.path));
  const memberPaths = distinct(stops.flatMap((entry) => entry.groupPaths ?? [entry.path]));
  const reasons = distinct(stops.map((entry) => entry.reason));
  return {
    stop: lowestStop(stops),
    paths: memberPaths,
    reason: `group ${group}: ${stops.length} seams halted in ${paths.join(", ")}: ${reasons.join(REASON_SEPARATOR)}`,
  };
}

/** One stop per path, and one stop per seam group however many files its halted seams are in. */
export function mergeStops(stops: ReadonlyArray<ResolverStop>): Array<UpstreamSyncStop> {
  const grouped = stops.filter((entry) => entry.group !== undefined);
  const ungrouped = stops.filter((entry) => entry.group === undefined);
  return [
    ...[...groupByKey(ungrouped, (entry) => entry.path)].map(([path, members]) =>
      pathStop(path, members),
    ),
    ...[...groupByKey(grouped, (entry) => entry.group ?? "")].map(([group, members]) =>
      groupStop(group, members),
    ),
  ];
}

export const stopsOf = (decisions: ReadonlyArray<PathDecision>): Array<UpstreamSyncStop> =>
  mergeStops(decisions.flatMap((entry) => entry.stops));

/** The other seams that share the resolved seam's group and take the same decision on the next resolve. */
export function otherGroupMembers(input: {
  readonly registry: ResolverRegistry;
  readonly resolved: SeamMemberRef;
}): Array<SeamMemberRef> {
  const members = Object.entries(input.registry.files).flatMap(([path, row]) =>
    "seams" in row ? row.seams.map((seam) => ({ path, seam })) : [],
  );
  const group = members.find(
    ({ path, seam }) => path === input.resolved.path && seam.id === input.resolved.seamId,
  )?.seam.group;
  if (group === undefined) return [];
  return members
    .filter(
      ({ path, seam }) =>
        seam.group === group &&
        !(path === input.resolved.path && seam.id === input.resolved.seamId),
    )
    .map(({ path, seam }) => ({ path, seamId: seam.id }));
}

interface SpecifierEdit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

function moduleSpecifierOf(node: ts.Node): ts.StringLiteral | undefined {
  const isDeclaration = ts.isImportDeclaration(node) || ts.isExportDeclaration(node);
  if (
    isDeclaration &&
    node.moduleSpecifier !== undefined &&
    ts.isStringLiteral(node.moduleSpecifier)
  ) {
    return node.moduleSpecifier;
  }
  if (!ts.isCallExpression(node) || node.arguments.length === 0) return undefined;
  const isModuleCall =
    node.expression.kind === ts.SyntaxKind.ImportKeyword ||
    (ts.isIdentifier(node.expression) && node.expression.text === "require");
  const argument = node.arguments[0]!;
  return isModuleCall && ts.isStringLiteral(argument) ? argument : undefined;
}

function collectSpecifiers(source: ts.SourceFile): Array<ts.StringLiteral> {
  const found: Array<ts.StringLiteral> = [];
  const visit = (node: ts.Node) => {
    const specifier = moduleSpecifierOf(node);
    if (specifier !== undefined) found.push(specifier);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const withoutScriptExtension = (path: string): string => path.replace(SCRIPT_EXTENSION, "");

function renamedSpecifier(input: {
  readonly specifier: string;
  readonly importerPath: string;
  readonly renamedPath: string;
}): string | undefined {
  if (!RELATIVE_SPECIFIER.test(input.specifier)) return undefined;
  const resolved = NodePath.posix.join(NodePath.posix.dirname(input.importerPath), input.specifier);
  if (withoutScriptExtension(resolved) !== withoutScriptExtension(input.renamedPath))
    return undefined;
  return plusplusRenamedPath(input.specifier);
}

/**
 * Rewrites relative import, export-from, `import()` and `require()` specifiers in an importer
 * of `renamedPath` (its path before the rename) so they name `plusplusRenamedPath(renamedPath)`.
 * Other text, including specifiers of other modules, is untouched.
 */
export function rewriteImporterSpecifiers(input: {
  readonly renamedPath: string;
  readonly importerPath: string;
  readonly importerText: string;
}): string {
  if (!SCRIPT_EXTENSION.test(input.importerPath)) return input.importerText;
  const source = parseScript(input.importerPath, input.importerText);
  const edits = collectSpecifiers(source).flatMap((literal): ReadonlyArray<SpecifierEdit> => {
    const next = renamedSpecifier({
      specifier: literal.text,
      importerPath: input.importerPath,
      renamedPath: input.renamedPath,
    });
    if (next === undefined) return [];
    return [{ start: literal.getStart(source) + 1, end: literal.getEnd() - 1, text: next }];
  });
  return [...edits]
    .sort((a, b) => b.start - a.start)
    .reduce(
      (text, edit) => text.slice(0, edit.start) + edit.text + text.slice(edit.end),
      input.importerText,
    );
}

/** Lockfile entries the diff touched that no ++ workspace package or dependency of one explains. */
export function lockfileScopeBreaches(input: {
  readonly changedEntries: ReadonlyArray<string>;
  readonly allowedEntries: ReadonlySet<string>;
}): Array<string> {
  return input.changedEntries.filter((entry) => !input.allowedEntries.has(entry));
}

/** Halt 4 for a lockfile regeneration that left ++ scope or needs a package the local store lacks. */
export function lockfileStops(input: {
  readonly path: string;
  readonly breaches: ReadonlyArray<string>;
  readonly missingFromStore: ReadonlyArray<string>;
}): Array<ResolverStop> {
  const reasons = [
    ...(input.breaches.length === 0
      ? []
      : [`install changed packages outside ++ scope: ${input.breaches.join(", ")}`]),
    ...(input.missingFromStore.length === 0
      ? []
      : [`packages missing from the local store: ${input.missingFromStore.join(", ")}`]),
  ];
  return reasons.map((reason) => ({ stop: 4, path: input.path, reason }));
}

export const syncStartedEvent = (input: {
  readonly tag: string;
  readonly upstreamRef: string;
  readonly pathCount: number;
}): UpstreamSyncEvent => ({ _tag: "syncStarted", ...input });

/** `pathResolved` followed by one `seamOutcome` per replayed seam. Paths and short reasons only. */
export function pathEvents(resolved: PathDecision): Array<UpstreamSyncEvent> {
  const flags = resolved.flags.map((entry) => entry.flag);
  return [
    {
      _tag: "pathResolved",
      path: resolved.path,
      class: resolved.class,
      rule: resolved.rule,
      ...(flags.length === 0 ? {} : { flags }),
    },
    ...resolved.seamResults.map((result): UpstreamSyncEvent => ({
      _tag: "seamOutcome",
      path: resolved.path,
      seamId: result.seamId,
      outcome: result.outcome,
      ...(result.stop === undefined ? {} : { stop: result.stop }),
      reason: result.reason,
    })),
  ];
}

export const haltOrReadyEvent = (stops: ReadonlyArray<UpstreamSyncStop>): UpstreamSyncEvent =>
  stops.length === 0 ? { _tag: "syncReady" } : { _tag: "syncHalted", stops };
