// ++ seam replay: applies a seam's typed op to upstream's file as a text splice at node
// offsets, or says why it cannot. Pure and synchronous; the TypeScript compiler API only
// parses and measures, the printer is never used. Rules: plusplus/ARCHITECTURE.md.
import ts from "typescript-legacy";

import {
  collapseWhitespace,
  compareText,
  controlFlowAncestors,
  importsMatchingSpecifier,
  innermostNodes,
  isValueImport,
  keyPathSegments,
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

const BOM = "\uFEFF";
const FIRST_RUNG = 1;
const INDENT_STEP = "  ";
const CONTEXT_LINES = 2;
const SCRIPT_FILE_EXTENSION = /\.[cm]?[jt]sx?$/;
const JSON_FILE_EXTENSION = /\.jsonc?$/;
const LINE_BREAK = /\r?\n/g;
const APPLIED_REASON = "anchor unchanged upstream";
const MERGED_FLAG = "upstream changes merged with the op";
const TOKENS_CHANGED_FLAG = "anchor tokens changed upstream";
const SAME_POINT_IMPORT_FLAG = "import placed after upstream's added imports";
const MARKDOWN_EXTENSION = /\.md$/;
const SPACE_RUN = /(\S) {2,}/g;

type OpOf<Kind extends SeamOp["kind"]> = Extract<SeamOp, { readonly kind: Kind }>;
type NodeOp = OpOf<
  "insertStatement" | "addArgument" | "insertProperty" | "addJsxChild" | "wrapCall" | "replaceNode"
>;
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
  lookup._tag === "Ambiguous" ? `ambiguous: ${lookup.matches} matches` : "no match";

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

type Side = "ours" | "theirs" | "conflict";

interface Trio<Token> {
  readonly base: Token;
  readonly ours: Token;
  readonly theirs: Token;
}

interface Merged<Value> {
  readonly _tag: "Merged";
  readonly value: Value;
}

const merged = <Value>(value: Value): Merged<Value> => ({ _tag: "Merged", value });

// Untouched upstream keeps our edit; an untouched ours takes upstream's.
function pickSide<Token>(trio: Trio<Token>, equal: (a: Token, b: Token) => boolean): Side {
  if (equal(trio.theirs, trio.base)) return "ours";
  if (equal(trio.ours, trio.base)) return "theirs";
  return equal(trio.ours, trio.theirs) ? "ours" : "conflict";
}

type Alignment =
  | { readonly _tag: "Whole"; readonly side: "ours" | "theirs" }
  | { readonly _tag: "PerIndex"; readonly sides: ReadonlyArray<"ours" | "theirs"> };

// Tokens line up by index. Lists of unequal length only merge when one side left them alone.
function alignTokens<Token>(
  trio: Trio<ReadonlyArray<Token>>,
  equal: (a: Token, b: Token) => boolean,
): Alignment | Halt {
  const sameList = (a: ReadonlyArray<Token>, b: ReadonlyArray<Token>) =>
    a.length === b.length && a.every((token, index) => equal(token, b[index]!));
  const lengths = new Set([trio.base.length, trio.ours.length, trio.theirs.length]);
  if (lengths.size > 1) {
    if (sameList(trio.theirs, trio.base)) return { _tag: "Whole", side: "ours" };
    if (sameList(trio.ours, trio.base)) return { _tag: "Whole", side: "theirs" };
    return halt(2, "both sides changed the number of tokens");
  }
  const sides: Array<"ours" | "theirs"> = [];
  for (const [index, base] of trio.base.entries()) {
    const side = pickSide({ base, ours: trio.ours[index]!, theirs: trio.theirs[index]! }, equal);
    if (side === "conflict") return halt(2, `both sides changed token ${index + 1}`);
    sides.push(side);
  }
  return { _tag: "PerIndex", sides };
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const canonicalJson = (value: unknown): string | undefined =>
  JSON.stringify(value, (_key, inner) =>
    isPlainObject(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : 1)))
      : inner,
  );

const sameJson = (a: unknown, b: unknown): boolean => canonicalJson(a) === canonicalJson(b);

function mergeObjects(trio: Trio<Record<string, unknown>>): Merged<Record<string, unknown>> | Halt {
  const keys = new Set([...Object.keys(trio.theirs), ...Object.keys(trio.ours)]);
  const result: Record<string, unknown> = {};
  for (const key of keys) {
    const entry = mergeJson({
      base: trio.base[key],
      ours: trio.ours[key],
      theirs: trio.theirs[key],
    });
    if (entry._tag === "Halt") return halt(2, `${entry.reason}: "${key}"`);
    if (entry.value === undefined && trio.theirs[key] !== undefined) {
      return halt(2, `merge would delete "${key}", which upstream kept`);
    }
    if (entry.value !== undefined) result[key] = entry.value;
  }
  return merged(result);
}

// Objects merge per key; arrays and scalars are atomic.
function mergeJson(trio: Trio<unknown>): Merged<unknown> | Halt {
  const { base, ours, theirs } = trio;
  if (isPlainObject(ours) && isPlainObject(theirs) && (base === undefined || isPlainObject(base))) {
    return mergeObjects({ base: base ?? {}, ours, theirs });
  }
  const side = pickSide(trio, sameJson);
  if (side === "conflict") return halt(2, "both sides changed the same value");
  return merged(side === "ours" ? ours : theirs);
}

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

type StatementContainer = ts.Block | ts.SourceFile | ts.ModuleBlock | ts.CaseOrDefaultClause;

const isStatementContainer = (node: ts.Node | undefined): node is StatementContainer =>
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
    case "insertProperty": {
      const object = ts.findAncestor(node, ts.isObjectLiteralExpression);
      if (object === undefined) return undefined;
      return { target: object, edits: [listInsert(source, object.properties, op)] };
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

function exitsBefore(statement: ts.Node): string {
  const scope = ts.findAncestor(
    statement.parent,
    (node) => ts.isFunctionLike(node) || ts.isSourceFile(node),
  );
  if (scope === undefined) return "";
  const limit = statement.getStart();
  const exits: Array<string> = [];
  const visit = (node: ts.Node): void => {
    if (node !== scope && ts.isFunctionLike(node)) return;
    if (isExit(node) && node.end <= limit) {
      exits.push(`${ts.SyntaxKind[node.kind]} ${collapsedText(node)}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(scope);
  return exits.join(";");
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

type AdditiveOp = OpOf<"insertStatement" | "addArgument" | "insertProperty" | "addJsxChild">;

const isAdditiveNodeOp = (op: NodeOp): op is AdditiveOp =>
  op.kind === "insertStatement" ||
  op.kind === "addArgument" ||
  op.kind === "insertProperty" ||
  op.kind === "addJsxChild";

const collapsedText = (node: ts.Node): string => collapseWhitespace(node.getText());

function additiveItems(target: ts.Node, op: AdditiveOp): ReadonlyArray<ts.Node> {
  switch (op.kind) {
    case "insertStatement":
      return isStatementContainer(target.parent) ? target.parent.statements : [];
    case "addArgument":
      return isCallOrNew(target) ? (target.arguments ?? []) : [];
    case "insertProperty":
      return ts.isObjectLiteralExpression(target) ? target.properties : [];
    case "addJsxChild":
      return isJsxContainer(target) ? target.children.filter(isNonBlankJsxChild) : [];
  }
}

function insertionNeighbour(target: ts.Node, op: AdditiveOp): ts.Node | undefined {
  const items = additiveItems(target, op);
  const isAfter = op.position === "after";
  if (op.kind !== "insertStatement") return isAfter ? items.at(-1) : items[0];
  const at = items.indexOf(target);
  return items[isAfter ? at + 1 : at - 1];
}

// Upstream put its own item where the op inserts. Order is behaviour for these ops, so it stops.
// Compared with base's neighbour, not base's list: upstream may insert a duplicate sibling.
function insertsAtSamePoint(op: AdditiveOp, targets: { base: ts.Node; theirs: ts.Node }): boolean {
  const neighbour = insertionNeighbour(targets.theirs, op);
  if (neighbour === undefined) return false;
  const baseNeighbour = insertionNeighbour(targets.base, op);
  return baseNeighbour === undefined || collapsedText(baseNeighbour) !== collapsedText(neighbour);
}

function childNodes(node: ts.Node): ReadonlyArray<ts.Node> {
  if (isCallOrNew(node)) return [node.expression, ...(node.arguments ?? [])];
  if (isStatementContainer(node)) return node.statements;
  const children: Array<ts.Node> = [];
  ts.forEachChild(node, (child) => {
    children.push(child);
  });
  return children;
}

// A node without children is its own single token.
const tokenNodes = (node: ts.Node): ReadonlyArray<ts.Node> => {
  const children = childNodes(node);
  return children.length === 0 ? [node] : children;
};

// Declarations parse as written. Expressions parse parenthesised so an object literal is not
// read as a block.
function parseReplacement(path: string, text: string): ts.Node | undefined {
  const [statement, ...rest] = parseScript(path, text).statements;
  const isDeclaration =
    statement !== undefined && !ts.isExpressionStatement(statement) && !ts.isBlock(statement);
  if (isDeclaration && rest.length === 0) return statement;
  const [wrapped] = parseScript(path, `(${text})`).statements;
  const inner = wrapped && ts.isExpressionStatement(wrapped) ? wrapped.expression : undefined;
  return inner && ts.isParenthesizedExpression(inner) ? inner.expression : undefined;
}

function spliceChildren(
  ours: ts.Node,
  input: {
    readonly sides: ReadonlyArray<"ours" | "theirs">;
    readonly theirs: ReadonlyArray<ts.Node>;
  },
): string {
  const origin = ours.getStart();
  const text = ours.getText();
  const children = tokenNodes(ours);
  let output = "";
  let cursor = 0;
  for (const [index, side] of input.sides.entries()) {
    if (side === "ours") continue;
    output +=
      text.slice(cursor, children[index]!.getStart() - origin) + input.theirs[index]!.getText();
    cursor = children[index]!.end - origin;
  }
  return output + text.slice(cursor);
}

// The merged text is ours with the children only upstream changed taken from theirs.
function mergeNodes(trio: Trio<ts.Node>): Merged<string> | Halt {
  const { base, ours, theirs } = trio;
  if (ours.kind !== base.kind)
    return halt(2, "replacement is another kind of node than upstream changed");
  const theirTokens = tokenNodes(theirs);
  const aligned = alignTokens(
    { base: tokenNodes(base), ours: tokenNodes(ours), theirs: theirTokens },
    (a, b) => collapsedText(a) === collapsedText(b),
  );
  if (aligned._tag === "Halt") return aligned;
  if (aligned._tag === "Whole") return merged((aligned.side === "ours" ? ours : theirs).getText());
  return merged(spliceChildren(ours, { sides: aligned.sides, theirs: theirTokens }));
}

function planReplacement(
  ctx: ReplayContext,
  input: { readonly replacement: string; readonly base: ts.Node; readonly theirs: ts.Node },
): Plan {
  const ours = parseReplacement(ctx.path, input.replacement);
  if (ours === undefined) return halt(2, "replacement does not parse as one node");
  const result = mergeNodes({ base: input.base, ours, theirs: input.theirs });
  if (result._tag === "Halt") return result;
  const edit = { start: input.theirs.getStart(), end: input.theirs.end, text: result.value };
  return splice([edit], MERGED_FLAG);
}

interface NodeChange {
  readonly op: NodeOp;
  readonly baseNode: ts.Node;
  readonly baseTarget: ts.Node | undefined;
  readonly planned: NodeSplice;
}

function planChangedNode(ctx: ReplayContext, change: NodeChange): Plan {
  const { op, planned } = change;
  if (op.kind === "wrapCall") return splice(planned.edits, TOKENS_CHANGED_FLAG);
  if (op.kind === "replaceNode") {
    return planReplacement(ctx, {
      replacement: op.with,
      base: change.baseNode,
      theirs: planned.target,
    });
  }
  if (
    change.baseTarget === undefined ||
    childKinds(change.baseTarget) !== childKinds(planned.target)
  ) {
    return halt(2, "anchor structure changed upstream");
  }
  return splice(planned.edits, TOKENS_CHANGED_FLAG);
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
    () =>
      anchor.symbol === "$file" ? MISSING : nodeByBaseText(theirsFile, baseNode.value, baseText),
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
  const baseTarget = planNodeOp(ctx.base, op, baseNode.value)?.target;
  const atSamePoint =
    isAdditiveNodeOp(op) &&
    baseTarget !== undefined &&
    insertsAtSamePoint(op, { base: baseTarget, theirs: planned.target });
  if (atSamePoint) return halt(2, "upstream inserted at the same point");
  if (sameFingerprint(ctx, seam)) return splice(planned.edits);
  return planChangedNode(ctx, { op, baseNode: baseNode.value, baseTarget, planned });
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
  return lookupOne(importsMatchingSpecifier(fromModule, specifier));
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
      readonly baseFile: ts.SourceFile;
      readonly baseDeclaration: ts.ImportDeclaration | undefined;
    }
  | Halt;

type ResolvedImport = Extract<ImportResolution, { readonly _tag: "Resolved" }>;

function resolveImport(ctx: ReplayContext, anchor: ImportAnchor): ImportResolution {
  const baseFile = parseScript(ctx.path, ctx.base);
  const baseMatch = importMatches(baseFile, anchor);
  if (baseMatch._tag !== "Found") return BASE_LOST;
  const file = parseScript(ctx.path, ctx.theirs);
  const hit = climbLadder<ts.ImportDeclaration | undefined>([
    () => importMatches(file, anchor),
    () => importByBaseText(file, baseMatch.value),
    () => importByModule(file, ctx.theirs, anchor.from),
  ]);
  if (hit._tag === "Lost") return halt(1, hit.reason);
  return {
    _tag: "Resolved",
    rung: hit.rung,
    declaration: hit.value,
    file,
    baseFile,
    baseDeclaration: baseMatch.value,
  };
}

// Imports upstream added right after the anchor come first, so ours lands after that run.
function afterUpstreamImports(
  declaration: ts.ImportDeclaration,
  baseFile: ts.SourceFile,
): ts.ImportDeclaration {
  const known = new Set(baseFile.statements.filter(ts.isImportDeclaration).map(collapsedText));
  const { statements } = declaration.parent;
  let last = declaration;
  for (const next of statements.slice(statements.indexOf(declaration) + 1)) {
    if (!ts.isImportDeclaration(next) || known.has(collapsedText(next))) break;
    last = next;
  }
  return last;
}

function upstreamAddedImports(resolved: ResolvedImport, after: ts.ImportDeclaration): boolean {
  if (resolved.declaration !== undefined) return after !== resolved.declaration;
  const baseLast = resolved.baseFile.statements.filter(ts.isImportDeclaration).at(-1);
  return baseLast === undefined || collapsedText(baseLast) !== collapsedText(after);
}

function insertImportPlan(
  resolved: ResolvedImport,
  input: { readonly source: string; readonly op: OpOf<"insertImport"> },
): Splice {
  const { declaration, file, baseFile } = resolved;
  const { source, op } = input;
  const named = declaration?.importClause?.namedBindings;
  if (
    op.statement === undefined &&
    declaration !== undefined &&
    named !== undefined &&
    ts.isNamedImports(named) &&
    moduleOf(declaration) === op.from
  ) {
    const edit = listInsert(source, named.elements, {
      position: "after",
      text: op.names.join(", "),
    });
    return splice([edit]);
  }
  const line = op.statement ?? `import { ${op.names.join(", ")} } from "${op.from}";`;
  const after =
    declaration === undefined
      ? file.statements.filter(ts.isImportDeclaration).at(-1)
      : afterUpstreamImports(declaration, baseFile);
  if (after === undefined)
    return splice([insertAt(file.statements[0]?.getStart() ?? 0, `${line}\n`)]);
  const flag = upstreamAddedImports(resolved, after) ? SAME_POINT_IMPORT_FLAG : undefined;
  return splice([insertAt(after.end, `\n${line}`)], flag);
}

function planInsertImport(
  ctx: ReplayContext,
  input: { readonly seam: Seam; readonly anchor: ImportAnchor; readonly op: OpOf<"insertImport"> },
): Plan {
  const resolved = resolveImport(ctx, input.anchor);
  if (resolved._tag === "Halt") return resolved;
  const planned = insertImportPlan(resolved, { source: ctx.theirs, op: input.op });
  if (resolved.rung > FIRST_RUNG) {
    return splice(planned.edits, `anchor found by rung ${resolved.rung}`);
  }
  if (sameFingerprint(ctx, input.seam)) return planned;
  return splice(planned.edits, "import anchor changed upstream");
}

function planReplaceImport(
  ctx: ReplayContext,
  input: { readonly seam: Seam; readonly anchor: ImportAnchor; readonly op: OpOf<"replaceNode"> },
): Plan {
  const resolved = resolveImport(ctx, input.anchor);
  if (resolved._tag === "Halt") return resolved;
  const { declaration, baseDeclaration } = resolved;
  if (resolved.rung > FIRST_RUNG || declaration === undefined || baseDeclaration === undefined) {
    return halt(1, `anchor only found by rung ${resolved.rung}`);
  }
  const edit = { start: declaration.getStart(), end: declaration.end, text: input.op.with };
  if (sameFingerprint(ctx, input.seam)) return splice([edit]);
  return planReplacement(ctx, {
    replacement: input.op.with,
    base: baseDeclaration,
    theirs: declaration,
  });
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

function replaceValueEdit(source: string, node: ts.Node, value: unknown): Edit {
  const json = JSON.stringify(value, null, 2);
  const indent = lineIndent(source, node.getStart());
  return { start: node.getStart(), end: node.end, text: indentValue(json, indent) };
}

type KeyEntry = readonly [key: string, value: unknown];

// Sorted parents keep new keys sorted; other parents append after anything upstream added.
function addKeysEdit(
  source: string,
  parent: ts.ObjectLiteralExpression,
  entries: ReadonlyArray<KeyEntry>,
): Edit {
  const render = (indent: string) =>
    entries
      .map(([key, value]) => {
        return `${indent}${JSON.stringify(key)}: ${indentValue(JSON.stringify(value, null, 2), indent)}`;
      })
      .join(",\n");
  const keys = parent.properties.map((property) =>
    ts.isPropertyAssignment(property) ? propertyKey(property) : undefined,
  );
  const sorted =
    keys.length >= 2 &&
    keys.every(
      (key, index) => key !== undefined && (index === 0 || compareText(keys[index - 1]!, key) <= 0),
    );
  const [entry] = entries;
  const multiline = source.slice(parent.getStart(), parent.end).includes("\n");
  if (entries.length === 1 && entry !== undefined && sorted && multiline) {
    const followingIndex = keys.findIndex(
      (key) => key !== undefined && compareText(key, entry[0]) > 0,
    );
    const following = parent.properties[followingIndex];
    const followingStart = following?.getStart() ?? 0;
    const startsLine =
      source.slice(source.lastIndexOf("\n", followingStart - 1) + 1, followingStart).trim() === "";
    if (following !== undefined && startsLine) {
      const indent = lineIndent(source, following.getStart());
      return insertAt(following.getStart() - indent.length, `${render(indent)},\n`);
    }
  }
  const last = parent.properties.at(-1);
  if (last !== undefined) {
    return insertAt(last.end, `,\n${render(lineIndent(source, last.getStart()))}`);
  }
  const outer = lineIndent(source, parent.getStart());
  return {
    start: parent.getStart() + 1,
    end: parent.end - 1,
    text: `\n${render(outer + INDENT_STEP)}\n${outer}`,
  };
}

function keyEdit(source: string, slot: KeySlot, value: unknown): Edit {
  if (slot.property !== undefined)
    return replaceValueEdit(source, slot.property.initializer, value);
  return addKeysEdit(source, slot.parent, [[slot.key, value]]);
}

function jsonValue(node: ts.Expression): unknown {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (ts.isPrefixUnaryExpression(node) && ts.isNumericLiteral(node.operand)) {
    return -Number(node.operand.text);
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isArrayLiteralExpression(node)) return node.elements.map(jsonValue);
  if (!ts.isObjectLiteralExpression(node)) return undefined;
  const entries = node.properties.filter(ts.isPropertyAssignment).flatMap((property) => {
    const key = propertyKey(property);
    return key === undefined ? [] : [[key, jsonValue(property.initializer)] as const];
  });
  return Object.fromEntries(entries);
}

// Splices only the leaves the merge changed into theirs' text.
function mergedEdits(source: string, node: ts.Expression, value: unknown): Array<Edit> {
  if (sameJson(value, jsonValue(node))) return [];
  if (!ts.isObjectLiteralExpression(node) || !isPlainObject(value)) {
    return [replaceValueEdit(source, node, value)];
  }
  const edits: Array<Edit> = [];
  const added: Array<KeyEntry> = [];
  for (const [key, entry] of Object.entries(value)) {
    const property = findProperty(node, key);
    if (property === undefined) added.push([key, entry]);
    else edits.push(...mergedEdits(source, property.initializer, entry));
  }
  return added.length === 0 ? edits : [...edits, addKeysEdit(source, node, added)];
}

function planKey(
  ctx: ReplayContext,
  input: { readonly seam: Seam; readonly op: OpOf<"setKey"> },
): Plan {
  const { seam, op } = input;
  if (locateRegion(ctx.path, ctx.base, seam.anchor)._tag !== "Found") return BASE_LOST;
  const theirsRegion = locateRegion(ctx.path, ctx.theirs, seam.anchor);
  if (theirsRegion._tag !== "Found") return halt(1, `anchor lost: ${describeLookup(theirsRegion)}`);
  const segments = keyPathSegments(op.path);
  const theirsSlot = keySlot(ctx.path, ctx.theirs, segments);
  if (theirsSlot === undefined) return halt(1, "setKey has no parent object to write into");
  const edit = keyEdit(ctx.theirs, theirsSlot, op.value);
  if (sameFingerprint(ctx, seam)) return splice([edit]);
  const baseProperty = keySlot(ctx.path, ctx.base, segments)?.property;
  const theirsProperty = theirsSlot.property;
  if (theirsProperty === undefined) {
    return baseProperty === undefined
      ? splice([edit], "key region changed upstream")
      : halt(2, "key removed upstream");
  }
  const result = mergeJson({
    base: baseProperty && jsonValue(baseProperty.initializer),
    ours: op.value,
    theirs: jsonValue(theirsProperty.initializer),
  });
  if (result._tag === "Halt") return result;
  return splice(mergedEdits(ctx.theirs, theirsProperty.initializer, result.value), MERGED_FLAG);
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

function windowOf(source: string, anchor: SeamAnchor): Lookup<Span> {
  if ("file" in anchor) return found({ start: 0, end: source.length });
  return "text" in anchor ? textWindow(source, anchor.text) : MISSING;
}

const linesIn = (source: string, span: Span): ReadonlyArray<string> =>
  source.slice(span.start, span.end).split(LINE_BREAK);

// Markdown re-pads tables, so spaces do not count as a change there.
function mergeLines(
  path: string,
  trio: Trio<ReadonlyArray<string>>,
): Merged<ReadonlyArray<string>> | Halt {
  const normalise = (line: string) =>
    MARKDOWN_EXTENSION.test(path) ? line.replace(SPACE_RUN, "$1 ") : line;
  const aligned = alignTokens(trio, (a, b) => normalise(a) === normalise(b));
  if (aligned._tag === "Halt") return aligned;
  if (aligned._tag === "Whole") return merged(trio[aligned.side]);
  return merged(aligned.sides.map((side, index) => trio[side][index]!));
}

function planReplaceText(
  ctx: ReplayContext,
  input: { readonly seam: Seam; readonly op: OpOf<"replaceText"> },
): Plan {
  const { seam, op } = input;
  const baseWindow = windowOf(ctx.base, seam.anchor);
  if (baseWindow._tag !== "Found") return BASE_LOST;
  const hit = climbLadder([() => windowOf(ctx.theirs, seam.anchor)]);
  if (hit._tag === "Lost") return halt(1, hit.reason);
  const edit = { ...hit.value, text: op.lines.join("\n") };
  if (sameFingerprint(ctx, seam)) return splice([edit]);
  const result = mergeLines(ctx.path, {
    base: linesIn(ctx.base, baseWindow.value),
    ours: op.lines,
    theirs: linesIn(ctx.theirs, hit.value),
  });
  if (result._tag === "Halt") return result;
  return splice([{ ...hit.value, text: result.value.join("\n") }], MERGED_FLAG);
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
  "insertProperty",
  "addJsxChild",
  "wrapCall",
  "replaceNode",
]);

const isNodeOp = (op: SeamOp): op is NodeOp => NODE_OP_KINDS.has(op.kind);

const isKeyPathAllowed = (
  anchorKey: Extract<SeamAnchor, { readonly key: unknown }>["key"],
  opPath: OpOf<"setKey">["path"],
): boolean => {
  const anchor = keyPathSegments(anchorKey);
  const path = keyPathSegments(opPath);
  return anchor.length <= path.length && anchor.every((segment, index) => path[index] === segment);
};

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

// Inserts sort before a replace starting at the same offset, or they would land after it.
// Array.prototype.sort is stable, so the rest keep registry order.
const byStartThenInsertFirst = (a: Edit, b: Edit): number =>
  a.start - b.start || Number(isInsert(b)) - Number(isInsert(a));

function applyEdits(source: string, edits: ReadonlyArray<Edit>): string {
  let cursor = 0;
  let output = "";
  for (const edit of [...edits].sort(byStartThenInsertFirst)) {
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
