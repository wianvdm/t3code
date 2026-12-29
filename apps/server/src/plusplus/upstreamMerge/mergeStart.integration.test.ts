import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer";
import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import { type Release, type Stop } from "@t3tools/contracts/plusplus/upstreamMerge";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import {
  SEAM_REGISTRY_PATH,
  type SeamRegistry,
  serializeRegistry,
} from "../../../../../scripts/seamRegistry.ts";
import { UPSTREAM_URL, upstreamReleaseRef } from "../../../../../scripts/upstreamSync/core.ts";
import * as ServerConfig from "../../config.ts";
import { isProcessAlive } from "../../serverRuntimeState.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { layerChildProcesses } from "./layers.ts";
import { LegacyRuns } from "./legacyRuns.ts";
import { MergeConfig } from "./mergeConfig.ts";
import {
  CleanupModule,
  DecisionsModule,
  notBuilt,
  ReleaseModule,
  RulesModule,
  RunStore,
  Script,
} from "./modules.ts";
import * as Folder from "./folder.ts";
import * as Process from "./process.ts";
import * as ReleaseLayer from "./release.ts";
import * as Rules from "./rules.ts";
import { acceptCommand, applyOutcome, createRun } from "./runMachine.ts";
import * as Store from "./runStore.ts";
import * as ScriptRunner from "./script.ts";

const TAG = "v1.2.3";
const RUN_ID = "run-1";
const PROJECT_ID = ProjectId.make("project-1");
const AT = "2026-01-01T00:00:00.000Z";
const FORK_URL = "https://github.com/WianVDM/t3code.git";
const CONFLICT_PATH = "packages/area/conflict.txt";
const VENDORED_CONFLICT_PATH = ".repos/vendor/conflict.txt";
const TEXT = "one\ntwo\nthree\n";
const COMMITTER = "committer Test <test@example.invalid> 1700000000 +0000";
const FRESH: Release = { state: "none", attention: "new", skipped: [] };
const HOLD_SOCKET_SOURCE =
  'require("node:net").connect(Number(process.env.T3_MERGE_TEST_SOCKET), "127.0.0.1");';

const watchProcessSocket = Effect.gen(function* () {
  const server = yield* NodeSocketServer.make({ host: "127.0.0.1", port: 0 });
  if (server.address._tag !== "InetAddressV4") return yield* Effect.die("Unexpected address.");
  const connected = yield* Deferred.make<void>();
  const closed = yield* Deferred.make<void>();
  yield* server
    .run((socket) =>
      socket.reader.pipe(
        Effect.flatMap(({ pull }) =>
          Deferred.succeed(connected, undefined).pipe(Effect.andThen(Effect.forever(pull))),
        ),
        Effect.scoped,
        Effect.ignore,
        Effect.ensuring(Deferred.succeed(closed, undefined)),
      ),
    )
    .pipe(Effect.forkScoped);
  return { port: server.address.port, connected, closed };
});

const nodeOptionsWithSocketHolder = (existing: string | undefined, helper: string) =>
  [existing, `--require ${JSON.stringify(helper)}`]
    .filter((value) => value !== undefined)
    .join(" ");

type Files = Readonly<Record<string, string>>;

const importedCommit = (input: {
  readonly ref: string;
  readonly mark: number;
  readonly message: string;
  readonly parent?: number;
  readonly files: Files;
}) =>
  [
    `commit ${input.ref}`,
    `mark :${input.mark}`,
    COMMITTER,
    `data ${input.message.length}`,
    input.message,
    ...(input.parent === undefined ? [] : [`from :${input.parent}`]),
    ...Object.entries(input.files).flatMap(([name, text]) => [
      `M 100644 inline ${name}`,
      `data ${text.length}`,
      text,
    ]),
    "",
  ].join("\n");

const COMMON = importedCommit({
  ref: "refs/heads/main",
  mark: 1,
  message: "shared",
  files: {
    "packages/area/package.json": '{ "name": "@demo/area" }\n',
    [CONFLICT_PATH]: TEXT,
    [VENDORED_CONFLICT_PATH]: TEXT,
  },
});
const UPSTREAM = `${COMMON}${importedCommit({
  ref: "refs/heads/release",
  mark: 2,
  message: "release",
  parent: 1,
  files: {
    [CONFLICT_PATH]: TEXT.replace("one", "one-upstream"),
    [VENDORED_CONFLICT_PATH]: TEXT.replace("one", "one-upstream"),
    "upstream.txt": "upstream\n",
  },
})}reset refs/tags/${TAG}\nfrom :2\n\n`;

const registryAt = (upstreamRef: string): SeamRegistry => ({
  version: 2,
  upstreamRef,
  features: {},
  files: {},
  siblings: [],
});

const layerStore = (root: string) =>
  Store.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ServerConfig.layerTest(root, root),
        Layer.succeed(LegacyRuns, { read: Effect.succeed({ runs: [], unreadable: [] }) }),
        layerChildProcesses.pipe(Layer.provide(Process.layer)),
        Digest.layerWebCrypto,
      ),
    ),
  );

const inheritedEnvironment = HostProcess.Environment.defaultValue();
const layerGit = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-merge-start-config-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(
    Layer.succeed(HostProcess.Environment, {
      ...inheritedEnvironment,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    }),
  ),
);

const makeWorld = Effect.fn("mergeStart.test.makeWorld")(function* (
  options: { readonly cutHistory?: boolean; readonly pauseAtApplying?: boolean } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-merge-start-" });
  const [checkout, upstream, fork] = ["checkout", "upstream", "fork"].map((name) =>
    path.join(root, name),
  ) as [string, string, string];
  const stateRoot = path.join(root, "state");
  const folder = `${checkout}-upstream-sync-${TAG}`;
  const branch = `sync/upstream-${TAG}`;
  const processSocket = yield* watchProcessSocket;
  const socketHolder = path.join(root, "hold-socket.cjs");
  yield* fs.writeFileString(socketHolder, HOLD_SOCKET_SOURCE);

  const git = (cwd: string, args: ReadonlyArray<string>, stdin?: string) =>
    driver
      .execute({
        operation: "mergeStart.test.git",
        cwd,
        args,
        ...(stdin === undefined ? {} : { stdin }),
      })
      .pipe(Effect.map((result) => result.stdout.trim()));

  yield* Effect.forEach([checkout, upstream, fork], (directory) => fs.makeDirectory(directory));
  for (const repository of [checkout, upstream, fork]) {
    yield* git(repository, ["init", "--quiet", "--initial-branch=main"]);
  }
  yield* git(upstream, ["fast-import", "--quiet", "--force"], UPSTREAM);
  const mergeBaseSha = yield* git(upstream, ["rev-parse", "main"]);
  const forkStream = `${COMMON}${importedCommit({
    ref: "refs/heads/main",
    mark: 3,
    message: "fork",
    parent: 1,
    files: {
      [CONFLICT_PATH]: TEXT.replace("one", "one-fork"),
      [VENDORED_CONFLICT_PATH]: TEXT.replace("one", "one-fork"),
      [SEAM_REGISTRY_PATH]: serializeRegistry(registryAt(mergeBaseSha)),
    },
  })}`;
  yield* git(fork, ["fast-import", "--quiet", "--force"], forkStream);

  const settings = [
    ["user.name", "Test"],
    ["user.email", "test@example.invalid"],
    ["commit.gpgsign", "false"],
    ["remote.origin.url", FORK_URL],
    [`url.${(yield* path.toFileUrl(fork)).href}.insteadOf`, FORK_URL],
    [`url.${(yield* path.toFileUrl(upstream)).href}.insteadOf`, UPSTREAM_URL],
  ];
  for (const [name, value] of settings) yield* git(checkout, ["config", name!, value!]);
  if (options.cutHistory ?? true) {
    yield* git(checkout, [
      "fetch",
      "--no-tags",
      "--no-recurse-submodules",
      "--depth=1",
      UPSTREAM_URL,
      `+refs/tags/${TAG}:${upstreamReleaseRef(TAG)}`,
    ]);
  }

  const shown: Release[] = [];
  const spawned: number[] = [];
  const cleanupCalls: string[] = [];
  let reapplyCalls = 0;
  let preparePid: number | undefined;
  let prepareDone = false;
  let pauseAtApplying = options.pauseAtApplying ?? false;
  const applying = yield* Deferred.make<void>();

  const layerCleanup = Layer.succeed(CleanupModule, {
    inspect: (leftover) =>
      Effect.succeed({
        path: leftover,
        exists: false,
        registered: false,
        ownedBy: null,
        realFiles: { paths: [], count: 0 },
      }),
    clear: notBuilt,
    resumeDeletes: () => Effect.void,
    remove: (run, reason) =>
      Effect.gen(function* () {
        cleanupCalls.push(reason);
        if (yield* fs.exists(run.worktreePath)) {
          yield* git(run.forkCheckoutPath, ["worktree", "remove", "--force", run.worktreePath]);
        }
        yield* git(run.forkCheckoutPath, ["update-ref", "-d", `refs/heads/${run.branch}`]);
        yield* git(run.forkCheckoutPath, ["update-ref", "-d", upstreamReleaseRef(run.tag)]);
        return { next: "rules", status: "removing" } as const;
      }).pipe(Effect.orDie),
  });
  const layerDecisions = Layer.succeed(DecisionsModule, {
    content: notBuilt,
    decide: notBuilt,
    decideMany: notBuilt,
    lock: notBuilt,
    reopenForAi: notBuilt,
    reopenForUser: notBuilt,
    settleFromFolder: notBuilt,
    reapply: () =>
      Effect.sync(() => {
        reapplyCalls++;
      }).pipe(Effect.andThen(notBuilt)),
  });

  let observePrepare = options.pauseAtApplying ?? false;
  const layerObservedProcesses = Layer.unwrap(
    Effect.gen(function* () {
      const real = yield* Process.ProcessRunner;
      return Layer.succeed(Process.ProcessRunner, {
        run: (command) => {
          // A workspace script puts its own `vp.cmd` first on PATH, which the runner refuses to start.
          if (command.command === "vp") return real.run({ ...command, command: "node" });
          const observe = observePrepare && command.args.includes("prepare");
          if (!observe) return real.run(command);
          observePrepare = false;
          return real.run({
            ...command,
            env: {
              ...command.env,
              T3_MERGE_TEST_SOCKET: String(processSocket.port),
              NODE_OPTIONS: nodeOptionsWithSocketHolder(
                command.env?.NODE_OPTIONS ?? inheritedEnvironment.NODE_OPTIONS,
                socketHolder,
              ),
            },
          });
        },
      });
    }),
  ).pipe(Layer.provide(Process.layer));
  const layerRealScript = ScriptRunner.layer.pipe(Layer.provide(layerObservedProcesses));
  const layerScript = Layer.unwrap(
    Effect.gen(function* () {
      const real = yield* Script;
      return Layer.succeed(Script, {
        run: (command, args, options) =>
          real.run(command, args, {
            onSpawn: (child) =>
              Effect.sync(() => {
                spawned.push(child.pid);
                if (command === "prepare") preparePid = child.pid;
              }).pipe(Effect.andThen(options.onSpawn(child))),
            onEvent: (event) =>
              Effect.gen(function* () {
                if (command === "prepare" && event._tag === "done") prepareDone = true;
                yield* options.onEvent(event);
                const pause =
                  pauseAtApplying &&
                  command === "prepare" &&
                  event._tag === "progress" &&
                  event.label === "Applying the rules";
                if (!pause) return;
                pauseAtApplying = false;
                yield* Deferred.succeed(applying, undefined);
                return yield* Effect.never;
              }),
          }),
      });
    }),
  ).pipe(Layer.provide(layerRealScript));

  const layerModules = Layer.mergeAll(ReleaseLayer.layer, Rules.layer).pipe(
    Layer.provideMerge(Folder.layer),
    Layer.provideMerge(Layer.mergeAll(layerCleanup, layerDecisions)),
    Layer.provide(
      Layer.mergeAll(
        layerScript,
        layerObservedProcesses,
        Layer.succeed(GitVcsDriver.GitVcsDriver, driver),
        Layer.succeed(MergeConfig, { tag: TAG, baseBranch: "main", error: null }),
      ),
    ),
    Layer.provideMerge(layerStore(stateRoot)),
    Layer.provide(NodeServices.layer),
  );
  const services = yield* Layer.build(layerModules);
  const releaseModule = yield* ReleaseModule.pipe(Effect.provide(services));
  const rules = yield* RulesModule.pipe(Effect.provide(services));
  const store = yield* RunStore.pipe(Effect.provide(services));
  const cleanup = yield* CleanupModule.pipe(Effect.provide(services));

  const projectWith = (release: Release) => ({
    projectId: PROJECT_ID,
    forkCheckoutPath: checkout,
    release,
    show: (next: Release) => Effect.sync(() => void shown.push(next)),
  });

  return {
    root,
    checkout,
    upstream,
    fork,
    folder,
    branch,
    mergeBaseSha,
    shown,
    spawned,
    cleanupCalls,
    reapplyCalls: () => reapplyCalls,
    preparePid: () => preparePid,
    prepareDone: () => prepareDone,
    processSocket,
    applying,
    releaseModule,
    rules,
    store,
    cleanup,
    projectWith,
    git,
    path,
    fs,
  };
});

const expectNoResidue = (root: string, spawned: ReadonlyArray<number>) =>
  Effect.gen(function* () {
    expect(spawned.length).toBeGreaterThan(0);
    for (const pid of spawned) expect(isProcessAlive(pid)).toBe(false);
    expect(yield* FileSystem.FileSystem.pipe(Effect.flatMap((fs) => fs.exists(root)))).toBe(false);
  });

it.live("release repair reaches pinned items after the rules process is killed", () =>
  Effect.gen(function* () {
    const { root, spawned } = yield* Effect.scoped(
      Effect.gen(function* () {
        const world = yield* makeWorld({ pauseAtApplying: true });
        const blocked = yield* world.releaseModule.check(world.projectWith(FRESH));
        expect(blocked).toMatchObject({
          state: "blocked",
          tag: TAG,
          blocker: { kind: "history", fix: "idle" },
        });
        expect(yield* world.fs.exists(world.folder)).toBe(false);
        expect(
          yield* world.git(world.checkout, ["for-each-ref", "--format=%(refname)", "refs/heads"]),
        ).toBe("");

        const ready = yield* world.releaseModule.fixBlocker(
          world.projectWith(blocked),
          "history",
          undefined,
        );
        expect(ready).toMatchObject({ state: "ready", tag: TAG });
        expect(ready.trial).toMatchObject({
          baseSha: yield* world.git(world.fork, ["rev-parse", "main"]),
          upstreamSha: yield* world.git(world.upstream, ["rev-parse", `refs/tags/${TAG}`]),
        });
        expect(world.shown.some((release) => release.blocker?.progress !== undefined)).toBe(true);
        expect(yield* world.fs.exists(world.folder)).toBe(false);

        const trial = ready.trial!;
        const pins = {
          baseSha: trial.baseSha,
          upstreamSha: trial.upstreamSha,
          mergeBaseSha: world.mergeBaseSha,
        };
        const movedBase = yield* world.git(world.fork, [
          "commit-tree",
          `${pins.baseSha}^{tree}`,
          "-p",
          pins.baseSha,
          "-m",
          "base moved",
        ]);
        yield* world.git(world.fork, ["update-ref", "refs/heads/main", movedBase]);
        const movedTag = yield* world.git(world.upstream, [
          "commit-tree",
          `${pins.upstreamSha}^{tree}`,
          "-p",
          pins.upstreamSha,
          "-m",
          "tag moved",
        ]);
        yield* world.git(world.upstream, ["update-ref", `refs/tags/${TAG}`, movedTag]);

        const started = createRun({
          runId: RUN_ID,
          projectId: PROJECT_ID,
          forkCheckoutPath: world.checkout,
          tag: TAG,
          release: ready,
          pins,
          now: AT,
        });
        yield* world.store.create(started);
        const configBefore = yield* world.fs.readFileString(
          world.path.join(world.checkout, ".git", "config"),
        );
        const running = yield* Effect.forkChild(world.rules.run(started));
        yield* Deferred.await(world.applying);
        yield* Deferred.await(world.processSocket.connected);
        const interruptedPid = world.preparePid()!;
        expect(isProcessAlive(interruptedPid)).toBe(true);
        yield* Fiber.interrupt(running);
        // Only its death closes the socket. On Linux the pid still answers until Node reaps it.
        yield* Deferred.await(world.processSocket.closed);
        const interrupted = yield* world.store.get(RUN_ID);
        expect(interrupted.progress?.label).toBe("Applying the rules");
        expect(interrupted.items).toEqual([]);
        expect(world.prepareDone()).toBe(false);

        const continued = yield* world.store.get(RUN_ID);
        const outcome = yield* world.rules.run(continued);
        if ("stopped" in outcome) {
          return yield* Effect.die(new Error(outcome.stopped.lines.join("\n")));
        }
        expect(outcome).toMatchObject({ next: "decide", status: "waiting" });
        expect((yield* world.store.get(RUN_ID)).items.map((item) => item.path)).toEqual(
          expect.arrayContaining([CONFLICT_PATH, VENDORED_CONFLICT_PATH]),
        );
        expect(yield* world.git(world.folder, ["rev-parse", "HEAD"])).toBe(pins.baseSha);
        expect(yield* world.git(world.folder, ["rev-parse", "MERGE_HEAD"])).toBe(pins.upstreamSha);
        expect(yield* world.git(world.folder, ["branch", "--show-current"])).toBe(world.branch);
        const vendored = yield* world.fs.readFileString(
          world.path.join(world.folder, VENDORED_CONFLICT_PATH),
        );
        expect(vendored).toContain("one-upstream");
        expect(vendored).toContain("one-fork");
        expect(yield* world.fs.exists(world.path.join(world.folder, "node_modules"))).toBe(false);
        expect(
          yield* world.fs.readFileString(world.path.join(world.checkout, ".git", "config")),
        ).toBe(configBefore);

        yield* world.cleanup.remove(started, "rebuild");
        return { root: world.root, spawned: world.spawned };
      }),
    );
    yield* expectNoResidue(root, spawned);
  }).pipe(Effect.provide(layerGit)),
);

it.live("rebuild restores the tag and calls reapply; an integrated tag makes no folder", () =>
  Effect.gen(function* () {
    const { root, spawned } = yield* Effect.scoped(
      Effect.gen(function* () {
        const world = yield* makeWorld({ cutHistory: false });
        const ready = yield* world.releaseModule.check(world.projectWith(FRESH));
        expect(ready).toMatchObject({ state: "ready", tag: TAG });
        const trial = ready.trial!;
        const pins = {
          baseSha: trial.baseSha,
          upstreamSha: trial.upstreamSha,
          mergeBaseSha: world.mergeBaseSha,
        };
        const started = createRun({
          runId: RUN_ID,
          projectId: PROJECT_ID,
          forkCheckoutPath: world.checkout,
          tag: TAG,
          release: ready,
          pins,
          now: AT,
        });
        yield* world.store.create(started);
        const outcome = yield* world.rules.run(started);
        if ("stopped" in outcome) {
          return yield* Effect.die(new Error(outcome.stopped.lines.join("\n")));
        }
        expect(outcome).toMatchObject({ next: "decide", status: "waiting" });
        expect(world.reapplyCalls()).toBe(1);
        // Right after the script the app may take nothing for the work of somebody else.
        const listed = (...args: ReadonlyArray<string>) => world.git(world.folder, args);
        const unmerged = yield* listed("diff", "--name-only", "--diff-filter=U");
        expect(unmerged.split("\n")).toContain(CONFLICT_PATH);
        const gitDir = yield* listed("rev-parse", "--absolute-git-dir");
        const marker = yield* world.fs.readFileString(
          world.path.join(gitDir, "upstream-merge-rules"),
        );
        const rules = /"tree":"([0-9a-f]+)"/u.exec(marker)?.[1] ?? "no rules result";
        const changed = (yield* listed("diff", "--name-only", rules, "--")).split("\n");
        const known = ["", ...unmerged.split("\n")];
        expect(changed.filter((path) => !known.includes(path))).toEqual([]);
        expect(yield* listed("ls-files", "--others", "--exclude-standard")).toBe("");
        const saved = yield* world.store.change(RUN_ID, {}, (current) =>
          applyOutcome(current, outcome, AT),
        );
        const stop: Stop = {
          step: "rules",
          code: "tool",
          lines: ["stopped for rebuild"],
          action: "rebuild",
          hasOutput: false,
        };
        const rebuilding = acceptCommand(
          { name: "rebuild", input: { runId: RUN_ID } },
          applyOutcome(saved, { stopped: stop }, AT),
          AT,
        );
        yield* world.store.change(RUN_ID, {}, () => rebuilding);

        const rebuilt = yield* world.rules.rebuild(rebuilding);
        expect(rebuilt).toEqual({
          stopped: {
            step: "rules",
            code: "tool",
            lines: ["not built yet"],
            action: "rebuild",
            hasOutput: true,
          },
        });
        expect(world.cleanupCalls).toEqual(["rebuild"]);
        expect(world.reapplyCalls()).toBe(2);
        expect((yield* world.store.get(RUN_ID)).pins).toEqual(pins);
        expect(yield* world.git(world.checkout, ["rev-parse", upstreamReleaseRef(TAG)])).toBe(
          pins.upstreamSha,
        );
        expect(yield* world.git(world.folder, ["rev-parse", "HEAD"])).toBe(pins.baseSha);
        expect(yield* world.git(world.folder, ["rev-parse", "MERGE_HEAD"])).toBe(pins.upstreamSha);

        yield* world.store.change(RUN_ID, {}, (current) => ({ ...current, status: "closed" }));
        const merged = yield* world.git(world.checkout, [
          "commit-tree",
          `${pins.baseSha}^{tree}`,
          "-p",
          pins.baseSha,
          "-p",
          pins.upstreamSha,
          "-m",
          `Merge tag '${TAG}' into ${world.branch}`,
        ]);
        yield* world.git(world.fork, [
          "fetch",
          "--no-tags",
          "--no-write-fetch-head",
          world.checkout,
          merged,
        ]);
        yield* world.git(world.fork, ["update-ref", "refs/heads/main", merged]);

        const alreadyMerged = yield* world.releaseModule.check(world.projectWith(FRESH));
        expect(alreadyMerged).toMatchObject({ state: "none", mergedTag: TAG });
        expect(yield* world.fs.exists(world.folder)).toBe(true);
        expect(yield* world.git(world.folder, ["rev-parse", "HEAD"])).toBe(pins.baseSha);

        yield* world.cleanup.remove(rebuilding, "rebuild");
        expect(yield* world.fs.exists(world.folder)).toBe(false);
        return { root: world.root, spawned: world.spawned };
      }),
    );
    yield* expectNoResidue(root, spawned);
  }).pipe(Effect.provide(layerGit)),
);
