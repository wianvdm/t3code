// ++ seam replay: applies a seam's typed op to upstream's file as a text splice at node
// offsets, or says why it cannot. Pure and synchronous; the TypeScript compiler API only
// parses and measures, the printer is never used. Rules: plusplus/ARCHITECTURE.md.
import ts from "typescript-legacy";

import {
  collapseWhitespace,
  controlFlowAncestors,
  importedNames,
  innermostNodes,
  isValueImport,
  locateRegion,
  parseScript,
  resolveSymbol,
  seamFingerprint,
  stripBom,
  type Seam,
  type SeamAnchor,
  type SeamOp,
} from "./seamRegistry.ts";

export type ReplayOutcome = "applied" | "flagged" | "halted";

export interface SeamResult {
  readonly seamId: string;
  readonly outcome: ReplayOutcome;
  readonly stop?: 1 | 2 | 3;
  readonly reason: string;
}

export interface ReplayInput {
  readonly path: string;
  readonly base: string;
  readonly theirs: string;
  readonly seams: ReadonlyArray<Seam>;
}

export interface ReplayResult {
  readonly text: string | undefined;
  readonly results: ReadonlyArray<SeamResult>;
}

export interface IdentityInput {
  readonly path: string;
  readonly upstream: string;
  readonly fork: string;
  readonly seams: ReadonlyArray<Seam>;
}

export type IdentityResult =
  | { readonly _tag: "Identical" }
  | { readonly _tag: "Skipped"; readonly reason: string }
  | { readonly _tag: "Halted"; readonly results: ReadonlyArray<SeamResult> }
  | {
      readonly _tag: "Differs";
      readonly line: number;
      readonly fork: string;
      readonly replayed: string;
    };

const BOM = "﻿";
const FIRST_RUNG = 1;
const INDENT_STEP = "  ";
const CONTEXT_LINES = 2;
const SCRIPT_FILE_EXTENSION = /\.[cm]?[jt]sx?$/;
const JSON_FILE_EXTENSION = /\.jsonc?$/;
const LINE_BREAK = /\r?\n/g;
const APPLIED_REASON = "anchor unchanged upstream";

type OpOf<Kind extends SeamOp["kind"]> = Extract<SeamOp, { readonly kind: Kind }>;
type NodeOp = OpOf<"insertStatement" | "addArgument" | "addJsxChild" | "wrapCall" | "replaceNode">;
type NodeAnchor = Extract<SeamAnchor, { readonly node: unknown }>["node"];
type ImportAnchor = Extract<SeamAnchor, { readonly import: unknown }>["import"];
type Position = "before" | "after";

interface Edit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

interface Halt {
  readonly _tag: "Halt";
  readonly stop: 1 | 2 | 3;
  readonly reason: string;
}

interface Splice {
  readonly _tag: "Splice";
  readonly edits: ReadonlyArray<Edit>;
  readonly flag: string | undefined;
}

type Plan = Halt | Splice;

interface ReplayContext {
  readonly path: string;
  readonly base: string;
  readonly theirs: string;
}

type Lookup<Value> =
  | { readonly _tag: "Found"; readonly value: Value }
  | { readonly _tag: "Missing" }
  | { readonly _tag: "Ambiguous"; readonly matches: number };

const halt = (stop: Halt["stop"], reason: string): Halt => ({ _tag: "Halt", stop, reason });
const splice = (edits: ReadonlyArray<Edit>, flag?: string): Splice => ({
  _tag: "Splice",
  edits,
  flag,
});
const insertAt = (offset: number, text: string): Edit => ({ start: offset, end: offset, text });

const BASE_LOST = halt(1, "anchor does not resolve at upstreamRef");

const found = <Value>(value: Value): Lookup<Value> => ({ _tag: "Found", value });
const MISSING: Lookup<never> = { _tag: "Missing" };

function lookupOne<Value>(matches: ReadonlyArray<Value>): Lookup<Value> {
  if (matches.length === 0) return MISSING;
  if (matches.length > 1) return { _tag: "Ambiguous", matches: matches.length };
  return found(matches[0]!);
}

// Only the count matters: a rung that cannot give offsets reports found, missing or ambiguous.
const lookupCount = (count: number): Lookup<undefined> =>
  count > 1 ? { _tag: "Ambiguous", matches: count } : count === 1 ? found(undefined) : MISSING;

type LadderHit<Value> =
  | { readonly _tag: "Found"; readonly rung: number; readonly value: Value }
  | { readonly _tag: "Lost"; readonly reason: string };

const describeLookup = (lookup: { readonly _tag: string; readonly matches?: number }): string =>
  lookup._tag === "Ambiguous" ? `${lookup.matches} matches` : "no match";

function climbLadder<Value>(rungs: ReadonlyArray<() => Lookup<Value>>): LadderHit<Value> {
  let last: Lookup<Value> = MISSING;
  for (const [index, rung] of rungs.entries()) {
    last = rung();
    if (last._tag === "Found") return { _tag: "Found", rung: index + 1, value: last.value };
  }
  return { _tag: "Lost", reason: `anchor lost: rung ${rungs.length} has ${describeLookup(last)}` };
}

const occurrences = (haystack: string, needle: string): Array<number> => {
  const offsets: Array<number> = [];
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) {
    offsets.push(at);
  }
  return offsets;
};

function lineIndent(source: string, offset: number): string {
  const lineStart = source.lastIndexOf("\n", offset - 1) + 1;
  return /^[ \t]*/.exec(source.slice(lineStart))?.[0] ?? "";
}

const indentValue = (json: string, indent: string): string => json.split("\n").join(`\n${indent}`);

function regionFingerprint(ctx: ReplayContext, input: { seam: Seam; source: string }) {
  const region = locateRegion(ctx.path, input.source, input.seam.anchor);
  if (region._tag !== "Found") return undefined;
  return seamFingerprint(ctx.path, input.seam, region.text);
}

function sameFingerprint(ctx: ReplayContext, seam: Seam): boolean {
  const baseFingerprint = regionFingerprint(ctx, { seam, source: ctx.base });
  return (
    baseFingerprint !== undefined &&
    baseFingerprint === regionFingerprint(ctx, { seam, source: ctx.theirs })
  );
}

// Replacing ops merge upstream's edit with ours. Until that exists, any upstream change stops.
const mergeReplacement = (): Halt => halt(2, "three-way pending");

const isMultiline = (source: string, list: ts.NodeArray<ts.Node>): boolean => {
  const gaps = list.map((item, index) =>
    source.slice(index === 0 ? list.pos : list[index - 1]!.end, item.getStart()),
  );
  return gaps.some((gap) => gap.includes("\n"));
};

// Inserts into a comma-separated list; an existing trailing comma stays last.
function listInsert(
  source: string,
  list: ts.NodeArray<ts.Node>,
  input: { readonly position: Position; readonly text: string },
): Edit {
  const first = list[0];
  const last = list.at(-1);
  if (first === undefined || last === undefined) return insertAt(list.pos, input.text);
  const multiline = isMultiline(source, list);
  if (input.position === "before") {
    const separator = multiline ? `,\n${lineIndent(source, first.getStart())}` : ", ";
    return insertAt(first.getStart(), `${input.text}${separator}`);
  }
  const separator = multiline ? `,\n${lineIndent(source, last.getStart())}` : ", ";
  return insertAt(last.end, `${separator}${input.text}`);
}

const moduleOf = (declaration: ts.ImportDeclaration): string =>
  ts.isStringLiteral(declaration.moduleSpecifier) ? declaration.moduleSpecifier.text : "";

const isStatementContainer = (node: ts.Node | undefined): boolean =>
  node !== undefined &&
  (ts.isBlock(node) ||
    ts.isSourceFile(node) ||
    ts.isModuleBlock(node) ||
    ts.isCaseClause(node) ||
    ts.isDefaultClause(node));

const statementOf = (node: ts.Node): ts.Node | undefined =>
  ts.findAncestor(node, (candidate) => isStatementContainer(candidate.parent));

const isCallOrNew = (node: ts.Node): node is ts.CallExpression | ts.NewExpression =>
  ts.isCallExpression(node) || ts.isNewExpression(node);

const isJsxContainer = (node: ts.Node): node is ts.JsxElement | ts.JsxFragment =>
  ts.isJsxElement(node) || ts.isJsxFragment(node);

const isNonBlankJsxChild = (child: ts.JsxChild): boolean =>
  !(ts.isJsxText(child) && child.containsOnlyTriviaWhiteSpaces);

const contentEnd = (node: ts.Node): number =>
  ts.isJsxText(node) ? node.pos + node.getFullText().trimEnd().length : node.end;

function jsxChildEdit(
  source: string,
  element: ts.JsxElement | ts.JsxFragment,
  input: { readonly position: Position; readonly text: string },
): Edit {
  const children = element.children.filter(isNonBlankJsxChild);
  const first = children[0];
  const last = children.at(-1);
  if (first === undefined || last === undefined) {
    const opening = ts.isJsxElement(element) ? element.openingElement : element.openingFragment;
    const indent = lineIndent(source, element.getStart());
    return insertAt(opening.end, `\n${indent}${INDENT_STEP}${input.text}`);
  }
  if (input.position === "before") {
    return insertAt(first.getStart(), `${input.text}\n${lineIndent(source, first.getStart())}`);
  }
  return insertAt(contentEnd(last), `\n${lineIndent(source, last.getStart())}${input.text}`);
}

function insertStatementEdit(
  source: string,
  statement: ts.Node,
  op: OpOf<"insertStatement">,
): Edit {
  const indent = lineIndent(source, statement.getStart());
  if (op.position === "before") return insertAt(statement.getStart(), `${op.text}\n${indent}`);
  return insertAt(statement.end, `\n${indent}${op.text}`);
}

interface NodeSplice {
  readonly target: ts.Node;
  readonly edits: ReadonlyArray<Edit>;
}

// The target is the node the op edits around; the additive structure check compares it.
function planNodeOp(source: string, op: NodeOp, node: ts.Node): NodeSplice | undefined {
  switch (op.kind) {
    case "insertStatement": {
      const statement = statementOf(node);
      if (statement === undefined) return undefined;
      return { target: statement, edits: [insertStatementEdit(source, statement, op)] };
    }
    case "addArgument": {
      const call = ts.findAncestor(node, isCallOrNew);
      if (call?.arguments === undefined) return undefined;
      return { target: call, edits: [listInsert(source, call.arguments, op)] };
    }
    case "addJsxChild": {
      const element = ts.findAncestor(node, isJsxContainer);
      if (element === undefined) return undefined;
      return { target: element, edits: [jsxChildEdit(source, element, op)] };
    }
    case "wrapCall": {
      const call = ts.findAncestor(node, ts.isCallExpression);
      if (call === undefined) return undefined;
      const wrapped = [insertAt(call.getStart(), `${op.callee}(`), insertAt(call.end, ")")];
      return { target: call, edits: wrapped };
    }
    case "replaceNode":
      return { target: node, edits: [{ start: node.getStart(), end: node.end, text: op.with }] };
  }
}

function childKinds(node: ts.Node): string {
  const kinds: Array<ts.SyntaxKind> = [];
  ts.forEachChild(node, (child) => {
    kinds.push(child.kind);
  });
  return kinds.join(",");
}

const isExit = (node: ts.Node): boolean =>
  ts.isReturnStatement(node) ||
  ts.isThrowStatement(node) ||
  ts.isBreakStatement(node) ||
  ts.isContinueStatement(node);

function exitsBefore(statement: ts.Node): number {
  const scope = ts.findAncestor(
    statement.parent,
    (node) => ts.isFunctionLike(node) || ts.isSourceFile(node),
  );
  if (scope === undefined) return 0;
  const limit = statement.getStart();
  let count = 0;
  const visit = (node: ts.Node): void => {
    if (node !== scope && ts.isFunctionLike(node)) return;
    if (isExit(node) && node.end <= limit) count++;
    ts.forEachChild(node, visit);
  };
  visit(scope);
  return count;
}

const ancestorPath = (node: ts.Node): string =>
  [...controlFlowAncestors(node), `exits:${exitsBefore(statementOf(node) ?? node)}`].join("<");

function nodeMatches(file: ts.SourceFile, anchor: NodeAnchor): Lookup<ts.Node> {
  const kind = ts.SyntaxKind[anchor.kind as keyof typeof ts.SyntaxKind];
  if (kind === undefined) return MISSING;
  const [declaration, ...others] = resolveSymbol(file, anchor.symbol);
  if (declaration === undefined) return MISSING;
  if (others.length > 0) return { _tag: "Ambiguous", matches: others.length + 1 };
  const text = collapseWhitespace(anchor.text);
  return lookupOne(innermostNodes(declaration.region, kind, text, file));
}

function nodeByBaseText(file: ts.SourceFile, baseNode: ts.Node, baseText: string) {
  const matches = innermostNodes(file, baseNode.kind, baseText, file);
  return lookupOne(matches.filter((node) => collapseWhitespace(node.getText(file)) === baseText));
}

const isAdditiveNodeOp = (op: NodeOp): boolean =>
  op.kind === "insertStatement" || op.kind === "addArgument" || op.kind === "addJsxChild";

interface NodeChange {
  readonly op: NodeOp;
  readonly baseNode: ts.Node;
  readonly planned: NodeSplice;
}

function planChangedNode(ctx: ReplayContext, change: NodeChange): Plan {
  if (!isAdditiveNodeOp(change.op)) return mergeReplacement();
  const baseTarget = planNodeOp(ctx.base, change.op, change.baseNode)?.target;
  if (baseTarget === undefined || childKinds(baseTarget) !== childKinds(change.planned.target)) {
    return halt(2, "anchor structure changed upstream");
  }
  return splice(change.planned.edits, "anchor tokens changed upstream");
}

function planNode(
  ctx: ReplayContext,
  input: { readonly seam: Seam; readonly anchor: NodeAnchor; readonly op: NodeOp },
): Plan {
  const { seam, anchor, op } = input;
  const baseFile = parseScript(ctx.path, ctx.base);
  const theirsFile = parseScript(ctx.path, ctx.theirs);
  const baseNode = nodeMatches(baseFile, anchor);
  if (baseNode._tag !== "Found") return BASE_LOST;
  const baseText = collapseWhitespace(baseNode.value.getText(baseFile));
  const hit = climbLadder<ts.Node | undefined>([
    () => nodeMatches(theirsFile, anchor),
    () => nodeByBaseText(theirsFile, baseNode.value, baseText),
    () =>
      lookupCount(
        occurrences(collapseWhitespace(ctx.theirs), collapseWhitespace(anchor.text)).length,
      ),
  ]);
  if (hit._tag === "Lost") return halt(1, hit.reason);
  // Rungs 2 and 3 give no usable offsets for any op but insertImport.
  if (hit.rung > FIRST_RUNG || hit.value === undefined) {
    return halt(1, `anchor only found by rung ${hit.rung}`);
  }
  if (ancestorPath(baseNode.value) !== ancestorPath(hit.value)) {
    return halt(2, "ancestor path changed upstream");
  }
  const planned = planNodeOp(ctx.theirs, op, hit.value);
  if (planned === undefined) return halt(1, `${op.kind} has no target around the anchor`);
  if (sameFingerprint(ctx, seam)) return splice(planned.edits);
  return planChangedNode(ctx, { op, baseNode: baseNode.value, planned });
}

function importMatches(
  file: ts.SourceFile,
  anchor: ImportAnchor,
): Lookup<ts.ImportDeclaration | undefined> {
  const fromModule = file.statements
    .filter(isValueImport)
    .filter((declaration) => moduleOf(declaration) === anchor.from);
  const { specifier } = anchor;
  if (specifier === undefined) {
    return fromModule.length === 0 ? found(undefined) : lookupOne(fromModule);
  }
  return lookupOne(
    fromModule.filter((declaration) => importedNames(declaration).includes(specifier)),
  );
}

function importByBaseText(file: ts.SourceFile, base: ts.ImportDeclaration | undefined) {
  if (base === undefined) return MISSING;
  const baseText = collapseWhitespace(base.getText());
  const same = file.statements
    .filter(ts.isImportDeclaration)
    .filter((declaration) => collapseWhitespace(declaration.getText(file)) === baseText);
  return lookupOne(same);
}

// Quoted, so `a/usageLimits` does not match inside `a/usageLimitsCopy`.
function importByModule(file: ts.SourceFile, source: string, from: string) {
  const offsets = [...occurrences(source, `"${from}"`), ...occurrences(source, `'${from}'`)];
  const [offset] = offsets;
  if (offset === undefined || offsets.length > 1) return lookupCount(offsets.length);
  const statement = file.statements.find((node) => node.pos <= offset && offset < node.end);
  return statement !== undefined && ts.isImportDeclaration(statement) ? found(statement) : MISSING;
}

type ImportResolution =
  | {
      readonly _tag: "Resolved";
      readonly rung: number;
      readonly declaration: ts.ImportDeclaration | undefined;
      readonly file: ts.SourceFile;
    }
  | Halt;

function resolveImport(ctx: ReplayContext, anchor: ImportAnchor): ImportResolution {
  const baseMatch = importMatches(parseScript(ctx.path, ctx.base), anchor);
  if (baseMatch._tag !== "Found") return BASE_LOST;
  const file = parseScript(ctx.path, ctx.theirs);
  const hit = climbLadder<ts.ImportDeclaration | undefined>([
    () => importMatches(file, anchor),
    () => importByBaseText(file, baseMatch.value),
    () => importByModule(file, ctx.theirs, anchor.from),
  ]);
  if (hit._tag === "Lost") return halt(1, hit.reason);
  return { _tag: "Resolved", rung: hit.rung, declaration: hit.value, file };
}

function insertImportEdit(
  resolved: Extract<ImportResolution, { readonly _tag: "Resolved" }>,
  input: { readonly source: string; readonly op: OpOf<"insertImport"> },
): Edit {
  const { declaration, file } = resolved;
  const { source, op } = input;
  const named = declaration?.importClause?.namedBindings;
  if (
    declaration !== undefined &&
    named !== undefined &&
    ts.isNamedImports(named) &&
    moduleOf(declaration) === op.from
  ) {
    return listInsert(source, named.elements, { position: "after", text: op.names.join(", ") });
  }
  const line = `import { ${op.names.join(", ")} } from "${op.from}";`;
  const after = declaration ?? file.statements.filter(ts.isImportDeclaration).at(-1);
  if (after !== undefined) return insertAt(after.end, `\n${line}`);
  return insertAt(file.statements[0]?.getStart() ?? 0, `${line}\n`);
}

function planInsertImport(
  ctx: ReplayContext,
  input: { readonly seam: Seam; readonly anchor: ImportAnchor; readonly op: OpOf<"insertImport"> },
): Plan {
  const resolved = resolveImport(ctx, input.anchor);
  if (resolved._tag === "Halt") return resolved;
  const edit = insertImportEdit(resolved, { source: ctx.theirs, op: input.op });
  if (resolved.rung > FIRST_RUNG) return splice([edit], `anchor found by rung ${resolved.rung}`);
  if (sameFingerprint(ctx, input.seam)) return splice([edit]);
  return splice([edit], "import anchor changed upstream");
}

function planReplaceImport(
  ctx: ReplayContext,
  input: { readonly seam: Seam; readonly anchor: ImportAnchor; readonly op: OpOf<"replaceNode"> },
): Plan {
  const resolved = resolveImport(ctx, input.anchor);
  if (resolved._tag === "Halt") return resolved;
  const { declaration } = resolved;
  if (resolved.rung > FIRST_RUNG || declaration === undefined) {
    return halt(1, `anchor only found by rung ${resolved.rung}`);
  }
  const edit = { start: declaration.getStart(), end: declaration.end, text: input.op.with };
  if (sameFingerprint(ctx, input.seam)) return splice([edit]);
  return mergeReplacement();
}

function jsonRoot(path: string, text: string): ts.ObjectLiteralExpression | undefined {
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JSON);
  const statement = file.statements[0];
  const expression =
    statement && ts.isExpressionStatement(statement) ? statement.expression : undefined;
  return expression !== undefined && ts.isObjectLiteralExpression(expression)
    ? expression
    : undefined;
}

const propertyKey = (property: ts.PropertyAssignment): string | undefined =>
  ts.isStringLiteral(property.name) || ts.isIdentifier(property.name)
    ? property.name.text
    : undefined;

// A duplicated key resolves to the last one, as JSON.parse does.
const findProperty = (object: ts.ObjectLiteralExpression, key: string) =>
  object.properties
    .filter(ts.isPropertyAssignment)
    .filter((property) => propertyKey(property) === key)
    .at(-1);

interface KeySlot {
  readonly parent: ts.ObjectLiteralExpression;
  readonly key: string;
  readonly property: ts.PropertyAssignment | undefined;
}

function keySlot(path: string, text: string, segments: ReadonlyArray<string>): KeySlot | undefined {
  let parent = jsonRoot(path, text);
  for (const segment of segments.slice(0, -1)) {
    const next = parent && findProperty(parent, segment)?.initializer;
    parent = next !== undefined && ts.isObjectLiteralExpression(next) ? next : undefined;
  }
  const key = segments.at(-1);
  if (parent === undefined || key === undefined) return undefined;
  return { parent, key, property: findProperty(parent, key) };
}

function keyEdit(source: string, slot: KeySlot, value: unknown): Edit {
  const json = JSON.stringify(value, null, 2);
  const { parent, property } = slot;
  if (property !== undefined) {
    const indent = lineIndent(source, property.getStart());
    const { initializer } = property;
    return { start: initializer.getStart(), end: initializer.end, text: indentValue(json, indent) };
  }
  const last = parent.properties.at(-1);
  const entry = (indent: string) =>
    `${indent}${JSON.stringify(slot.key)}: ${indentValue(json, indent)}`;
  if (last !== undefined) {
    return insertAt(last.end, `,\n${entry(lineIndent(source, last.getStart()))}`);
  }
  const outer = lineIndent(source, parent.getStart());
  return {
    start: parent.getStart() + 1,
    end: parent.end - 1,
    text: `\n${entry(outer + INDENT_STEP)}\n${outer}`,
  };
}

function planKey(
  ctx: ReplayContext,
  input: { readonly seam: Seam; readonly op: OpOf<"setKey"> },
): Plan {
  const { seam, op } = input;
  if (locateRegion(ctx.path, ctx.base, seam.anchor)._tag !== "Found") return BASE_LOST;
  const theirsRegion = locateRegion(ctx.path, ctx.theirs, seam.anchor);
  if (theirsRegion._tag !== "Found") return halt(1, `anchor lost: ${describeLookup(theirsRegion)}`);
  const segments = op.path.split(".");
  const theirsSlot = keySlot(ctx.path, ctx.theirs, segments);
  if (theirsSlot === undefined) return halt(1, "setKey has no parent object to write into");
  const edit = keyEdit(ctx.theirs, theirsSlot, op.value);
  if (sameFingerprint(ctx, seam)) return splice([edit]);
  const baseSlot = keySlot(ctx.path, ctx.base, segments);
  const isNewKey = theirsSlot.property === undefined && baseSlot?.property === undefined;
  return isNewKey ? splice([edit], "key region changed upstream") : mergeReplacement();
}

interface Span {
  readonly start: number;
  readonly end: number;
}

// Mirrors lineWindow in seamRegistry.ts, but keeps offsets.
function textWindow(source: string, text: string): Lookup<Span> {
  const lines: Array<Span & { readonly text: string }> = [];
  let start = 0;
  for (const match of source.matchAll(LINE_BREAK)) {
    lines.push({ start, end: match.index, text: source.slice(start, match.index) });
    start = match.index + match[0].length;
  }
  lines.push({ start, end: source.length, text: source.slice(start) });
  const hits = lines.flatMap((line, index) => (line.text.trim().includes(text) ? [index] : []));
  const [hit] = hits;
  if (hit === undefined) return MISSING;
  if (hits.length > 1) return { _tag: "Ambiguous", matches: hits.length };
  const first = lines[Math.max(0, hit - CONTEXT_LINES)]!;
  const last = lines[Math.min(lines.length - 1, hit + CONTEXT_LINES)]!;
  return found({ start: first.start, end: last.end });
}

function planReplaceText(
  ctx: ReplayContext,
  input: { readonly seam: Seam; readonly op: OpOf<"replaceText"> },
): Plan {
  const { seam, op } = input;
  const { anchor } = seam;
  if (locateRegion(ctx.path, ctx.base, anchor)._tag !== "Found") return BASE_LOST;
  const region =
    "file" in anchor
      ? found({ start: 0, end: ctx.theirs.length })
      : "text" in anchor
        ? textWindow(ctx.theirs, anchor.text)
        : MISSING;
  const hit = climbLadder([() => region]);
  if (hit._tag === "Lost") return halt(1, hit.reason);
  const edit = { ...hit.value, text: op.lines.join("\n") };
  if (sameFingerprint(ctx, seam)) return splice([edit]);
  return mergeReplacement();
}

function planSeam(ctx: ReplayContext, seam: Seam): Plan {
  const { anchor, op } = seam;
  if (op === undefined) return halt(3, "no op to replay");
  if ("node" in anchor && isNodeOp(op)) return planNode(ctx, { seam, anchor: anchor.node, op });
  if ("import" in anchor) return planImportSeam(ctx, { seam, anchor: anchor.import, op });
  if ("key" in anchor && op.kind === "setKey" && isKeyPathAllowed(anchor.key, op.path)) {
    return JSON_FILE_EXTENSION.test(ctx.path) ? planKey(ctx, { seam, op }) : unsupported(seam);
  }
  if (op.kind === "replaceText" && isTextTarget(ctx.path, anchor)) {
    return planReplaceText(ctx, { seam, op });
  }
  return unsupported(seam);
}

const NODE_OP_KINDS: ReadonlySet<string> = new Set([
  "insertStatement",
  "addArgument",
  "addJsxChild",
  "wrapCall",
  "replaceNode",
]);

const isNodeOp = (op: SeamOp): op is NodeOp => NODE_OP_KINDS.has(op.kind);

const isKeyPathAllowed = (anchorKey: string, opPath: string): boolean =>
  opPath === anchorKey || opPath.startsWith(`${anchorKey}.`);

const isTextTarget = (path: string, anchor: SeamAnchor): boolean =>
  "file" in anchor ||
  ("text" in anchor && !("symbol" in anchor) && !SCRIPT_FILE_EXTENSION.test(path));

const unsupported = (seam: Seam): Halt =>
  halt(1, `unsupported: ${seam.op?.kind} on a ${Object.keys(seam.anchor)[0]} anchor`);

function planImportSeam(
  ctx: ReplayContext,
  input: { readonly seam: Seam; readonly anchor: ImportAnchor; readonly op: SeamOp },
): Plan {
  const { seam, anchor, op } = input;
  if (op.kind === "insertImport") return planInsertImport(ctx, { seam, anchor, op });
  if (op.kind === "replaceNode" && anchor.specifier !== undefined) {
    return planReplaceImport(ctx, { seam, anchor, op });
  }
  return unsupported(seam);
}

const isInsert = (edit: Edit): boolean => edit.start === edit.end;

function editsOverlap(a: Edit, b: Edit): boolean {
  if (isInsert(a) && isInsert(b)) return false;
  if (isInsert(a)) return b.start < a.start && a.start < b.end;
  if (isInsert(b)) return a.start < b.start && b.start < a.end;
  return a.start < b.end && b.start < a.end;
}

interface OwnedEdit {
  readonly seamId: string;
  readonly edit: Edit;
}

function conflictingSeam(accepted: ReadonlyArray<OwnedEdit>, edits: ReadonlyArray<Edit>) {
  return accepted.find((owned) => edits.some((edit) => editsOverlap(owned.edit, edit)))?.seamId;
}

function settleOverlaps(seams: ReadonlyArray<Seam>, plans: ReadonlyArray<Plan>): Array<Plan> {
  const accepted: Array<OwnedEdit> = [];
  return plans.map((plan, index) => {
    if (plan._tag === "Halt") return plan;
    const seamId = seams[index]!.id;
    const conflict = conflictingSeam(accepted, plan.edits);
    if (conflict !== undefined) return halt(2, `overlaps ${conflict}`);
    accepted.push(...plan.edits.map((edit) => ({ seamId, edit })));
    return plan;
  });
}

// Array.prototype.sort is stable, so equal offsets keep registry order.
function applyEdits(source: string, edits: ReadonlyArray<Edit>): string {
  let cursor = 0;
  let output = "";
  for (const edit of [...edits].sort((a, b) => a.start - b.start)) {
    output += source.slice(cursor, edit.start) + edit.text;
    cursor = Math.max(cursor, edit.end);
  }
  return output + source.slice(cursor);
}

function resultOf(seam: Seam, plan: Plan): SeamResult {
  if (plan._tag === "Halt") {
    return { seamId: seam.id, outcome: "halted", stop: plan.stop, reason: plan.reason };
  }
  if (plan.flag === undefined)
    return { seamId: seam.id, outcome: "applied", reason: APPLIED_REASON };
  return { seamId: seam.id, outcome: "flagged", reason: plan.flag };
}

export function replaySeams(input: ReplayInput): ReplayResult {
  const ctx = { path: input.path, base: stripBom(input.base), theirs: stripBom(input.theirs) };
  const plans = settleOverlaps(
    input.seams,
    input.seams.map((seam) => planSeam(ctx, seam)),
  );
  const results = input.seams.map((seam, index) => resultOf(seam, plans[index]!));
  if (plans.some((plan) => plan._tag === "Halt")) return { text: undefined, results };
  const edits = plans.flatMap((plan) => (plan._tag === "Splice" ? plan.edits : []));
  const bom = input.theirs.startsWith(BOM) ? BOM : "";
  return { text: bom + applyEdits(ctx.theirs, edits), results };
}

function firstDifference(fork: string, replayed: string): IdentityResult {
  const forkLines = fork.split("\n");
  const replayedLines = replayed.split("\n");
  const index = forkLines.findIndex((line, at) => line !== replayedLines[at]);
  const line = index === -1 ? forkLines.length : index;
  return {
    _tag: "Differs",
    line: line + 1,
    fork: forkLines[line] ?? "",
    replayed: replayedLines[line] ?? "",
  };
}

export function replayIdentity(input: IdentityInput): IdentityResult {
  if (input.seams.some((seam) => seam.op === undefined)) {
    return { _tag: "Skipped", reason: "a seam in this file has no op" };
  }
  const { text, results } = replaySeams({
    path: input.path,
    base: input.upstream,
    theirs: input.upstream,
    seams: input.seams,
  });
  if (text === undefined) return { _tag: "Halted", results };
  return text === input.fork ? { _tag: "Identical" } : firstDifference(input.fork, text);
}
