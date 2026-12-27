// oxlint-disable effecttsgo/node-builtin-import -- hashes with node:crypto and reports CLI failures through process.exitCode.
// ++ seam registry (plusplus/seams.json): schema, anchor location, fingerprints and the
// refresh shared by bootstrap and the sync flow. Rules: plusplus/ARCHITECTURE.md.
// CLI: `node scripts/seamRegistry.ts check | bootstrap [--upstream-ref <sha>]`.
import * as NodeCrypto from "node:crypto";

import ts from "typescript-legacy";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export const SEAM_REGISTRY_PATH = "plusplus/seams.json";
export const SYNC_HISTORY_PATH = "plusplus/sync-history.json";
export const SYNC_STATS_PATH = "plusplus/sync-stats.json";

const FEATURE_ID_PATTERN = /^[a-z0-9-]+$/;
const SEAM_ID_SUFFIX_PATTERN = /^[a-z0-9-]+$/;
const GLOB_OR_BACKSLASH_PATTERN = /[*?[\]\\]/;
const STRUCTURED_KEY_EXTENSION = /\.(jsonc?|ya?ml)$/;
const SCRIPT_FILE_EXTENSION = /\.[cm]?[jt]sx?$/;
const MARKDOWN_EXTENSION = /\.md$/;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MAX_RENAME_SIMILARITY = 100;
const ISO_DATE_LENGTH = 10;
const CONTEXT_LINES = 2;
const JSON_PRINT_WIDTH = 100;
const FINGERPRINT_HEX_LENGTH = 16;
const BINARY_NUMSTAT = "-";
const NEWLINE_BYTE = 0x0a;
const SUBMODULE_MODE = "160000";
const MERGED_STAGE = "0";

const Sha = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/));
const Fingerprint = Schema.String.check(Schema.isPattern(/^sha256:[0-9a-f]{16}$/));
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Delta = Schema.Tuple([Count, Count]);
export type Delta = typeof Delta.Type;

const KeyPath = Schema.Union([Schema.String, Schema.NonEmptyArray(Schema.String)]);
type KeyPath = typeof KeyPath.Type;

// Order matters: {symbol, text} must be tried before {text}. The other members are told
// apart by their one distinguishing key, and excess properties fail a member. A node/symbol
// scope of "$file" searches top-level anonymous expressions. Key paths accept either legacy
// dotted strings or arrays of literal segments, including dots and slashes.
export const SeamAnchor = Schema.Union([
  Schema.Struct({ symbol: Schema.String, text: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ text: Schema.String }),
  Schema.Struct({ key: KeyPath }),
  Schema.Struct({ file: Schema.Literal(true) }),
  Schema.Struct({
    import: Schema.Struct({ from: Schema.String, specifier: Schema.optionalKey(Schema.String) }),
  }),
  Schema.Struct({
    node: Schema.Struct({ symbol: Schema.String, kind: Schema.String, text: Schema.String }),
  }),
]);
export type SeamAnchor = typeof SeamAnchor.Type;

export const SeamMechanism = Schema.Literals([
  "hook",
  "mount",
  "config",
  "override",
  "swap",
  "generated",
]);
export type SeamMechanism = typeof SeamMechanism.Type;

const OpPosition = Schema.Literals(["before", "after"]);

// A typed edit the resolver replays at the seam's anchor. Tagged by `kind`.
// `insertProperty` adds at the start/end of the containing object's property list, not beside the anchor.
// `insertImport.statement` is a complete raw import (namespace/default/multiline allowed);
// it suppresses the default named-import renderer and same-module specifier merge.
export const SeamOp = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("insertImport"),
    from: Schema.String,
    names: Schema.NonEmptyArray(Schema.String),
    statement: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("insertStatement"),
    text: Schema.String,
    position: OpPosition,
  }),
  Schema.Struct({ kind: Schema.Literal("wrapCall"), callee: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("addArgument"), text: Schema.String, position: OpPosition }),
  Schema.Struct({
    kind: Schema.Literal("insertProperty"),
    text: Schema.String,
    position: OpPosition,
  }),
  Schema.Struct({ kind: Schema.Literal("addJsxChild"), text: Schema.String, position: OpPosition }),
  Schema.Struct({ kind: Schema.Literal("replaceNode"), with: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("setKey"), path: KeyPath, value: Schema.Json }),
  Schema.Struct({ kind: Schema.Literal("replaceText"), lines: Schema.Array(Schema.String) }),
]);
export type SeamOp = typeof SeamOp.Type;

const ExpiryDate = Schema.String.check(Schema.isPattern(ISO_DATE_PATTERN));

export const Seam = Schema.Struct({
  id: Schema.String,
  feature: Schema.String,
  group: Schema.optionalKey(Schema.String),
  mechanism: SeamMechanism,
  op: Schema.optionalKey(SeamOp),
  anchor: SeamAnchor,
  reason: Schema.optionalKey(Schema.String),
  target: Schema.optionalKey(Schema.String),
  issue: Schema.optionalKey(Schema.Int),
  expires: Schema.optionalKey(ExpiryDate),
  permanent: Schema.optionalKey(Schema.Literal(true)),
  fingerprint: Fingerprint,
});
export type Seam = typeof Seam.Type;

export const RegistryFile = Schema.Union([
  Schema.Struct({ delta: Delta, seams: Schema.NonEmptyArray(Seam) }),
  Schema.Struct({
    delta: Delta,
    legacy: Schema.Literal(true),
    reason: Schema.optionalKey(Schema.String),
  }),
]);
export type RegistryFile = typeof RegistryFile.Type;

export const Sibling = Schema.Struct({
  feature: Schema.String,
  upstream: Schema.String,
  plusplus: Schema.String,
  fingerprint: Fingerprint,
});
export type Sibling = typeof Sibling.Type;

// File names under `.github/workflows/`: upstream workflows disabled on the fork, and
// those allowed to run. The sync's workflow gate halts on any workflow on neither list.
export const RegistryWorkflows = Schema.Struct({
  disabled: Schema.Array(Schema.String),
  allowed: Schema.Array(Schema.String),
});
export type RegistryWorkflows = typeof RegistryWorkflows.Type;

// An upstream test the fork expects to diverge, keyed to the seam that explains it.
export const DivergentTest = Schema.Struct({
  file: Schema.String,
  title: Schema.String,
  fingerprint: Fingerprint,
  seam: Schema.String,
});
export type DivergentTest = typeof DivergentTest.Type;

export const SeamRegistry = Schema.Struct({
  version: Schema.Literals([1, 2]),
  upstreamRef: Sha,
  renameSimilarity: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_RENAME_SIMILARITY })),
  ),
  features: Schema.Record(
    Schema.String,
    Schema.Struct({ title: Schema.String, issue: Schema.optionalKey(Schema.Int) }),
  ),
  files: Schema.Record(Schema.String, RegistryFile),
  siblings: Schema.Array(Sibling),
  workflows: Schema.optionalKey(RegistryWorkflows),
  divergentTests: Schema.optionalKey(Schema.Array(DivergentTest)),
  identityAllowList: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type SeamRegistry = typeof SeamRegistry.Type;

export const SyncHistory = Schema.Struct({
  version: Schema.Literal(1),
  syncs: Schema.Array(
    Schema.Struct({
      tag: Schema.String,
      upstreamRef: Schema.optionalKey(Sha),
      previousUpstreamRef: Schema.optionalKey(Sha),
      // Rows migrated from the retired inventory carry the merge commit instead.
      commit: Schema.optionalKey(Sha),
      conflicts: Schema.Array(
        Schema.Struct({
          path: Schema.String,
          hunks: Schema.optionalKey(Count),
          features: Schema.Array(Schema.String),
        }),
      ),
      dropped: Schema.Array(Schema.String),
    }),
  ),
});
export type SyncHistory = typeof SyncHistory.Type;
export type SyncHistoryEntry = SyncHistory["syncs"][number];

export const SeamState = Schema.Literals([
  "same",
  "changed",
  "missing",
  "ambiguous",
  "file-deleted",
]);
export type SeamState = typeof SeamState.Type;

const RateCount = Schema.Struct({ hit: Count, total: Count });

export const SyncRates = Schema.Struct({ unit: RateCount, event: RateCount, sync: RateCount });
export type SyncRates = typeof SyncRates.Type;

export const GateHalt = Schema.Struct({
  stop: Schema.Int,
  path: Schema.String,
  reason: Schema.String,
});
export type GateHalt = typeof GateHalt.Type;

export const ConvergenceKind = Schema.Literals([
  "add-add",
  "override-anchor",
  "export-name",
  "registry-commits",
]);

export const SyncSignals = Schema.Struct({
  convergence: Schema.Array(
    Schema.Struct({
      kind: ConvergenceKind,
      path: Schema.optionalKey(Schema.String),
      feature: Schema.optionalKey(Schema.String),
      detail: Schema.String,
    }),
  ),
  drift: Schema.Array(
    Schema.Struct({ upstream: Schema.String, plusplus: Schema.String, state: SeamState }),
  ),
});
export type SyncSignals = typeof SyncSignals.Type;

// Per-tag conflict and stop statistics; a sidecar so sync-history.json keeps its shape.
export const SyncStatsEntry = Schema.Struct({
  tag: Schema.String,
  upstreamRef: Schema.optionalKey(Sha),
  rates: SyncRates,
  stops: Schema.Array(
    Schema.Struct({
      stop: Schema.Int,
      path: Schema.optionalKey(Schema.String),
      reason: Schema.String,
    }),
  ),
  gateHalts: Schema.Array(GateHalt),
  signals: SyncSignals,
});
export type SyncStatsEntry = typeof SyncStatsEntry.Type;

export const SyncStats = Schema.Struct({
  version: Schema.Literal(1),
  syncs: Schema.Array(SyncStatsEntry),
});
export type SyncStats = typeof SyncStats.Type;

export class SeamRegistryError extends Schema.TaggedError<SeamRegistryError>()(
  "SeamRegistryError",
  { message: Schema.String },
) {}

const decodeRegistryJson = Schema.decodeUnknownEffect(Schema.fromJsonString(SeamRegistry), {
  onExcessProperty: "error",
});
// Excess keys decode but are dropped on re-serialize, so an older writer erases a newer field.
const decodeSyncHistoryJson = Schema.decodeUnknownEffect(Schema.fromJsonString(SyncHistory));
const decodeSyncStatsJson = Schema.decodeUnknownEffect(Schema.fromJsonString(SyncStats));

export const stripBom = (text: string): string =>
  text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

export const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function isNormalizedRepoFilePath(path: string): boolean {
  if (path.length === 0 || path.trim() !== path) return false;
  if (path.startsWith("/") || path.endsWith("/")) return false;
  if (GLOB_OR_BACKSLASH_PATTERN.test(path)) return false;
  return path
    .split("/")
    .every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

const isFileAnchor = (anchor: SeamAnchor): boolean => "file" in anchor;

// DateTime rolls 2027-02-30 over to March, so a real date must survive the round trip.
const isRealIsoDate = (value: string): boolean =>
  Option.match(DateTime.make(value), {
    onNone: () => false,
    onSome: (date) => DateTime.formatIso(date).slice(0, ISO_DATE_LENGTH) === value,
  });

function lifetimeIssues(seam: Seam): Array<string> {
  const issues: Array<string> = [];
  if (seam.mechanism !== "override") {
    if (seam.issue !== undefined || seam.expires !== undefined || seam.permanent !== undefined) {
      issues.push("only an override carries issue, expires or permanent");
    }
  }
  if (seam.expires !== undefined && seam.permanent !== undefined) {
    issues.push("expires and permanent are mutually exclusive");
  }
  if (seam.expires !== undefined && !isRealIsoDate(seam.expires)) {
    issues.push("expires must be a real YYYY-MM-DD date");
  }
  return issues;
}

function anchorKindIssues(path: string, seam: Seam): Array<string> {
  const { anchor, op } = seam;
  const issues: Array<string> = [];
  const isScript = SCRIPT_FILE_EXTENSION.test(path);
  if (("import" in anchor || "node" in anchor) && !isScript) {
    issues.push("import and node anchors only work on TypeScript and JavaScript files");
  }
  if (isScript && "text" in anchor && !("symbol" in anchor)) {
    issues.push("a text-only anchor is not allowed in a TypeScript or JavaScript file");
  }
  if ("import" in anchor && anchor.import.specifier === "") {
    issues.push("an import anchor specifier must not be empty");
  }
  if ("import" in anchor && anchor.import.specifier !== undefined && op?.kind !== "replaceNode") {
    issues.push("an import anchor with a specifier is only for replaceNode");
  }
  if (isScript && "symbol" in anchor && anchor.symbol === "$file" && anchor.text !== undefined) {
    issues.push(
      "a $file text anchor is not allowed in TypeScript or JavaScript; use a node anchor",
    );
  }
  const isWholeImport = "import" in anchor && anchor.import.specifier === undefined;
  if (isWholeImport && op !== undefined && op.kind !== "insertImport") {
    issues.push("an import anchor without a specifier is only for insertImport");
  }
  return issues;
}

function opIssues(path: string, seam: Seam): Array<string> {
  const { anchor, op } = seam;
  if (op === undefined) return [];
  const issues: Array<string> = [];
  if (op.kind === "insertImport" && !("import" in anchor)) {
    issues.push("an insertImport needs an import anchor");
  }
  if (op.kind === "insertImport" && op.statement !== undefined) {
    const statements = parseScript(path, op.statement).statements;
    const statement = statements.length === 1 ? statements[0] : undefined;
    const from =
      statement !== undefined &&
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier)
        ? statement.moduleSpecifier.text
        : undefined;
    if (from !== op.from) {
      issues.push("insertImport.statement must be exactly one import from the op's module");
    }
  }
  if (op.kind === "setKey" && !("key" in anchor)) issues.push("a setKey needs a key anchor");
  if (op.kind === "replaceText" && SCRIPT_FILE_EXTENSION.test(path)) {
    issues.push("replaceText only works outside TypeScript and JavaScript files");
  }
  return issues;
}

function validateSeam(
  path: string,
  seam: Seam,
  features: SeamRegistry["features"],
  seenIds: Set<string>,
): Array<string> {
  const issues: Array<string> = [];
  const problem = (message: string) => issues.push(`${seam.id} (${path}): ${message}`);

  if (seenIds.has(seam.id)) problem("duplicate seam id");
  seenIds.add(seam.id);
  if (!(seam.feature in features)) problem(`unknown feature ${seam.feature}`);
  const prefix = `${seam.feature}.`;
  if (!seam.id.startsWith(prefix) || !SEAM_ID_SUFFIX_PATTERN.test(seam.id.slice(prefix.length))) {
    problem(`id must match ${seam.feature}.<a-z0-9-> `);
  }
  if (
    seam.mechanism === "override" &&
    (seam.reason === undefined || seam.reason.trim().length === 0)
  ) {
    problem("an override needs a reason");
  }
  if (seam.mechanism === "swap" && (seam.target === undefined || !isFileAnchor(seam.anchor))) {
    problem("a swap needs a target and a {file:true} anchor");
  }
  if (seam.mechanism === "generated" && !isFileAnchor(seam.anchor)) {
    problem("a generated seam needs a {file:true} anchor");
  }
  if (seam.target !== undefined && seam.mechanism !== "swap") {
    problem("only a swap carries a target");
  }
  if ("key" in seam.anchor && !STRUCTURED_KEY_EXTENSION.test(path)) {
    problem("key anchors only work on .json, .jsonc, .yml and .yaml files");
  }
  for (const message of [
    ...lifetimeIssues(seam),
    ...anchorKindIssues(path, seam),
    ...opIssues(path, seam),
  ]) {
    problem(message);
  }
  return issues;
}

export function validateSeamRegistry(registry: SeamRegistry): Array<string> {
  const issues: Array<string> = [];
  for (const id of Object.keys(registry.features)) {
    if (!FEATURE_ID_PATTERN.test(id)) issues.push(`feature ${id}: id must match [a-z0-9-]+`);
  }

  const paths = Object.keys(registry.files);
  if (paths.some((path, index) => index > 0 && compareText(paths[index - 1]!, path) >= 0)) {
    issues.push("files keys must be unique and sorted");
  }
  const seenIds = new Set<string>();
  for (const [path, entry] of Object.entries(registry.files)) {
    if (!isNormalizedRepoFilePath(path)) {
      issues.push(`${path}: not a normalized repo-relative file path`);
    }
    if ("legacy" in entry) continue;
    for (const seam of entry.seams) {
      issues.push(...validateSeam(path, seam, registry.features, seenIds));
    }
  }

  for (const sibling of registry.siblings) {
    const label = `sibling ${sibling.upstream}`;
    if (!(sibling.feature in registry.features)) {
      issues.push(`${label}: unknown feature ${sibling.feature}`);
    }
    for (const path of [sibling.upstream, sibling.plusplus]) {
      if (!isNormalizedRepoFilePath(path)) {
        issues.push(`${label}: ${path} is not a normalized repo-relative file path`);
      }
    }
  }
  if (registry.workflows !== undefined) issues.push(...validateWorkflows(registry.workflows));
  issues.push(...validateRegistryLists(registry, seenIds));
  return issues;
}

export function opRequiredIssues(registry: SeamRegistry): Array<string> {
  const issues: Array<string> = [];
  for (const [path, entry] of Object.entries(registry.files)) {
    if ("legacy" in entry) continue;
    for (const seam of entry.seams) {
      if (seam.mechanism !== "generated" && seam.op === undefined) {
        issues.push(`${seam.id} (${path}): a non-generated seam needs an op`);
      }
    }
  }
  return issues;
}

function validateRegistryLists(
  registry: SeamRegistry,
  seamIds: ReadonlySet<string>,
): Array<string> {
  const issues: Array<string> = [];
  for (const test of registry.divergentTests ?? []) {
    const label = `divergentTests ${test.file}`;
    if (!isNormalizedRepoFilePath(test.file)) {
      issues.push(`${label}: not a normalized repo-relative file path`);
    }
    if (!seamIds.has(test.seam)) issues.push(`${label}: unknown seam ${test.seam}`);
  }
  for (const path of registry.identityAllowList ?? []) {
    if (!isNormalizedRepoFilePath(path)) {
      issues.push(`identityAllowList: ${path} is not a normalized repo-relative file path`);
    }
  }
  return issues;
}

const WORKFLOW_FILE_PATTERN = /^[A-Za-z0-9._-]+\.ya?ml$/;

function validateWorkflows(workflows: RegistryWorkflows): Array<string> {
  const issues: Array<string> = [];
  for (const [name, files] of Object.entries(workflows)) {
    if (files.some((file, index) => index > 0 && compareText(files[index - 1]!, file) >= 0)) {
      issues.push(`workflows.${name} must be unique and sorted`);
    }
    for (const file of files) {
      if (!WORKFLOW_FILE_PATTERN.test(file)) {
        issues.push(`workflows.${name}: ${file} is not a workflow file name`);
      }
    }
  }
  const disabled = new Set(workflows.disabled);
  for (const file of workflows.allowed) {
    if (disabled.has(file)) issues.push(`workflows: ${file} is both disabled and allowed`);
  }
  return issues;
}

export type RegionLookup =
  | { readonly _tag: "Found"; readonly text: string }
  | { readonly _tag: "Missing" }
  | { readonly _tag: "Ambiguous"; readonly matches: number };

const found = (text: string): RegionLookup => ({ _tag: "Found", text });
const MISSING: RegionLookup = { _tag: "Missing" };
const lookupOf = (matches: ReadonlyArray<string>): RegionLookup => {
  const [only] = matches;
  if (only === undefined) return MISSING;
  return matches.length === 1 ? found(only) : { _tag: "Ambiguous", matches: matches.length };
};

export function normalizeRegion(text: string): string {
  const lines = text.split(/\r?\n/).map((line) => line.trimEnd());
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start] === "") start++;
  while (end > start && lines[end - 1] === "") end--;
  return lines.slice(start, end).join("\n");
}

export function fingerprintOf(region: string): string {
  const digest = NodeCrypto.createHash("sha256").update(normalizeRegion(region)).digest("hex");
  return `sha256:${digest.slice(0, FINGERPRINT_HEX_LENGTH)}`;
}

function scriptKindOf(path: string): ts.ScriptKind {
  if (path.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (path.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (/\.(js|mjs|cjs)$/.test(path)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

type Declaration = { readonly region: ts.Node; readonly scope: ts.Node | undefined };

type NamedStatement =
  | ts.FunctionDeclaration
  | ts.ClassDeclaration
  | ts.InterfaceDeclaration
  | ts.TypeAliasDeclaration
  | ts.EnumDeclaration
  | ts.ModuleDeclaration;

const isNamedStatement = (node: ts.Node): node is NamedStatement =>
  ts.isFunctionDeclaration(node) ||
  ts.isClassDeclaration(node) ||
  ts.isInterfaceDeclaration(node) ||
  ts.isTypeAliasDeclaration(node) ||
  ts.isEnumDeclaration(node) ||
  ts.isModuleDeclaration(node);

function topLevelDeclarations(file: ts.SourceFile, name: string): Array<Declaration> {
  const declarations: Array<Declaration> = [];
  for (const statement of file.statements) {
    if (ts.isVariableStatement(statement)) {
      for (const declarator of statement.declarationList.declarations) {
        if (ts.isIdentifier(declarator.name) && declarator.name.text === name) {
          declarations.push({ region: statement, scope: declarator.initializer });
        }
      }
    } else if (isNamedStatement(statement) && statement.name?.text === name) {
      declarations.push({ region: statement, scope: statement });
    }
  }
  return declarations;
}

// Reaches the object literal of `Schema.Struct({…})`, `{…} as const`, and
// `Schema.Struct({…}).pipe(…)` initializers.
function objectLiteralOf(node: ts.Node): ts.ObjectLiteralExpression | undefined {
  if (ts.isObjectLiteralExpression(node)) return node;
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node)
  ) {
    return objectLiteralOf(node.expression);
  }
  if (ts.isCallExpression(node)) {
    return node.arguments.find(ts.isObjectLiteralExpression) ?? objectLiteralOf(node.expression);
  }
  if (ts.isPropertyAccessExpression(node)) return objectLiteralOf(node.expression);
  return undefined;
}

function membersOf(scope: ts.Node | undefined): ReadonlyArray<ts.Node> {
  if (scope === undefined) return [];
  if (
    ts.isClassDeclaration(scope) ||
    ts.isInterfaceDeclaration(scope) ||
    ts.isTypeLiteralNode(scope) ||
    ts.isEnumDeclaration(scope)
  ) {
    return scope.members;
  }
  if (ts.isTypeAliasDeclaration(scope)) return membersOf(scope.type);
  return objectLiteralOf(scope)?.properties ?? [];
}

function memberName(member: ts.Node): string | undefined {
  const name = (member as { name?: ts.Node }).name;
  if (name !== undefined && (ts.isIdentifier(name) || ts.isStringLiteral(name))) return name.text;
  return undefined;
}

function memberScope(member: ts.Node): ts.Node | undefined {
  if (ts.isPropertyAssignment(member) || ts.isPropertyDeclaration(member))
    return member.initializer;
  if (ts.isPropertySignature(member)) return member.type;
  return member;
}

const isTypeOnlyDeclaration = (declaration: Declaration): boolean =>
  ts.isInterfaceDeclaration(declaration.region) || ts.isTypeAliasDeclaration(declaration.region);

// `export const X` beside `export type X` is one symbol; the value is what the fork hooks.
function preferValueDeclaration(candidates: Array<Declaration>): Array<Declaration> {
  const values = candidates.filter((candidate) => !isTypeOnlyDeclaration(candidate));
  return values.length === 1 ? values : candidates;
}

export function resolveSymbol(source: ts.SourceFile, symbol: string): Array<Declaration> {
  if (symbol === "$file") return [{ region: source, scope: source }];
  const [first = "", ...rest] = symbol.split(".");
  let candidates = preferValueDeclaration(topLevelDeclarations(source, first));
  for (const segment of rest) {
    candidates = candidates.flatMap((candidate) =>
      membersOf(candidate.scope)
        .filter((member) => memberName(member) === segment)
        .map((member) => ({ region: member, scope: memberScope(member) })),
    );
  }
  return candidates;
}

// The one line containing `text` plus CONTEXT_LINES either side, clamped to the region.
function lineWindow(region: string, text: string): RegionLookup {
  const lines = region.split(/\r?\n/);
  const hits = lines.flatMap((line, index) => (line.trim().includes(text) ? [index] : []));
  const [hit] = hits;
  if (hit === undefined) return MISSING;
  if (hits.length > 1) return { _tag: "Ambiguous", matches: hits.length };
  return found(lines.slice(Math.max(0, hit - CONTEXT_LINES), hit + CONTEXT_LINES + 1).join("\n"));
}

export const parseScript = (path: string, source: string): ts.SourceFile =>
  ts.createSourceFile(path, stripBom(source), ts.ScriptTarget.Latest, true, scriptKindOf(path));

function locateSymbol(path: string, source: string, symbol: string, text?: string): RegionLookup {
  const file = parseScript(path, source);
  const regions = resolveSymbol(file, symbol).map((declaration) =>
    declaration.region.getText(file),
  );
  const symbolRegion = lookupOf(regions);
  if (symbolRegion._tag !== "Found" || text === undefined) return symbolRegion;
  return lineWindow(symbolRegion.text, text);
}

// Comments and trailing commas are legal in .jsonc; the TypeScript JSON parser accepts both.
function parseJsonc(text: string): unknown {
  const { config, error } = ts.parseConfigFileTextToJson("input.jsonc", text);
  if (error !== undefined) throw new Error("unreadable JSONC");
  return config;
}

export const keyPathSegments = (path: KeyPath): ReadonlyArray<string> =>
  typeof path === "string" ? path.split(".") : path;

function locateJsonKey(
  source: string,
  keyPath: KeyPath,
  parse: (text: string) => unknown,
): RegionLookup {
  let value: unknown;
  try {
    value = parse(stripBom(source));
  } catch {
    return MISSING;
  }
  for (const segment of keyPathSegments(keyPath)) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return MISSING;
    if (!Object.hasOwn(value, segment)) return MISSING;
    value = (value as Record<string, unknown>)[segment];
  }
  return found(JSON.stringify(value, null, 2));
}

const YAML_KEY_PATTERN =
  /^(\s*)(?:"([^"]*)"|'([^']*)'|([^\s:#'"-][^:#]*?|-[^\s:#][^:#]*?))\s*:(?:\s|$)/;

const isYamlContent = (line: string): boolean => {
  const trimmed = line.trim();
  return trimmed !== "" && !trimmed.startsWith("#");
};

const indentOf = (line: string): number => line.length - line.trimStart().length;

// A block sequence may sit at the same indent as the key that owns it.
const continuesYamlRegion = (line: string, keyIndent: number): boolean =>
  !isYamlContent(line) ||
  indentOf(line) > keyIndent ||
  (indentOf(line) === keyIndent && /^-(\s|$)/.test(line.trim()));

function yamlKeyOf(line: string): { indent: number; key: string } | undefined {
  const match = YAML_KEY_PATTERN.exec(line);
  if (match === null) return undefined;
  return { indent: match[1]!.length, key: (match[2] ?? match[3] ?? match[4] ?? "").trim() };
}

// Block mappings only: flow mappings, anchors, and aliases locate as missing.
function locateYamlKey(source: string, keyPath: KeyPath): RegionLookup {
  const lines = stripBom(source).split(/\r?\n/);
  let from = 0;
  let to = lines.length;
  let parentIndent = -1;
  let region: ReadonlyArray<string> = [];
  for (const segment of keyPathSegments(keyPath)) {
    const childIndent = lines.slice(from, to).filter(isYamlContent).map(indentOf)[0];
    if (childIndent === undefined || childIndent <= parentIndent) return MISSING;
    const hits = lines.flatMap((line, index) => {
      if (index < from || index >= to || !isYamlContent(line)) return [];
      const parsed = yamlKeyOf(line);
      return parsed?.indent === childIndent && parsed.key === segment ? [index] : [];
    });
    const [hit] = hits;
    if (hit === undefined) return MISSING;
    if (hits.length > 1) return { _tag: "Ambiguous", matches: hits.length };
    let end = hit + 1;
    while (end < to && continuesYamlRegion(lines[end]!, childIndent)) end++;
    while (end > hit + 1 && !isYamlContent(lines[end - 1]!)) end--;
    region = lines.slice(hit, end);
    from = hit + 1;
    to = end;
    parentIndent = childIndent;
  }
  return found(region.join("\n"));
}

export const isValueImport = (statement: ts.Statement): statement is ts.ImportDeclaration =>
  ts.isImportDeclaration(statement) && statement.importClause?.isTypeOnly !== true;

export function importedNames(
  declaration: ts.ImportDeclaration,
  typeOnly: "include" | "exclude" = "include",
): Array<string> {
  const clause = declaration.importClause;
  const bindings = clause?.namedBindings;
  const names = clause?.name === undefined ? [] : [clause.name.text];
  if (bindings === undefined) return names;
  if (ts.isNamespaceImport(bindings)) return [...names, bindings.name.text];
  const elements =
    typeOnly === "include"
      ? bindings.elements
      : bindings.elements.filter((element) => !element.isTypeOnly);
  return [
    ...names,
    ...elements.flatMap((element) => [element.name.text, element.propertyName?.text ?? ""]),
  ];
}

export function importsMatchingSpecifier(
  declarations: ReadonlyArray<ts.ImportDeclaration>,
  specifier: string,
): Array<ts.ImportDeclaration> {
  const values = declarations.filter((declaration) =>
    importedNames(declaration, "exclude").includes(specifier),
  );
  return values.length > 0
    ? values
    : declarations.filter((declaration) => importedNames(declaration).includes(specifier));
}

// A module with no value import yields an empty region: `insertImport` then anchors at the
// end of the import block and depends on no upstream text.
function locateImport(
  path: string,
  source: string,
  anchor: { readonly from: string; readonly specifier?: string },
): RegionLookup {
  const file = parseScript(path, source);
  const fromModule = file.statements
    .filter(isValueImport)
    .filter(
      (declaration) => (declaration.moduleSpecifier as ts.StringLiteral).text === anchor.from,
    );
  if (anchor.specifier === undefined && fromModule.length === 0) return found("");
  const { specifier } = anchor;
  const matching =
    specifier === undefined ? fromModule : importsMatchingSpecifier(fromModule, specifier);
  return lookupOf(matching.map((declaration) => declaration.getText(file)));
}

const CONTROL_FLOW_KIND_NAMES = [
  "IfStatement",
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "WhileStatement",
  "DoStatement",
  "SwitchStatement",
  "CaseClause",
  "DefaultClause",
  "TryStatement",
  "CatchClause",
  "ConditionalExpression",
] as const;

const CONTROL_FLOW_KINDS: ReadonlyMap<ts.SyntaxKind, string> = new Map(
  CONTROL_FLOW_KIND_NAMES.map((name) => [ts.SyntaxKind[name], name]),
);

export const collapseWhitespace = (text: string): string => text.replace(/\s+/g, " ").trim();

// Innermost matches only: an enclosing node of the same kind that merely contains the
// text through its child is not a second match.
export function innermostNodes(
  root: ts.Node,
  kind: ts.SyntaxKind,
  text: string,
  file: ts.SourceFile,
) {
  const matches: Array<ts.Node> = [];
  const visit = (node: ts.Node): boolean => {
    let hasMatchBelow = false;
    ts.forEachChild(node, (child) => {
      if (visit(child)) hasMatchBelow = true;
    });
    if (hasMatchBelow) return true;
    if (node.kind !== kind || !collapseWhitespace(node.getText(file)).includes(text)) return false;
    matches.push(node);
    return true;
  };
  visit(root);
  return matches;
}

export function controlFlowAncestors(node: ts.Node): Array<string> {
  const kinds: Array<string> = [];
  for (let current = node.parent; current !== undefined; current = current.parent) {
    if (ts.isFunctionLike(current) || ts.isSourceFile(current)) break;
    const name = CONTROL_FLOW_KINDS.get(current.kind);
    if (name !== undefined) kinds.push(name);
  }
  return kinds;
}

function locateNode(
  path: string,
  source: string,
  anchor: { readonly symbol: string; readonly kind: string; readonly text: string },
): RegionLookup {
  const kind = ts.SyntaxKind[anchor.kind as keyof typeof ts.SyntaxKind];
  if (kind === undefined) return MISSING;
  const file = parseScript(path, source);
  const [declaration, ...others] = resolveSymbol(file, anchor.symbol);
  if (declaration === undefined) return MISSING;
  if (others.length > 0) return { _tag: "Ambiguous", matches: others.length + 1 };
  const matches = innermostNodes(declaration.region, kind, collapseWhitespace(anchor.text), file);
  const regions = matches.map((node) => {
    const ancestors = controlFlowAncestors(node);
    const text = node.getText(file);
    return ancestors.length === 0 ? text : `${text}\n// control flow: ${ancestors.join(" < ")}`;
  });
  return lookupOf(regions);
}

export function locateRegion(path: string, source: string, anchor: SeamAnchor): RegionLookup {
  if ("file" in anchor) return found(source);
  if ("import" in anchor) return locateImport(path, source, anchor.import);
  if ("node" in anchor) return locateNode(path, source, anchor.node);
  if ("key" in anchor) {
    if (/\.json$/.test(path)) return locateJsonKey(source, anchor.key, JSON.parse);
    if (/\.jsonc$/.test(path)) return locateJsonKey(source, anchor.key, parseJsonc);
    return locateYamlKey(source, anchor.key);
  }
  if ("symbol" in anchor) return locateSymbol(path, source, anchor.symbol, anchor.text);
  return lineWindow(source, anchor.text);
}

export const collectStreamAsString = <E>(
  stream: Stream.Stream<Uint8Array, E>,
): Effect.Effect<string, E> =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (accumulator, chunk) => accumulator + chunk,
    ),
  );

interface GitOptions {
  readonly env?: Record<string, string>;
  readonly input?: string;
}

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

// Drops a leading BOM, as `Stream.decodeText` does.
const decodeUtf8 = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

const runGit = Effect.fn("seamRegistry.runGit")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
  options: GitOptions,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner
    .spawn(
      ChildProcess.make("git", ["-c", "core.quotePath=false", ...args], {
        // A detached child leads its own process group, which a kill of the script's group misses.
        detached: false,
        cwd,
        stdin:
          options.input === undefined
            ? "ignore"
            : Stream.make(new TextEncoder().encode(options.input)),
        env: { GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", ...options.env },
        extendEnv: true,
      }),
    )
    .pipe(
      Effect.mapError(
        (cause) =>
          new SeamRegistryError({
            message: `failed to start git ${args.join(" ")}: ${String(cause)}`,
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
        new SeamRegistryError({
          message: `failed while reading git ${args.join(" ")}: ${String(cause)}`,
        }),
    ),
  );
  return { stdout, stderr, exitCode };
}, Effect.scoped);

const gitBytes = Effect.fn("seamRegistry.gitBytes")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
  options: GitOptions,
) {
  const result = yield* runGit(cwd, args, options);
  if (result.exitCode !== 0) {
    return yield* new SeamRegistryError({
      message: `git ${args.join(" ")} exited with code ${result.exitCode}: ${result.stderr.trim()}`,
    });
  }
  return result.stdout;
});

const git = (cwd: string, args: ReadonlyArray<string>, env: Record<string, string> = {}) =>
  gitBytes(cwd, args, { env }).pipe(Effect.map(decodeUtf8));

// None when the path is not in the commit; any other failure is an error.
export const readFileAt = Effect.fn("seamRegistry.readFileAt")(function* (
  cwd: string,
  ref: string,
  path: string,
) {
  const listing = yield* git(cwd, ["ls-tree", "-z", ref, "--", path]);
  if (listing.length === 0) return Option.none<string>();
  return Option.some(yield* git(cwd, ["show", `${ref}:${path}`]));
});

const parseNullSeparated = (output: string): Array<string> =>
  output.split("\0").filter((value) => value.length > 0);

// Path to blob sha for the files of a `-z` listing whose records are `<fields>\t<path>`.
const blobShasOf = (
  listing: string,
  blobShaOf: (fields: ReadonlyArray<string>) => string | undefined,
): Map<string, string> => {
  const shas = new Map<string, string>();
  for (const record of parseNullSeparated(listing)) {
    const tab = record.indexOf("\t");
    const sha = blobShaOf(record.slice(0, tab).split(" "));
    if (sha !== undefined) shas.set(record.slice(tab + 1), sha);
  }
  return shas;
};

const readBlobs = Effect.fn("seamRegistry.readBlobs")(function* (
  cwd: string,
  shas: ReadonlyArray<string>,
) {
  const texts = new Map<string, string>();
  if (shas.length === 0) return texts;
  const input = `${shas.join("\n")}\n`;
  const output = yield* gitBytes(cwd, ["cat-file", "--batch"], { input });
  let offset = 0;
  for (const sha of shas) {
    const headerEnd = output.indexOf(NEWLINE_BYTE, offset);
    const [, type, size] = decodeUtf8(output.subarray(offset, headerEnd)).split(" ");
    if (type !== "blob" || size === undefined) {
      return yield* new SeamRegistryError({ message: `git cat-file could not read blob ${sha}` });
    }
    const end = headerEnd + 1 + Number(size);
    texts.set(sha, decodeUtf8(output.subarray(headerEnd + 1, end)));
    offset = end + 1;
  }
  return texts;
});

// Every requested path is a key; one that is not a file in the listing reads as none.
const readListedFiles = Effect.fn("seamRegistry.readListedFiles")(function* (
  cwd: string,
  paths: ReadonlyArray<string>,
  shas: ReadonlyMap<string, string>,
) {
  const wanted = paths.flatMap((path) => shas.get(path) ?? []);
  const texts = yield* readBlobs(cwd, [...new Set(wanted)]);
  return new Map(
    paths.map((path) => [path, Option.fromUndefinedOr(texts.get(shas.get(path) ?? ""))]),
  );
});

// `readFileAt` for many files in two git processes, with no path on a command line.
export const readFilesAt = Effect.fn("seamRegistry.readFilesAt")(function* (
  cwd: string,
  ref: string,
  paths: ReadonlyArray<string>,
) {
  const listing = yield* git(cwd, ["ls-tree", "-r", "-z", "--full-tree", ref]);
  const shas = blobShasOf(listing, ([, type, sha]) => (type === "blob" ? sha : undefined));
  return yield* readListedFiles(cwd, paths, shas);
});

// The same for stage 0 of the index.
export const readIndexFiles = Effect.fn("seamRegistry.readIndexFiles")(function* (
  cwd: string,
  paths: ReadonlyArray<string>,
) {
  const listing = yield* git(cwd, ["ls-files", "--stage", "-z"]);
  const shas = blobShasOf(listing, ([mode, sha, stage]) =>
    mode !== SUBMODULE_MODE && stage === MERGED_STAGE ? sha : undefined,
  );
  return yield* readListedFiles(cwd, paths, shas);
});

// Fork footprint against upstream: modified and deleted upstream paths only,
// so ++-owned additions never appear. `--no-renames` reports a rename as its
// deletion (plus an addition that is not upstream-owned).
export const forkDeltas = Effect.fn("seamRegistry.forkDeltas")(function* (
  cwd: string,
  upstreamRef: string,
  forkTree: string,
) {
  const output = yield* git(cwd, [
    "diff",
    "--numstat",
    "--no-renames",
    "--diff-filter=MD",
    "-z",
    upstreamRef,
    forkTree,
  ]);
  const deltas = new Map<string, Delta>();
  for (const record of parseNullSeparated(output)) {
    const [added, removed, ...pathParts] = record.split("\t");
    const path = pathParts.join("\t");
    if (added === BINARY_NUMSTAT && removed === BINARY_NUMSTAT) {
      deltas.set(path, [0, 0]);
      continue;
    }
    const addedCount = Number(added);
    const removedCount = Number(removed);
    if (!Number.isInteger(addedCount) || !Number.isInteger(removedCount)) {
      return yield* new SeamRegistryError({
        message: `${path}: unreadable fork delta (numstat ${added}/${removed})`,
      });
    }
    deltas.set(path, [addedCount, removedCount]);
  }
  return deltas;
});

export interface RefreshInput {
  readonly cwd: string;
  readonly registry: SeamRegistry;
  readonly upstreamRef: string;
  readonly forkTree: string;
}

export interface RefreshResult {
  readonly registry: SeamRegistry;
  readonly unregistered: Array<string>;
  readonly dropped: Array<string>;
  readonly broken: Array<string>;
  readonly deltas: ReadonlyMap<string, Delta>;
}

// Markdown seams with an op collapse runs of spaces, so a re-padded table is no change.
// Seams without an op keep the v1 rule, which leaves every stored fingerprint as it was.
export function seamFingerprint(path: string, seam: Seam, region: string): string {
  const collapsesSpaces = seam.op !== undefined && MARKDOWN_EXTENSION.test(path);
  if (!collapsesSpaces) return fingerprintOf(region);
  return fingerprintOf(region.replace(/(\S) {2,}/g, "$1 "));
}

const seamLabel = (path: string, seam: Seam): string =>
  `${seam.id} (${path}) ${JSON.stringify(seam.anchor)}`;

function refreshSeam(
  path: string,
  source: string,
  seam: Seam,
): { seam: Seam; broken: string | undefined } {
  const lookup = locateRegion(path, source, seam.anchor);
  if (lookup._tag === "Missing") {
    return { seam, broken: `${seamLabel(path, seam)}: anchor is missing` };
  }
  if (lookup._tag === "Ambiguous") {
    return {
      seam,
      broken: `${seamLabel(path, seam)}: anchor is ambiguous (${lookup.matches} matches)`,
    };
  }
  return {
    seam: { ...seam, fingerprint: seamFingerprint(path, seam, lookup.text) },
    broken: undefined,
  };
}

const sortedRecord = <T>(record: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(record).sort(([a], [b]) => compareText(a, b)));

function refreshSeams(path: string, source: string, seams: readonly [Seam, ...Array<Seam>]) {
  const [first, ...rest] = seams;
  const head = refreshSeam(path, source, first);
  const tail = rest.map((seam) => refreshSeam(path, source, seam));
  return {
    seams: [head.seam, ...tail.map((result) => result.seam)] satisfies [Seam, ...Seam[]],
    broken: [head, ...tail].flatMap((result) =>
      result.broken === undefined ? [] : [result.broken],
    ),
  };
}

function refreshSibling(sibling: Sibling, source: Option.Option<string>) {
  if (Option.isNone(source)) {
    return { sibling, broken: `sibling ${sibling.upstream}: file is absent at the upstream ref` };
  }
  return { sibling: { ...sibling, fingerprint: fingerprintOf(source.value) }, broken: undefined };
}

// Re-anchors the registry on `upstreamRef`: sets the ref, recomputes every
// fingerprint and delta, drops entries whose path left the fork delta, and
// reports delta paths that have no entry. Existing seams and reasons are kept.
export const refreshRegistry = Effect.fn("seamRegistry.refreshRegistry")(function* (
  input: RefreshInput,
) {
  const deltas = yield* forkDeltas(input.cwd, input.upstreamRef, input.forkTree);
  const sources = yield* readFilesAt(input.cwd, input.upstreamRef, [
    ...Object.keys(input.registry.files),
    ...input.registry.siblings.map((sibling) => sibling.upstream),
  ]);
  const sourceOf = (path: string) => sources.get(path) ?? Option.none<string>();
  const files: Record<string, RegistryFile> = {};
  const dropped: Array<string> = [];
  const broken: Array<string> = [];
  for (const [path, entry] of Object.entries(input.registry.files)) {
    const delta = deltas.get(path);
    if ("legacy" in entry) {
      if (delta === undefined) dropped.push(path);
      else files[path] = { ...entry, delta };
      continue;
    }
    // Checked before the delta: a file upstream deleted has no delta, and dropping its
    // seams silently would hide that they lost their anchor.
    const source = sourceOf(path);
    if (Option.isNone(source)) {
      broken.push(
        ...entry.seams.map(
          (seam) => `${seamLabel(path, seam)}: file is absent at the upstream ref; remove the seam`,
        ),
      );
      continue;
    }
    if (delta === undefined) {
      dropped.push(path);
      continue;
    }
    const refreshed = refreshSeams(path, source.value, entry.seams);
    files[path] = { delta, seams: refreshed.seams };
    broken.push(...refreshed.broken);
  }
  const siblings: Array<Sibling> = [];
  for (const sibling of input.registry.siblings) {
    const refreshed = refreshSibling(sibling, sourceOf(sibling.upstream));
    siblings.push(refreshed.sibling);
    if (refreshed.broken !== undefined) broken.push(refreshed.broken);
  }
  const unregistered = [...deltas.keys()]
    .filter((path) => !(path in input.registry.files))
    .sort(compareText);
  return {
    registry: {
      ...input.registry,
      upstreamRef: input.upstreamRef,
      files: sortedRecord(files),
      siblings,
    },
    unregistered,
    dropped: dropped.sort(compareText),
    broken,
    deltas,
  } satisfies RefreshResult;
});

export function withLegacyEntries(
  registry: SeamRegistry,
  paths: ReadonlyArray<{ readonly path: string; readonly delta: Delta }>,
): SeamRegistry {
  const added = Object.fromEntries(
    paths.map(({ path, delta }) => [path, { delta, legacy: true as const }]),
  );
  return { ...registry, files: sortedRecord({ ...registry.files, ...added }) };
}

// Fingerprint drift between two registries on the same paths; used by `check`.
export function fingerprintMismatches(
  stored: SeamRegistry,
  recomputed: SeamRegistry,
): Array<string> {
  const mismatches: Array<string> = [];
  for (const [path, entry] of Object.entries(stored.files)) {
    const fresh = recomputed.files[path];
    if ("legacy" in entry || fresh === undefined || "legacy" in fresh) continue;
    entry.seams.forEach((seam, index) => {
      if (fresh.seams[index]?.fingerprint !== seam.fingerprint) {
        mismatches.push(`${seam.id} (${path}): stored fingerprint ${seam.fingerprint} is stale`);
      }
    });
  }
  stored.siblings.forEach((sibling, index) => {
    if (recomputed.siblings[index]?.fingerprint !== sibling.fingerprint) {
      mismatches.push(
        `sibling ${sibling.upstream}: stored fingerprint ${sibling.fingerprint} is stale`,
      );
    }
  });
  return mismatches;
}

export function upsertSyncEntry(history: SyncHistory, entry: SyncHistoryEntry): SyncHistory {
  const without = history.syncs.filter(
    (existing) => entry.upstreamRef === undefined || existing.upstreamRef !== entry.upstreamRef,
  );
  return { ...history, syncs: [...without, entry] };
}

// Serialization: matches the oxfmt JSON layout so `vp fmt` never rewrites it.
// Objects always expand, arrays of primitives stay on one line when they fit.

const isPrimitive = (value: unknown): boolean => typeof value !== "object" || value === null;

// `reservedWidth` is what shares the line with an inline array: the key prefix and, unless the
// member is last, its trailing comma.
function formatJsonValue(value: unknown, depth: number, reservedWidth: number): string {
  if (isPrimitive(value)) return JSON.stringify(value);
  const indent = "  ".repeat(depth);
  const childIndent = "  ".repeat(depth + 1);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    if (value.every(isPrimitive)) {
      const inline = `[${value.map((item) => JSON.stringify(item)).join(", ")}]`;
      if (indent.length + reservedWidth + inline.length <= JSON_PRINT_WIDTH) return inline;
    }
    const items = value.map((item, index) => {
      const commaWidth = index === value.length - 1 ? 0 : 1;
      return `${childIndent}${formatJsonValue(item, depth + 1, commaWidth)}`;
    });
    return `[\n${items.join(",\n")}\n${indent}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return "{}";
  const members = entries.map(([key, child], index) => {
    const prefix = `${JSON.stringify(key)}: `;
    const commaWidth = index === entries.length - 1 ? 0 : 1;
    return `${childIndent}${prefix}${formatJsonValue(child, depth + 1, prefix.length + commaWidth)}`;
  });
  return `{\n${members.join(",\n")}\n${indent}}`;
}

export const serializeJson = (value: unknown): string => `${formatJsonValue(value, 0, 0)}\n`;

export function serializeRegistry(registry: SeamRegistry): string {
  return serializeJson({ ...registry, files: sortedRecord(registry.files) });
}

export const serializeSyncHistory = (history: SyncHistory): string => serializeJson(history);

export function upsertSyncStatsEntry(stats: SyncStats, entry: SyncStatsEntry): SyncStats {
  const others = stats.syncs.filter((existing) => existing.tag !== entry.tag);
  return { ...stats, syncs: [...others, entry] };
}

export const serializeSyncStats = (stats: SyncStats): string => serializeJson(stats);

export const parseSeamRegistry = Effect.fn("seamRegistry.parse")(function* (text: string) {
  const registry = yield* decodeRegistryJson(text).pipe(
    Effect.mapError(
      (cause) =>
        new SeamRegistryError({ message: `the seam registry is not valid: ${cause.message}` }),
    ),
  );
  const issues = validateSeamRegistry(registry);
  if (issues.length > 0) {
    return yield* new SeamRegistryError({
      message: `the seam registry fails validation:\n  ${issues.join("\n  ")}`,
    });
  }
  return registry;
});

export const parseSyncHistory = Effect.fn("seamRegistry.parseHistory")(function* (text: string) {
  return yield* decodeSyncHistoryJson(text).pipe(
    Effect.mapError(
      (cause) =>
        new SeamRegistryError({ message: `the sync history is not valid: ${cause.message}` }),
    ),
  );
});

export const parseSyncStats = Effect.fn("seamRegistry.parseStats")(function* (text: string) {
  return yield* decodeSyncStatsJson(text).pipe(
    Effect.mapError(
      (cause) =>
        new SeamRegistryError({ message: `the sync stats are not valid: ${cause.message}` }),
    ),
  );
});

// Tree of the working directory (tracked and unignored files), built in a throwaway index
// seeded from the real one, so a staged mode survives core.filemode=false. The copy is dated
// 1 s after the epoch (0 disables git's racy check) so every entry is rehashed. Equals
// HEAD^{tree} on a clean checkout.
export const snapshotWorkingTree = Effect.fn("seamRegistry.snapshotWorkingTree")(function* (
  cwd: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tempDir = yield* fs
    .makeTempDirectoryScoped({ prefix: "seam-registry-index-" })
    .pipe(
      Effect.mapError(
        (cause) => new SeamRegistryError({ message: `no temp directory: ${cause.message}` }),
      ),
    );
  const env = { GIT_INDEX_FILE: path.join(tempDir, "index") };
  const realIndex = path.resolve(
    cwd,
    (yield* git(cwd, ["rev-parse", "--git-path", "index"])).trim(),
  );
  const copyFailed = (cause: PlatformError.PlatformError) =>
    new SeamRegistryError({ message: `cannot copy the index: ${cause.message}` });
  if (yield* fs.exists(realIndex).pipe(Effect.mapError(copyFailed))) {
    yield* fs.copyFile(realIndex, env.GIT_INDEX_FILE).pipe(Effect.mapError(copyFailed));
    yield* fs.utimes(env.GIT_INDEX_FILE, 1, 1).pipe(Effect.mapError(copyFailed));
  } else {
    yield* git(cwd, ["read-tree", "HEAD"], env);
  }
  yield* git(cwd, ["add", "--all"], env);
  return (yield* git(cwd, ["write-tree"], env)).trim();
}, Effect.scoped);

const BOOTSTRAP_UPSTREAM_FLAG = "--upstream-ref";

const loadRegistryFile = Effect.fn("seamRegistry.loadRegistryFile")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const text = yield* fs
    .readFileString(path.join(root, SEAM_REGISTRY_PATH))
    .pipe(
      Effect.mapError(
        (cause) =>
          new SeamRegistryError({ message: `cannot read ${SEAM_REGISTRY_PATH}: ${cause.message}` }),
      ),
    );
  return yield* parseSeamRegistry(text);
});

export const bootstrapRegistry = Effect.fn("seamRegistry.bootstrap")(function* (
  root: string,
  upstreamRefOverride: string | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const registry = yield* loadRegistryFile(root);
  const upstreamRef = upstreamRefOverride ?? registry.upstreamRef;
  const forkTree = yield* snapshotWorkingTree(root);
  const refreshed = yield* refreshRegistry({ cwd: root, registry, upstreamRef, forkTree });
  if (refreshed.broken.length > 0) {
    return yield* new SeamRegistryError({
      message: `anchors do not resolve at ${upstreamRef}:\n  ${refreshed.broken.join("\n  ")}`,
    });
  }
  const completed = withLegacyEntries(
    refreshed.registry,
    refreshed.unregistered.map((unregisteredPath) => ({
      path: unregisteredPath,
      delta: refreshed.deltas.get(unregisteredPath) ?? [0, 0],
    })),
  );
  const issues = validateSeamRegistry(completed);
  if (issues.length > 0) {
    return yield* new SeamRegistryError({
      message: `bootstrap result is invalid:\n  ${issues.join("\n  ")}`,
    });
  }
  yield* fs.writeFileString(path.join(root, SEAM_REGISTRY_PATH), serializeRegistry(completed)).pipe(
    Effect.mapError(
      (cause) =>
        new SeamRegistryError({
          message: `cannot write ${SEAM_REGISTRY_PATH}: ${cause.message}`,
        }),
    ),
  );
  yield* Console.log(
    `bootstrap: ${Object.keys(completed.files).length} files at ${upstreamRef} ` +
      `(${refreshed.unregistered.length} added as legacy, ${refreshed.dropped.length} dropped)`,
  );
});

// Registry keys must equal the fork's modified and deleted upstream paths, and
// every anchor must resolve at upstreamRef with its stored fingerprint.
export const registryProblems = Effect.fn("seamRegistry.problems")(function* (input: {
  readonly cwd: string;
  readonly registry: SeamRegistry;
  readonly forkTree: string;
}) {
  const { cwd, registry, forkTree } = input;
  const refreshed = yield* refreshRegistry({
    cwd,
    registry,
    upstreamRef: registry.upstreamRef,
    forkTree,
  });
  return [
    ...refreshed.unregistered.map((path) => `unregistered fork delta: ${path}`),
    ...refreshed.dropped.map((path) => `registry entry without a fork delta: ${path}`),
    ...refreshed.broken,
    ...fingerprintMismatches(registry, refreshed.registry),
  ];
});

const replayRegistryProblems = Effect.fn("seamRegistry.replayProblems")(function* (input: {
  readonly cwd: string;
  readonly registry: SeamRegistry;
  readonly forkTree: string;
}) {
  const { replayIdentity } = yield* Effect.promise(() => import("./seamReplay.ts"));
  const problems: Array<string> = [];
  const replayedFiles = Object.entries(input.registry.files).flatMap(([path, entry]) =>
    "legacy" in entry || entry.seams.every((seam) => seam.mechanism === "generated")
      ? []
      : [{ path, seams: entry.seams }],
  );
  const paths = replayedFiles.map((file) => file.path);
  const upstreamFiles = yield* readFilesAt(input.cwd, input.registry.upstreamRef, paths);
  const forkFiles = yield* readFilesAt(input.cwd, input.forkTree, paths);
  for (const { path, seams } of replayedFiles) {
    const upstream = upstreamFiles.get(path) ?? Option.none<string>();
    if (Option.isNone(upstream)) continue;
    const fork = forkFiles.get(path) ?? Option.none<string>();
    if (Option.isNone(fork)) {
      problems.push(`${path}: replay identity: file is absent from the working tree`);
      continue;
    }
    const result = replayIdentity({
      path,
      upstream: upstream.value,
      fork: fork.value,
      seams,
    });
    if (result._tag === "Halted") {
      problems.push(
        ...result.results
          .filter((seam) => seam.outcome === "halted")
          .map(
            (seam) =>
              `${path}: replay identity: ${seam.seamId} halted ${seam.stop ?? 1}: ${seam.reason}`,
          ),
      );
    } else if (result._tag === "Differs") {
      problems.push(
        `${path}: replay identity: line ${result.line} is not produced by any op: ` +
          `fork \`${result.fork}\`, replay \`${result.replayed}\``,
      );
    } else if (result._tag === "Skipped") {
      problems.push(`${path}: replay identity skipped: ${result.reason}`);
    }
  }
  return problems;
});

export const checkRegistry = Effect.fn("seamRegistry.check")(function* (root: string) {
  const registry = yield* loadRegistryFile(root);
  const forkTree = yield* snapshotWorkingTree(root);
  const problems = [
    ...opRequiredIssues(registry),
    ...(yield* registryProblems({ cwd: root, registry, forkTree })),
    ...(yield* replayRegistryProblems({ cwd: root, registry, forkTree })),
  ];
  if (problems.length > 0) {
    return yield* new SeamRegistryError({
      message: `seam registry check failed:\n  ${problems.join("\n  ")}`,
    });
  }
  yield* Console.log(
    `seam registry ok: ${Object.keys(registry.files).length} files, upstreamRef ${registry.upstreamRef}`,
  );
});

if (import.meta.main) {
  const [command, ...flags] = process.argv.slice(2);
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const root = yield* path.fromFileUrl(new URL("..", import.meta.url));
    if (command === "check") return yield* checkRegistry(root);
    if (command === "bootstrap") {
      const flagIndex = flags.indexOf(BOOTSTRAP_UPSTREAM_FLAG);
      const upstreamRef = flagIndex === -1 ? undefined : flags[flagIndex + 1];
      return yield* bootstrapRegistry(root, upstreamRef);
    }
    return yield* new SeamRegistryError({
      message: `usage: node scripts/seamRegistry.ts <check | bootstrap [${BOOTSTRAP_UPSTREAM_FLAG} <sha>]>`,
    });
  }).pipe(
    Effect.catch((error) =>
      Console.error(error.message).pipe(
        Effect.flatMap(() =>
          Effect.sync(() => {
            process.exitCode = 1;
          }),
        ),
      ),
    ),
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
