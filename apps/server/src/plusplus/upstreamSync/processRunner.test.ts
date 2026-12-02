import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { CommandResolutionCache, SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ProcessRunner from "./processRunner.ts";

const NODE = process.execPath;
const SLOW_TEST_TIMEOUT = 20_000;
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

it.effect("captures the exit code and both output streams", () =>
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

it.effect("passes arguments verbatim, never through a shell", () =>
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

it.effect("fails with a typed error when the executable does not exist", () =>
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

it.effect(
  "kills a process and the children holding its pipes when given the captured pid",
  () =>
    provideRunner(
      Effect.scoped(
        Effect.gen(function* () {
          const runner = yield* ProcessRunner.ProcessRunner;
          const child = yield* runner.spawn({
            command: NODE,
            args: ["-e", SLEEPING_TREE_SOURCE],
            cwd: process.cwd(),
          });
          yield* runner.killTree(child.pid);
          // The pipes only close once the whole tree is gone, so this returns only then.
          const result = yield* child.result;
          expect(result.exitCode).not.toBe(0);
        }),
      ),
    ),
  SLOW_TEST_TIMEOUT,
);

it.effect(
  "kills a child that is still running when its scope closes",
  () =>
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
        const result = yield* child.result;
        expect(result.exitCode).not.toBe(0);
      }),
    ),
  SLOW_TEST_TIMEOUT,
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
