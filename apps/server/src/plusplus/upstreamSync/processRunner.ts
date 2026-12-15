// oxlint-disable effecttsgo/node-builtin-import -- effect has no process-group spawn; the child must be killed with its whole tree.
import * as NodeChildProcess from "node:child_process";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

const OUTPUT_TAIL_LIMIT = 64 * 1024;
export const FULL_STDOUT_LIMIT_BYTES = 16 * 1024 * 1024;

export interface ProcessCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  /** Added over the inherited environment. */
  readonly env?: Readonly<Record<string, string>>;
  readonly stdoutRetention?: "full";
}

export interface ProcessResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  /** Set when `stdoutRetention: "full"` hit FULL_STDOUT_LIMIT_BYTES; `stdout` then holds only the part before the cap. */
  readonly stdoutTruncated?: true;
}

export interface RunningProcess {
  readonly pid: number;
  readonly result: Effect.Effect<ProcessResult>;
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

export class ProcessRunner extends Context.Service<
  ProcessRunner,
  {
    /** The child is killed with its whole tree when the scope closes before it exits. */
    readonly spawn: (
      command: ProcessCommand,
    ) => Effect.Effect<RunningProcess, ProcessSpawnError, Scope.Scope>;
  }
>()("t3/plusplus/upstreamSync/processRunner") {}

/** Never runs through a shell: a Windows shim that would need one fails to start instead. */
export const resolveProcessCommand = Effect.fn("ProcessRunner.resolveCommand")(function* (
  command: ProcessCommand,
) {
  const resolved = yield* resolveSpawnCommand(command.command, command.args, {
    bypassNpmShim: true,
  });
  if (!resolved.shell) return resolved;
  return yield* new ProcessSpawnError({
    command: command.command,
    cause: new Error(`${command.command} resolves to a Windows shim that needs a shell to run.`),
  });
});

const appendTail = (current: string, chunk: string): string => {
  const next = current + chunk;
  return next.length > OUTPUT_TAIL_LIMIT ? next.slice(next.length - OUTPUT_TAIL_LIMIT) : next;
};

const collectResult = (
  child: NodeChildProcess.ChildProcess,
  stdoutRetention: "full" | undefined,
): Promise<ProcessResult> =>
  new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stdoutTruncated = false;
    // Decoding on the stream keeps a multibyte character split across chunks intact.
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdoutRetention !== "full") {
        stdout = appendTail(stdout, chunk);
        return;
      }
      if (stdoutTruncated) return;
      const chunkBytes = Buffer.byteLength(chunk);
      if (stdoutBytes + chunkBytes > FULL_STDOUT_LIMIT_BYTES) {
        stdoutTruncated = true;
        return;
      }
      stdoutBytes += chunkBytes;
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => (stderr = appendTail(stderr, chunk)));
    child.once("error", (error) => resolve({ exitCode: -1, stdout, stderr: error.message }));
    child.once("close", (code) =>
      resolve({
        exitCode: code ?? -1,
        stdout,
        stderr,
        ...(stdoutTruncated ? { stdoutTruncated: true as const } : {}),
      }),
    );
  });

const make = Effect.gen(function* () {
  const isWindows = (yield* HostProcess.Platform) === "win32";
  const environment = yield* HostProcess.Environment;

  const killProcessTree = (pid: number): Promise<void> =>
    new Promise((resolve) => {
      const killLeader = () => {
        try {
          process.kill(isWindows ? pid : -pid, "SIGKILL");
        } catch {
          // The process already exited.
        }
        resolve();
      };
      if (!isWindows) return killLeader();
      const taskkill = NodeChildProcess.spawn(
        windowsSystem32Path(environment, "taskkill.exe"),
        ["/PID", String(pid), "/T", "/F"],
        { stdio: "ignore", windowsHide: true },
      );
      taskkill.once("error", killLeader);
      taskkill.once("close", (code) => (code === 0 ? resolve() : killLeader()));
    });

  const startChild = (command: ProcessCommand) =>
    new Promise<NodeChildProcess.ChildProcess & { readonly pid: number }>((resolve, reject) => {
      const child = NodeChildProcess.spawn(command.command, [...command.args], {
        cwd: command.cwd,
        env: { ...environment, ...command.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        // A POSIX process group lets the kill reach git's own children; Windows uses taskkill /T.
        detached: !isWindows,
        windowsHide: true,
      });
      child.once("error", reject);
      child.once("spawn", () => {
        if (child.pid === undefined) return reject(new Error("The child has no pid."));
        resolve(child as NodeChildProcess.ChildProcess & { readonly pid: number });
      });
    });

  const spawn = Effect.fn("ProcessRunner.spawn")(function* (command: ProcessCommand) {
    const resolved = yield* resolveProcessCommand(command);
    // Acquisition is uninterruptible, so an interrupt while the child starts still reaches the release.
    const running = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: async () => {
          const child = await startChild({
            ...resolved,
            cwd: command.cwd,
            ...(command.env === undefined ? {} : { env: command.env }),
          });
          const tracked = {
            child,
            result: collectResult(child, command.stdoutRetention),
            exited: false,
          };
          void tracked.result.then(() => (tracked.exited = true));
          return tracked;
        },
        catch: (cause) => new ProcessSpawnError({ command: command.command, cause }),
      }),
      ({ child, exited }) =>
        exited ? Effect.void : Effect.promise(() => killProcessTree(child.pid)),
    );
    return {
      pid: running.child.pid,
      result: Effect.promise(() => running.result),
    } satisfies RunningProcess;
  });

  return ProcessRunner.of({ spawn });
});

export const layer = Layer.effect(ProcessRunner, make);
