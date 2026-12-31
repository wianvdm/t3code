import {
  type Check,
  type Finding,
  MergeFailure,
  type Pins,
  type Run,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { UPSTREAM_URL } from "../../../../../scripts/upstreamSync/core.ts";
import { GitVcsDriver } from "../facade.server.ts";
import { keepUnlistedEdits, recordUnlisted } from "./applyDecisions.ts";
import { RunStore } from "./modules.ts";
import { failureLines, ProcessRunner, spawnCause } from "./process.ts";

export const MAX_FINDINGS = 50;
export const MAX_PARALLEL_CHECKS = 3;

const GROUPS = {
  "Types and lint": [
    "check",
    "typecheck",
    "boundaries",
    "identity-scan",
    "workflow",
    "workflow-forge",
    "context-budget",
  ],
  Tests: [
    "tests",
    "release-smoke",
    "persistence-compat",
    "projection-table-set",
    "replay-identity",
  ],
  "Lockfile and generated files": [
    "install",
    "merge-state",
    "seam-refresh",
    "i18n-regenerate",
    "i18n-overlay",
    "lockfile-scope",
  ],
} as const;

export type CheckId = (typeof GROUPS)[keyof typeof GROUPS][number];

const LABELS: Readonly<Record<CheckId, string>> = {
  check: "Format, lint and types",
  typecheck: "Workspace typechecks",
  boundaries: "Fork boundaries",
  "identity-scan": "Links to upstream",
  workflow: "Upstream workflows",
  "workflow-forge": "Workflows disabled on GitHub",
  "context-budget": "Agent context budget",
  tests: "Targeted tests",
  "release-smoke": "Release smoke",
  "persistence-compat": "Persistence compatibility",
  "projection-table-set": "Projection tables",
  "replay-identity": "Fork edits replay",
  install: "Install dependencies",
  "merge-state": "Merge state",
  "seam-refresh": "Seam registry",
  "i18n-regenerate": "Regenerate translations",
  "i18n-overlay": "Translations",
  "lockfile-scope": "Lockfile scope",
};

export interface CheckEnd {
  readonly state: "passed" | "failed" | "skipped";
  readonly findings: ReadonlyArray<Finding>;
}

export type Subject = "pending" | "committed";

export type CheckServices =
  | RunStore
  | ProcessRunner
  | GitVcsDriver.GitVcsDriver
  | FileSystem.FileSystem
  | Path.Path;

export interface CommandCheck {
  readonly id: CheckId;
  readonly run: Effect.Effect<CheckEnd, MergeFailure, CheckServices>;
}

export const queuedChecks = (): ReadonlyArray<Check> =>
  Object.values(GROUPS)
    .flat()
    .map((id) => ({ id, label: LABELS[id], state: "queued", findings: [] }));

export const capFindings = (findings: ReadonlyArray<Finding>): ReadonlyArray<Finding> => {
  if (findings.length <= MAX_FINDINGS) return findings;
  const kept = findings.slice(0, MAX_FINDINGS);
  const last = kept[MAX_FINDINGS - 1]!;
  const more = findings.length - MAX_FINDINGS;
  const message = `${last.message}\n${more} more findings are in the full output.`;
  return [...kept.slice(0, -1), { ...last, message }];
};

const passed: CheckEnd = { state: "passed", findings: [] };
const skipped: CheckEnd = { state: "skipped", findings: [] };
const failed = (findings: ReadonlyArray<Finding>): CheckEnd => ({
  state: "failed",
  findings: capFindings(findings),
});

interface Limits {
  readonly idleLimit: Duration.Duration;
  readonly totalLimit: Duration.Duration;
}

const limitsOf = (idleMinutes: number, totalMinutes: number): Limits => ({
  idleLimit: Duration.minutes(idleMinutes),
  totalLimit: Duration.minutes(totalMinutes),
});

// Measured: `vp run check` takes 3 to 10 minutes and is silent for most of it.
const CHECK_LIMITS = limitsOf(20, 45);
const TYPECHECK_LIMITS = limitsOf(15, 30);
const BOUNDARIES_LIMITS = limitsOf(10, 20);
const TEST_LIMITS = limitsOf(15, 40);
const RELEASE_SMOKE_LIMITS = limitsOf(10, 30);
const FETCH_LIMITS = limitsOf(5, 20);
const COMPAT_LIMITS = limitsOf(5, 10);
const I18N_CHECK_LIMITS = limitsOf(10, 20);
const I18N_GENERATE_LIMITS = limitsOf(15, 30);

const GIT_TIMEOUT_MS = Duration.toMillis(Duration.minutes(2));
// A large merge lists thousands of paths.
const GIT_OUTPUT_BYTES = 32 * 1024 * 1024;
const MAX_OUTPUT_CHARACTERS = 1024 * 1024;
const LAST_LINES = 15;

// No command inherits these from the server: the sync ones exempt a run from fork rules, and each
// of the others changes what a test run reports.
const CLEAN_ENVIRONMENT: Readonly<Record<string, string | undefined>> = {
  ELECTRON_RUN_AS_NODE: undefined,
  UPSTREAM_SYNC: undefined,
  SYNC_DESIGNATION_ERROR: undefined,
  SYNC_MERGE_RESULT: undefined,
  UPSTREAM_SYNC_FINISH_TAG: undefined,
  // Overrides the server tests' one file at a time.
  VITEST_MAX_WORKERS: undefined,
  // Rewrites a failing snapshot and passes it.
  UPDATE_SNAPSHOT: undefined,
  // "production" breaks component tests.
  NODE_ENV: undefined,
  // Runs the upstream tests the fork expects to fail.
  T3_RUN_DIVERGENT_TESTS: undefined,
};

const operationFailed = (cause: { readonly message: string }) =>
  new MergeFailure({ code: "operation_failed", message: cause.message });

interface GitCall {
  readonly cwd: string;
  readonly args: ReadonlyArray<string>;
  /** An exit code besides 0 that is an answer and not a failure. */
  readonly answer?: number;
}

const tryGit = Effect.fn("upstreamMerge.git")(function* ({ cwd, args, answer }: GitCall) {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const { exitCode, stdout, stderr } = yield* driver
    .execute({
      operation: "upstreamMerge.git",
      cwd,
      args,
      // The driver's own error drops stderr, which alone says that the index is locked.
      allowNonZeroExit: true,
      timeoutMs: GIT_TIMEOUT_MS,
      maxOutputBytes: GIT_OUTPUT_BYTES,
    })
    .pipe(Effect.mapError(operationFailed));
  if (exitCode === 0 || exitCode === answer) return { exitCode, stdout };
  const command = args.find((arg) => !arg.startsWith("-"));
  return yield* operationFailed({ message: `git ${command} failed: ${stderr.trim()}` });
});

const INDEX_LOCK = "index.lock";

// Another git holds the index only for a moment. These waits add up to 1.5 seconds.
const INDEX_LOCK_RETRY = {
  schedule: Schedule.exponential("100 millis"),
  times: 4,
  while: (failure: MergeFailure) => failure.message.includes(INDEX_LOCK),
};

// Git goes on to advise removing the file, which would break a git that still works.
const lockHeld = (failure: MergeFailure) => {
  const line = failure.message.split("\n").find((each) => each.includes(INDEX_LOCK));
  if (line === undefined) return failure;
  const message = `${line}\nAnother git process holds the lock or was cut off. If no git runs in this folder, delete that file and try again.`;
  return operationFailed({ message });
};

/** Runs git, and waits a moment when another git holds the index. */
export const runGit = (call: GitCall) =>
  tryGit(call).pipe(Effect.retry(INDEX_LOCK_RETRY), Effect.mapError(lockHeld));

const git = (run: Run, args: ReadonlyArray<string>) =>
  runGit({ cwd: run.worktreePath, args }).pipe(Effect.map(({ stdout }) => stdout));

const TREE = "tree ";
const PARENT = "parent ";

/** From the commit's own lines: a replace ref or a grafts line can lend it other parents. */
export const readRawCommit = Effect.fn("upstreamMerge.readRawCommit")(function* (
  cwd: string,
  revision: string,
) {
  const args = ["--no-replace-objects", "cat-file", "commit", revision];
  const { stdout } = yield* runGit({ cwd, args });
  // As git reads it: the tree, then the parents. A `parent` line further down is not one.
  const [first = "", ...rest] = stdout.split("\n");
  const end = rest.findIndex((line) => !line.startsWith(PARENT));
  const parents = rest.slice(0, Math.max(0, end)).map((line) => line.slice(PARENT.length));
  return { tree: first.startsWith(TREE) ? first.slice(TREE.length) : "", parents };
});

export const isMergeOfPins = (pins: Pins, parents: ReadonlyArray<string>) =>
  parents.join(" ") === `${pins.baseSha} ${pins.upstreamSha}`;

const gitPaths = (run: Run, args: ReadonlyArray<string>) =>
  git(run, args).pipe(Effect.map((stdout) => stdout.split("\0").filter((path) => path !== "")));

const readText = Effect.fn("upstreamMerge.checkList.readText")(function* (run: Run, file: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.readFileString(path.join(run.worktreePath, file)).pipe(
    Effect.asSome,
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeedNone,
    ),
    Effect.mapError(operationFailed),
  );
});

const ANSI_ESCAPE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

const ROOTS = "(?:apps|packages|scripts|plusplus|docs|evals|oxlint-plugins|infra|native|patches)";
const EXTENSIONS = "(?:[cm]?[jt]sx?|json|astro|css|md|ya?ml|rs|swift|kt)";
// A file as a tool names it. The known extensions keep words and versions from reading as paths.
const RELATIVE_FILE = `[\\w@.\\-\\[\\]()+$/\\\\]*?[\\w\\]\\)]\\.${EXTENSIONS}`;
const FILE = `(?:[A-Za-z]:)?${RELATIVE_FILE}`;

const LINE_PATTERNS: ReadonlyArray<RegExp> = [
  // tsgo: `path(line,col): error TS1: message`
  new RegExp(`^\\s*(${FILE})\\((\\d+),\\d+\\):\\s*(?:error|warning)\\b`),
  // tsc and oxlint: `path:line:col`, also inside `╭─[path:line:col]`
  new RegExp(`(?:^|[\\s\\[(])(${FILE}):(\\d+):\\d+`),
  // vitest: ` FAIL  [project] path > suite > test`, where a browser project is three words
  new RegExp(`^\\s*FAIL\\s+(?:\\S+\\s+){0,3}?(${FILE})(?=\\s|$)`),
  // oxfmt: `path (12ms)`
  new RegExp(`^\\s*(${ROOTS}/${RELATIVE_FILE})(?:\\s+\\(\\d+ms\\))?\\s*$`),
];
const BOUNDARY_ROW = /^\| ([A-Z][A-Z_]+) \| `([^`]+)` \| `(.*)` \|$/;
const BOUNDARY_DETAIL_LINE = /^line (\d+) /;

interface Where {
  /** The repository-relative folder the command ran in. */
  readonly folder: string;
  readonly worktreePath: string;
}

// A tool run inside a package names a sibling package's file with `..`.
const collapse = (path: string) => {
  const kept: string[] = [];
  for (const part of path.split("/")) {
    if (part === ".." && kept.length > 0) kept.pop();
    else kept.push(part);
  }
  return kept.join("/");
};

const relativePath = (raw: string, { folder, worktreePath }: Where): string => {
  const path = raw.replaceAll("\\", "/").replace(/^\.\//, "");
  const root = `${worktreePath.replaceAll("\\", "/")}/`;
  if (path.toLowerCase().startsWith(root.toLowerCase())) return path.slice(root.length);
  if (folder === "" || /^(?:[A-Za-z]:)?\//.test(path) || path.startsWith(`${folder}/`)) return path;
  return collapse(`${folder}/${path}`);
};

/**
 * A tool run inside a package names a file from there, as vitest and astro do. Only a single match
 * says which file that is.
 */
const placedIn = (files: ReadonlyArray<string>, finding: Finding): Finding => {
  const { path } = finding;
  if (path === undefined || files.includes(path)) return finding;
  const matches = files.filter((file) => file.endsWith(`/${path}`));
  return matches.length === 1 ? { ...finding, path: matches[0]! } : finding;
};

const boundaryFinding = (line: string): Finding | undefined => {
  const [, verdict, path, detail = ""] = BOUNDARY_ROW.exec(line) ?? [];
  if (verdict === undefined || path === undefined) return undefined;
  const at = BOUNDARY_DETAIL_LINE.exec(detail)?.[1];
  return {
    path,
    ...(at === undefined ? {} : { line: Number(at) }),
    message: `${verdict}: ${detail}`,
  };
};

// oxlint and tsgo put the message on the line before the location.
const messageAbove = (lines: ReadonlyArray<string>, index: number) =>
  lines
    .slice(Math.max(0, index - 3), index)
    .findLast((line) => /^\s*(?:(?:×|x|✘|✖|!|⚠)\s|error\b)/.test(line));

const lineFinding = (
  lines: ReadonlyArray<string>,
  index: number,
  where: Where,
): Finding | undefined => {
  const line = lines[index]!;
  const row = boundaryFinding(line);
  if (row !== undefined) return row;
  for (const pattern of LINE_PATTERNS) {
    const [, raw, at] = pattern.exec(line) ?? [];
    if (raw === undefined) continue;
    const above = /^\s*(?:╭|,-)/.test(line) ? messageAbove(lines, index) : undefined;
    return {
      path: relativePath(raw, where),
      ...(at === undefined ? {} : { line: Number(at) }),
      message: (above === undefined ? line : `${above.trim()} ${line.trim()}`).trim(),
    };
  }
  return undefined;
};

/** Whether a path leads into installed packages, by any spelling Windows accepts. */
export const isDependencyPath = (file: string) =>
  file.split(/[\\/]/).some((segment) => /^node_modules[. ]*$/i.test(segment));

// A dependency is not the user's to edit, and pnpm hard-links it into its store.
const withoutDependency = (finding: Finding): Finding => {
  if (finding.path === undefined || !isDependencyPath(finding.path)) return finding;
  return Struct.omit(finding, ["path", "line"]);
};

const notStarted = (what: string, message: string) =>
  `${what} could not start. This is not a failing test. Close other programs, then run the checks again.\n${message}`;

const BROWSER_NOT_STARTED = "Failed to connect to the browser session";
const VITEST_FAILURE = /^\s*FAIL\s+/;
// Vitest's banner over each error that no test caught. The message is on the next line.
const VITEST_UNHANDLED = /^⎯+ (?:Unhandled (?:Rejection|Error)|Uncaught Exception) ⎯+$/;
const STACK_LOCATION = /^\s*(?:at\s|❯\s)/;
// A passed or skipped test's line. Its name may read like a location.
const VITEST_QUIET_TEST = /^\s*[✓↓]\s/;
const VITEST_TIME_LIMIT = /^\w*Error: (?:Test|Hook) timed out in \d+ms/;
const RAN_OUT_OF_TIME =
  "It ran out of time. That can be a busy computer or a real hang. Close other programs and run the checks again. If it repeats, it is a real fault.";

/** The error under a `FAIL` line. Vitest names tests with the same error one under another. */
const vitestDetail = (lines: ReadonlyArray<string>, index: number) => {
  const detail = lines
    .slice(index + 1)
    .find((line) => !VITEST_FAILURE.test(line))
    ?.trim();
  if (detail === undefined || !VITEST_TIME_LIMIT.test(detail)) return detail;
  return `${detail}\n${RAN_OUT_OF_TIME}`;
};

const parseFindings = (lines: ReadonlyArray<string>, where: Where): ReadonlyArray<Finding> => {
  const found = new Map<string, Finding>();
  let previousKey: string | undefined;
  lines.forEach((_, index) => {
    const line = lines[index]!;
    if (VITEST_QUIET_TEST.test(line)) return;
    const unhandled = VITEST_UNHANDLED.test(line) ? lines[index + 1]?.trim() : undefined;
    if (unhandled) {
      previousKey = `unhandled:${index}`;
      const message = unhandled.includes(BROWSER_NOT_STARTED)
        ? notStarted("The test browser", unhandled)
        : unhandled;
      found.set(previousKey, { message });
      return;
    }
    const parsed = lineFinding(lines, index, where);
    if (parsed === undefined) return;
    const finding = withoutDependency(parsed);
    if (STACK_LOCATION.test(line)) {
      if (previousKey === undefined || finding.line === undefined) return;
      const previous = found.get(previousKey);
      if (previous === undefined || previous.line !== undefined) return;
      if (previous.path !== undefined && previous.path !== finding.path) return;
      found.set(previousKey, { ...finding, message: previous.message });
      return;
    }
    const detail = VITEST_FAILURE.test(line) ? vitestDetail(lines, index) : undefined;
    const withDetail = detail ? { ...finding, message: `${finding.message}\n${detail}` } : finding;
    const key = `${withDetail.path}:${withDetail.line ?? ""}:${withDetail.message}`;
    found.set(key, withDetail);
    previousKey = key;
  });
  return [...found.values()];
};

interface Command extends Limits {
  readonly label: string;
  readonly command: "vp" | "git";
  readonly args: ReadonlyArray<string>;
  /** Repository-relative; left out means the root. */
  readonly folder?: string;
  readonly env?: Readonly<Record<string, string>>;
}

interface Ran {
  /** Undefined when the command did not end by itself. */
  readonly exitCode: number | undefined;
  readonly lines: ReadonlyArray<string>;
  /** Why the command did not end by itself. */
  readonly broke?: string;
}

/** Keeps the last part of a command's output, without colour codes. */
const makeOutput = () => {
  const lines: string[] = [];
  let characters = 0;
  return {
    add: (line: string) => {
      const plain = line.replace(ANSI_ESCAPE, "");
      lines.push(plain);
      characters += plain.length + 1;
      while (characters > MAX_OUTPUT_CHARACTERS && lines.length > 1) {
        characters -= (lines.shift()?.length ?? 0) + 1;
      }
    },
    lines: (): ReadonlyArray<string> => lines,
  };
};

const runCommand = Effect.fn("upstreamMerge.checkList.runCommand")(function* (
  run: Run,
  command: Command,
) {
  const runner = yield* ProcessRunner;
  const store = yield* RunStore;
  const path = yield* Path.Path;
  const name = [command.command, ...command.args].join(" ");
  const header = command.folder === undefined ? name : `${name} (in ${command.folder})`;
  const output = makeOutput();
  const keep = (line: string) => Effect.sync(() => output.add(line));
  const saveOutput = Effect.suspend(() =>
    store.appendOutput(run.runId, "checks", `$ ${header}\n${output.lines().join("\n")}\n`),
  );
  const broken = (reason: string, last: ReadonlyArray<string>) =>
    Effect.sync((): Ran => {
      if (output.lines().length === 0) last.forEach((line) => output.add(line));
      return { exitCode: undefined, lines: output.lines(), broke: reason };
    });
  return yield* Effect.scoped(
    runner.run({
      command: command.command,
      args: command.args,
      cwd:
        command.folder === undefined
          ? run.worktreePath
          : path.join(run.worktreePath, command.folder),
      env: { ...CLEAN_ENVIRONMENT, ...command.env },
      idleLimit: command.idleLimit,
      totalLimit: command.totalLimit,
      onSpawn: (child) => store.trackChild(run.runId, { ...child, label: command.label }),
      onStdoutLine: keep,
      onStderrLine: keep,
    }),
  ).pipe(
    Effect.map((result): Ran => ({ exitCode: result.exitCode, lines: output.lines() })),
    Effect.catchTags({
      ProcessSpawnError: (error) =>
        broken(notStarted(error.command, error.message), [spawnCause(error)]),
      ProcessTimeoutError: (error) => {
        const limit = error.limit === "idle" ? command.idleLimit : command.totalLimit;
        const reason = `${name} exceeded its ${error.limit} time limit of ${Duration.format(limit)}. ${RAN_OUT_OF_TIME}`;
        return broken(reason, failureLines(error));
      },
    }),
    Effect.ensuring(saveOutput),
  );
});

const lastLines = (lines: ReadonlyArray<string>) =>
  lines.filter((line) => line.trim() !== "").slice(-LAST_LINES);

/** A command with exit code 0 passed, whatever it printed. */
const findingsOf = (run: Run, command: Command, ran: Ran): ReadonlyArray<Finding> => {
  if (ran.exitCode === 0) return [];
  const where = { folder: command.folder ?? "", worktreePath: run.worktreePath };
  const parsed = parseFindings(ran.lines, where);
  if (ran.broke !== undefined) {
    return [{ message: [ran.broke, ...lastLines(ran.lines)].join("\n") }, ...parsed];
  }
  if (parsed.length > 0) return parsed;
  const reason = `${[command.command, ...command.args].join(" ")} ended with code ${ran.exitCode}.`;
  return [{ message: [reason, ...lastLines(ran.lines)].join("\n") }];
};

const endOf = (findings: ReadonlyArray<Finding>): CheckEnd =>
  findings.length === 0 ? passed : failed(findings);

const judge = (run: Run, command: Command) =>
  runCommand(run, command).pipe(Effect.map((ran) => endOf(findingsOf(run, command, ran))));

const nodeScript = (script: string, ...args: ReadonlyArray<string>) => [
  "exec",
  "node",
  script,
  ...args,
];

const checkCommand: Command = {
  label: LABELS.check,
  command: "vp",
  args: ["run", "check"],
  ...CHECK_LIMITS,
};

const wholeCheck = Effect.fn("upstreamMerge.checkList.wholeCheck")(function* (run: Run) {
  const end = yield* judge(run, checkCommand);
  if (end.findings.length === 0) return end;
  const files = yield* gitPaths(run, ["ls-files", "-z"]);
  return { ...end, findings: end.findings.map((finding) => placedIn(files, finding)) };
});

// `vp run check` leaves these out or runs them only through another tool's rules.
const TYPECHECK_FOLDERS = [
  "packages/plusplus",
  "packages/plusplus-extensions",
  "packages/terminal-ghostty",
  "apps/marketing",
];
const TASK_CONFIG_PATTERN = /\btypecheck\s*:/;
const Manifest = Schema.fromJsonString(
  Schema.Struct({ scripts: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)) }),
);
const decodeManifest = Schema.decodeUnknownOption(Manifest);

const hasTypecheck = Effect.fn("upstreamMerge.checkList.hasTypecheck")(function* (
  run: Run,
  folder: string,
) {
  const manifest = yield* readText(run, `${folder}/package.json`);
  if (Option.isNone(manifest)) return false;
  const scripts = Option.flatMap(manifest, decodeManifest);
  if (Option.exists(scripts, (decoded) => decoded.scripts?.typecheck !== undefined)) return true;
  const config = yield* readText(run, `${folder}/vite.config.ts`);
  return Option.exists(config, (text) => TASK_CONFIG_PATTERN.test(text));
});

const typecheck = Effect.fn("upstreamMerge.checkList.typecheck")(function* (run: Run) {
  const folders = yield* Effect.filter(TYPECHECK_FOLDERS, (folder) => hasTypecheck(run, folder));
  if (folders.length === 0) return skipped;
  const findings = yield* Effect.forEach(folders, (folder) => {
    const command: Command = {
      label: LABELS.typecheck,
      command: "vp",
      args: ["run", "typecheck"],
      folder,
      ...TYPECHECK_LIMITS,
    };
    return runCommand(run, command).pipe(Effect.map((ran) => findingsOf(run, command, ran)));
  });
  return endOf(findings.flat());
});

const BOUNDARIES_SCRIPT = "scripts/check-fork-boundaries.ts";

const boundariesCommand = (args: ReadonlyArray<string>, env: Record<string, string>): Command => ({
  label: LABELS.boundaries,
  command: "vp",
  args: nodeScript(BOUNDARIES_SCRIPT, ...args),
  env,
  ...BOUNDARIES_LIMITS,
});

/**
 * The script accepts a committed sync only as CI runs it, and `--head` reads a commit while a fix
 * may only be staged. So it judges a throwaway commit of the index, which moves no ref.
 */
const committedBoundaries = Effect.fn("upstreamMerge.checkList.committedBoundaries")(function* (
  run: Run,
) {
  const { baseSha, upstreamSha } = run.pins;
  const tree = (yield* git(run, ["write-tree"])).trim();
  const parents = ["-p", baseSha, "-p", upstreamSha];
  const head = (yield* git(run, ["commit-tree", tree, ...parents, "-m", "Check merge"])).trim();
  const args = [baseSha, "--head", head];
  const committed = yield* readRawCommit(run.worktreePath, "HEAD");
  if (isMergeOfPins(run.pins, committed.parents)) {
    const sync = {
      UPSTREAM_SYNC: "true",
      SYNC_DESIGNATION_ERROR: "false",
      SYNC_MERGE_RESULT: "success",
    };
    return yield* judge(run, boundariesCommand(args, sync));
  }
  const end = yield* judge(run, boundariesCommand(args, {}));
  const message = "HEAD is not the merge commit of the pinned commits.";
  return failed([{ message }, ...end.findings]);
});

const boundaries = (run: Run, subject: Subject) => {
  if (subject === "committed") return committedBoundaries(run);
  const env = { UPSTREAM_SYNC_FINISH_TAG: run.tag };
  return judge(run, boundariesCommand([run.pins.baseSha], env));
};

const BUDGET_FILE = "apps/server/src/provider/agentContextBudget.json";
const Budget = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Number));
const decodeBudget = Schema.decodeUnknownOption(Budget);

interface BudgetSource {
  /** Lists the file when this side has it. */
  readonly list: ReadonlyArray<string>;
  readonly blob: string;
}

const readBudget = Effect.fn("upstreamMerge.checkList.readBudget")(function* (
  run: Run,
  { list, blob }: BudgetSource,
) {
  if ((yield* git(run, list)).trim() === "") {
    return Option.none<Readonly<Record<string, number>>>();
  }
  const budget = decodeBudget(yield* git(run, ["show", blob]));
  if (Option.isSome(budget)) return budget;
  return yield* operationFailed({ message: `${BUDGET_FILE} is not a list of numbers.` });
});

const contextBudget = Effect.fn("upstreamMerge.checkList.contextBudget")(function* (run: Run) {
  const { baseSha } = run.pins;
  const before = yield* readBudget(run, {
    list: ["ls-tree", "--name-only", baseSha, "--", BUDGET_FILE],
    blob: `${baseSha}:${BUDGET_FILE}`,
  });
  const after = yield* readBudget(run, {
    list: ["ls-files", "--cached", "--", BUDGET_FILE],
    blob: `:${BUDGET_FILE}`,
  });
  if (Option.isNone(before) || Option.isNone(after)) return passed;
  const grown = Object.entries(after.value).flatMap(([key, value]) => {
    const previous = before.value[key];
    return previous === undefined || value <= previous ? [] : [`${key}: ${previous} -> ${value}`];
  });
  if (grown.length === 0) return passed;
  const message = `Agent context grew compared to the base (${grown.join(", ")}). Adding the label agent-context-increase is the maintainer's decision.`;
  return {
    state: "passed",
    findings: [{ path: BUDGET_FILE, message, userOnly: true }],
  } satisfies CheckEnd;
});

const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const CODE_FILE = /\.(?:[cm]?[jt]sx?|astro)$/;
const PLUSPLUS_TEST = /\.plusplus\.test\.[cm]?[jt]sx?$/;
// CI runs these with `node --test`; vitest passes a failing node:test file.
const NODE_TEST = /^\.github\/scripts\//;
// Windows cuts a command line at 32767 characters.
const MAX_ARGUMENT_CHARACTERS = 20_000;

const folderOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

const isTestBeside = (test: string, item: string) => {
  if (test === item) return TEST_FILE.test(item);
  if (folderOf(test) !== folderOf(item) || !TEST_FILE.test(test) || !CODE_FILE.test(item)) {
    return false;
  }
  return nameOf(test).startsWith(`${nameOf(item).replace(CODE_FILE, "")}.`);
};

const touchedPackages = (files: ReadonlyArray<string>, changed: ReadonlyArray<string>) => {
  const packages = new Set(
    files.filter((file) => nameOf(file) === "package.json").map((file) => folderOf(file)),
  );
  const packageOf = (path: string): string => {
    const folder = folderOf(path);
    return folder === "" || packages.has(folder) ? folder : packageOf(folder);
  };
  // The root package holds every file no other package does, so it names no package.
  return new Set(changed.map(packageOf).filter((folder) => folder !== ""));
};

const chunksOf = (files: ReadonlyArray<string>) => {
  const chunks: string[][] = [];
  let characters = MAX_ARGUMENT_CHARACTERS;
  for (const file of files) {
    characters += file.length + 1;
    if (characters > MAX_ARGUMENT_CHARACTERS) {
      chunks.push([]);
      characters = file.length + 1;
    }
    chunks.at(-1)!.push(file);
  }
  return chunks;
};

const findTests = Effect.fn("upstreamMerge.checkList.findTests")(function* (run: Run) {
  const files = yield* gitPaths(run, ["ls-files", "-z"]);
  const changed = yield* gitPaths(run, [
    "diff",
    "--cached",
    "--name-only",
    "-z",
    "--no-renames",
    run.pins.baseSha,
  ]);
  const undecided = run.items
    .filter((item) => item.decision?.by !== "rule")
    .map((item) => item.path);
  const touched = [...touchedPackages(files, changed)];
  const tests = files.filter(
    (file) =>
      TEST_FILE.test(file) &&
      (undecided.some((item) => isTestBeside(file, item)) ||
        (PLUSPLUS_TEST.test(file) && touched.some((folder) => file.startsWith(`${folder}/`)))),
  );
  return { files, tests };
});

const testCommands = (files: ReadonlyArray<string>): ReadonlyArray<Command> => {
  const commandOf = (args: ReadonlyArray<string>): Command => ({
    label: LABELS.tests,
    command: "vp",
    args,
    ...TEST_LIMITS,
  });
  const vitest = chunksOf(files.filter((file) => !NODE_TEST.test(file)));
  const node = chunksOf(files.filter((file) => NODE_TEST.test(file)));
  // Verbose prints each test as it ends, so a long file is not silent until the idle limit.
  const flags = ["--passWithNoTests", "--maxWorkers=2", "--reporter=verbose"];
  return [
    ...vitest.map((chunk) => commandOf(["test", "run", ...flags, ...chunk])),
    ...node.map((chunk) => commandOf(["exec", "node", "--test", ...chunk])),
  ];
};

const targetedTests = Effect.fn("upstreamMerge.checkList.targetedTests")(function* (run: Run) {
  const { files, tests } = yield* findTests(run);
  const findings = yield* Effect.forEach(testCommands(tests), (command) =>
    runCommand(run, command).pipe(Effect.map((ran) => findingsOf(run, command, ran))),
  );
  return endOf(findings.flat().map((finding) => placedIn(files, placedIn(tests, finding))));
});

const releaseSmokeCommand: Command = {
  label: LABELS["release-smoke"],
  command: "vp",
  args: nodeScript("scripts/release-smoke.ts"),
  ...RELEASE_SMOKE_LIMITS,
};

const COMPAT_REF = "refs/upstream-sync/compat-main";

// A full fetch: a shallow one would cut the history of the checkout this folder shares.
const compatFetchCommand: Command = {
  label: LABELS["persistence-compat"],
  command: "git",
  args: [
    "fetch",
    "--no-tags",
    "--no-recurse-submodules",
    "--no-write-fetch-head",
    UPSTREAM_URL,
    `+refs/heads/main:${COMPAT_REF}`,
  ],
  env: { GIT_TERMINAL_PROMPT: "0" },
  ...FETCH_LIMITS,
};

const persistenceCompat = Effect.fn("upstreamMerge.checkList.persistenceCompat")(function* (
  run: Run,
) {
  const fetched = yield* judge(run, compatFetchCommand);
  if (fetched.state === "failed") return fetched;
  return yield* judge(run, {
    label: LABELS["persistence-compat"],
    command: "vp",
    args: nodeScript(
      ".github/scripts/check-shared-persistence-compat.cjs",
      COMPAT_REF,
      run.pins.upstreamSha,
    ),
    ...COMPAT_LIMITS,
  });
});

export const commandChecks = (run: Run, subject: Subject): ReadonlyArray<CommandCheck> => [
  { id: "check", run: wholeCheck(run) },
  { id: "typecheck", run: typecheck(run) },
  { id: "boundaries", run: boundaries(run, subject) },
  { id: "context-budget", run: contextBudget(run) },
  { id: "tests", run: targetedTests(run) },
  { id: "release-smoke", run: judge(run, releaseSmokeCommand) },
  { id: "persistence-compat", run: persistenceCompat(run) },
];

const I18N_SCRIPT = "scripts/plusplus-i18n.ts";
// The files the script writes: each app's default locale and `locales` of gt.plusplus.config.json.
const OVERLAY_LOCALES = ["en", "de", "es", "fr", "ja", "ko", "pl", "pt-BR", "ru", "sv", "zh"];
const OVERLAY_CATALOGS = ["apps/web", "apps/mobile"].flatMap((app) =>
  OVERLAY_LOCALES.map((locale) => `${app}/src/plusplus/i18n/translations/${locale}.json`),
);

const i18nCommand = (mode: "check" | "generate", limits: Limits): Command => ({
  label: LABELS["i18n-regenerate"],
  command: "vp",
  args: nodeScript(I18N_SCRIPT, mode),
  ...limits,
});

const readCatalogs = Effect.fn("upstreamMerge.checkList.readCatalogs")(function* (run: Run) {
  const texts = new Map<string, string>();
  for (const file of OVERLAY_CATALOGS) {
    const text = yield* readText(run, file);
    if (Option.isSome(text)) texts.set(file, text.value);
  }
  return texts;
});

const existingCatalogs = (run: Run) =>
  readCatalogs(run).pipe(Effect.map((texts) => [...texts.keys()]));

const formatCommand = (...args: ReadonlyArray<string>): Command => ({
  label: LABELS["i18n-regenerate"],
  command: "vp",
  args: ["fmt", ...args],
  ...I18N_CHECK_LIMITS,
});

const areFormatted = Effect.fn("upstreamMerge.checkList.areFormatted")(function* (run: Run) {
  const catalogs = yield* existingCatalogs(run);
  if (catalogs.length === 0) return true;
  return (yield* runCommand(run, formatCommand("--check", ...catalogs))).exitCode === 0;
});

/** The script writes its own layout, which the format check refuses. */
const formatCatalogs = Effect.fn("upstreamMerge.checkList.formatCatalogs")(function* (run: Run) {
  const catalogs = yield* existingCatalogs(run);
  if (catalogs.length === 0) return passed;
  return yield* judge(run, formatCommand(...catalogs));
});

/** Returns whether staging changed the index. */
const stageCatalogs = Effect.fn("upstreamMerge.checkList.stageCatalogs")(function* (run: Run) {
  const catalogs = yield* existingCatalogs(run);
  if (catalogs.length === 0) return false;
  // Not `write-tree`, which fails while any file of the merge is still in conflict.
  const readStaged = git(run, ["ls-files", "--stage", "-z", "--", ...catalogs]);
  const before = yield* readStaged;
  yield* git(run, ["add", "--", ...catalogs]);
  return (yield* readStaged) !== before;
});

// Porcelain's second column: a change that is not staged, or a file git does not track.
const UNSTAGED_EDIT = /^.[M?]/;

const unstagedCatalogs = Effect.fn("upstreamMerge.checkList.unstagedCatalogs")(function* (
  run: Run,
) {
  const status = ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all"];
  const entries = yield* gitPaths(run, [...status, "--", ...OVERLAY_CATALOGS]);
  return entries.filter((entry) => UNSTAGED_EDIT.test(entry)).map((entry) => entry.slice(3));
});

/** Generates the catalogs unless they match the source, and formats them. */
const writeCatalogs = Effect.fn("upstreamMerge.checkList.writeCatalogs")(function* (
  run: Run,
  { matchSource }: { readonly matchSource: boolean },
) {
  const before = yield* readCatalogs(run);
  yield* keepUnlistedEdits(run, [...before.keys()]);
  const generate = i18nCommand("generate", I18N_GENERATE_LIMITS);
  const generated = matchSource ? passed : yield* judge(run, generate);
  const end = generated.state === "failed" ? generated : yield* formatCatalogs(run);
  const after = yield* readCatalogs(run);
  const written = [...after].filter(([file, text]) => before.get(file) !== text);
  yield* recordUnlisted(
    run,
    written.map(([file]) => file),
  );
  return end;
});

export const regenerateTranslations: (
  run: Run,
) => Effect.Effect<CheckEnd & { readonly changed: boolean }, MergeFailure, CheckServices> =
  Effect.fn("upstreamMerge.regenerateTranslations")(function* (run: Run) {
    if (Option.isNone(yield* readText(run, I18N_SCRIPT))) return { ...skipped, changed: false };
    const unstaged = yield* unstagedCatalogs(run);
    const before = yield* readCatalogs(run);
    const current = yield* runCommand(run, i18nCommand("check", I18N_CHECK_LIMITS));
    const matchSource = current.exitCode === 0;
    const isReady = matchSource && (yield* areFormatted(run));
    const end = isReady ? passed : yield* writeCatalogs(run, { matchSource });
    if (end.state === "failed") return { ...end, changed: false };
    // Catalogs an earlier pass generated may not be staged yet: it can be cut off in between.
    const changed = yield* stageCatalogs(run);
    const after = yield* readCatalogs(run);
    const findings = unstaged
      .filter((path) => before.get(path) === after.get(path))
      .map((path) => ({
        path,
        message: "It had an unstaged change, which is now part of the merge.",
        userOnly: true,
      }));
    return { state: "passed" as const, findings: capFindings(findings), changed };
  });
