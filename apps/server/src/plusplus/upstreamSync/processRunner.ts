// @effect-diagnostics nodeBuiltinImport:off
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

export interface ProcessCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
}

export interface ProcessResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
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
    /** Takes the captured PID, never a name, so it cannot hit an unrelated process. */
    readonly killTree: (pid: number) => Effect.Effect<void>;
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

const collectResult = (child: NodeChildProcess.ChildProcess): Promise<ProcessResult> =>
  new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => (stdout = appendTail(stdout, chunk.toString())));
    child.stderr?.on("data", (chunk: Buffer) => (stderr = appendTail(stderr, chunk.toString())));
    child.once("error", (error) => resolve({ exitCode: -1, stdout, stderr: error.message }));
    child.once("close", (code) => resolve({ exitCode: code ?? -1, stdout, stderr }));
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
        env: { ...environment, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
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
    const child = yield* Effect.tryPromise({
      try: () => startChild({ ...resolved, cwd: command.cwd }),
      catch: (cause) => new ProcessSpawnError({ command: command.command, cause }),
    });
    const result = collectResult(child);
    let exited = false;
    void result.then(() => (exited = true));
    yield* Effect.addFinalizer(() =>
      exited ? Effect.void : Effect.promise(() => killProcessTree(child.pid)),
    );
    return { pid: child.pid, result: Effect.promise(() => result) } satisfies RunningProcess;
  });

  const killTree = Effect.fn("ProcessRunner.killTree")(function* (pid: number) {
    yield* Effect.promise(() => killProcessTree(pid));
  });

  return ProcessRunner.of({ spawn, killTree });
});

export const layer = Layer.effect(ProcessRunner, make);
