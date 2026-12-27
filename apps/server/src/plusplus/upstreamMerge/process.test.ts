// oxlint-disable effecttsgo/node-builtin-import -- Real processes and sockets show what is still alive.
import * as NodeChildProcess from "node:child_process";
import * as NodeDiagnosticsChannel from "node:diagnostics_channel";
import * as NodeNet from "node:net";

import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import * as Process from "./process.ts";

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

const stopChild = (child: NodeChildProcess.ChildProcess) =>
  Effect.promise(
    () =>
      new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve();
          return;
        }
        child.kill();
      }),
  );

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

// A process's socket closes only when it dies, so the closes prove a kill without pid checks.
const watchSockets = (count: number) =>
  Effect.gen(function* () {
    const connected = yield* Deferred.make<void>();
    const closed = yield* Deferred.make<void>();
    let connections = 0;
    let closes = 0;
    const server = NodeNet.createServer((socket) => {
      // A killed process may reset its connection, which still ends in "close".
      socket.on("error", () => undefined);
      socket.resume();
      socket.once("close", () => {
        if (++closes === count) Deferred.doneUnsafe(closed, Exit.void);
      });
      if (++connections === count) Deferred.doneUnsafe(connected, Exit.void);
    });
    yield* Effect.acquireRelease(
      Effect.promise(
        () => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve())),
      ),
      () => Effect.sync(() => void server.close()),
    );
    const { port } = server.address() as NodeNet.AddressInfo;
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
