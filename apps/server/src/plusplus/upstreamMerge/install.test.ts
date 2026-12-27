import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type { Item, Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { ensureInstalled, isInstallSettled } from "./install.ts";
import { RunStore } from "./modules.ts";
import * as Process from "./process.ts";

const RUN_ID = "run-1";
const MODULES_FILE = "node_modules/.modules.yaml";
const STAMP_FILE = "upstream-merge-install.json";
const STALE = "Error: ERR_PNPM_OUTDATED_LOCKFILE";

const NODE_VERSION = "vp node --version";
const INSTALL = "vp i --ignore-scripts --frozen-lockfile";
const REBUILD = "vp pm rebuild esbuild node-pty sharp";
const FULL_INSTALL = [NODE_VERSION, INSTALL, REBUILD];

interface Behaviour {
  readonly nodeVersion?: string;
  /** Takes the place of a command; undefined lets it succeed. */
  readonly answer?: (
    command: string,
  ) =>
    | Effect.Effect<Process.ProcessResult, Process.ProcessSpawnError | Process.ProcessTimeoutError>
    | undefined;
  /** Runs while the install runs. */
  readonly duringInstall?: Effect.Effect<void>;
}

const result = (exitCode: number, stdout: string, stderr: ReadonlyArray<string> = []) => ({
  exitCode,
  stdoutTail: [stdout],
  stderrTail: stderr,
  errorLines: [],
});

const layerGit = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-merge-install-git-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const makeFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-merge-install-" });
  const write = Effect.fnUntraced(function* (file: string, content: string) {
    const target = path.join(folder, file);
    yield* fs.makeDirectory(path.dirname(target), { recursive: true });
    yield* fs.writeFileString(target, content);
  }, Effect.orDie);
  const gitIn = (...args: ReadonlyArray<string>) =>
    git.execute({ operation: "install.test", cwd: folder, args }).pipe(Effect.orDie);
  yield* gitIn("init", "--quiet");
  yield* write(".gitignore", "node_modules\n");
  yield* write("package.json", "{}\n");
  yield* write("apps/server/package.json", "{}\n");
  yield* write("pnpm-lock.yaml", "lock\n");
  yield* write("patches/a.patch", "patch\n");
  yield* gitIn("add", "--all");

  let behaviour: Behaviour = {};
  const commands: string[] = [];
  const limits: Array<readonly [boolean, boolean]> = [];
  const environments: Array<Readonly<Record<string, string | undefined>> | undefined> = [];
  const tracked: string[] = [];
  const output: string[] = [];

  const layerRunner = Layer.succeed(Process.ProcessRunner, {
    run: <E, R>(command: Process.ProcessCommand<E, R>) =>
      Effect.gen(function* () {
        const name = [command.command, ...command.args].join(" ");
        commands.push(name);
        limits.push([command.idleLimit !== undefined, command.totalLimit !== undefined]);
        environments.push(command.env);
        yield* command.onSpawn?.({ pid: 1, startedAt: 1 }) ?? Effect.void;
        const answer = behaviour.answer?.(name);
        if (answer !== undefined) {
          const answered = yield* answer;
          yield* Effect.forEach(answered.stderrTail, (line) => command.onStderrLine!(line));
          return answered;
        }
        if (name === NODE_VERSION) return result(0, behaviour.nodeVersion ?? "v1.0.0");
        if (name === INSTALL) {
          yield* write(MODULES_FILE, "modules\n");
          yield* behaviour.duringInstall ?? Effect.void;
        }
        return result(0, "done");
      }),
  });
  const store: Pick<RunStore["Service"], "trackChild" | "appendOutput"> = {
    trackChild: (_runId, child) =>
      Effect.sync(() => {
        tracked.push(child.label);
      }),
    appendOutput: (_runId, step, text) =>
      Effect.sync(() => {
        output.push(`${step}: ${text}`);
      }),
  };
  const layerStore = Layer.succeed(RunStore, store as RunStore["Service"]);

  const run = { runId: RUN_ID, worktreePath: folder, items: [] } as unknown as Run;
  return {
    folder,
    write,
    remove: (file: string) => fs.remove(path.join(folder, file)).pipe(Effect.orDie),
    hasStamp: fs.exists(path.join(folder, ".git", STAMP_FILE)).pipe(Effect.orDie),
    behave: (next: Behaviour) => {
      behaviour = next;
    },
    /** The commands of one call, with its result. */
    install: Effect.suspend(() => {
      commands.length = 0;
      return ensureInstalled(run).pipe(
        Effect.map((installed) => ({ ...installed, commands: [...commands] })),
      );
    }).pipe(Effect.provide(Layer.mergeAll(layerRunner, layerStore))),
    limits,
    environments,
    tracked,
    output,
  };
});

const withFixture = <A, E, R>(
  body: (fixture: Effect.Success<typeof makeFixture>) => Effect.Effect<A, E, R>,
) => makeFixture.pipe(Effect.flatMap(body), Effect.scoped, Effect.provide(layerGit));

const INSTALLED = { state: "installed", commands: FULL_INSTALL };
const CURRENT = { state: "current", commands: [NODE_VERSION] };

describe("ensureInstalled", () => {
  it.live("installs once, then again for each input that changes", () =>
    withFixture(
      Effect.fnUntraced(function* (test) {
        expect(yield* test.install).toEqual(INSTALLED);
        expect(yield* test.install).toEqual(CURRENT);

        const changes = [
          test.write("pnpm-lock.yaml", "other lock\n"),
          test.write("pnpm-workspace.yaml", "packages: []\n"),
          test.write(".npmrc", "hoist=false\n"),
          test.write(".pnpmfile.cjs", "module.exports = {};\n"),
          test.write("apps/server/package.json", '{"name":"server"}\n'),
          test.write("patches/a.patch", "other patch\n"),
          test.write("patches/untracked.patch", "patch\n"),
          test.write(".node-version", "1.0.0\n"),
          test.remove("pnpm-lock.yaml"),
          Effect.sync(() => test.behave({ nodeVersion: "v2.0.0" })),
        ];
        for (const change of changes) {
          yield* change;
          expect(yield* test.install).toEqual(INSTALLED);
          expect(yield* test.install).toEqual(CURRENT);
        }

        yield* test.write("apps/server/index.ts", "export {};\n");
        expect(yield* test.install).toEqual(CURRENT);
      }),
    ),
  );

  it.live("redoes an install that was cut off", () =>
    withFixture(
      Effect.fnUntraced(function* (test) {
        const started = yield* Deferred.make<void>();
        test.behave({
          duringInstall: Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
        });
        const running = yield* Effect.forkChild(test.install);
        yield* Deferred.await(started);
        yield* Fiber.interrupt(running);
        expect(yield* test.hasStamp).toBe(false);

        test.behave({});
        expect(yield* test.install).toEqual(INSTALLED);
        yield* test.write(`.git/${STAMP_FILE}`, '{"inputs":"');
        expect(yield* test.install).toEqual(INSTALLED);
        yield* test.remove(MODULES_FILE);
        expect(yield* test.install).toEqual(INSTALLED);
      }),
    ),
  );

  it.live("leaves no stamp when the inputs change during the install", () =>
    withFixture(
      Effect.fnUntraced(function* (test) {
        test.behave({ duringInstall: test.write("package.json", '{"name":"moved"}\n') });
        expect(yield* test.install).toEqual(INSTALLED);
        expect(yield* test.hasStamp).toBe(false);
        expect(yield* test.install).toEqual(INSTALLED);
      }),
    ),
  );

  it.live("turns every failure of vp into findings and leaves no stamp", () =>
    withFixture(
      Effect.fnUntraced(function* (test) {
        const failing = Effect.fnUntraced(function* (
          command: string,
          answer: NonNullable<ReturnType<NonNullable<Behaviour["answer"]>>>,
        ) {
          test.behave({ answer: (name) => (name === command ? answer : undefined) });
          const installed = yield* test.install;
          expect(yield* test.hasStamp).toBe(false);
          return installed.state === "failed" ? installed.findings : [];
        });

        expect(yield* failing(INSTALL, Effect.succeed(result(1, "", [STALE])))).toEqual([
          { path: "pnpm-lock.yaml", message: `${INSTALL} ended with code 1.\n${STALE}` },
        ]);
        expect(test.output).toContain(`checks: $ ${INSTALL}\n${STALE}\n`);
        expect(yield* failing(REBUILD, Effect.succeed(result(1, "gyp ERR! build")))).toEqual([
          { message: `${REBUILD} ended with code 1.\ngyp ERR! build` },
        ]);
        const timeout = new Process.ProcessTimeoutError({
          limit: "idle",
          stderrTail: ["still going"],
          errorLines: [],
        });
        expect(yield* failing(INSTALL, Effect.fail(timeout))).toEqual([
          { message: `${INSTALL} exceeded its idle time limit.\nstill going` },
        ]);
        const missing = new Process.ProcessSpawnError({ command: "vp", cause: "ENOENT" });
        expect(yield* failing(NODE_VERSION, Effect.fail(missing))).toEqual([
          { message: "Failed to start vp.\nENOENT" },
        ]);
      }),
    ),
  );

  it.live("runs every command under limits and tracked", () =>
    withFixture(
      Effect.fnUntraced(function* (test) {
        yield* test.install;

        expect(test.limits).toEqual(FULL_INSTALL.map(() => [true, true]));
        expect(test.tracked).toEqual([
          "Read the Node version",
          "Install dependencies",
          "Rebuild native modules",
        ]);
        for (const environment of test.environments) {
          expect(environment).toHaveProperty("ELECTRON_RUN_AS_NODE", undefined);
          expect(environment).toHaveProperty("CI", "true");
        }
      }),
    ),
  );
});

describe("isInstallSettled", () => {
  const settled = (path: string, decided: boolean) => {
    const item = { path, ...(decided ? { decision: {} } : {}) } as unknown as Item;
    return isInstallSettled({ items: [item] } as unknown as Run);
  };

  it.each([
    "pnpm-lock.yaml",
    "apps/web/package.json",
    "patches/effect@4.2.0.patch",
    "pnpm-workspace.yaml",
    ".npmrc",
    ".pnpmfile.cjs",
  ])("waits for a decision on %s", (path) => {
    expect(settled(path, false)).toBe(false);
    expect(settled(path, true)).toBe(true);
  });

  it("ignores files the install does not read", () => {
    expect(settled("apps/server/src/patches/a.ts", false)).toBe(true);
    expect(settled("apps/web/package.json.ts", false)).toBe(true);
    expect(settled(".repos/effect/package.json", false)).toBe(true);
  });
});
