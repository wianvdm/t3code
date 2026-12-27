// oxlint-disable effecttsgo/node-builtin-import -- Effect has no process-group spawn or portable process-start reader.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeStream from "node:stream";
import * as NodeStringDecoder from "node:string_decoder";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { windowsPowerShellPath, windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

const MAX_LINE_CHARACTERS = 4 * 1024 * 1024;
const MAX_TAIL_LINES = 64;
const MAX_TAIL_CHARACTERS = 64 * 1024;
const KEPT_FIRST_ERROR_LINES = 16;
const KEPT_LAST_ERROR_LINES = 16;
const MAX_ERROR_LINE_CHARACTERS = 4 * 1024;
const ERROR_LINE_PATTERN = /^(?:fatal|error):/;
const EXITED_STREAM_QUIET_MS = 1_000;
const EXITED_STREAM_MAX_WAIT_MS = 5_000;
const OUTPUT_BUFFER_BYTES = 4 * 1024 * 1024;
// More than any pipe holds, so output this long after the exit is not the child's.
const EXITED_STREAM_MAX_BYTES = 4 * 1024 * 1024;
const NANOS_PER_MILLI = 1_000_000;
const START_TIME_COMMAND_TIMEOUT_MS = 15_000;
const START_TIME_OUTPUT_LIMIT = 64 * 1024;
const TASKKILL_TIMEOUT_MS = 10_000;
const LINUX_START_TICK_FIELD = 19;
const MILLIS_PER_SECOND = 1_000;

export interface TrackedChild {
  readonly pid: number;
  readonly startedAt: number;
}

export interface ProcessCommand<E, R> {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly idleLimit?: Duration.Input;
  readonly totalLimit?: Duration.Input;
  readonly onSpawn?: (child: TrackedChild) => Effect.Effect<void, E, R>;
  readonly onStdoutLine?: (line: string) => Effect.Effect<void, E, R>;
  readonly onStderrLine?: (line: string) => Effect.Effect<void, E, R>;
}

export interface ProcessResult {
  readonly exitCode: number;
  readonly signal?: NodeJS.Signals;
  readonly stdoutTail: ReadonlyArray<string>;
  readonly stderrTail: ReadonlyArray<string>;
  readonly errorLines: ReadonlyArray<string>;
}

export class ProcessSpawnError extends Schema.TaggedError<ProcessSpawnError>()(
  "ProcessSpawnError",
  {
    command: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to start ${this.command}.`;
  }
}

class ProcessStartTimeError extends Schema.TaggedError<ProcessStartTimeError>()(
  "ProcessStartTimeError",
  {
    pid: Schema.Number,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Could not read the start time of live process ${this.pid}.`;
  }
}

export class ProcessTimeoutError extends Schema.TaggedError<ProcessTimeoutError>()(
  "ProcessTimeoutError",
  {
    limit: Schema.Literals(["idle", "total"]),
    stderrTail: Schema.Array(Schema.String),
    errorLines: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `Process exceeded its ${this.limit} time limit.`;
  }
}

const errorTextOf = (line: string) => line.slice(0, MAX_ERROR_LINE_CHARACTERS);

const holdsInOrder = (lines: ReadonlyArray<string>, errorLines: ReadonlyArray<string>) => {
  let held = 0;
  for (const line of lines) {
    if (errorTextOf(line) === errorLines[held]) held++;
  }
  return held === errorLines.length;
};

export const failureLines = (result: {
  readonly stderrTail: ReadonlyArray<string>;
  readonly errorLines: ReadonlyArray<string>;
}): ReadonlyArray<string> => {
  const [firstError] = result.errorLines;
  if (firstError === undefined) return result.stderrTail;
  const firstErrorInTail = result.stderrTail.findIndex((line) => errorTextOf(line) === firstError);
  const fromFirstError = result.stderrTail.slice(firstErrorInTail);
  if (firstErrorInTail >= 0 && holdsInOrder(fromFirstError, result.errorLines)) {
    return fromFirstError;
  }
  const lastError = result.stderrTail.findLastIndex((line) => ERROR_LINE_PATTERN.test(line));
  return [...result.errorLines, ...result.stderrTail.slice(lastError + 1)];
};

const commandEnvironment = (
  inherited: NodeJS.ProcessEnv,
  overrides: Readonly<Record<string, string | undefined>> | undefined,
) => {
  const environment: NodeJS.ProcessEnv = { ...inherited, ...overrides };
  for (const [name, value] of Object.entries(overrides ?? {})) {
    if (value === undefined) delete environment[name];
  }
  environment.GIT_TERMINAL_PROMPT = "0";
  environment.LC_ALL = "C";
  return environment;
};

const execText = (
  command: string,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
): Promise<string> =>
  new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      command,
      [...args],
      {
        encoding: "utf8",
        env: commandEnvironment(environment, undefined),
        windowsHide: true,
        timeout: START_TIME_COMMAND_TIMEOUT_MS,
        maxBuffer: START_TIME_OUTPUT_LIMIT,
      },
      (error, stdout) => (error === null ? resolve(stdout) : reject(error)),
    );
  });

// btime follows the wall clock, so a clock step changes startedAt of the same process.
const readLinuxStartedAt = async (pid: number, environment: NodeJS.ProcessEnv) => {
  const [stat, boot, ticksText] = await Promise.all([
    NodeFS.promises.readFile(`/proc/${pid}/stat`, "utf8"),
    NodeFS.promises.readFile("/proc/stat", "utf8"),
    execText("getconf", ["CLK_TCK"], environment),
  ]);
  const fields = stat
    .slice(stat.lastIndexOf(")") + 2)
    .trim()
    .split(/\s+/);
  const startTicks = Number(fields[LINUX_START_TICK_FIELD]);
  const bootSeconds = Number(/^btime\s+(\d+)$/m.exec(boot)?.[1]);
  const ticksPerSecond = Number(ticksText.trim());
  if (!Number.isFinite(startTicks) || !Number.isFinite(bootSeconds) || ticksPerSecond <= 0) {
    throw new Error("Linux process start time could not be parsed.");
  }
  return Math.round(
    bootSeconds * MILLIS_PER_SECOND + (startTicks * MILLIS_PER_SECOND) / ticksPerSecond,
  );
};

const readDarwinStartedAt = async (pid: number, environment: NodeJS.ProcessEnv) => {
  const output = await execText("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
    ...environment,
    TZ: "UTC",
  });
  const start = output.trim();
  if (start.length === 0) return null;
  const startedAt = Date.parse(`${start} UTC`);
  if (!Number.isFinite(startedAt)) throw new Error("macOS process start time could not be parsed.");
  return startedAt;
};

const readWindowsStartedAt = async (pid: number, environment: NodeJS.ProcessEnv) => {
  // Get-Process hides the start time of another user's process; Win32_Process does not.
  const script = [
    `$started = (Get-Process -Id ${pid} -ErrorAction Stop).StartTime`,
    `if ($null -eq $started) { $started = (Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}' -ErrorAction Stop).CreationDate }`,
    "$started.ToUniversalTime().ToString('o')",
  ].join("; ");
  const output = await execText(
    windowsPowerShellPath(environment),
    ["-NoProfile", "-NonInteractive", "-Command", script],
    environment,
  );
  const startedAt = Date.parse(output.trim());
  if (!Number.isFinite(startedAt))
    throw new Error("Windows process start time could not be parsed.");
  return startedAt;
};

const readProcessStartedAt = (
  pid: number,
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
): Promise<number | null> => {
  if (platform === "linux") return readLinuxStartedAt(pid, environment);
  if (platform === "darwin") return readDarwinStartedAt(pid, environment);
  if (platform === "win32") return readWindowsStartedAt(pid, environment);
  return Promise.reject(new Error(`Process start times are unsupported on ${platform}.`));
};

const processExists = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return typeof error === "object" && error !== null && "code" in error && error.code === "EPERM";
  }
};

export const processStartedAt = Effect.fn("ProcessRunner.processStartedAt")(function* (
  pid: number,
) {
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  return yield* Effect.tryPromise({
    try: () => readProcessStartedAt(pid, platform, environment),
    catch: (cause) => new ProcessStartTimeError({ pid, cause }),
  }).pipe(Effect.catch((error) => (processExists(pid) ? Effect.die(error) : Effect.succeed(null))));
});

interface BoundedLines {
  readonly lines: string[];
  characters: number;
}

interface OutputState {
  readonly stdout: BoundedLines;
  readonly stderr: BoundedLines;
  readonly errorLines: string[];
}

const makeBoundedLines = (): BoundedLines => ({ lines: [], characters: 0 });

const appendTail = (tail: BoundedLines, line: string) => {
  tail.lines.push(line);
  tail.characters += line.length + 1;
  while (
    tail.lines.length > MAX_TAIL_LINES ||
    (tail.lines.length > 1 && tail.characters > MAX_TAIL_CHARACTERS)
  ) {
    const removed = tail.lines.shift();
    if (removed === undefined) break;
    tail.characters -= removed.length + 1;
  }
  if (tail.characters <= MAX_TAIL_CHARACTERS) return;
  const last = tail.lines[0];
  if (last === undefined) return;
  const excess = tail.characters - MAX_TAIL_CHARACTERS;
  tail.lines[0] = last.slice(excess);
  tail.characters -= excess;
};

const recordLine = (state: OutputState, stream: "stdout" | "stderr", line: string) => {
  appendTail(state[stream], line);
  if (!ERROR_LINE_PATTERN.test(line)) return;
  state.errorLines.push(errorTextOf(line));
  if (state.errorLines.length <= KEPT_FIRST_ERROR_LINES + KEPT_LAST_ERROR_LINES) return;
  state.errorLines.splice(KEPT_FIRST_ERROR_LINES, 1);
};

// The unterminated line stays in parts: searching a growing string per chunk is quadratic.
interface LineBuffer {
  parts: string[];
  characters: number;
}

// One read can hold a whole buffer, so a line that ends inside it can exceed the maximum too.
const pushBoundedLine = (lines: string[], line: string) => {
  let rest = line;
  while (rest.length > MAX_LINE_CHARACTERS) {
    lines.push(rest.slice(0, MAX_LINE_CHARACTERS));
    rest = rest.slice(MAX_LINE_CHARACTERS);
  }
  lines.push(rest);
};

const takeCompleteLines = (buffer: LineBuffer, text: string): string[] => {
  buffer.parts.push(text);
  buffer.characters += text.length;
  if (!text.includes("\n") && buffer.characters < MAX_LINE_CHARACTERS) return [];
  let pending = buffer.parts.join("");
  const lines: string[] = [];
  let lineStart = 0;
  let newline = pending.indexOf("\n", pending.length - text.length);
  while (newline >= 0) {
    const line = pending.slice(lineStart, newline);
    pushBoundedLine(lines, line.endsWith("\r") ? line.slice(0, -1) : line);
    lineStart = newline + 1;
    newline = pending.indexOf("\n", lineStart);
  }
  pending = pending.slice(lineStart);
  while (pending.length >= MAX_LINE_CHARACTERS) {
    lines.push(pending.slice(0, MAX_LINE_CHARACTERS));
    pending = pending.slice(MAX_LINE_CHARACTERS);
  }
  buffer.parts = [pending];
  buffer.characters = pending.length;
  return lines;
};

const takeFinalLine = (buffer: LineBuffer, decoder: NodeStringDecoder.StringDecoder) => {
  const lines = takeCompleteLines(buffer, decoder.end());
  const rest = buffer.parts.join("");
  if (rest.length > 0) lines.push(rest);
  buffer.parts = [];
  buffer.characters = 0;
  return lines;
};

type SpawnedChild = NodeChildProcess.ChildProcess & {
  readonly pid: number;
  readonly stdout: NodeStream.Readable;
  readonly stderr: NodeStream.Readable;
};

interface StartedChild {
  readonly child: SpawnedChild;
  readonly stdout: NodeStream.PassThrough;
  readonly stderr: NodeStream.PassThrough;
}

const ignoreStreamError = () => undefined;

// Reading must not wait for line delivery, and Node's exit flush discards unread output.
const bufferOutput = (source: NodeStream.Readable | null) => {
  const buffered = new NodeStream.PassThrough({ readableHighWaterMark: OUTPUT_BUFFER_BYTES });
  if (source === null) return buffered;
  // The reader rethrows the error; this covers the time before it starts.
  buffered.on("error", ignoreStreamError);
  source.once("error", (error) => buffered.destroy(error));
  source.pipe(buffered);
  return buffered;
};

const startChild = (
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
  environment: NodeJS.ProcessEnv,
  isWindows: boolean,
) =>
  new Promise<StartedChild>((resolve, reject) => {
    const child = NodeChildProcess.spawn(command, [...args], {
      cwd,
      env: environment,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      detached: !isWindows,
      windowsHide: true,
    });
    const stdout = bufferOutput(child.stdout);
    const stderr = bufferOutput(child.stderr);
    child.once("error", reject);
    child.once("spawn", () => {
      if (child.pid === undefined || child.stdout === null || child.stderr === null) {
        reject(new Error("The child has no pid or output pipes."));
        return;
      }
      resolve({ child: child as SpawnedChild, stdout, stderr });
    });
  });

const childHasExited = (child: SpawnedChild) =>
  child.exitCode !== null || child.signalCode !== null;

const childIsAlive = (child: SpawnedChild) => !childHasExited(child) && processExists(child.pid);

const killProcessTree = (child: SpawnedChild, isWindows: boolean, environment: NodeJS.ProcessEnv) =>
  new Promise<void>((resolve) => {
    const killLeader = () => {
      try {
        // Windows reuses pids, so kill through the child's handle, a no-op once it has exited.
        if (isWindows) child.kill("SIGKILL");
        else process.kill(-child.pid, "SIGKILL");
      } catch {
        // The process already exited.
      }
      resolve();
    };
    if (!isWindows) {
      killLeader();
      return;
    }
    const taskkill = NodeChildProcess.spawn(
      windowsSystem32Path(environment, "taskkill.exe"),
      ["/PID", String(child.pid), "/T", "/F"],
      { stdio: "ignore", windowsHide: true, timeout: TASKKILL_TIMEOUT_MS },
    );
    taskkill.once("error", killLeader);
    taskkill.once("close", (code) => (code === 0 ? resolve() : killLeader()));
  });

const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const isWindows = platform === "win32";
  const environment = yield* HostProcess.Environment;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const clock = yield* Clock.Clock;
  const nowMillis = () => Number(clock.currentTimeNanosUnsafe()) / NANOS_PER_MILLI;

  // A process the child left behind can hold a pipe open and write to it for as long as it runs.
  const stopReadingAfterExit = (
    child: SpawnedChild,
    source: NodeStream.Readable,
    buffered: NodeStream.PassThrough,
  ) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        let timer: Fiber.Fiber<void> | undefined;
        let timerStartedAt = 0;
        // Only time in which the buffer accepted output counts against the budget.
        let budgetMs = EXITED_STREAM_MAX_WAIT_MS;
        let bytesSinceExit = 0;
        let stopped = false;
        const disarm = () => {
          if (timer === undefined) return;
          timer.interruptUnsafe();
          timer = undefined;
          budgetMs -= nowMillis() - timerStartedAt;
        };
        const stop = () => {
          disarm();
          stopped = true;
          source.unpipe(buffered);
          buffered.end();
          source.destroy();
        };
        const arm = () => {
          disarm();
          if (stopped || !childHasExited(child) || buffered.writableNeedDrain) return;
          timerStartedAt = nowMillis();
          timer = runFork(
            Effect.sleep(Math.max(0, Math.min(EXITED_STREAM_QUIET_MS, budgetMs))).pipe(
              Effect.andThen(Effect.sync(stop)),
            ),
          );
        };
        const onData = (chunk: Buffer) => {
          if (stopped || !childHasExited(child)) return;
          bytesSinceExit += chunk.length;
          disarm();
          // A timer could lose to a writer that never pauses, so a spent budget stops at once.
          if (budgetMs <= 0 || bytesSinceExit >= EXITED_STREAM_MAX_BYTES) return stop();
          arm();
        };
        source.on("data", onData);
        buffered.on("drain", arm);
        child.once("exit", arm);
        arm();
        return () => {
          disarm();
          stopped = true;
          source.off("data", onData);
          buffered.off("drain", arm);
          child.off("exit", arm);
        };
      }),
      (release) => Effect.sync(release),
    );

  const consumeOutput = Effect.fn("ProcessRunner.consumeOutput")(function* <E, R>(input: {
    readonly stream: "stdout" | "stderr";
    readonly output: NodeStream.Readable;
    readonly state: OutputState;
    readonly onLine: ((line: string) => Effect.Effect<void, E, R>) | undefined;
    readonly onDeliveryStart: () => void;
    readonly onDeliveryEnd: () => void;
    readonly spawnError: (cause: unknown) => ProcessSpawnError;
  }) {
    const decoder = new NodeStringDecoder.StringDecoder("utf8");
    const buffer: LineBuffer = { parts: [], characters: 0 };
    // Per-chunk delivery stays in the enclosing process run's span.
    const deliver = Effect.fnUntraced(
      function* (lines: ReadonlyArray<string>) {
        input.onDeliveryStart();
        yield* Effect.forEach(
          lines,
          (line) => {
            recordLine(input.state, input.stream, line);
            return input.onLine?.(line) ?? Effect.void;
          },
          { discard: true },
        );
      },
      Effect.ensuring(Effect.sync(() => input.onDeliveryEnd())),
    );
    const readable = Stream.fromAsyncIterable(input.output, input.spawnError);
    yield* readable.pipe(
      Stream.runForEach((chunk) =>
        deliver(takeCompleteLines(buffer, decoder.write(Buffer.from(chunk)))),
      ),
    );
    yield* deliver(takeFinalLine(buffer, decoder));
  });

  const run = Effect.fn("ProcessRunner.run")(function* <E, R>(command: ProcessCommand<E, R>) {
    const env = commandEnvironment(environment, command.env);
    const resolved = yield* resolveSpawnCommand(command.command, command.args, {
      env,
      bypassNpmShim: true,
    });
    const spawnError = (cause: unknown) =>
      new ProcessSpawnError({ command: command.command, cause });
    if (resolved.shell) {
      return yield* spawnError(
        new Error(`${command.command} resolves to a Windows shim that needs a shell.`),
      );
    }

    return yield* Effect.scoped(
      Effect.gen(function* () {
        const { child, ...output } = yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () => startChild(resolved.command, resolved.args, command.cwd, env, isWindows),
            catch: spawnError,
          }),
          ({ child }, exit) =>
            Effect.promise(async () => {
              // POSIX grandchildren stay in the group: only a clean run and exit code 0 spare them.
              // Windows has no group: what an exited child left behind lives on, because a kill by
              // its reused pid could hit a stranger.
              const spared =
                childHasExited(child) &&
                (isWindows || (Exit.isSuccess(exit) && child.exitCode === 0));
              if (!spared) await killProcessTree(child, isWindows, environment);
              // A pipe holder that survived the kill must not keep the streams open.
              child.stdout.destroy();
              child.stderr.destroy();
            }),
        );
        const state: OutputState = {
          stdout: makeBoundedLines(),
          stderr: makeBoundedLines(),
          errorLines: [],
        };
        const timeout = yield* Deferred.make<never, ProcessTimeoutError>();
        const exit = yield* Deferred.make<number, ProcessSpawnError>();
        let idleTimer: Fiber.Fiber<void> | undefined;
        let totalTimer: Fiber.Fiber<void> | undefined;
        let deliveriesRunning = 0;
        let timedOut = false;
        const failTimeout = (limit: "idle" | "total") => {
          if (timedOut) return;
          timedOut = true;
          Deferred.doneUnsafe(
            timeout,
            Exit.fail(
              new ProcessTimeoutError({
                limit,
                stderrTail: [...state.stderr.lines],
                errorLines: [...state.errorLines],
              }),
            ),
          );
        };
        const durationMillis = (input: Duration.Input) =>
          Duration.toMillis(Duration.fromInputUnsafe(input));
        const startIdleTimer = () => {
          if (command.idleLimit === undefined || deliveriesRunning > 0 || timedOut) return;
          idleTimer?.interruptUnsafe();
          const millis = durationMillis(command.idleLimit);
          if (!Number.isFinite(millis)) return;
          idleTimer = runFork(
            Effect.sleep(millis).pipe(Effect.andThen(Effect.sync(() => failTimeout("idle")))),
          );
        };
        const onDeliveryStart = () => {
          deliveriesRunning++;
          idleTimer?.interruptUnsafe();
        };
        const onDeliveryEnd = () => {
          deliveriesRunning--;
          startIdleTimer();
        };
        yield* Effect.sync(() => {
          child.once("error", (cause) => Deferred.doneUnsafe(exit, Exit.fail(spawnError(cause))));
          child.once("exit", (code) => Deferred.doneUnsafe(exit, Exit.succeed(code ?? -1)));
          if (command.totalLimit !== undefined) {
            const millis = durationMillis(command.totalLimit);
            if (Number.isFinite(millis)) {
              totalTimer = runFork(
                Effect.sleep(millis).pipe(Effect.andThen(Effect.sync(() => failTimeout("total")))),
              );
            }
          }
          if (childHasExited(child)) {
            Deferred.doneUnsafe(exit, Exit.succeed(child.exitCode ?? -1));
          }
        });
        yield* stopReadingAfterExit(child, child.stdout, output.stdout);
        yield* stopReadingAfterExit(child, child.stderr, output.stderr);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            idleTimer?.interruptUnsafe();
            totalTimer?.interruptUnsafe();
          }),
        );
        const execute = Effect.gen(function* () {
          if (command.onSpawn !== undefined && !childHasExited(child)) {
            const startedAt = yield* Effect.tryPromise({
              try: () => readProcessStartedAt(child.pid, platform, env),
              catch: spawnError,
            }).pipe(
              Effect.catch((cause) =>
                childIsAlive(child) ? Effect.fail(cause) : Effect.succeed(null),
              ),
            );
            if (startedAt === null && childIsAlive(child)) {
              return yield* spawnError(new Error("The live child's start time could not be read."));
            }
            if (startedAt !== null && !childHasExited(child)) {
              yield* command.onSpawn({ pid: child.pid, startedAt });
            }
          }
          startIdleTimer();
          yield* Effect.all(
            [
              Deferred.await(exit),
              consumeOutput({
                stream: "stdout",
                output: output.stdout,
                state,
                onLine: command.onStdoutLine,
                onDeliveryStart,
                onDeliveryEnd,
                spawnError,
              }),
              consumeOutput({
                stream: "stderr",
                output: output.stderr,
                state,
                onLine: command.onStderrLine,
                onDeliveryStart,
                onDeliveryEnd,
                spawnError,
              }),
            ],
            { concurrency: "unbounded", discard: true },
          );
          const exitCode = yield* Deferred.await(exit);
          return {
            exitCode,
            ...(child.signalCode === null ? {} : { signal: child.signalCode }),
            stdoutTail: [...state.stdout.lines],
            stderrTail: [...state.stderr.lines],
            errorLines: [...state.errorLines],
          } satisfies ProcessResult;
        });

        return yield* Effect.raceFirst(execute, Deferred.await(timeout));
      }),
    );
  });

  return ProcessRunner.of({ run });
});

export class ProcessRunner extends Context.Service<
  ProcessRunner,
  {
    readonly run: <E, R>(
      command: ProcessCommand<E, R>,
    ) => Effect.Effect<ProcessResult, ProcessSpawnError | ProcessTimeoutError | E, R>;
  }
>()("t3/plusplus/upstreamMerge/process/ProcessRunner") {}

export const layer = Layer.effect(ProcessRunner, make);
