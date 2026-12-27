import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";

import {
  DEFAULT_BASE_REF,
  GitCommandError,
  jsonlEventsOf,
  missingTagError,
  upstreamSyncRootCommand,
} from "./core.ts";
import { IsV2Run, scriptEvents, type StopCode } from "./events.ts";
import { prepareCommand } from "./prepare.ts";
import { resolveCommand } from "./resolve.ts";
import { verifyCommand } from "./verify.ts";
import { finishCommand } from "./finish.ts";
import {
  nextTagCommand,
  resolveOutcomeCommand,
  validateMergeCommand,
  hotspotReportCommand,
} from "./ciReport.ts";
import { trialCommand } from "./trial.ts";
import { rebuildCommand } from "./rebuild.ts";

// Errors that wrap a git failure keep only its message, so the message is what marks it.
const GIT_FAILURE_HEADER = /^(?:[^\n]*?: )?(?<command>git [\s\S]*? exited with code \d+)[.:]/;
const GIT_REPORT_LINE = /^(?:fatal|error):/;
// Git lists the files of a `fatal:` or `error:` line indented below it.
const INDENTED_LINE = /^\s/;
// The runner splits a protocol line above 4 MiB characters, which would lose the report.
const MAX_REPORT_CHARACTERS = 1024 * 1024;
const KEPT_LINES_PER_END = 50;
const KEPT_CHARACTERS_PER_END = 1000;
const isGitCommandError = Schema.is(GitCommandError);

const nonEmptyLines = (text: string): Array<string> =>
  text.split(/\r?\n/).filter((line) => line.trim() !== "");

function reportedLinesOf(lines: ReadonlyArray<string>): Array<string> {
  let isReported = false;
  return lines.filter((line) => {
    isReported = GIT_REPORT_LINE.test(line) || (isReported && INDENTED_LINE.test(line));
    return isReported;
  });
}

function gitLinesOf(output: { readonly stderr: string; readonly stdout: string }): Array<string> {
  const errorLines = nonEmptyLines(output.stderr);
  const reported = reportedLinesOf(errorLines);
  return reported.length > 0 ? reported : [...errorLines, ...nonEmptyLines(output.stdout)];
}

function boundedLine(line: string): string {
  const omitted = line.length - 2 * KEPT_CHARACTERS_PER_END;
  if (omitted <= 0) return line;
  const head = line.slice(0, KEPT_CHARACTERS_PER_END);
  const tail = line.slice(-KEPT_CHARACTERS_PER_END);
  return `${head} [${omitted} characters omitted] ${tail}`;
}

function boundedLines(lines: ReadonlyArray<string>): ReadonlyArray<string> {
  // Encoded, because a control character takes six there.
  if (JSON.stringify(lines).length <= MAX_REPORT_CHARACTERS) return lines;
  const omitted = lines.length - 2 * KEPT_LINES_PER_END;
  if (omitted <= 0) return lines.map(boundedLine);
  return [
    ...lines.slice(0, KEPT_LINES_PER_END),
    `[${omitted} lines omitted]`,
    ...lines.slice(-KEPT_LINES_PER_END),
  ].map(boundedLine);
}

function failureOf(cause: Cause.Cause<unknown>): {
  readonly code: StopCode;
  readonly lines: ReadonlyArray<string>;
} {
  if (Cause.hasInterruptsOnly(cause)) return { code: "cancelled", lines: [] };
  const error = Cause.squash(cause);
  const message = error instanceof Error ? error.message : String(error);
  const header = GIT_FAILURE_HEADER.exec(message);
  if (header === null) return { code: "tool", lines: nonEmptyLines(message) };
  const lines = gitLinesOf(
    isGitCommandError(error)
      ? error
      : { stderr: message.slice(header[0].length).trim(), stdout: "" },
  );
  return { code: "git", lines: lines.length > 0 ? lines : [header.groups!.command!] };
}

// The `failed` line is the report: the runner would otherwise log the cause on stdout after it.
function markReported(cause: Cause.Cause<unknown>): void {
  const error = Cause.squash(cause);
  if (typeof error !== "object" || error === null) return;
  Object.assign(error, { [Runtime.errorReported]: false });
}

const writeLastLine = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) return scriptEvents.done({});
  markReported(exit.cause);
  const { code, lines } = failureOf(exit.cause);
  return scriptEvents.failed({ code, lines: boundedLines(lines) });
};

// The methods the commands print stdout with.
const stderrConsole: Console.Console = {
  ...globalThis.console,
  log: globalThis.console.error,
  info: globalThis.console.error,
  debug: globalThis.console.error,
};

// A layer around the root handler covers every command, and its finalizer also sees defects
// and interruption.
const v2RunLayer = Layer.mergeAll(
  Layer.succeed(IsV2Run, true),
  Layer.succeed(Console.Console, stderrConsole),
  Layer.succeed(Logger.LogToStderr, true),
  Layer.effectDiscard(Effect.addFinalizer(writeLastLine)),
);

const dryRunCommand = Command.make("dry-run", {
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
      const { dryRunUpstreamSync } = yield* Effect.promise(() => import("./dryRun.ts"));
      yield* dryRunUpstreamSync({
        tag,
        cwd: shared.cwd,
        events: jsonlEventsOf(shared.events),
        baseRef: config.baseRef,
        reportPath: Option.getOrUndefined(config.report),
        summaryPath: Option.getOrUndefined(config.summary),
        githubOutput: config.githubOutput,
      });
    }),
  ),
);

const replayDryRunCommand = Command.make("replay-dry-run", {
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
      const { replayDryRun } = yield* Effect.promise(() => import("./dryRun.ts"));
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
    trialCommand,
    rebuildCommand,
  ]),
  Command.provide(({ events }) =>
    Option.getOrUndefined(events) === "v2" ? v2RunLayer : Layer.empty,
  ),
);
