// oxlint-disable effecttsgo/node-builtin-import -- Real processes and sockets show what is still alive.
import * as NodeChildProcess from "node:child_process";
import * as NodeDiagnosticsChannel from "node:diagnostics_channel";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { Script as ScriptService } from "./modules.ts";
import * as Process from "./process.ts";
import * as Script from "./script.ts";

const NODE = process.execPath;
const IS_WINDOWS = HostProcess.Platform.defaultValue() === "win32";
const LARGE_STDOUT_LINES = (17 * 1024 * 1024) / (32 * 1024);
const MAX_TAIL_LINES = 64;
const MAX_TAIL_CHARACTERS = 64 * 1024;
const KEPT_ERROR_LINES = 16;
const EMITTED_ERROR_LINES = 80;
const MAX_LINE_CHARACTERS = 4 * 1024 * 1024;
const ENDLESS_LINE_CHARACTERS = MAX_LINE_CHARACTERS + 1024 * 1024;

type TestOptions<E = never> = Omit<Process.ProcessCommand<E, never>, "command" | "args" | "cwd">;

const runNode = <E = never>(source: string, options: TestOptions<E> = {}) =>
  Effect.gen(function* () {
    const runner = yield* Process.ProcessRunner;
    return yield* runner.run({
      command: NODE,
      args: ["-e", source],
      cwd: process.cwd(),
      ...options,
    });
  });

const provideRunner = <A, E, R>(effect: Effect.Effect<A, E, R | Process.ProcessRunner>) =>
  effect.pipe(Effect.provide(Process.layer));

// Also resumes for a child that exited before the listener.
const childExit = (child: NodeChildProcess.ChildProcess) =>
  Effect.callback<void>((resume) => {
    child.once("exit", () => resume(Effect.void));
    if (child.exitCode !== null || child.signalCode !== null) resume(Effect.void);
  });

const stopChild = (child: NodeChildProcess.ChildProcess) =>
  Effect.suspend(() => {
    child.kill();
    return childExit(child);
  });

const spawnLiveChild = Effect.acquireRelease(
  Effect.promise(
    () =>
      new Promise<{ child: NodeChildProcess.ChildProcess; pid: number }>((resolve, reject) => {
        const child = NodeChildProcess.spawn(NODE, ["-e", "setInterval(() => {}, 1000)"], {
          stdio: "ignore",
        });
        child.once("error", reject);
        child.once("spawn", () => {
          if (child.pid !== undefined) return resolve({ child, pid: child.pid });
          child.kill();
          reject(new Error("The test child has no pid."));
        });
      }),
  ),
  ({ child }) => stopChild(child),
);

// The self-exit only covers a tree the runner failed to kill.
const holdSocketSource = (port: number) =>
  `require("node:net").connect(${port}, "127.0.0.1"); setTimeout(() => process.exit(), 300000);`;

const treeSource = (port: number, grandchildOptions: NodeChildProcess.SpawnOptions = {}) =>
  `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(holdSocketSource(port))}], ${JSON.stringify({ ...grandchildOptions, stdio: ["ignore", "pipe", "pipe"] })}); ${holdSocketSource(port)} console.log("ready");`;

const listen = (onConnection: (socket: NodeNet.Socket) => void) =>
  Effect.gen(function* () {
    const server = NodeNet.createServer((socket) => {
      // A killed process may reset its connection, which still ends in "close".
      socket.on("error", () => undefined);
      socket.resume();
      onConnection(socket);
    });
    yield* Effect.acquireRelease(
      Effect.promise(
        () => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve())),
      ),
      () => Effect.sync(() => void server.close()),
    );
    return (server.address() as NodeNet.AddressInfo).port;
  });

const acceptSocket = Effect.gen(function* () {
  const accepted = yield* Deferred.make<NodeNet.Socket>();
  const port = yield* listen((socket) => Deferred.doneUnsafe(accepted, Exit.succeed(socket)));
  return { port, socket: Deferred.await(accepted) };
});

const nextData = (socket: NodeNet.Socket) =>
  Effect.callback<void>((resume) => {
    if (socket.destroyed) return resume(Effect.void);
    const done = () => {
      socket.off("data", done);
      socket.off("close", done);
      resume(Effect.void);
    };
    socket.once("data", done);
    socket.once("close", done);
  });

// A process's socket closes only when it dies, so the closes prove a kill without pid checks.
const watchSockets = (count: number) =>
  Effect.gen(function* () {
    const connected = yield* Deferred.make<void>();
    const closed = yield* Deferred.make<void>();
    let connections = 0;
    let closes = 0;
    const port = yield* listen((socket) => {
      socket.once("close", () => {
        if (++closes === count) Deferred.doneUnsafe(closed, Exit.void);
      });
      if (++connections === count) Deferred.doneUnsafe(connected, Exit.void);
    });
    return { port, connected: Deferred.await(connected), closed: Deferred.await(closed) };
  });

it.live("keeps fatal lines past the first line and returns a non-zero exit as a result", () =>
  provideRunner(
    Effect.gen(function* () {
      const result = yield* runNode(
        'console.error("first"); console.error("fatal: refusing to merge unrelated histories"); console.error("\\tfile-a"); console.error("error: second"); console.error("last"); process.exitCode = 2',
      );

      expect(result.exitCode).toBe(2);
      expect(result.errorLines).toEqual([
        "fatal: refusing to merge unrelated histories",
        "error: second",
      ]);
      expect(Process.failureLines(result)).toEqual(result.stderrTail.slice(1));
      expect(result.stderrTail).toEqual([
        "first",
        "fatal: refusing to merge unrelated histories",
        "\tfile-a",
        "error: second",
        "last",
      ]);
    }),
  ),
);

it.live("keeps the first and last error lines and the stderr after the last one", () =>
  provideRunner(
    Effect.gen(function* () {
      const result = yield* runNode(
        `for (let index = 1; index <= ${EMITTED_ERROR_LINES}; index++) console.error("error: " + index); console.error("    at merge (script.ts:1)"); process.exitCode = 1`,
      );

      const emitted = Array.from(
        { length: EMITTED_ERROR_LINES },
        (_, index) => `error: ${index + 1}`,
      );
      expect(result.errorLines).toEqual([
        ...emitted.slice(0, KEPT_ERROR_LINES),
        ...emitted.slice(-KEPT_ERROR_LINES),
      ]);
      expect(Process.failureLines(result)).toEqual([
        ...result.errorLines,
        "    at merge (script.ts:1)",
      ]);
    }),
  ),
);

it.live("keeps an earlier different fatal: line when the first error line repeats", () =>
  provideRunner(
    Effect.gen(function* () {
      const result = yield* runNode(
        'console.error("error: could not lock ref"); console.error("fatal: disk full"); for (let index = 0; index < 70; index++) console.error("noise " + index); console.error("error: could not lock ref"); console.error("bye"); process.exitCode = 1',
      );

      expect(Process.failureLines(result)).toEqual([
        "error: could not lock ref",
        "fatal: disk full",
        "error: could not lock ref",
        "bye",
      ]);
    }),
  ),
);

it.live("calls onSpawn once for a live identified child before streaming its first line", () =>
  provideRunner(
    Effect.gen(function* () {
      const events: string[] = [];
      let tracked: Process.TrackedChild | undefined;
      const result = yield* runNode('console.log("ready"); setInterval(() => {}, 1000)', {
        onSpawn: (child) =>
          Effect.sync(() => {
            events.push("spawn");
            tracked = child;
            expect(process.kill(child.pid, 0)).toBe(true);
            expect(Number.isFinite(child.startedAt)).toBe(true);
          }),
        onStdoutLine: (line) =>
          Effect.sync(() => {
            events.push(line);
            expect(tracked).toBeDefined();
            expect(process.kill(tracked!.pid, 0)).toBe(true);
            process.kill(tracked!.pid);
          }),
      });

      expect(events).toEqual(["spawn", "ready"]);
      expect(result.exitCode).not.toBe(0);
      expect(result.stdoutTail).toEqual(["ready"]);
    }),
  ),
);

it.live("delivers more than 16 MiB of stdout completely with bounded retained output", () =>
  provideRunner(
    Effect.gen(function* () {
      let bytes = 0;
      let lines = 0;
      const source = `const line = "x".repeat(${32 * 1024 - 1}) + "\\n"; let left = ${LARGE_STDOUT_LINES}; function write() { while (left > 0) { left--; if (!process.stdout.write(line)) { process.stdout.once("drain", write); return; } } } write();`;
      const result = yield* runNode(source, {
        onStdoutLine: (line) =>
          Effect.sync(() => {
            bytes += Buffer.byteLength(line) + 1;
            lines++;
          }),
      });

      expect(result.exitCode).toBe(0);
      expect(lines).toBe(LARGE_STDOUT_LINES);
      expect(bytes).toBe(17 * 1024 * 1024);
      expect(result.stdoutTail.length).toBeLessThanOrEqual(MAX_TAIL_LINES);
      expect(result.stdoutTail.join("\n").length).toBeLessThanOrEqual(MAX_TAIL_CHARACTERS);
    }),
  ),
);

it.live("bounds stderr and an endless line without losing early fatal lines", () =>
  provideRunner(
    Effect.gen(function* () {
      const source = `console.error("fatal: early"); console.error("error: early too"); const noise = "n".repeat(1023) + "\\n"; for (let index = 0; index < 2048; index++) process.stderr.write(noise); process.stderr.write("z".repeat(200000) + " end\\n"); process.stdout.write("x".repeat(${ENDLESS_LINE_CHARACTERS}) + "\\n");`;
      const lineLengths: number[] = [];
      const result = yield* runNode(source, {
        onStdoutLine: (line) => Effect.sync(() => void lineLengths.push(line.length)),
      });

      expect(result.errorLines).toEqual(["fatal: early", "error: early too"]);
      expect(result.stderrTail.length).toBeLessThanOrEqual(MAX_TAIL_LINES);
      expect(result.stderrTail.join("\n").length).toBeLessThanOrEqual(MAX_TAIL_CHARACTERS);
      expect(result.stderrTail).not.toContain("fatal: early");
      expect(lineLengths.reduce((sum, length) => sum + length, 0)).toBe(ENDLESS_LINE_CHARACTERS);
      expect(result.stderrTail.at(-1)?.endsWith(" end")).toBe(true);
      expect(Math.max(...lineLengths)).toBeLessThanOrEqual(MAX_LINE_CHARACTERS);
    }),
  ),
);

it.live("drains a child that exits at once, before Windows can read its start time", () =>
  provideRunner(
    Effect.gen(function* () {
      let spawns = 0;
      const result = yield* runNode(
        'console.log("last output"); console.error("fatal: gone"); process.exit(7)',
        {
          onSpawn: () => Effect.sync(() => void spawns++),
        },
      );

      expect(result.exitCode).toBe(7);
      expect(result.stdoutTail).toEqual(["last output"]);
      expect(result.errorLines).toEqual(["fatal: gone"]);
      expect(spawns).toBeLessThanOrEqual(1);
    }),
  ),
);

it.live("returns after a grandchild keeps the child's stdout open", () =>
  provideRunner(
    Effect.scoped(
      Effect.gen(function* () {
        let descendant: number | undefined;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (descendant === undefined) return;
            try {
              process.kill(descendant);
            } catch {
              // The grandchild may have exited before cleanup.
            }
          }),
        );
        const source = `const { spawn } = require("node:child_process"); const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "inherit", "inherit"] }); grandchild.unref(); console.log("grandchild:" + grandchild.pid); console.log("child done");`;
        const result = yield* runNode(source, {
          onStdoutLine: (line) =>
            Effect.sync(() => {
              if (line.startsWith("grandchild:")) descendant = Number(line.slice(11));
            }),
        });

        expect(descendant).toBeDefined();
        expect(result.exitCode).toBe(0);
        expect(result.stdoutTail).toContain("child done");
      }),
    ),
  ),
);

const spawnHolderSource = (holderSource: string) =>
  `const { spawn } = require("node:child_process"); const grandchild = spawn(process.execPath, ["-e", ${JSON.stringify(holderSource)}], { detached: true, stdio: ["ignore", "inherit", "inherit"] }); grandchild.unref(); console.log("grandchild:" + grandchild.pid);`;

const trackGrandchild = Effect.gen(function* () {
  let pid: number | undefined;
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      if (pid === undefined) return;
      try {
        process.kill(pid);
      } catch {
        // The grandchild may have exited before cleanup.
      }
    }),
  );
  return (line: string) => {
    if (line.startsWith("grandchild:")) pid = Number(line.slice(11));
  };
});

it.live("returns while a grandchild keeps writing to the exited child's stdout", () =>
  provideRunner(
    Effect.scoped(
      Effect.gen(function* () {
        const track = yield* trackGrandchild;
        // The self-exit only covers a test run that is killed before its finalizer.
        const writer =
          'setInterval(() => console.log("noise"), 200); setTimeout(() => process.exit(), 60000)';
        let childDone = false;
        const result = yield* runNode(`${spawnHolderSource(writer)} console.log("child done");`, {
          onStdoutLine: (line) =>
            Effect.sync(() => {
              track(line);
              childDone ||= line === "child done";
            }),
        });

        expect(result.exitCode).toBe(0);
        expect(childDone).toBe(true);
      }),
    ),
  ),
);

const processAlive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

it.live("returns while a grandchild writes faster than the line callback", () =>
  provideRunner(
    Effect.scoped(
      Effect.gen(function* () {
        const track = yield* trackGrandchild;
        const ticks = yield* acceptSocket;
        // Two lines a tick against one tick per callback: output is always waiting.
        const writer = `const tick = require("node:net").connect(${ticks.port}, "127.0.0.1"); process.stdout.on("error", () => {}); setInterval(() => { console.log("noise\\nnoise"); tick.write("."); }, 25); setTimeout(() => process.exit(), 300000);`;
        let grandchild: number | undefined;
        const result = yield* runNode(`${spawnHolderSource(writer)} console.log("child done");`, {
          onStdoutLine: (line) => {
            track(line);
            if (line.startsWith("grandchild:")) grandchild = Number(line.slice(11));
            if (line !== "noise") return Effect.void;
            return ticks.socket.pipe(Effect.flatMap(nextData));
          },
        });

        expect(result.exitCode).toBe(0);
        expect(processAlive(grandchild!)).toBe(true);
      }),
    ),
  ),
);

const recordSpawns = Effect.gen(function* () {
  const spawned: NodeChildProcess.ChildProcess[] = [];
  const record = (message: unknown) => {
    spawned.push((message as { readonly process: NodeChildProcess.ChildProcess }).process);
  };
  yield* Effect.acquireRelease(
    Effect.sync(() => NodeDiagnosticsChannel.subscribe("child_process", record)),
    () => Effect.sync(() => void NodeDiagnosticsChannel.unsubscribe("child_process", record)),
  );
  return spawned;
});

it.live.skipIf(!IS_WINDOWS)(
  "never kills by the pid of an exited child when the run fails afterwards",
  () =>
    provideRunner(
      Effect.scoped(
        Effect.gen(function* () {
          const track = yield* trackGrandchild;
          const spawned = yield* recordSpawns;

          // An unterminated last line is delivered only after the exit, since the pipe stays held.
          const holder = "setTimeout(() => process.exit(), 60000)";
          const error = yield* runNode(
            `${spawnHolderSource(holder)} process.stdout.write("partial");`,
            {
              onStdoutLine: (line) => {
                track(line);
                return line === "partial" ? Effect.fail("callback failed") : Effect.void;
              },
            },
          ).pipe(Effect.flip);

          expect(error).toBe("callback failed");
          // Only the run's own child: no taskkill.
          expect(spawned.map((child) => child.spawnfile)).toEqual([NODE]);
        }),
      ),
    ),
);

it.live("interrupting a run kills the child and its grandchild", () =>
  provideRunner(
    Effect.scoped(
      Effect.gen(function* () {
        const tree = yield* watchSockets(2);
        // Windows ends an attached grandchild with its parent; a detached one needs taskkill /T.
        const source = treeSource(tree.port, { detached: IS_WINDOWS });
        const running = yield* runNode(source).pipe(Effect.forkChild);
        yield* tree.connected;

        yield* Fiber.interrupt(running);

        yield* tree.closed;
      }),
    ),
  ),
);

it.effect.each(["idle", "total"] as const)("%s limit kills the child and its grandchild", (limit) =>
  provideRunner(
    Effect.scoped(
      Effect.gen(function* () {
        const tree = yield* watchSockets(2);
        const firstLine = yield* Deferred.make<void>();
        const running = yield* runNode(treeSource(tree.port), {
          ...(limit === "idle" ? { idleLimit: "2 seconds" } : { totalLimit: "2 seconds" }),
          onStdoutLine: () => Effect.asVoid(Deferred.succeed(firstLine, undefined)),
        }).pipe(Effect.forkChild);
        yield* Deferred.await(firstLine);
        yield* tree.connected;

        yield* TestClock.adjust("2 seconds");
        const error = yield* Fiber.join(running).pipe(Effect.flip);

        expect(error).toMatchObject({ _tag: "ProcessTimeoutError", limit });
        yield* tree.closed;
      }),
    ),
  ),
);

// Lines of 1 KiB. More than the runner's 4 MiB buffer and its 64 KiB write side, so output is still
// unread at the exit; the rest fits Node's read buffer and the OS pipe (72 KiB or more), so it exits.
const BUFFERED_PLUS_PIPE_LINES = 4 * 1024 + 68;

it.effect("delivers all output of a child that exits while a line callback is busy", () =>
  provideRunner(
    Effect.scoped(
      Effect.gen(function* () {
        const spawned = yield* recordSpawns;
        const firstLine = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let lines = 0;
        const source = `const line = "x".repeat(1023) + "\\n"; for (let index = 0; index < ${BUFFERED_PLUS_PIPE_LINES}; index++) process.stdout.write(line);`;
        const running = yield* runNode(source, {
          onStdoutLine: () => {
            if (++lines > 1) return Effect.void;
            return Deferred.succeed(firstLine, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
            );
          },
        }).pipe(Effect.forkChild);
        yield* Deferred.await(firstLine);
        yield* childExit(spawned[0]!);

        yield* TestClock.adjust("10 seconds");
        yield* Deferred.succeed(release, undefined);
        const result = yield* Fiber.join(running);

        expect(result.exitCode).toBe(0);
        expect(lines).toBe(BUFFERED_PLUS_PIPE_LINES);
      }),
    ),
  ),
);

it.effect("output restarts the idle limit", () =>
  provideRunner(
    Effect.scoped(
      Effect.gen(function* () {
        const trigger = yield* acceptSocket;
        const first = yield* Deferred.make<void>();
        const second = yield* Deferred.make<void>();
        const third = yield* Deferred.make<void>();
        const arrivals = [first, second, third];
        const source = `require("node:net").connect(${trigger.port}, "127.0.0.1").on("data", () => console.log("more")); console.log("ready"); setTimeout(() => process.exit(), 300000);`;
        const running = yield* runNode(source, {
          idleLimit: "2 seconds",
          onStdoutLine: () => Effect.asVoid(Deferred.succeed(arrivals.shift()!, undefined)),
        }).pipe(Effect.forkChild);
        yield* Deferred.await(first);
        const socket = yield* trigger.socket;

        yield* TestClock.adjust("1500 millis");
        socket.write("go");
        yield* Deferred.await(second);
        // Past the deadline that "ready" set: only a run that restarted the limit reads on.
        yield* TestClock.adjust("1 second");
        socket.write("go");
        yield* Effect.raceFirst(Deferred.await(third), Fiber.join(running));
        yield* TestClock.adjust("2 seconds");
        const error = yield* Fiber.join(running).pipe(Effect.flip);

        expect(error).toMatchObject({ _tag: "ProcessTimeoutError", limit: "idle" });
      }),
    ),
  ),
);

it.live("reports the signal that ended the child", () =>
  provideRunner(
    Effect.scoped(
      Effect.gen(function* () {
        const spawned = yield* recordSpawns;

        // Windows reports a signal only for a kill through the child's own handle.
        const result = yield* runNode('console.log("ready"); setInterval(() => {}, 1000)', {
          onStdoutLine: () => Effect.sync(() => void spawned[0]!.kill("SIGTERM")),
        });

        expect(result).toMatchObject({ exitCode: -1, signal: "SIGTERM" });
      }),
    ),
  ),
);

const signalledRunner = Layer.succeed(
  Process.ProcessRunner,
  Process.ProcessRunner.of({
    run: () =>
      Effect.succeed({
        exitCode: -1,
        signal: "SIGKILL",
        stdoutTail: [],
        stderrTail: [],
        errorLines: [],
      }),
  }),
);

it.effect("the script diagnostic names the signal that ended the child", () =>
  Effect.gen(function* () {
    const script = yield* ScriptService;

    const error = yield* script
      .run("verify", [], { onEvent: () => Effect.void, onSpawn: () => Effect.void })
      .pipe(Effect.flip);

    expect(error.lines).toEqual(["Script exited on signal SIGKILL without a terminal event."]);
  }).pipe(
    Effect.provide(
      Script.layer.pipe(Layer.provide(signalledRunner), Layer.provide(NodeServices.layer)),
    ),
  ),
);

describe.skipIf(IS_WINDOWS)("POSIX group kill after the child has exited", () => {
  it.live("kills the grandchild when a callback fails on the last line", () =>
    provideRunner(
      Effect.scoped(
        Effect.gen(function* () {
          const grandchild = yield* watchSockets(1);
          const source = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(holdSocketSource(grandchild.port))}], { stdio: ["ignore", "inherit", "inherit"] }).unref(); process.stdout.write("partial");`;

          const error = yield* runNode(source, {
            onStdoutLine: () =>
              grandchild.connected.pipe(Effect.andThen(Effect.fail("callback failed"))),
          }).pipe(Effect.flip);

          expect(error).toBe("callback failed");
          yield* grandchild.closed;
        }),
      ),
    ),
  );

  it.live.each([
    { ending: "a signal", onTerminate: "" },
    { ending: "a non-zero code", onTerminate: 'process.on("SIGTERM", () => process.exit(7));' },
  ])("kills the grandchild when the child ends by $ending", ({ onTerminate }) =>
    provideRunner(
      Effect.scoped(
        Effect.gen(function* () {
          const tree = yield* watchSockets(2);
          const spawned = yield* Deferred.make<number>();
          const running = yield* runNode(`${onTerminate} ${treeSource(tree.port)}`, {
            onSpawn: ({ pid }) => Effect.asVoid(Deferred.succeed(spawned, pid)),
          }).pipe(Effect.forkChild);
          const pid = yield* Deferred.await(spawned);
          yield* tree.connected;

          process.kill(pid, "SIGTERM");
          const result = yield* Fiber.join(running);

          expect(result.exitCode).not.toBe(0);
          yield* tree.closed;
        }),
      ),
    ),
  );
});

it.live("process start time is stable for a live pid and null once it is dead", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { child, pid } = yield* spawnLiveChild;
      const startedAt = yield* Process.processStartedAt(pid);
      if (startedAt === null) return expect.fail("Expected a start time for the live child");
      expect(yield* Process.processStartedAt(pid)).toBe(startedAt);

      const otherStartedAt = yield* Process.processStartedAt(process.pid);
      expect(otherStartedAt).not.toBeNull();
      expect(otherStartedAt).not.toBe(startedAt);

      yield* stopChild(child);
      expect(yield* Process.processStartedAt(pid)).toBeNull();
    }),
  ),
);

it.live.skipIf(!IS_WINDOWS)("reads the start time of a live process of another user", () =>
  Effect.gen(function* () {
    const tasks = NodeChildProcess.execFileSync(
      "tasklist",
      ["/FI", "IMAGENAME eq csrss.exe", "/FO", "CSV", "/NH"],
      { encoding: "utf8" },
    );
    const pid = Number(tasks.split('","')[1]);

    expect(yield* Process.processStartedAt(pid)).toEqual(expect.any(Number));
  }),
);

// The text pnpm and npm write into their .cmd wrappers.
const pnpmWrapper = (run: ReadonlyArray<string>) =>
  [
    "@SETLOCAL",
    "@IF NOT DEFINED NODE_PATH (",
    '  @SET "NODE_PATH=C:\\only"',
    ") ELSE (",
    '  @SET "NODE_PATH=C:\\first;%NODE_PATH%"',
    ")",
    ...run,
    "",
  ].join("\r\n");

const pnpmScriptWrapper = (target: string) =>
  pnpmWrapper([
    '@IF EXIST "%~dp0\\node.exe" (',
    `  "%~dp0\\node.exe"  "%~dp0\\${target}" %*`,
    ") ELSE (",
    "  @SET PATHEXT=%PATHEXT:;.JS;=;%",
    `  node  "%~dp0\\${target}" %*`,
    ")",
  ]);

const pnpmExeWrapper = (target: string) => pnpmWrapper([`@"%~dp0\\${target}"   %*`]);

const npmWrapper = (run: ReadonlyArray<string>) =>
  [
    "@ECHO off",
    "GOTO start",
    ":find_dp0",
    "SET dp0=%~dp0",
    "EXIT /b",
    ":start",
    "SETLOCAL",
    "CALL :find_dp0",
    ...run,
    "",
  ].join("\r\n");

const npmScriptWrapper = (target: string) =>
  npmWrapper([
    "",
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ") ELSE (",
    '  SET "_prog=node"',
    "  SET PATHEXT=%PATHEXT:;.JS;=;%",
    ")",
    "",
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${target}" %*`,
  ]);

const npmExeWrapper = (target: string) => npmWrapper([`"%dp0%\\${target}"   %*`]);

const makeFolder = Effect.acquireRelease(
  Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3 wrapper-"))),
  (folder) =>
    Effect.sync(() => NodeFS.rmSync(folder, { recursive: true, force: true, maxRetries: 10 })),
);

const writeFile = (path: string, text: string) => {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, text);
};

const writeVp = (bin: string, source: string) => {
  if (IS_WINDOWS) {
    writeFile(NodePath.join(bin, "vp.cmd"), pnpmScriptWrapper("vp.js"));
    writeFile(NodePath.join(bin, "vp.js"), source);
    return;
  }
  const executable = NodePath.join(bin, "vp");
  writeFile(executable, `#!${NODE}\n${source}`);
  NodeFS.chmodSync(executable, 0o755);
};

it.live("keeps another workspace's vp away from a child and its grandchild", () =>
  provideRunner(
    Effect.scoped(
      Effect.gen(function* () {
        const folder = yield* makeFolder;
        const foreignBin = NodePath.join(folder, "other", "node_modules", ".bin");
        const userBin = NodePath.join(folder, "user", "bin");
        const ownBin = NodePath.join(folder, "merge", "node_modules", ".bin");
        const cwd = NodePath.join(folder, "merge", "apps", "server");
        NodeFS.mkdirSync(cwd, { recursive: true });
        writeVp(foreignBin, 'console.log("foreign"); process.exitCode = 2;');
        writeVp(
          userBin,
          `const action = process.argv[2]; console.log(action === "grandchild" ? "second grandchild" : "second"); if (action !== "grandchild") { const child = require("node:child_process").spawnSync("vp", ["grandchild"], { stdio: "inherit", shell: ${IS_WINDOWS} }); if (child.error) throw child.error; process.exitCode = child.status ?? 1; }`,
        );
        writeVp(ownBin, 'console.log("own");');
        const runner = yield* Process.ProcessRunner;
        const delimiter = IS_WINDOWS ? ";" : ":";
        const nodeBin = NodePath.dirname(NODE);
        const foreignEntry = IS_WINDOWS ? `"${foreignBin.toUpperCase()}"` : foreignBin;
        const environment = IS_WINDOWS
          ? { Path: [foreignEntry, userBin, nodeBin].join(delimiter), PATH: undefined }
          : { PATH: [foreignBin, userBin, nodeBin].join(delimiter) };

        const result = yield* runner.run<never, never>({
          command: "vp",
          args: ["parent"],
          cwd,
          env: environment,
        });

        expect(result.exitCode).toBe(0);
        expect(result.stdoutTail).toEqual(["second", "second grandchild"]);

        const own = yield* runner.run<never, never>({
          command: "vp",
          args: [],
          cwd,
          env: IS_WINDOWS
            ? { Path: [ownBin, nodeBin].join(delimiter), PATH: undefined }
            : { PATH: [ownBin, nodeBin].join(delimiter) },
        });
        expect(own.stdoutTail).toEqual(["own"]);
      }),
    ),
  ),
);

// Runs the bare name "tool" with the wrapper folder first on PATH.
const runTool = (folder: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const runner = yield* Process.ProcessRunner;
    return yield* runner.run<never, never>({
      command: "tool",
      args,
      cwd: folder,
      env: {
        PATH: [folder, NodePath.dirname(NODE)].join(";"),
        Path: undefined,
        NODE_PATH: "C:\\kept",
      },
    });
  });

const ARGUMENTS = [
  "two words",
  'say "hi"',
  "%PATH%",
  "a&echo b",
  "a^b",
  "!x!",
  "C:\\trailing\\",
  "",
];
const ECHO_SCRIPT =
  "console.log(JSON.stringify([process.argv.slice(2), process.env.NODE_PATH])); process.exitCode = 3;";

// Reading a wrapper is text and path work, so these run on every platform.
describe("parseWrapper", () => {
  it.each([
    {
      shape: "pnpm script",
      content: pnpmScriptWrapper("..\\tool\\tool.js"),
      runner: "node",
      target: "..\\tool\\tool.js",
    },
    {
      shape: "npm script",
      content: npmScriptWrapper("node_modules\\tool\\tool.js"),
      runner: "node",
      target: "node_modules\\tool\\tool.js",
    },
    {
      shape: "pnpm exe",
      content: pnpmExeWrapper("..\\tool\\tool.exe"),
      runner: "exe",
      target: "..\\tool\\tool.exe",
    },
    {
      shape: "npm exe",
      content: npmExeWrapper("node_modules\\tool\\tool.exe"),
      runner: "exe",
      target: "node_modules\\tool\\tool.exe",
    },
  ])("reads the $shape wrapper", ({ content, runner, target }) => {
    expect(Process.parseWrapper(content)).toMatchObject({ runner, target });
  });

  it("refuses a wrapper that is only nearly one of them", () => {
    const script = npmScriptWrapper("tool.js");
    const refused = [
      `${script}calc.exe\r\n`,
      script.replace("SETLOCAL", "SETLOCAL ENABLEEXTENSIONS"),
      pnpmExeWrapper("tool.cmd"),
    ];
    expect(refused.map(Process.parseWrapper)).toEqual([undefined, undefined, undefined]);
  });
});

describe("isOwnTarget", () => {
  it.each([
    ["C:\\r\\node_modules\\.bin\\tool.cmd", "C:\\r\\node_modules\\tool\\tool.js", true],
    ["C:\\r\\node_modules\\.bin\\tool.cmd", "C:\\r\\tool.js", false],
    ["C:\\r\\bin\\tool.cmd", "C:\\r\\bin\\lib\\tool.js", true],
    ["C:\\r\\bin\\tool.cmd", "C:\\r\\tool.js", false],
    ["C:\\r\\bin\\tool.cmd", "D:\\r\\bin\\tool.js", false],
  ])("lets %s start %s: %s", (wrapper, target, isOwn) => {
    expect(Process.isOwnTarget(wrapper, target)).toBe(isOwn);
  });
});

describe.skipIf(!IS_WINDOWS)("Windows .cmd wrappers", () => {
  it.live.each([
    {
      shape: "pnpm script",
      bin: "node_modules\\.bin",
      wrapper: pnpmScriptWrapper("..\\tool\\tool.js"),
      nodePath: "C:\\first;C:\\kept",
    },
    {
      shape: "npm script",
      bin: ".",
      wrapper: npmScriptWrapper("node_modules\\tool\\tool.js"),
      nodePath: "C:\\kept",
    },
    {
      shape: "pnpm exe",
      bin: "node_modules\\.bin",
      wrapper: pnpmExeWrapper("..\\tool\\tool.exe"),
      exe: "node_modules\\tool\\tool.exe",
      nodePath: "C:\\first;C:\\kept",
    },
    {
      shape: "npm exe",
      bin: ".",
      wrapper: npmExeWrapper("node_modules\\tool\\tool.exe"),
      exe: "node_modules\\tool\\tool.exe",
      nodePath: "C:\\kept",
    },
  ])("starts the $shape wrapper with every argument unchanged", (fixture) =>
    provideRunner(
      Effect.scoped(
        Effect.gen(function* () {
          const folder = yield* makeFolder;
          const bin = NodePath.join(folder, fixture.bin);
          const script = NodePath.join(folder, "node_modules\\tool\\tool.js");
          writeFile(NodePath.join(bin, "tool.cmd"), fixture.wrapper);
          writeFile(script, ECHO_SCRIPT);
          // Node stands in for a native tool, so it takes the script as its first argument.
          if (fixture.exe !== undefined) {
            NodeFS.copyFileSync(NODE, NodePath.join(folder, fixture.exe));
          }

          const result = yield* runTool(
            bin,
            fixture.exe === undefined ? ARGUMENTS : [script, ...ARGUMENTS],
          );

          expect(result.exitCode).toBe(3);
          expect(JSON.parse(result.stdoutTail[0]!)).toEqual([ARGUMENTS, fixture.nodePath]);
        }),
      ),
    ),
  );

  it.live("interrupting a wrapper run kills the child and its grandchild", () =>
    provideRunner(
      Effect.scoped(
        Effect.gen(function* () {
          const tree = yield* watchSockets(2);
          const folder = yield* makeFolder;
          writeFile(NodePath.join(folder, "tool.cmd"), npmScriptWrapper("tool.js"));
          writeFile(NodePath.join(folder, "tool.js"), treeSource(tree.port, { detached: true }));
          const running = yield* runTool(folder, []).pipe(Effect.forkChild);
          // A run that fails to start ends the wait at once.
          yield* Effect.raceFirst(tree.connected, Fiber.join(running));

          yield* Fiber.interrupt(running);

          yield* tree.closed;
        }),
      ),
    ),
  );

  it.live.each([
    { problem: "points outside its folder", wrapper: npmScriptWrapper("..\\outside.js") },
    { problem: "points at a missing file", wrapper: npmScriptWrapper("missing.js") },
    { problem: "has an unknown shape", wrapper: '@echo off\r\nnode "%~dp0\\tool.js" %*\r\n' },
  ])("refuses a wrapper that $problem and names the file", ({ problem, wrapper }) =>
    provideRunner(
      Effect.scoped(
        Effect.gen(function* () {
          const folder = yield* makeFolder;
          const bin = NodePath.join(folder, "bin");
          writeFile(NodePath.join(bin, "tool.cmd"), wrapper);
          writeFile(NodePath.join(bin, "tool.js"), ECHO_SCRIPT);
          writeFile(NodePath.join(folder, "outside.js"), ECHO_SCRIPT);

          const error = yield* runTool(bin, []).pipe(Effect.flip);

          if (error._tag !== "ProcessSpawnError") return expect.fail(error.message);
          const cause = String(error.cause).toLowerCase();
          expect(cause).toContain(NodePath.join(bin, "tool.cmd").toLowerCase());
          expect(cause).toContain(problem);
        }),
      ),
    ),
  );
});
