// oxlint-disable t3code/no-mock-soup-in-tests -- ++ test predates upstream's mock ban; migrate to fakes separately.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  type OrchestrationV2ThreadShellSnapshot,
  type Project,
  ProjectId,
} from "@t3tools/contracts";
import { UpstreamSyncRun } from "@t3tools/contracts/plusplus/upstreamSync";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as UpstreamMergeAccess from "../UpstreamMergeAccess.ts";
import * as ProcessRunner from "./processRunner.ts";
import { runStateDirectory, writeRunState } from "./runState.ts";
import * as UpstreamSyncService from "./UpstreamSyncService.ts";

const PROJECT_ID = ProjectId.make("project-fork");
const TAG = "v1.2.3";
const SENTINEL_HOOKS_PATH = "sentinel-hooks";
const REPOSITORY_PACKAGE_JSON = new URL("../../../../../package.json", import.meta.url);

const decodeRun = Schema.decodeUnknownEffect(UpstreamSyncRun);
const decodeRepositoryPackage = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ packageManager: Schema.String })),
);

/**
 * `vp run` and `vp exec` put node_modules/.bin first, where `vp` is a Windows shim the runner
 * refuses to start. Dropping those entries resolves the native vp, as the server's own PATH does.
 */
const withoutPackageBinaries = (environment: NodeJS.ProcessEnv, delimiter: string) => {
  const pathKey = Object.keys(environment).find((key) => key.toUpperCase() === "PATH");
  if (pathKey === undefined) return {};
  const kept = environment[pathKey]
    ?.split(delimiter)
    .filter((entry) => !/[\\/]node_modules[\\/]\.bin[\\/]?$/.test(entry));
  return { [pathKey]: kept?.join(delimiter) };
};

/** Real git and real vp against fixture repos; the fake-runner harness cannot see what an install writes. */
it.live("setup leaves the checkout local git config byte-identical", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "upstream-sync-it-" });
      const globalConfig = path.join(root, "global.gitconfig");
      yield* fileSystem.writeFileString(
        globalConfig,
        "[user]\n\tname = Fixture\n\temail = fixture@example.invalid\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n",
      );
      const { CI: _inheritedCi, ...inheritedEnvironment } = process.env;
      const delimiter = (yield* HostProcess.Platform) === "win32" ? ";" : ":";
      // A CI-set pnpm defaults to a frozen lockfile, which the lockfile-less fixture does not have.
      const environment = {
        ...inheritedEnvironment,
        ...withoutPackageBinaries(inheritedEnvironment, delimiter),
        GIT_CONFIG_GLOBAL: globalConfig,
        GIT_CONFIG_NOSYSTEM: "1",
      };
      const runnerLayer = ProcessRunner.layer.pipe(
        Layer.provide(Layer.succeed(HostProcess.Environment, environment)),
      );

      const checkout = path.join(root, "t3code");
      const seed = path.join(root, "seed");
      const origin = path.join(root, "origin.git");
      const worktree = path.join(root, `t3code-upstream-sync-${TAG}`);
      yield* fileSystem.makeDirectory(seed);
      const repositoryPackagePath = yield* path.fromFileUrl(REPOSITORY_PACKAGE_JSON);
      const packageManager = decodeRepositoryPackage(
        yield* fileSystem.readFileString(repositoryPackagePath),
      ).packageManager;
      yield* fileSystem.writeFileString(
        path.join(seed, "package.json"),
        `${JSON.stringify({
          name: "fixture",
          private: true,
          packageManager,
          scripts: { prepare: `git config core.hooksPath ${SENTINEL_HOOKS_PATH}` },
        })}\n`,
      );
      yield* fileSystem.writeFileString(path.join(seed, ".npmrc"), "offline=true\n");
      yield* fileSystem.writeFileString(path.join(seed, "pnpm-workspace.yaml"), "packages: []\n");

      const configDirectory = path.join(root, "config");
      const config = yield* ServerConfig.ServerConfig.pipe(
        Effect.provide(ServerConfig.layerTest(configDirectory, configDirectory)),
      );
      const stateDirectory = yield* runStateDirectory(config.stateDir);
      const seeded = yield* decodeRun({
        runId: "run-cancelled-after-preflight",
        projectId: PROJECT_ID,
        tag: TAG,
        forkCheckoutPath: checkout,
        worktreePath: worktree,
        branch: `sync/upstream-${TAG}`,
        phase: "preflight",
        status: "cancelled",
        lastCompletedPhase: "preflight",
        stops: [],
        events: [],
        createdAt: "2026-12-02T10:00:00.000Z",
        updatedAt: "2026-12-02T10:01:00.000Z",
      }).pipe(Effect.orDie);
      yield* writeRunState(stateDirectory, seeded);

      const project: Project = {
        id: PROJECT_ID,
        title: "t3code",
        workspaceRoot: checkout,
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-12-02T10:00:00.000Z",
        updatedAt: "2026-12-02T10:00:00.000Z",
        deletedAt: null,
      };
      const dependencies = Layer.mergeAll(
        ServerConfig.layerTest(configDirectory, configDirectory),
        Layer.mock(ProjectService.ProjectService)({
          getById: () => Effect.succeedSome(project),
        }),
        Layer.succeed(UpstreamMergeAccess.UpstreamMergeAccess, { check: Effect.succeed(true) }),
        Layer.mock(ProjectionStoreV2)({
          getShellSnapshot: () =>
            Effect.succeed({
              schemaVersion: 1,
              snapshotSequence: 0,
              threads: [],
              archivedThreads: [],
            } as unknown as OrchestrationV2ThreadShellSnapshot),
        }),
        runnerLayer,
        SecureRandom.layerWebCrypto,
      );
      const serviceLayer = Layer.effect(
        UpstreamSyncService.UpstreamSyncService,
        UpstreamSyncService.make,
      ).pipe(Layer.provide(dependencies));

      const runner = yield* ProcessRunner.ProcessRunner.pipe(Effect.provide(runnerLayer));
      const git = Effect.fn("fixture.git")(function* (cwd: string, args: ReadonlyArray<string>) {
        const result = yield* Effect.scoped(
          runner.spawn({ command: "git", args, cwd }).pipe(Effect.flatMap((child) => child.result)),
        );
        expect(result, `git ${args.join(" ")}`).toMatchObject({ exitCode: 0 });
        return result.stdout;
      });
      yield* git(seed, ["init"]);
      yield* git(seed, ["add", "."]);
      yield* git(seed, ["commit", "-m", "fixture"]);
      yield* git(root, ["clone", "--bare", seed, origin]);
      yield* git(root, ["clone", origin, checkout]);
      const configBefore = yield* git(checkout, ["config", "--local", "--list"]);

      // The service forks its phases into the layer's scope, so the whole run stays inside it.
      yield* Effect.gen(function* () {
        const service = yield* UpstreamSyncService.UpstreamSyncService;
        yield* service.resume(seeded.runId);
        // The fixture has no sync script, so prepare stops the run right after setup completed.
        const stopped = yield* service.subscribe(seeded.runId).pipe(
          Stream.filter(
            (item) => (item._tag === "snapshot" ? item.run.status : item.status) === "failed",
          ),
          Stream.runHead,
          Effect.andThen(service.status(seeded.runId)),
        );

        expect({
          lastCompletedPhase: stopped.lastCompletedPhase,
          haltReason: stopped.haltReason,
        }).toEqual({
          lastCompletedPhase: "setup",
          haltReason: expect.stringMatching(/^prepare exited with code/),
        });
        expect(yield* fileSystem.exists(path.join(worktree, "node_modules"))).toBe(true);
      }).pipe(
        Effect.provide(serviceLayer),
        // The runner resolves a command against the ambient environment, not the one it spawns with.
        Effect.provideService(HostProcess.Environment, environment),
      );

      expect(yield* git(checkout, ["config", "--local", "--list"])).toBe(configBefore);
      expect(configBefore).not.toContain("hookspath");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
