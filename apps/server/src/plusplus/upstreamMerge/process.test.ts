// oxlint-disable effecttsgo/node-builtin-import -- Process identity checks read Linux's procfs directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { vi } from "vite-plus/test";

import * as Process from "./process.ts";

const NODE = process.execPath;
const LARGE_STDOUT_LINES = (17 * 1024 * 1024) / (32 * 1024);
const MAX_TAIL_LINES = 64;
const MAX_TAIL_CHARACTERS = 64 * 1024;
const MAX_ERROR_LINES = 32;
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
  ({ child }) =>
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
    ),
);

const TREE_SOURCE = String.raw`
const { spawn } = require("node:child_process");
console.log("child:" + process.pid);
const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  stdio: ["ignore", "pipe", "pipe"],
});
console.log("grandchild:" + grandchild.pid);
setInterval(() => {}, 1000);
`;

const treeRun = (
  started: Deferred.Deferred<{ child: number; grandchild: number }>,
  options: TestOptions = {},
) => {
  let child: number | undefined;
  let grandchild: number | undefined;
  return runNode(TREE_SOURCE, {
    ...options,
    onStdoutLine: (line) =>
      Effect.sync(() => {
        if (line.startsWith("child:")) child = Number(line.slice(6));
        if (line.startsWith("grandchild:")) grandchild = Number(line.slice(11));
        if (child !== undefined && grandchild !== undefined) {
          Deferred.doneUnsafe(started, Exit.succeed({ child, grandchild }));
        }
      }),
  });
};

const processIsGone = (pid: number) => {
  try {
    process.kill(pid, 0);
  } catch {
    return true;
  }
  if (HostProcess.Platform.defaultValue() === "win32") return false;
  try {
    const stat = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] === "Z";
  } catch {
    return true;
  }
};

it.live("keeps fatal lines past the first line and returns a non-zero exit as a result", () =>
  provideRunner(
    Effect.gen(function* () {
      const result = yield* runNode(
        'console.error("first"); console.error("fatal: refusing to merge unrelated histories"); console.error("error: second"); console.error("last"); process.exitCode = 2',
      );

      expect(result.exitCode).toBe(2);
      expect(result.errorLines).toEqual([
        "fatal: refusing to merge unrelated histories",
        "error: second",
      ]);
      expect(Process.failureLines(result)).toEqual(result.errorLines);
      expect(result.stderrTail).toEqual([
        "first",
        "fatal: refusing to merge unrelated histories",
        "error: second",
        "last",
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
      expect(result.errorLines.length).toBeLessThanOrEqual(MAX_ERROR_LINES);
      expect(result.stderrTail.length).toBeLessThanOrEqual(MAX_TAIL_LINES);
      expect(result.stderrTail.join("\n").length).toBeLessThanOrEqual(MAX_TAIL_CHARACTERS);
      expect(result.stderrTail).not.toContain("fatal: early");
      expect(lineLengths.reduce((sum, length) => sum + length, 0)).toBe(ENDLESS_LINE_CHARACTERS);
      expect(result.stderrTail.at(-1)?.endsWith(" end")).toBe(true);
      expect(Math.max(...lineLengths)).toBeLessThanOrEqual(MAX_LINE_CHARACTERS);
    }),
  ),
);

it.live("still drains output when the child exits before its start time can be read", () =>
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

it.live.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
  "never kills by the pid of an exited child when the run fails afterwards",
  () =>
    provideRunner(
      Effect.scoped(
        Effect.gen(function* () {
          const track = yield* trackGrandchild;
          const pidKills: Array<string | number | undefined> = [];
          const realKill = process.kill.bind(process);
          yield* Effect.acquireRelease(
            Effect.sync(() =>
              vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
                if (signal === 0) return realKill(pid, signal);
                pidKills.push(signal);
                return true;
              }),
            ),
            (spy) => Effect.sync(() => spy.mockRestore()),
          );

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
          expect(pidKills).toEqual([]);
        }),
      ),
    ),
);

it.live("interrupting a run kills the child and its grandchild", () =>
  provideRunner(
    Effect.gen(function* () {
      const started = yield* Deferred.make<{ child: number; grandchild: number }>();
      const running = yield* treeRun(started).pipe(Effect.forkChild);
      const pids = yield* Deferred.await(started);

      yield* Fiber.interrupt(running);

      expect(processIsGone(pids.child)).toBe(true);
      expect(processIsGone(pids.grandchild)).toBe(true);
    }),
  ),
);

it.live.each(["idle", "total"] as const)("%s limit kills the child and its grandchild", (limit) =>
  provideRunner(
    Effect.gen(function* () {
      const started = yield* Deferred.make<{ child: number; grandchild: number }>();
      const running = yield* treeRun(
        started,
        limit === "idle" ? { idleLimit: "2 seconds" } : { totalLimit: "2 seconds" },
      ).pipe(Effect.forkChild);
      const pids = yield* Deferred.await(started);

      const error = yield* Fiber.join(running).pipe(Effect.flip);

      expect(error).toMatchObject({ _tag: "ProcessTimeoutError", limit });
      expect(processIsGone(pids.child)).toBe(true);
      expect(processIsGone(pids.grandchild)).toBe(true);
    }),
  ),
);

it.live("process start time is stable and distinguishes another identity for a live pid", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { pid } = yield* spawnLiveChild;
      const startedAt = yield* Process.processStartedAt(pid);
      if (startedAt === null) return expect.fail("Expected a start time for the live child");
      expect(yield* Process.processStartedAt(pid)).toBe(startedAt);

      const otherStartedAt = yield* Process.processStartedAt(process.pid);
      expect(otherStartedAt).not.toBeNull();
      expect(otherStartedAt).not.toBe(startedAt);
    }),
  ),
);
