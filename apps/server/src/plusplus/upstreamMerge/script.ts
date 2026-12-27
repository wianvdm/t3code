import {
  ScriptEvent,
  type ScriptEvent as DecodedScriptEvent,
} from "@t3tools/contracts/plusplus/upstreamMergeScript";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { Script, ScriptFailed, type SpawnedChild } from "./modules.ts";
import * as Process from "./process.ts";

interface ScriptRunOptions<E, R> {
  readonly onEvent: (event: DecodedScriptEvent) => Effect.Effect<void, E, R>;
  readonly onSpawn: (child: SpawnedChild) => Effect.Effect<void, E, R>;
}

export const scriptInvocation = (input: {
  readonly executablePath: string;
  readonly isExecutable: boolean;
  readonly entry: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}) => ({
  command: input.executablePath,
  args: [
    ...(input.isExecutable ? [] : [input.entry]),
    "upstream-merge-script",
    input.command,
    ...input.args,
    "--events",
    "v2",
  ],
});

const decodeScriptEvent = Schema.decodeUnknownOption(Schema.fromJsonString(ScriptEvent));
const CWD_PREFIX = "--cwd=";
// Long enough for a quiet git or lockfile step on a slow machine.
const IDLE_LIMIT = "10 minutes";

const workingDirectory = (args: ReadonlyArray<string>, fallback: string) => {
  let directory = fallback;
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]!;
    if (argument === "--cwd" && args[index + 1] !== undefined) {
      directory = args[index + 1]!;
      index++;
      continue;
    }
    if (argument.startsWith(CWD_PREFIX)) directory = argument.slice(CWD_PREFIX.length);
  }
  return directory;
};

// The child starts in the resolved directory, so a relative argument would apply twice.
const withWorkingDirectory = (args: ReadonlyArray<string>, directory: string) =>
  args.map((argument, index) => {
    if (args[index - 1] === "--cwd") return directory;
    return argument.startsWith(CWD_PREFIX) ? `${CWD_PREFIX}${directory}` : argument;
  });

const diagnosticLines = (
  result: Parameters<typeof Process.failureLines>[0],
  diagnostic: string,
): ReadonlyArray<string> => {
  const lines = Process.failureLines(result);
  return lines.length > 0 ? lines : [diagnostic];
};

const exitDescription = (result: Process.ProcessResult) =>
  result.signal === undefined ? `with code ${result.exitCode}` : `on signal ${result.signal}`;

const isSpawnError = Schema.is(Process.ProcessSpawnError);
const isTimeoutError = Schema.is(Process.ProcessTimeoutError);

const spawnFailure = (error: Process.ProcessSpawnError) =>
  new ScriptFailed({
    code: "tool",
    lines: [
      "The script process could not be started or its output could not be read.",
      error.cause instanceof Error ? error.cause.message : String(error.cause),
    ],
  });

const make = Effect.gen(function* () {
  const runner = yield* Process.ProcessRunner;
  const path = yield* Path.Path;
  const executablePath = yield* HostProcess.ExecutablePath;
  const isExecutable = yield* HostProcess.IsExecutable;
  const defaultWorkingDirectory = yield* HostProcess.WorkingDirectory;
  // In a bundle import.meta.url is bin.mjs; development and tests use this source module.
  const entry = yield* path
    .fromFileUrl(
      new URL(import.meta.url.endsWith(".ts") ? "../../bin.ts" : "./bin.mjs", import.meta.url),
    )
    .pipe(Effect.orDie);

  const run = Effect.fn("Script.run")(function* <E, R>(
    command: string,
    args: ReadonlyArray<string>,
    options: ScriptRunOptions<E, R>,
  ) {
    let lineNumber = 0;
    let protocolFailure: string | undefined;
    let terminalEvent:
      | Extract<DecodedScriptEvent, { readonly _tag: "done" | "failed" }>
      | undefined;

    // Per-line decoding stays in the enclosing script run's span.
    const onStdoutLine = Effect.fnUntraced(function* (line: string) {
      lineNumber++;
      const decoded = decodeScriptEvent(line);
      if (Option.isNone(decoded)) {
        protocolFailure ??=
          terminalEvent === undefined
            ? `Script stdout line ${lineNumber} was not valid JSON or a script event.`
            : "Script emitted output after its terminal event.";
        return;
      }
      const event = decoded.value;
      if (terminalEvent !== undefined) {
        protocolFailure ??= "Script emitted output after its terminal event.";
      } else if (event._tag === "done" || event._tag === "failed") {
        terminalEvent = event;
      }
      yield* options.onEvent(event);
    });

    const cwd = path.resolve(
      defaultWorkingDirectory,
      workingDirectory(args, defaultWorkingDirectory),
    );
    const invocation = scriptInvocation({
      executablePath,
      isExecutable,
      entry,
      command,
      args: withWorkingDirectory(args, cwd),
    });
    const running = runner.run<E, R>({
      ...invocation,
      cwd,
      env: { ELECTRON_RUN_AS_NODE: "1" },
      idleLimit: IDLE_LIMIT,
      onSpawn: options.onSpawn,
      onStdoutLine,
    });
    // Not catchTags: the callbacks' error type is open, so only the runner's own classes are mapped.
    const result = yield* running.pipe(
      Effect.mapError((error) => {
        if (isSpawnError(error)) return spawnFailure(error);
        if (!isTimeoutError(error)) return error;
        const reported = terminalEvent?._tag === "failed" ? terminalEvent.lines : [];
        return new ScriptFailed({
          code: "timeout",
          lines: [...diagnosticLines(error, error.message), ...reported],
        });
      }),
    );

    if (terminalEvent?._tag === "failed") {
      const appended = protocolFailure === undefined ? [] : [protocolFailure];
      return yield* new ScriptFailed({
        code: terminalEvent.code,
        lines: [...terminalEvent.lines, ...appended],
      });
    }
    if (protocolFailure !== undefined) {
      return yield* new ScriptFailed({
        code: "tool",
        lines: diagnosticLines(result, protocolFailure),
      });
    }
    if (terminalEvent?._tag !== "done") {
      const diagnostic =
        result.exitCode === 0
          ? "Script ended without a terminal done or failed event."
          : `Script exited ${exitDescription(result)} without a terminal event.`;
      return yield* new ScriptFailed({
        code: "tool",
        lines: diagnosticLines(result, diagnostic),
      });
    }
    if (result.exitCode !== 0) {
      return yield* new ScriptFailed({
        code: "tool",
        lines: diagnosticLines(
          result,
          `Script exited ${exitDescription(result)} after its done event.`,
        ),
      });
    }
    return terminalEvent.files === undefined ? {} : { files: terminalEvent.files };
  });

  return Script.of({ run });
});

export const layer = Layer.effect(Script, make);
