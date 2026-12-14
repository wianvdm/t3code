import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { CommandResolutionCache, SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ProcessRunner from "./processRunner.ts";

const NODE = process.execPath;
const FULL_STDOUT_SIZE = 70 * 1024;
const SLEEP_SOURCE = "setTimeout(() => {}, 60000)";
const SLEEPING_TREE_SOURCE = `require("node:child_process").spawnSync(process.execPath, ["-e", ${JSON.stringify(SLEEP_SOURCE)}], { stdio: "inherit" })`;

const provideRunner = <A, E, R>(effect: Effect.Effect<A, E, R | ProcessRunner.ProcessRunner>) =>
  effect.pipe(Effect.provide(ProcessRunner.layer));

const run = (...args: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const runner = yield* ProcessRunner.ProcessRunner;
      const child = yield* runner.spawn({ command: NODE, args, cwd: process.cwd() });
      return yield* child.result;
    }),
  );

it.live("captures the exit code and both output streams", () =>
  provideRunner(
    Effect.gen(function* () {
      const result = yield* run(
        "-e",
        'console.log("out"); console.error("err"); process.exitCode = 3',
      );
      expect(result).toEqual({ exitCode: 3, stdout: "out\n", stderr: "err\n" });
    }),
  ),
);

it.live("keeps a multibyte character split across chunks intact", () =>
  provideRunner(
    Effect.gen(function* () {
      const result = yield* run(
        "-e",
        'const bytes = Buffer.from("é"); process.stdout.write(bytes.subarray(0, 1)); setTimeout(() => process.stdout.write(bytes.subarray(1)), 50)',
      );
      expect(result.stdout).toBe("é");
    }),
  ),
);

it.live("adds a command's env over the inherited environment", () =>
  provideRunner(
    Effect.scoped(
      Effect.gen(function* () {
        const runner = yield* ProcessRunner.ProcessRunner;
        const child = yield* runner.spawn({
          command: NODE,
          args: [
            "-e",
            "process.stdout.write(`${process.env.RUNNER_ENV_PROBE} ${Boolean(process.env.PATH ?? process.env.Path)}`)",
          ],
          cwd: process.cwd(),
          env: { RUNNER_ENV_PROBE: "set" },
        });
        expect((yield* child.result).stdout).toBe("set true");
      }),
    ),
  ),
);

it.live("passes arguments verbatim, never through a shell", () =>
  provideRunner(
    Effect.gen(function* () {
      const args = ["a b", "&& echo injected", '"quoted"', "$HOME"];
      const result = yield* run(
        "-e",
        "console.log(JSON.stringify(process.argv.slice(1)))",
        ...args,
      );
      expect(JSON.parse(result.stdout)).toEqual(args);
    }),
  ),
);

it.live("fails with a typed error when the executable does not exist", () =>
  provideRunner(
    Effect.gen(function* () {
      const runner = yield* ProcessRunner.ProcessRunner;
      const error = yield* Effect.scoped(
        runner.spawn({ command: "t3-no-such-executable", args: [], cwd: process.cwd() }),
      ).pipe(Effect.flip);
      expect(error._tag).toBe("ProcessSpawnError");
    }),
  ),
);

it.live("kills a child, and the children holding its pipes, when its scope closes", () =>
  provideRunner(
    Effect.gen(function* () {
      const runner = yield* ProcessRunner.ProcessRunner;
      const child = yield* Effect.scoped(
        runner.spawn({
          command: NODE,
          args: ["-e", SLEEPING_TREE_SOURCE],
          cwd: process.cwd(),
        }),
      );
      // The pipes only close once the whole tree is gone, so this returns only then.
      const result = yield* child.result;
      expect(result.exitCode).not.toBe(0);
    }),
  ),
);

it.live("retains the full stdout stream for JSONL consumers", () =>
  provideRunner(
    Effect.scoped(
      Effect.gen(function* () {
        const runner = yield* ProcessRunner.ProcessRunner;
        const child = yield* runner.spawn({
          command: NODE,
          args: ["-e", `process.stdout.write("x".repeat(${FULL_STDOUT_SIZE}))`],
          cwd: process.cwd(),
          stdoutRetention: "full",
        });
        const result = yield* child.result;
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toHaveLength(FULL_STDOUT_SIZE);
      }),
    ),
  ),
);

it.live("stops retaining full stdout at the cap and flags the result", () =>
  provideRunner(
    Effect.scoped(
      Effect.gen(function* () {
        const runner = yield* ProcessRunner.ProcessRunner;
        const oversize = ProcessRunner.FULL_STDOUT_LIMIT_BYTES + FULL_STDOUT_SIZE;
        const child = yield* runner.spawn({
          command: NODE,
          args: ["-e", `process.stdout.write("x".repeat(${oversize}))`],
          cwd: process.cwd(),
          stdoutRetention: "full",
        });
        const result = yield* child.result;
        expect(result.exitCode).toBe(0);
        expect(result.stdoutTruncated).toBe(true);
        expect(result.stdout.length).toBeLessThanOrEqual(ProcessRunner.FULL_STDOUT_LIMIT_BYTES);
      }),
    ),
  ),
);

const NPM_EXECUTABLE_SHIM = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
  '"%dp0%\\bin\\vp.exe"   %*',
  "",
].join("\r\n");
const PNPM_SCRIPT_SHIM = '@SETLOCAL\r\nnode  "%~dp0\\..\\vite-plus\\bin\\vp" %*\r\n';

const asWindowsHost = <A, E, R>(effect: Effect.Effect<A, E, R>, shimPath: string) =>
  effect.pipe(
    Effect.provideService(HostProcess.Platform, "win32"),
    Effect.provideService(CommandResolutionCache, new Map()),
    Effect.provideService(SpawnExecutableResolution, () => shimPath),
  );

it.effect.runIf(HostProcess.Platform.defaultValue() === "win32")(
  "runs the executable behind a Windows npm shim directly, without a shell",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const prefix = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-sync-shim-" });
      const shim = path.join(prefix, "vp.cmd");
      const executable = path.join(prefix, "bin", "vp.exe");
      yield* fileSystem.makeDirectory(path.dirname(executable), { recursive: true });
      yield* fileSystem.writeFileString(executable, "");
      yield* fileSystem.writeFileString(shim, NPM_EXECUTABLE_SHIM);

      const resolved = yield* asWindowsHost(
        ProcessRunner.resolveProcessCommand({ command: "vp", args: ["i"], cwd: prefix }),
        shim,
      );
      expect(resolved).toEqual({ command: executable, args: ["i"], shell: false });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("fails to start a Windows shim that would need a shell", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const prefix = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-sync-shim-" });
    const shim = path.join(prefix, "vp.cmd");
    yield* fileSystem.writeFileString(shim, PNPM_SCRIPT_SHIM);

    const error = yield* asWindowsHost(
      ProcessRunner.resolveProcessCommand({ command: "vp", args: ["i"], cwd: prefix }),
      shim,
    ).pipe(Effect.flip);
    expect(error._tag).toBe("ProcessSpawnError");
    expect(error.command).toBe("vp");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
