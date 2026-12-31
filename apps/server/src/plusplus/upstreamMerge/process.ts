// oxlint-disable effecttsgo/node-builtin-import -- Effect has no process-group spawn or portable process-start reader.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import * as NodeStringDecoder from "node:string_decoder";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand, SpawnExecutableResolution } from "@t3tools/shared/shell";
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
// PowerShell alone can take more than 15 seconds to start while the checks fill the machine.
const START_TIME_COMMAND_TIMEOUT_MS = 60_000;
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

/** Why a command did not start, which names the file when a wrapper was refused. */
export const spawnCause = ({ cause }: ProcessSpawnError) =>
  cause instanceof Error ? cause.message : String(cause);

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

class WrapperError extends Schema.TaggedError<WrapperError>()("WrapperError", {
  wrapperPath: Schema.String,
  problem: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `${this.wrapperPath} ${this.problem}`;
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

const isForeignPackageBin = (entry: string, cwd: string, platform: NodeJS.Platform) => {
  const path = platform === "win32" ? NodePath.win32 : NodePath.posix;
  const normalized = platform === "win32" ? entry.trim().replace(/^"+|"+$/g, "") : entry;
  const bin = path.resolve(cwd, normalized);
  const name = (value: string) =>
    platform === "win32" ? path.basename(value).toLowerCase() : path.basename(value);
  if (name(bin) !== ".bin" || name(path.dirname(bin)) !== "node_modules") return false;
  const workspace = path.dirname(path.dirname(bin));
  const relative = path.relative(workspace, path.resolve(cwd));
  return relative !== "" && (path.isAbsolute(relative) || relative.split(path.sep)[0] === "..");
};

const withoutForeignPackageBins = (value: string, cwd: string, platform: NodeJS.Platform) => {
  const delimiter = platform === "win32" ? ";" : ":";
  const entries = value.split(delimiter);
  const kept = entries.filter((entry) => !isForeignPackageBin(entry, cwd, platform));
  return kept.length === entries.length ? value : kept.join(delimiter);
};

const commandEnvironment = (
  inherited: NodeJS.ProcessEnv,
  overrides: Readonly<Record<string, string | undefined>> | undefined,
  cwd?: string,
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
) => {
  const environment: NodeJS.ProcessEnv = { ...inherited, ...overrides };
  for (const [name, value] of Object.entries(overrides ?? {})) {
    if (value === undefined) delete environment[name];
  }
  for (const [name, value] of Object.entries(environment)) {
    const isPath = platform === "win32" ? name.toUpperCase() === "PATH" : name === "PATH";
    if (cwd !== undefined && value !== undefined && isPath) {
      environment[name] = withoutForeignPackageBins(value, cwd, platform);
    }
  }
  environment.GIT_TERMINAL_PROMPT = "0";
  environment.LC_ALL = "C";
  return environment;
};

// The .cmd files that pnpm's and npm's cmd-shim write. Anything else is refused: a line that is
// only nearly the same can start another file.
const WRAPPER_RUN = /"%(?:~dp0|dp0%)\\([^"%\n]+)" +%\*$/gm;
const WRAPPER_NODE_PATH =
  /^@IF NOT DEFINED NODE_PATH \(\n {2}@SET "NODE_PATH=([^"%\n]*)"\n\) ELSE \(\n {2}@SET "NODE_PATH=([^"%\n]*;%NODE_PATH%)"\n\)\n/m;
const NPM_WRAPPER_HEAD = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
];
const NODE_WRAPPER_SHAPES = [
  [
    "@SETLOCAL",
    '@IF EXIST "%~dp0\\node.exe" (',
    '  "%~dp0\\node.exe"  <run>',
    ") ELSE (",
    "  @SET PATHEXT=%PATHEXT:;.JS;=;%",
    "  node  <run>",
    ")",
  ],
  [
    ...NPM_WRAPPER_HEAD,
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ") ELSE (",
    '  SET "_prog=node"',
    "  SET PATHEXT=%PATHEXT:;.JS;=;%",
    ")",
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  <run>',
  ],
].map((lines) => lines.join("\n"));
const EXE_WRAPPER_SHAPES = [
  ["@SETLOCAL", "@<run>"],
  [...NPM_WRAPPER_HEAD, "<run>"],
].map((lines) => lines.join("\n"));

interface Wrapper {
  readonly runner: "node" | "exe";
  // Relative to the wrapper's folder.
  readonly target: string;
  readonly nodePath?: { readonly unset: string; readonly set: string };
}

/** @public */
export const parseWrapper = (content: string): Wrapper | undefined => {
  const lines = content
    .split(/\r?\n/)
    .filter((line) => line.length > 0)
    .join("\n");
  const [, unset, set] = WRAPPER_NODE_PATH.exec(lines) ?? [];
  const body = lines.replace(WRAPPER_NODE_PATH, "");
  const target = body.matchAll(WRAPPER_RUN).next().value?.[1];
  if (target === undefined) return undefined;
  const shape = body.replace(WRAPPER_RUN, (run, path) => (path === target ? "<run>" : run));
  const nodePath = unset === undefined || set === undefined ? {} : { nodePath: { unset, set } };
  if (NODE_WRAPPER_SHAPES.includes(shape)) return { runner: "node", target, ...nodePath };
  if (!EXE_WRAPPER_SHAPES.includes(shape) || !/\.exe$/i.test(target)) return undefined;
  return { runner: "exe", target, ...nodePath };
};

const isFile = (path: string) =>
  NodeFS.statSync(path, { throwIfNoEntry: false })?.isFile() === true;

// A wrapper in node_modules/.bin reaches its packages; any other stays in its own folder.
const wrapperRoot = (folder: string) => {
  const parent = NodePath.win32.dirname(folder);
  const isPackageBin =
    NodePath.win32.basename(folder).toLowerCase() === ".bin" &&
    NodePath.win32.basename(parent).toLowerCase() === "node_modules";
  return isPackageBin ? parent : folder;
};

const isInside = (root: string, path: string) => {
  const relative = NodePath.win32.relative(root, path);
  return !NodePath.win32.isAbsolute(relative) && relative.split("\\")[0] !== "..";
};

/** @public */
export const isOwnTarget = (wrapperPath: string, target: string) =>
  isInside(wrapperRoot(NodePath.win32.dirname(wrapperPath)), target);

const readWrapper = Effect.fnUntraced(function* (wrapperPath: string) {
  const refuse = (problem: string, cause?: unknown) =>
    new WrapperError({ wrapperPath, problem, cause });
  const content = yield* Effect.try({
    try: () => NodeFS.readFileSync(wrapperPath, "utf8"),
    catch: (cause) => refuse("could not be read.", cause),
  });
  const wrapper = parseWrapper(content);
  if (wrapper === undefined) return yield* refuse("has an unknown shape.");
  const folder = NodePath.win32.dirname(wrapperPath);
  const target = NodePath.win32.resolve(folder, wrapper.target);
  if (!isOwnTarget(wrapperPath, target)) {
    return yield* refuse(`points outside its folder: ${target}`);
  }
  if (!isFile(target)) return yield* refuse(`points at a missing file: ${target}`);
  return { ...wrapper, target, folder };
});

// Windows variable names ignore case, which a copied environment object does not.
const withNodePath = (environment: NodeJS.ProcessEnv, nodePath: Wrapper["nodePath"]) => {
  if (nodePath === undefined) return environment;
  const entries = Object.entries(environment);
  const isNodePath = ([name]: [string, unknown]) => name.toUpperCase() === "NODE_PATH";
  const current = entries.find(isNodePath)?.[1];
  const value = current ? nodePath.set.replace("%NODE_PATH%", () => current) : nodePath.unset;
  return {
    ...Object.fromEntries(entries.filter((entry) => !isNodePath(entry))),
    NODE_PATH: value,
  };
};

const wrapperLaunch = Effect.fnUntraced(function* (
  command: { readonly command: string; readonly args: ReadonlyArray<string> },
  environment: NodeJS.ProcessEnv,
) {
  const resolveExecutable = yield* SpawnExecutableResolution;
  const find = (name: string) =>
    Effect.promise(async () => resolveExecutable(name, "win32", environment));
  const wrapperPath = NodePath.win32.resolve((yield* find(command.command)) ?? command.command);
  const wrapper = yield* readWrapper(wrapperPath);
  const env = withNodePath(environment, wrapper.nodePath);
  if (wrapper.runner === "exe") return { command: wrapper.target, args: command.args, env };
  const ownNode = NodePath.win32.join(wrapper.folder, "node.exe");
  const node = isFile(ownNode) ? ownNode : yield* find("node.exe");
  if (node === undefined) {
    return yield* new WrapperError({ wrapperPath, problem: "needs node.exe, and PATH has none." });
  }
  return { command: node, args: [wrapper.target, ...command.args], env };
});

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
    const env = commandEnvironment(environment, command.env, command.cwd, platform);
    const resolved = yield* resolveSpawnCommand(command.command, command.args, { env });
    const spawnError = (cause: unknown) =>
      new ProcessSpawnError({ command: command.command, cause });
    // A shell would parse the arguments again, so a .cmd wrapper is read and its program started.
    const launch = resolved.shell
      ? yield* wrapperLaunch(command, env).pipe(Effect.mapError(spawnError))
      : { ...resolved, env };

    return yield* Effect.scoped(
      Effect.gen(function* () {
        const { child, ...output } = yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () => startChild(launch.command, launch.args, command.cwd, launch.env, isWindows),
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
