// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- a CI script: hashes with node:crypto, walks report directories and reports through console and process.exitCode.
// ++ divergent-tests gate: upstream tests the fork expects to fail
// are listed in plusplus/seams.json `divergentTests`, each pinned to a fingerprint of its body.
// An upstream sync PR must fail exactly that list. A listed test that starts passing, vanishes,
// or changes body, and any unlisted failure, halts the sync.
// CLI: `node scripts/divergent-tests-gate.ts <command>`
//   fingerprint <file> <title>        print the fingerprint to put in the list
//   write-browser-list                rewrite the browser setup's generated list from seams.json
//   run-lane [--packages <names>] [--exclude <names>] [-- <vitest args>]
//                                     run each package of a CI lane in its own vitest process with the list
//                                     enabled, recording every exit code beside its report
//   collect-reports --out <dir>       gather the per-package reports and exit codes of a CI lane; fails when
//                                     there are none or a package that ran wrote no report
//   check --reports <dir>             apply the gate to vitest JSON reports (--root <dir> to relocate)
//   run-listed --reports <dir>        run only the listed test files with the list enabled, then check
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import ts from "typescript-legacy";

import * as Effect from "effect/Effect";

import { vitePlusCommand } from "./check-changed-command.ts";
import { SEAM_REGISTRY_PATH, parseSeamRegistry, type DivergentTest } from "./seamRegistry.ts";

const RUN_DIVERGENT_TESTS_ENV = "T3_RUN_DIVERGENT_TESTS";
const DIVERGENT_ERRORS_FILE_ENV = "T3_DIVERGENT_ERRORS_FILE";
export const BROWSER_LIST_PATH = "packages/plusplus/src/testing/divergentTests.generated.ts";

// Each package's vitest run writes here, relative to its own root (CI passes it as --outputFile.json).
const REPORT_RELATIVE_PATH = "divergent-tests-report/report.json";
const SKIPPED_DIRECTORIES = new Set(["node_modules", ".git"]);
const TITLE_SEPARATOR = " > ";
const FINGERPRINT_HEX_LENGTH = 16;
const FORMATTER_PRINT_WIDTH = 100;
const SUITE_NAMES = new Set(["describe", "suite"]);
const TEST_NAMES = new Set(["it", "test"]);
const CONDITIONAL_MODIFIERS = new Set(["skipIf", "runIf"]);
const TABLE_MODIFIERS = new Set(["each", "for"]);
const PASSED_STATUS = "passed";
const FAILED_STATUS = "failed";
const SKIPPED_STATUS = "skipped";
const PENDING_STATUS = "pending";

type CallableKind = "suite" | "test";

interface Callee {
  readonly kind: CallableKind;
  readonly parametrized: boolean;
}

const asParametrized = (callee: Callee | undefined): Callee | undefined =>
  callee === undefined ? undefined : { ...callee, parametrized: true };

function classifyCallee(callee: ts.Expression): Callee | undefined {
  if (ts.isIdentifier(callee)) {
    if (SUITE_NAMES.has(callee.text)) return { kind: "suite", parametrized: false };
    return TEST_NAMES.has(callee.text) ? { kind: "test", parametrized: false } : undefined;
  }
  if (ts.isPropertyAccessExpression(callee)) return classifyCallee(callee.expression);
  // it.each`table`("name", callback)
  if (ts.isTaggedTemplateExpression(callee)) {
    const { tag } = callee;
    return ts.isPropertyAccessExpression(tag) && TABLE_MODIFIERS.has(tag.name.text)
      ? asParametrized(classifyCallee(tag.expression))
      : undefined;
  }
  if (!ts.isCallExpression(callee) || !ts.isPropertyAccessExpression(callee.expression)) {
    return undefined;
  }
  const modifier = callee.expression.name.text;
  // @effect/vitest: it.layer(layer)("name", (it) => { it.effect("case", ...) }).
  if (modifier === "layer") return { kind: "suite", parametrized: false };
  if (TABLE_MODIFIERS.has(modifier)) {
    return asParametrized(classifyCallee(callee.expression.expression));
  }
  return CONDITIONAL_MODIFIERS.has(modifier)
    ? classifyCallee(callee.expression.expression)
    : undefined;
}

function literalTitle(node: ts.Expression | undefined): string | undefined {
  if (node === undefined) return undefined;
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)
    ? node.text
    : undefined;
}

function lastCallback(args: ts.NodeArray<ts.Expression>): ts.FunctionLikeDeclaration | undefined {
  const callbacks = args.filter(
    (arg): arg is ts.ArrowFunction | ts.FunctionExpression =>
      ts.isArrowFunction(arg) || ts.isFunctionExpression(arg),
  );
  return callbacks.at(-1);
}

// One describe or test title in source. A parametrized one is a vitest template (%s, $name)
// that expands to one runtime title per table row.
interface TitleSegment {
  readonly text: string;
  readonly parametrized: boolean;
}

interface LocatedTest {
  readonly segments: ReadonlyArray<TitleSegment>;
  readonly callback: ts.FunctionLikeDeclaration;
}

function collectTests(sourceFile: ts.SourceFile): Array<LocatedTest> {
  const tests: Array<LocatedTest> = [];
  const visit = (node: ts.Node, ancestors: ReadonlyArray<TitleSegment | undefined>): void => {
    if (ts.isCallExpression(node)) {
      const callee = classifyCallee(node.expression);
      const callback = lastCallback(node.arguments);
      const text = literalTitle(node.arguments[0]);
      const segment =
        text === undefined ? undefined : { text, parametrized: callee?.parametrized ?? false };
      if (callee?.kind === "test" && callback !== undefined) {
        const segments = [...ancestors, segment].filter((entry) => entry !== undefined);
        if (segments.length === ancestors.length + 1) tests.push({ segments, callback });
        return;
      }
      if (callee?.kind === "suite" && callback !== undefined) {
        ts.forEachChild(callback, (child) => visit(child, [...ancestors, segment]));
        return;
      }
    }
    ts.forEachChild(node, (child) => visit(child, ancestors));
  };
  visit(sourceFile, []);
  return tests;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Vitest's runtime name substitutions: printf-style %s %d %i %f %j %o %O %p %# and $name.path.
const TEMPLATE_PLACEHOLDER = /%[sdifjoOp#$%]|\$[A-Za-z_]\w*(?:\.\w+|\[\d+\])*|\$#/g;

function templatePattern(template: string): string {
  let pattern = "";
  let consumed = 0;
  for (const match of template.matchAll(TEMPLATE_PLACEHOLDER)) {
    pattern += escapeRegExp(template.slice(consumed, match.index));
    pattern += match[0] === "%%" ? "%" : ".*?";
    consumed = match.index + match[0].length;
  }
  return pattern + escapeRegExp(template.slice(consumed));
}

const isParametrizedTest = (test: LocatedTest): boolean =>
  test.segments.some((segment) => segment.parametrized);

const literalTitleOf = (test: LocatedTest): string =>
  test.segments.map((segment) => segment.text).join(TITLE_SEPARATOR);

// A template made only of placeholders ("$name") matches every title, so the template with the
// most fixed text is the one a runtime title belongs to.
const fixedTextLength = (test: LocatedTest): number =>
  test.segments.reduce(
    (total, segment) =>
      total +
      (segment.parametrized ? segment.text.replace(TEMPLATE_PLACEHOLDER, "") : segment.text).length,
    0,
  );

function mostSpecificExpansions(tests: ReadonlyArray<LocatedTest>, runtimeTitle: string) {
  const expanding = tests.filter((test) => expandsTo(test, runtimeTitle));
  const longest = Math.max(0, ...expanding.map(fixedTextLength));
  return expanding.filter((test) => fixedTextLength(test) === longest);
}

function expandsTo(test: LocatedTest, runtimeTitle: string): boolean {
  if (!isParametrizedTest(test)) return false;
  const pattern = test.segments
    .map((segment) =>
      segment.parametrized ? templatePattern(segment.text) : escapeRegExp(segment.text),
    )
    .join(escapeRegExp(TITLE_SEPARATOR));
  return new RegExp(`^${pattern}$`, "s").test(runtimeTitle);
}

function scriptKindOf(fileName: string): ts.ScriptKind {
  return fileName.endsWith(".tsx") || fileName.endsWith(".jsx")
    ? ts.ScriptKind.TSX
    : ts.ScriptKind.TS;
}

type BodyLookup =
  | { readonly _tag: "Found"; readonly body: string }
  | { readonly _tag: "Missing" }
  | { readonly _tag: "Ambiguous"; readonly matches: number };

function locateTestBody(source: string, title: string, fileName = "test.ts"): BodyLookup {
  const sourceFile = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    scriptKindOf(fileName),
  );
  const tests = collectTests(sourceFile);
  const literal = tests.filter(
    (test) => !isParametrizedTest(test) && literalTitleOf(test) === title,
  );
  const matches = literal.length > 0 ? literal : mostSpecificExpansions(tests, title);
  const [only] = matches;
  if (only === undefined) return { _tag: "Missing" };
  if (matches.length > 1) return { _tag: "Ambiguous", matches: matches.length };
  return { _tag: "Found", body: only.callback.getText(sourceFile).replace(/\s+/g, " ").trim() };
}

export function fingerprintBody(body: string): string {
  const digest = NodeCrypto.createHash("sha256").update(body).digest("hex");
  return `sha256:${digest.slice(0, FINGERPRINT_HEX_LENGTH)}`;
}

export function fingerprintTestBody(source: string, title: string, fileName?: string): string {
  const lookup = locateTestBody(source, title, fileName);
  if (lookup._tag === "Missing") throw new Error(`no test titled "${title}"`);
  if (lookup._tag === "Ambiguous") {
    throw new Error(`${lookup.matches} tests are titled "${title}"`);
  }
  return fingerprintBody(lookup.body);
}

// Prettier-style quoting so the formatter leaves the rendered file alone: double quotes
// unless the text holds more double than single quotes.
function quote(text: string): string {
  const double = JSON.stringify(text);
  const doubleCount = text.split('"').length - 1;
  const singleCount = text.split("'").length - 1;
  if (doubleCount <= singleCount) return double;
  return `'${double.slice(1, -1).replaceAll('\\"', '"').replaceAll("'", "\\'")}'`;
}

const BROWSER_LIST_HEADER =
  "// Generated by `node scripts/divergent-tests-gate.ts write-browser-list` from plusplus/seams.json. Do not edit.";
const BROWSER_LIST_DECLARATION =
  "export const divergentTests: ReadonlyArray<{ readonly file: string; readonly title: string }> =";

// The formatter moves a value that overflows the print width onto its own indented line.
function renderBrokenProperty(key: string, value: string): string {
  const line = `    ${key}: ${value},`;
  if (line.length <= FORMATTER_PRINT_WIDTH) return line;
  return `    ${key}:\n      ${value},`;
}

function renderBrowserEntry(test: Pick<DivergentTest, "file" | "title">): string {
  const file = quote(test.file);
  const title = quote(test.title);
  const line = `  { file: ${file}, title: ${title} },`;
  // The formatter breaks an object that does not fit the print width.
  if (line.length <= FORMATTER_PRINT_WIDTH) return line;
  return `  {\n${renderBrokenProperty("file", file)}\n${renderBrokenProperty("title", title)}\n  },`;
}

export function renderBrowserList(tests: ReadonlyArray<Pick<DivergentTest, "file" | "title">>) {
  if (tests.length === 0) return `${BROWSER_LIST_HEADER}\n${BROWSER_LIST_DECLARATION} [];\n`;
  const entries = tests.map(renderBrowserEntry).join("\n");
  return `${BROWSER_LIST_HEADER}\n${BROWSER_LIST_DECLARATION} [\n${entries}\n];\n`;
}

interface ReportAssertion {
  readonly ancestorTitles?: ReadonlyArray<string>;
  readonly title?: string;
  readonly status?: string;
}

interface ReportFile {
  readonly name?: string;
  readonly status?: string;
  readonly message?: string;
  readonly assertionResults?: ReadonlyArray<ReportAssertion>;
}

interface VitestReport {
  readonly testResults?: ReadonlyArray<ReportFile>;
}

// `exitCode` is the exit status of the vitest process that wrote the report, when the lane recorded it.
// `sidecar` is what the divergent-tests reporter wrote beside it: the suite-hook and unhandled
// errors the JSON report omits, or "missing" when the run never wrote one.
export interface GateReport {
  readonly path: string;
  readonly report: unknown;
  readonly exitCode?: number | undefined;
  readonly sidecar?: RunErrorsSidecar | "missing" | undefined;
}

export interface RunErrorsSidecar {
  readonly errors: ReadonlyArray<{
    readonly file?: string | undefined;
    readonly suite?: string | undefined;
    readonly message: string;
  }>;
}

export interface GateInput {
  readonly root: string;
  readonly listed: ReadonlyArray<DivergentTest>;
  readonly reports: ReadonlyArray<GateReport>;
  readonly readSource: (file: string) => string | undefined;
}

const testKey = (file: string, title: string): string => `${file}\u0000${title}`;
const describeTest = (file: string, title: string): string => `${file} > ${title}`;

function toPosix(path: string): string {
  return path.replaceAll("\\", "/");
}

// Reports come from other machines: inside this checkout the path is made relative; elsewhere
// the longest tail that exists in the checkout is the repo-relative path.
function repoRelativePath(name: string, root: string, exists: (path: string) => boolean): string {
  const relative = toPosix(NodePath.relative(root, name));
  if (!relative.startsWith("..") && !NodePath.isAbsolute(relative)) return relative;
  const segments = toPosix(name).split("/").filter(Boolean);
  for (let start = 0; start < segments.length; start++) {
    const candidate = segments.slice(start).join("/");
    if (exists(NodePath.join(root, candidate))) return candidate;
  }
  return toPosix(name);
}

interface Outcomes {
  readonly passed: Set<string>;
  readonly failed: Map<string, string>;
  readonly problems: Array<string>;
}

function isReportFile(value: unknown): value is ReportFile {
  return typeof value === "object" && value !== null;
}

function collectOutcomes(input: GateInput): Outcomes {
  const outcomes: Outcomes = { passed: new Set(), failed: new Map(), problems: [] };
  const exists = (path: string) => NodeFS.existsSync(path);
  for (const { path, report } of input.reports) {
    const files = (report as VitestReport | null)?.testResults;
    if (!Array.isArray(files)) {
      outcomes.problems.push(`${path}: not a vitest JSON report (no testResults array)`);
      continue;
    }
    for (const file of files.filter(isReportFile)) {
      const name = repoRelativePath(file.name ?? "", input.root, exists);
      recordFile(name, file, outcomes);
    }
  }
  return outcomes;
}

// Failures outside the tests themselves (a load error, a top-level beforeAll) halt on their own
// even when other tests in the file also failed. Nested describe hooks and unhandled errors are
// absent from the JSON report altogether; the reporter sidecar carries them.
function recordFileFailure(name: string, file: ReportFile, outcomes: Outcomes): void {
  const assertions = file.assertionResults ?? [];
  const hasFailedAssertion = assertions.some((entry) => entry.status === FAILED_STATUS);
  const reason = (file.message ?? "")
    .split("\n")
    .find((line) => line.trim() !== "")
    ?.trim();
  if (file.status === FAILED_STATUS && !hasFailedAssertion) {
    outcomes.problems.push(`${name}: test file failed to load${reason ? `: ${reason}` : ""}`);
  } else if (reason !== undefined) {
    outcomes.problems.push(`${name}: suite-level failure outside the tests: ${reason}`);
  }
}

// A skip or unfinished test next to a suite failure may be the casualty of it; a plain skip
// (platform skipIf, it.skip) in an otherwise healthy file is fine.
const isUnexecuted = (status: string | undefined): boolean =>
  status === SKIPPED_STATUS || status === PENDING_STATUS;

function recordFile(name: string, file: ReportFile, outcomes: Outcomes): void {
  recordFileFailure(name, file, outcomes);
  const hasSuiteFailure = (file.message ?? "").trim() !== "";
  for (const entry of file.assertionResults ?? []) {
    const title = [...(entry.ancestorTitles ?? []), entry.title ?? ""].join(TITLE_SEPARATOR);
    const key = testKey(name, title);
    if (entry.status === FAILED_STATUS) outcomes.failed.set(key, describeTest(name, title));
    else if (entry.status === PASSED_STATUS) outcomes.passed.add(key);
    else if (hasSuiteFailure && isUnexecuted(entry.status)) {
      outcomes.problems.push(
        `${describeTest(name, title)}: ${entry.status} after a suite-level failure in its file`,
      );
    }
  }
}

function sourceProblem(test: DivergentTest, source: string | undefined): string | undefined {
  const label = describeTest(test.file, test.title);
  if (source === undefined) return `${label}: file not found in the checkout`;
  const lookup = locateTestBody(source, test.title, test.file);
  if (lookup._tag === "Missing") return `${label}: test not found in its file`;
  if (lookup._tag === "Ambiguous") {
    return `${label}: ${lookup.matches} tests share this title, so the body is ambiguous`;
  }
  const current = fingerprintBody(lookup.body);
  if (current === test.fingerprint) return undefined;
  return `${label}: upstream changed this test (listed ${test.fingerprint}, now ${current}); re-judge the divergence`;
}

function outcomeProblem(test: DivergentTest, outcomes: Outcomes): string | undefined {
  const label = describeTest(test.file, test.title);
  const key = testKey(test.file, test.title);
  if (outcomes.failed.has(key) && outcomes.passed.has(key)) {
    return `${label}: failed in one project and passed in another, so it is not a stable divergence`;
  }
  if (outcomes.failed.has(key)) return undefined;
  if (outcomes.passed.has(key)) {
    return `${label}: listed as divergent but passed; remove it from divergentTests`;
  }
  return `${label}: listed as divergent but absent or skipped in every report`;
}

function listedProblems(input: GateInput, outcomes: Outcomes): Array<string> {
  return input.listed
    .flatMap((test) => [
      sourceProblem(test, input.readSource(test.file)),
      outcomeProblem(test, outcomes),
    ])
    .filter((problem) => problem !== undefined);
}

// Backstop for a crash the reporter never saw: a non-zero exit that no failed test or suite
// explains halts. A failed test does not explain hook or unhandled errors; sidecarProblems
// reports those itself.
function exitCodeProblem({ path, report, exitCode }: GateReport): string | undefined {
  if (exitCode === undefined || exitCode === 0) return undefined;
  const files = (report as VitestReport | null)?.testResults;
  if (!Array.isArray(files)) return undefined;
  const hasFailure = files
    .filter(isReportFile)
    .some(
      (file) =>
        file.status === FAILED_STATUS ||
        (file.assertionResults ?? []).some((entry) => entry.status === FAILED_STATUS),
    );
  if (hasFailure) return undefined;
  return `${path}: vitest exited ${exitCode} but the report records no failed test or suite (unhandled error or crash)`;
}

function sidecarProblems({ path, sidecar }: GateReport, root: string): Array<string> {
  if (sidecar === undefined) return [];
  if (sidecar === "missing") {
    return [
      `${path}: no run-error sidecar was written (the run died or the reporter did not load)`,
    ];
  }
  const exists = (candidate: string) => NodeFS.existsSync(candidate);
  return sidecar.errors.map((error) => {
    const file = error.file === undefined ? undefined : repoRelativePath(error.file, root, exists);
    const location = [file, error.suite].filter((part) => part !== undefined).join(TITLE_SEPARATOR);
    return `${path}: ${location === "" ? "unhandled error" : `error in ${location}`}: ${error.message}`;
  });
}

export function gateProblems(input: GateInput): Array<string> {
  if (input.reports.length === 0) return ["no vitest reports found: the test run did not report"];
  const outcomes = collectOutcomes(input);
  outcomes.problems.push(...input.reports.flatMap((report) => sidecarProblems(report, input.root)));
  outcomes.problems.push(...input.reports.map(exitCodeProblem).filter((p) => p !== undefined));
  const listedKeys = new Set(input.listed.map((test) => testKey(test.file, test.title)));
  const unlisted = [...outcomes.failed]
    .filter(([key]) => !listedKeys.has(key))
    .map(([, label]) => `${label}: unlisted test failed`);
  return [...outcomes.problems, ...unlisted, ...listedProblems(input, outcomes)];
}

const EXIT_CODE_SUFFIX = ".exit-code";
const UNREADABLE_EXIT_CODE = -1;

// A lane records each vitest process's exit status beside its report, so a run that crashed
// or hit an unhandled error cannot hide behind a report that shows no failure.
const exitCodePathFor = (reportPath: string): string =>
  reportPath.replace(/\.json$/, EXIT_CODE_SUFFIX);

const RUN_ERRORS_SUFFIX = ".run-errors";
const REPORTER_PATH = NodePath.resolve(
  import.meta.dirname,
  "../packages/plusplus/src/testing/divergentTestsReporter.ts",
);

// The reporter writes the errors the JSON report omits here; see divergentTestsReporter.ts.
const runErrorsPathFor = (reportPath: string): string =>
  reportPath.replace(/.json$/, RUN_ERRORS_SUFFIX);

function readSidecar(reportPath: string): RunErrorsSidecar | "missing" {
  const path = runErrorsPathFor(reportPath);
  if (!NodeFS.existsSync(path)) return "missing";
  try {
    return JSON.parse(NodeFS.readFileSync(path, "utf8")) as RunErrorsSidecar;
  } catch (cause) {
    return { errors: [{ message: `unreadable run-error sidecar: ${String(cause)}` }] };
  }
}

function readExitCode(reportPath: string): number | undefined {
  const path = exitCodePathFor(reportPath);
  if (!NodeFS.existsSync(path)) return undefined;
  const code = Number(NodeFS.readFileSync(path, "utf8").trim());
  return Number.isInteger(code) ? code : UNREADABLE_EXIT_CODE;
}

function readReportFiles(directory: string): Array<GateReport> {
  const reports: Array<GateReport> = [];
  const entries = NodeFS.readdirSync(directory, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const path = NodePath.join(entry.parentPath, entry.name);
    const exitCode = readExitCode(path);
    const sidecar = readSidecar(path);
    try {
      reports.push({
        path,
        report: JSON.parse(NodeFS.readFileSync(path, "utf8")),
        exitCode,
        sidecar,
      });
    } catch (cause) {
      reports.push({ path, report: { error: String(cause) }, exitCode, sidecar });
    }
  }
  return reports.toSorted((a, b) => (a.path < b.path ? -1 : 1));
}

// Package directories a lane touched: each holds a report, an exit code, or both.
function findLaneDirectories(directory: string): Array<string> {
  const found = new Set<string>();
  for (const entry of NodeFS.readdirSync(directory, { withFileTypes: true })) {
    const path = NodePath.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name)) {
        for (const nested of findLaneDirectories(path)) found.add(nested);
      }
      continue;
    }
    const reportPath = toPosix(path);
    const isLaneFile =
      reportPath.endsWith(`/${REPORT_RELATIVE_PATH}`) ||
      reportPath.endsWith(`/${exitCodePathFor(REPORT_RELATIVE_PATH)}`);
    if (isLaneFile) found.add(directory);
  }
  return [...found].toSorted();
}

// A lane that was meant to report and wrote nothing must fail, and so must a package whose
// vitest ran (it left an exit code) but wrote no report.
function collectReports(root: string, outputDirectory: string): boolean {
  const directories = findLaneDirectories(root);
  if (directories.length === 0) {
    console.error(
      `no ${REPORT_RELATIVE_PATH} was written under ${root}: the test run did not report`,
    );
    return false;
  }
  const lanes = directories.map((directory) => {
    const reportPath = NodePath.join(directory, "report.json");
    const exitCodePath = exitCodePathFor(reportPath);
    const runErrorsPath = runErrorsPathFor(reportPath);
    return { directory, reportPath, exitCodePath, runErrorsPath };
  });
  const problems = lanes.flatMap(({ directory, reportPath, exitCodePath, runErrorsPath }) => {
    const label = toPosix(NodePath.relative(root, directory));
    return [
      NodeFS.existsSync(reportPath) ? undefined : `${label}: vitest wrote no report`,
      NodeFS.existsSync(exitCodePath) ? undefined : `${label}: no vitest exit code was recorded`,
      NodeFS.existsSync(runErrorsPath) ? undefined : `${label}: no run-error sidecar was written`,
    ].filter((problem) => problem !== undefined);
  });
  if (problems.length > 0) {
    console.error(`divergent-tests lane incomplete:\n${problems.map((p) => `  ${p}`).join("\n")}`);
    return false;
  }
  NodeFS.mkdirSync(outputDirectory, { recursive: true });
  lanes.forEach(({ reportPath, exitCodePath, runErrorsPath }, index) => {
    const target = NodePath.join(outputDirectory, `report-${index + 1}.json`);
    NodeFS.copyFileSync(reportPath, target);
    NodeFS.copyFileSync(exitCodePath, exitCodePathFor(target));
    NodeFS.copyFileSync(runErrorsPath, runErrorsPathFor(target));
  });
  console.log(`collected ${lanes.length} vitest reports into ${outputDirectory}`);
  return true;
}

async function readListedTests(root: string): Promise<ReadonlyArray<DivergentTest>> {
  const text = NodeFS.readFileSync(NodePath.join(root, SEAM_REGISTRY_PATH), "utf8");
  const registry = await Effect.runPromise(parseSeamRegistry(text));
  return registry.divergentTests ?? [];
}

function readSourceUnder(root: string): (file: string) => string | undefined {
  return (file) => {
    try {
      return NodeFS.readFileSync(NodePath.join(root, file), "utf8");
    } catch {
      return undefined;
    }
  };
}

async function checkReports(root: string, reportsDirectory: string): Promise<boolean> {
  const listed = await readListedTests(root);
  const reports = NodeFS.existsSync(reportsDirectory) ? readReportFiles(reportsDirectory) : [];
  const problems = gateProblems({ root, listed, reports, readSource: readSourceUnder(root) });
  if (problems.length > 0) {
    console.error(
      `divergent-tests gate failed:\n${problems.map((line) => `  ${line}`).join("\n")}`,
    );
    return false;
  }
  console.log(
    `divergent-tests gate ok: ${listed.length} listed tests fail and nothing else does (${reports.length} reports)`,
  );
  return true;
}

const LANE_CONCURRENCY = 4;

// Runs one package's test script with the list enabled and records the process's exit status
// beside the JSON report. Test failures are the expected outcome, so only a failed spawn throws.
interface PackageRun {
  readonly label: string;
  readonly directory: string;
  readonly testArguments: ReadonlyArray<string>;
  readonly reportPath: string;
}

function runPackageTests({
  label,
  directory,
  testArguments,
  reportPath,
}: PackageRun): Promise<void> {
  NodeFS.mkdirSync(NodePath.dirname(reportPath), { recursive: true });
  NodeFS.rmSync(reportPath, { force: true });
  NodeFS.rmSync(exitCodePathFor(reportPath), { force: true });
  NodeFS.rmSync(runErrorsPathFor(reportPath), { force: true });
  return new Promise((resolve, reject) => {
    const [command, commandArguments] = vitePlusCommand([
      "run",
      "test",
      ...testArguments,
      "--reporter=default",
      // Naming reporters explicitly drops the github-actions one vitest adds on CI by itself.
      ...(process.env.GITHUB_ACTIONS === undefined ? [] : ["--reporter=github-actions"]),
      "--reporter=json",
      `--reporter=${REPORTER_PATH}`,
      `--outputFile.json=${reportPath}`,
    ]);
    const child = NodeChildProcess.spawn(command, commandArguments, {
      cwd: directory,
      env: {
        ...process.env,
        [RUN_DIVERGENT_TESTS_ENV]: "1",
        [DIVERGENT_ERRORS_FILE_ENV]: runErrorsPathFor(reportPath),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const output: Array<Buffer> = [];
    child.stdout.on("data", (chunk: Buffer) => output.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => output.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      process.stdout.write(`\n=== ${label} (exit ${code ?? "signal"}) ===\n`);
      process.stdout.write(Buffer.concat(output));
      NodeFS.writeFileSync(exitCodePathFor(reportPath), `${code ?? UNREADABLE_EXIT_CODE}\n`);
      resolve();
    });
  });
}

interface WorkspacePackage {
  readonly name: string;
  readonly directory: string;
  readonly hasTests: boolean;
}

function hasViteTestTask(directory: string): boolean {
  const configPath = NodePath.join(directory, "vite.config.ts");
  if (!NodeFS.existsSync(configPath)) return false;
  const sourceFile = ts.createSourceFile(
    configPath,
    NodeFS.readFileSync(configPath, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    scriptKindOf(configPath),
  );
  const isNamed = (name: ts.PropertyName, expected: string): boolean =>
    (ts.isIdentifier(name) || ts.isStringLiteral(name)) && name.text === expected;
  let found = false;
  const visit = (node: ts.Node): void => {
    if (
      ts.isPropertyAssignment(node) &&
      isNamed(node.name, "tasks") &&
      ts.isObjectLiteralExpression(node.initializer)
    ) {
      found = node.initializer.properties.some(
        (property) => ts.isPropertyAssignment(property) && isNamed(property.name, "test"),
      );
    }
    if (!found) ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

function workspaceGlobs(root: string): Array<string> {
  const lines = NodeFS.readFileSync(NodePath.join(root, "pnpm-workspace.yaml"), "utf8").split("\n");
  const globs: Array<string> = [];
  for (const line of lines.slice(lines.findIndex((entry) => entry.trim() === "packages:") + 1)) {
    const glob = /^\s+-\s+["']?([^"'#\s]+)/.exec(line)?.[1];
    if (glob === undefined) break;
    globs.push(glob);
  }
  return globs;
}

function expandWorkspaceGlob(root: string, glob: string): Array<string> {
  if (!glob.endsWith("/*")) return [NodePath.join(root, glob)];
  const parent = NodePath.join(root, glob.slice(0, -2));
  return NodeFS.readdirSync(parent, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !SKIPPED_DIRECTORIES.has(entry.name))
    .map((entry) => NodePath.join(parent, entry.name));
}

function readWorkspacePackages(root: string): Array<WorkspacePackage> {
  return workspaceGlobs(root)
    .flatMap((glob) => expandWorkspaceGlob(root, glob))
    .flatMap((directory) => {
      const manifestPath = NodePath.join(directory, "package.json");
      if (!NodeFS.existsSync(manifestPath)) return [];
      const manifest = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8")) as {
        name?: string;
        scripts?: Record<string, string>;
      };
      if (manifest.name === undefined) return [];
      return [
        {
          name: manifest.name,
          directory,
          hasTests: manifest.scripts?.test !== undefined || hasViteTestTask(directory),
        },
      ];
    });
}

const splitNames = (value: string | undefined): Array<string> =>
  (value ?? "").split(/[\s,]+/).filter(Boolean);

// `--packages` names the packages to run; without it every workspace package runs except `--exclude`.
function selectLanePackages(
  workspace: ReadonlyArray<WorkspacePackage>,
  flags: ReadonlyArray<string>,
): Array<WorkspacePackage> {
  const named = splitNames(flagValue(flags, "--packages"));
  const unknown = named.filter((name) => !workspace.some((entry) => entry.name === name));
  if (unknown.length > 0) throw new Error(`run-lane: unknown packages: ${unknown.join(", ")}`);
  const excluded = splitNames(flagValue(flags, "--exclude"));
  return workspace.filter(
    (entry) =>
      entry.hasTests &&
      (named.length > 0 ? named.includes(entry.name) : !excluded.includes(entry.name)),
  );
}

// Runs a CI lane's packages one vitest process each, so every package's exit status is known
// and a package that crashed before writing its report is seen by `collect-reports`.
async function runLane(
  root: string,
  flags: ReadonlyArray<string>,
  testArguments: ReadonlyArray<string>,
): Promise<void> {
  const queue = selectLanePackages(readWorkspacePackages(root), flags);
  if (queue.length === 0) throw new Error("run-lane: no package with a test script was selected");
  const worker = async (): Promise<void> => {
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      const reportPath = NodePath.join(next.directory, REPORT_RELATIVE_PATH);
      await runPackageTests({
        label: next.name,
        directory: next.directory,
        testArguments,
        reportPath,
      });
    }
  };
  await Promise.all(Array.from({ length: Math.min(LANE_CONCURRENCY, queue.length) }, worker));
}

function owningPackageDirectory(root: string, file: string): string {
  let directory = NodePath.dirname(NodePath.join(root, file));
  while (directory !== root && !NodeFS.existsSync(NodePath.join(directory, "package.json"))) {
    directory = NodePath.dirname(directory);
  }
  // `vp run test` at the root would run every package's tests.
  if (directory === root) throw new Error(`${file} is not inside a workspace package`);
  return directory;
}

// The dry run's check:changed step runs only changed test files, so the gate runs the listed
// files itself.
async function runListedFiles(
  root: string,
  listed: ReadonlyArray<DivergentTest>,
  reportsDirectory: string,
): Promise<void> {
  const filesByPackage = new Map<string, Set<string>>();
  for (const { file } of listed) {
    const directory = owningPackageDirectory(root, file);
    const files = filesByPackage.get(directory) ?? new Set<string>();
    files.add(toPosix(NodePath.relative(directory, NodePath.join(root, file))));
    filesByPackage.set(directory, files);
  }
  let index = 0;
  for (const [directory, files] of filesByPackage) {
    index += 1;
    const reportPath = NodePath.join(reportsDirectory, `listed-${index}.json`);
    await runPackageTests({
      label: NodePath.basename(directory),
      directory,
      testArguments: [...files],
      reportPath,
    });
  }
}

function flagValue(flags: ReadonlyArray<string>, name: string): string | undefined {
  const index = flags.indexOf(name);
  return index === -1 ? undefined : flags[index + 1];
}

const USAGE =
  "usage: node scripts/divergent-tests-gate.ts <fingerprint <file> <title> | write-browser-list | collect-reports --out <dir> | run-lane [--packages <names>] [--exclude <names>] [-- <vitest args>] | check --reports <dir> | run-listed --reports <dir>> [--root <dir>]";

async function main(args: ReadonlyArray<string>): Promise<boolean> {
  const [command, ...rest] = args;
  const root = flagValue(rest, "--root") ?? NodePath.resolve(import.meta.dirname, "..");
  const reportsDirectory = flagValue(rest, "--reports");
  if (command === "fingerprint") {
    const [file, title] = rest;
    if (file === undefined || title === undefined) throw new Error(USAGE);
    const source = NodeFS.readFileSync(NodePath.resolve(file), "utf8");
    console.log(fingerprintTestBody(source, title, file));
    return true;
  }
  if (command === "write-browser-list") {
    const target = NodePath.join(root, BROWSER_LIST_PATH);
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.writeFileSync(target, renderBrowserList(await readListedTests(root)));
    return true;
  }
  const outputDirectory = flagValue(rest, "--out");
  if (command === "collect-reports" && outputDirectory !== undefined) {
    return collectReports(root, NodePath.resolve(outputDirectory));
  }
  if (command === "run-lane") {
    const separator = rest.indexOf("--");
    const flags = separator === -1 ? rest : rest.slice(0, separator);
    await runLane(root, flags, separator === -1 ? [] : rest.slice(separator + 1));
    return true;
  }
  if (command === "check" && reportsDirectory !== undefined) {
    return checkReports(root, NodePath.resolve(reportsDirectory));
  }
  if (command === "run-listed" && reportsDirectory !== undefined) {
    const listed = await readListedTests(root);
    if (listed.length === 0) {
      console.log("divergent-tests gate ok: no divergent tests are listed");
      return true;
    }
    await runListedFiles(root, listed, NodePath.resolve(reportsDirectory));
    return checkReports(root, NodePath.resolve(reportsDirectory));
  }
  throw new Error(USAGE);
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (ok) => {
      if (!ok) process.exitCode = 1;
    },
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    },
  );
}
