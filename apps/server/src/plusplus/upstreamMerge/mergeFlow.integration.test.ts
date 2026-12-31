// oxlint-disable effecttsgo/node-builtin-import -- The fixture builds and drives real Git repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  type ChangeRequest,
  type Project,
  ProjectId,
  type PullRequestDetail,
} from "@t3tools/contracts";
import { type Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import type { ScriptEvent } from "@t3tools/contracts/plusplus/upstreamMergeScript";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import {
  SEAM_REGISTRY_PATH,
  type SeamRegistry,
  serializeRegistry,
} from "../../../../../scripts/seamRegistry.ts";
import { UPSTREAM_URL, upstreamReleaseRef } from "../../../../../scripts/upstreamSync/core.ts";
import * as ServerConfig from "../../config.ts";
import * as GitManager from "../../git/GitManager.ts";
import * as ServerProcessRunner from "../../processRunner.ts";
import * as PullRequestService from "../../pullRequest/PullRequestService.ts";
import * as SourceControlProviderRegistry from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { ProjectService } from "../facade.ts";
import { GitVcsDriver } from "../facade.server.ts";
import { UpstreamMergeAccessState } from "../UpstreamMergeAccess.ts";
import * as Checks from "./checks.ts";
import * as Cleanup from "./cleanup.ts";
import * as Decisions from "./decisions.ts";
import * as Facts from "./facts.ts";
import * as Folder from "./folder.ts";
import { layerChildProcesses } from "./layers.ts";
import * as LegacyRuns from "./legacyRuns.ts";
import { MergeConfig } from "./mergeConfig.ts";
import { AiModule, notBuilt, RunStore, Script } from "./modules.ts";
import * as Process from "./process.ts";
import * as ReleaseLayer from "./release.ts";
import * as Rules from "./rules.ts";
import * as Store from "./runStore.ts";
import * as ScriptRunner from "./script.ts";
import * as Ship from "./ship.ts";
import * as Service from "./UpstreamMergeService.ts";

const PROJECT_ID = ProjectId.make("project-1");
const TAG = "v1.2.3";
const AT = "2026-01-01T00:00:00.000Z";
const FORK_URL = "https://github.com/WianVDM/t3code.git";
const REPOSITORY = "WianVDM/t3code";
const BRANCH = `sync/upstream-${TAG}`;
const BASE_REF = "refs/heads/main";
const BRANCH_REF = `refs/heads/${BRANCH}`;
const CONFLICT = "packages/area/conflict.txt";
const CLEAN = "packages/area/clean.txt";
const REQUIRED = ["Check", "Agent context budget", "Fork Boundaries"] as const;
const COMMITTER = "committer Test <test@example.invalid> 1700000000 +0000";
const INHERITED_REACH = /^(GIT_|GH_|GITHUB_|SSH_)|_PROXY$/i;
const PLATFORM = HostProcess.Platform.defaultValue();
const inherited = Object.fromEntries(
  Object.entries(HostProcess.Environment.defaultValue()).filter(
    ([name]) => !INHERITED_REACH.test(name),
  ),
);
const GIT_ENVIRONMENT = {
  ...inherited,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_ALLOW_PROTOCOL: "file",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: GIT_ENVIRONMENT,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

const lines = (...values: ReadonlyArray<string>) => values.map((value) => `${value}\n`).join("");
const conflict = (first: string, sixth: string) =>
  lines(first, "two", "three", "four", "five", sixth, "seven");
const clean = (first: string, last: string) =>
  lines(first, "beta", "gamma", "delta", "epsilon", "zeta", last);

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
  ref: BASE_REF,
  mark: 1,
  message: "shared",
  files: {
    "packages/area/package.json": '{ "name": "@demo/area" }\n',
    [CONFLICT]: conflict("one", "six"),
    [CLEAN]: clean("alpha", "eta"),
  },
});
const UPSTREAM = `${COMMON}${importedCommit({
  ref: "refs/heads/release",
  mark: 2,
  message: "release",
  parent: 1,
  files: {
    [CONFLICT]: conflict("one-upstream", "six-upstream"),
    [CLEAN]: clean("alpha-upstream", "eta"),
    "upstream.txt": "upstream\n",
  },
})}reset refs/tags/${TAG}\nfrom :2\n\n`;

const registryAt = (upstreamRef: string): SeamRegistry => ({
  version: 2,
  upstreamRef,
  features: {},
  files: {
    [CONFLICT]: { delta: [1, 1], legacy: true },
    [CLEAN]: { delta: [1, 1], legacy: true },
  },
  siblings: [],
});

interface FakePull {
  readonly number: number;
  state: "open" | "closed" | "merged";
  headSha: string;
  body: string;
  labels: ReadonlyArray<string>;
}

interface ScriptGate {
  readonly command: string;
  readonly event: (event: ScriptEvent) => boolean;
  readonly entered: Deferred.Deferred<void>;
}

interface GitGate {
  readonly operation: string;
  readonly args: ReadonlyArray<string>;
  readonly entered: Deferred.Deferred<void>;
}

const makeHost = Effect.fn("mergeFlow.test.makeHost")(function* (
  realDriver: GitVcsDriver.GitVcsDriver["Service"],
) {
  const host = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const root = NodeFS.realpathSync.native(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-merge-flow-")),
      );
      const checkout = NodePath.join(root, "checkout");
      const upstream = NodePath.join(root, "upstream");
      const origin = NodePath.join(root, "origin.git");
      const ghConfig = NodePath.join(root, "gh-config");
      const bin = NodePath.join(root, "bin");
      for (const directory of [checkout, upstream, origin, ghConfig, bin]) {
        NodeFS.mkdirSync(directory);
      }
      const ghLog = NodePath.join(root, "gh.log");
      const ghPreload = NodePath.join(root, "fake-gh.cjs");
      NodeFS.writeFileSync(
        ghPreload,
        `const fs = require("node:fs");\nif (process.argv.includes("repos/WianVDM/t3code/actions/workflows")) { fs.appendFileSync(${JSON.stringify(ghLog)}, process.argv.slice(1).join(" ") + "\\n"); process.exit(0); }\n`,
      );
      // libuv finds an .exe directly on Windows; a gh.cmd would require a shell.
      const gh = NodePath.join(bin, PLATFORM === "win32" ? "gh.exe" : "gh");
      if (PLATFORM === "win32") NodeFS.copyFileSync(process.execPath, gh);
      else NodeFS.symlinkSync(process.execPath, gh);
      git(origin, "init", "--quiet", "--template=", "--bare", "--initial-branch=main");
      git(upstream, "init", "--quiet", "--template=", "--initial-branch=main");
      return { root, checkout, upstream, origin, ghConfig, bin, ghPreload, ghLog };
    }),
    ({ root }) => Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
  );
  // fast-import needs stdin, unlike the small synchronous helper used for the other commands.
  const importStream = (cwd: string, stream: string) => {
    const child = NodeChildProcess.spawnSync(
      "git",
      ["-C", cwd, "fast-import", "--quiet", "--force"],
      {
        input: stream,
        env: GIT_ENVIRONMENT,
        encoding: "utf8",
      },
    );
    if (child.status !== 0) throw new Error(child.stderr);
  };
  importStream(host.upstream, UPSTREAM);
  const mergeBaseSha = git(host.upstream, "rev-parse", "main");
  const fork = `${COMMON}${importedCommit({
    ref: BASE_REF,
    mark: 3,
    message: "fork",
    parent: 1,
    files: {
      [CONFLICT]: conflict("one-fork", "six-fork"),
      [CLEAN]: clean("alpha", "eta-fork"),
      [SEAM_REGISTRY_PATH]: serializeRegistry(registryAt(mergeBaseSha)),
    },
  })}`;
  importStream(host.origin, fork);
  git(host.checkout, "init", "--quiet", "--template=", "--initial-branch=main");
  const settings = [
    ["user.name", "Test"],
    ["user.email", "test@example.invalid"],
    ["commit.gpgsign", "false"],
    ["core.autocrlf", "false"],
    ["remote.origin.url", FORK_URL],
    ["remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"],
    [`url.${NodeURL.pathToFileURL(host.origin).href}.insteadOf`, FORK_URL],
    [`url.${NodeURL.pathToFileURL(host.upstream).href}.insteadOf`, UPSTREAM_URL],
  ];
  for (const [name, value] of settings) git(host.checkout, "config", name!, value!);
  git(host.checkout, "fetch", "--quiet", "--no-tags", "origin");
  git(host.checkout, "reset", "--quiet", "--hard", "refs/remotes/origin/main");
  git(
    host.checkout,
    "fetch",
    "--quiet",
    "--no-tags",
    UPSTREAM_URL,
    `+refs/tags/${TAG}:${upstreamReleaseRef(TAG)}`,
  );

  const mutable = {
    state: NodePath.join(host.root, "state"),
    runId: "",
    failChecks: true,
    scriptGate: undefined as ScriptGate | undefined,
    gitGate: undefined as GitGate | undefined,
    pull: undefined as FakePull | undefined,
    conflicting: false,
    pushes: [] as Array<string>,
    creates: 0,
  };
  const environment = {
    ...GIT_ENVIRONMENT,
    PATH: `${host.bin}${NodePath.delimiter}${inherited.PATH ?? ""}`,
    NODE_OPTIONS: [inherited.NODE_OPTIONS, `--require ${JSON.stringify(host.ghPreload)}`]
      .filter((value) => value !== undefined)
      .join(" "),
    GH_CONFIG_DIR: host.ghConfig,
    HOME: host.ghConfig,
    USERPROFILE: host.ghConfig,
    APPDATA: host.ghConfig,
    https_proxy: "http://127.0.0.1:1",
    HTTPS_PROXY: "http://127.0.0.1:1",
  };
  const world = { ...host, ...mutable, environment, driver: realDriver, realDriver };
  world.driver = GitVcsDriver.GitVcsDriver.of({
    ...realDriver,
    execute: (input) =>
      Effect.suspend(() => {
        if (input.args[0] === "push") world.pushes.push(input.args.join(" "));
        const gate = world.gitGate;
        const matches =
          gate !== undefined &&
          input.operation === gate.operation &&
          gate.args.every((part) => input.args.includes(part));
        if (!matches) return realDriver.execute(input);
        world.gitGate = undefined;
        return Deferred.succeed(gate.entered, undefined).pipe(Effect.andThen(Effect.never));
      }),
  });
  return world;
});
type Host = Effect.Success<ReturnType<typeof makeHost>>;

const fakeVp = <E, R>(
  host: Host,
  command: Process.ProcessCommand<E, R>,
): Effect.Effect<Process.ProcessResult, E, R> =>
  Effect.gen(function* () {
    const checkFailed = host.failChecks && command.args.join(" ") === "run check";
    const smokeFailed = host.failChecks && command.args.includes("scripts/release-smoke.ts");
    const output = checkFailed
      ? [`${CONFLICT}:1:1: error: the first check failed`]
      : smokeFailed
        ? ["release smoke failed"]
        : command.args.join(" ") === "node --version"
          ? ["v22.0.0"]
          : [];
    if (command.onStdoutLine !== undefined) {
      for (const line of output) yield* command.onStdoutLine(line);
    }
    const exitCode = checkFailed || smokeFailed ? 1 : 0;
    return {
      exitCode,
      stdoutTail: output,
      stderrTail: [],
      errorLines: [],
    } satisfies Process.ProcessResult;
  });

const layerProcesses = (host: Host) =>
  Layer.effect(
    Process.ProcessRunner,
    Effect.map(Process.ProcessRunner, (real) =>
      Process.ProcessRunner.of({
        run: (command) =>
          command.command === "vp"
            ? fakeVp(host, command)
            : real.run({ ...command, env: { ...host.environment, ...command.env } }),
      }),
    ),
  ).pipe(Layer.provide(Process.layer));

const layerScript = (host: Host) => {
  const processes = layerProcesses(host);
  return Layer.effect(
    Script,
    Effect.map(Script, (real) =>
      Script.of({
        run: (command, args, options) =>
          real.run(command, args, {
            onSpawn: options.onSpawn,
            onEvent: (event) =>
              Effect.gen(function* () {
                yield* options.onEvent(event);
                const gate = host.scriptGate;
                if (gate === undefined || gate.command !== command || !gate.event(event)) return;
                host.scriptGate = undefined;
                yield* Deferred.succeed(gate.entered, undefined);
                return yield* Effect.never;
              }),
          }),
      }),
    ),
  ).pipe(Layer.provide(ScriptRunner.layer.pipe(Layer.provide(processes))));
};

const summaries = (host: Host): ReadonlyArray<ChangeRequest> =>
  host.pull === undefined
    ? []
    : [
        {
          provider: "github",
          number: host.pull.number,
          title: "Merge upstream",
          url: `https://github.com/${REPOSITORY}/pull/${host.pull.number}`,
          baseRefName: "main",
          headRefName: BRANCH,
          headRepositoryNameWithOwner: REPOSITORY,
          isCrossRepository: false,
          state: host.pull.state,
          updatedAt: Option.none(),
          closedAt: null,
          mergedAt: null,
        } as ChangeRequest,
      ];

const detailOf = (host: Host) =>
  Effect.gen(function* () {
    const pull = host.pull;
    if (pull === undefined) return yield* Effect.die(new Error("No fake pull request."));
    return {
      provider: "github",
      projectId: PROJECT_ID,
      repository: REPOSITORY,
      number: pull.number,
      title: "Merge upstream",
      body: pull.body,
      url: `https://github.com/${REPOSITORY}/pull/${pull.number}`,
      state: pull.state,
      isDraft: false,
      mergeability: host.conflicting ? "conflicting" : "mergeable",
      headBranch: BRANCH,
      headRepositoryNameWithOwner: REPOSITORY,
      headSha: pull.headSha,
      baseBranch: "main",
      createdAt: AT,
      updatedAt: AT,
      mergedAt: null,
      closedAt: null,
      checks: REQUIRED.map((name) => ({
        name,
        status: "success",
        description: null,
        url: null,
      })),
      labels: pull.labels.map((name) => ({ name })),
      observedAt: yield* Clock.currentTimeMillis,
    } as unknown as PullRequestDetail;
  });

const layerGitHub = (host: Host) => {
  const pullRequests = Layer.succeed(PullRequestService.PullRequestService, {
    invalidate: () => Effect.void,
    detail: () => detailOf(host),
    update: ({ body }: { readonly body?: string }) =>
      Effect.sync(() => {
        if (host.pull !== undefined && body !== undefined) host.pull.body = body;
      }),
  } as unknown as PullRequestService.PullRequestService["Service"]);
  const manager = Layer.succeed(GitManager.GitManager, {
    createPullRequest: ({ body }: { readonly body: string }) =>
      Effect.sync(() => {
        host.creates += 1;
        const headSha = git(host.origin, "rev-parse", BRANCH_REF);
        host.pull = { number: 1, state: "open", headSha, body, labels: ["upstream-sync"] };
        return {
          status: "created",
          url: `https://github.com/${REPOSITORY}/pull/1`,
          number: 1,
          baseBranch: "main",
          headBranch: BRANCH,
          title: "Merge upstream",
          labelsAdded: true,
        } as const;
      }),
  } as unknown as GitManager.GitManager["Service"]);
  const providers = Layer.succeed(SourceControlProviderRegistry.SourceControlProviderRegistry, {
    resolveHandle: (input: { readonly context?: unknown }) =>
      Effect.succeed({
        context: input.context ?? null,
        provider: {
          kind: "github",
          createsChangeRequestsIn: () => Effect.succeed(true),
          listChangeRequests: () => Effect.succeed(summaries(host)),
        },
      }),
  } as unknown as SourceControlProviderRegistry.SourceControlProviderRegistry["Service"]);
  return Layer.mergeAll(pullRequests, manager, providers);
};

const layerStore = (host: Host) =>
  Store.layer.pipe(
    Layer.provide(layerChildProcesses.pipe(Layer.provide(Process.layer))),
    Layer.provideMerge(LegacyRuns.layer),
    Layer.provide(ServerConfig.layerTest(host.state, host.state)),
    Layer.provide(Digest.layerWebCrypto),
  );

const same = (run: Run) => Effect.succeed(run);
const layerAi = Layer.succeed(AiModule, {
  start: notBuilt,
  resume: notBuilt,
  answer: notBuilt,
  takeBack: notBuilt,
  stop: notBuilt,
  archive: notBuilt,
  watch: same,
  agent: { item: notBuilt, resolved: notBuilt, ask: notBuilt },
});

const layerWorld = (host: Host) => {
  const modules = Layer.mergeAll(layerAi).pipe(
    Layer.provideMerge(Layer.mergeAll(ReleaseLayer.layer, Rules.layer, Checks.layer, Ship.layer)),
    Layer.provideMerge(Layer.mergeAll(Cleanup.layer, Decisions.layer, Facts.layer, Folder.layer)),
  );
  return Service.layer.pipe(
    Layer.provideMerge(modules),
    Layer.provide(
      Layer.mergeAll(
        layerScript(host),
        layerProcesses(host),
        ServerProcessRunner.layer,
        layerGitHub(host),
        Layer.succeed(GitVcsDriver.GitVcsDriver, host.driver),
        Layer.succeed(MergeConfig, { tag: TAG, baseBranch: "main", error: null }),
        Layer.succeed(UpstreamMergeAccessState, { access: Effect.succeed("allowed" as const) }),
        Layer.succeed(HostProcess.Environment, host.environment),
        Layer.succeed(ProjectService.ProjectService, {
          getById: () => Effect.succeedSome({ workspaceRoot: host.checkout } as Project),
          listShells: () => Effect.succeed([{ workspaceRoot: host.checkout } as Project]),
        } as Pick<
          ProjectService.ProjectService["Service"],
          "getById" | "listShells"
        > as ProjectService.ProjectService["Service"]),
      ),
    ),
    Layer.provideMerge(layerStore(host)),
    Layer.provideMerge(NodeServices.layer),
    Layer.provide(SecureRandom.layerWebCrypto),
  );
};

const boot = Effect.fn("mergeFlow.test.boot")(function* (host: Host) {
  const scope = yield* Scope.fork(yield* Effect.scope);
  const services = yield* Layer.buildWithScope(layerWorld(host), scope);
  return {
    host,
    service: Context.get(services, Service.UpstreamMergeService),
    store: Context.get(services, RunStore),
    state: Context.get(services, Store.MergeState),
    close: Scope.close(scope, Exit.void),
  };
});
type App = Effect.Success<ReturnType<typeof boot>>;

const restart = (app: App) => app.close.pipe(Effect.andThen(boot(app.host)));
const current = (app: App) =>
  Effect.map(app.store.current(PROJECT_ID), (run) => {
    if (run === null) throw new Error("No current merge run.");
    return run;
  });
const input = (app: App) => ({ runId: app.host.runId });
const threads = { stop: same, archive: same, resume: same };

const drain = (app: App) =>
  app.service
    .decide({ ...input(app), path: "drain", revision: -1, decision: { choice: "ours" } })
    .pipe(Effect.exit);
const subscribeOnce = (app: App) =>
  app.service.subscribe({ projectId: PROJECT_ID }).pipe(Stream.take(1), Stream.runDrain);
const refresh = (app: App) => subscribeOnce(app).pipe(Effect.andThen(drain(app)));

const waitFor = (app: App, holds: (run: Run) => boolean) =>
  app.service.subscribe({ projectId: PROJECT_ID }).pipe(
    Stream.mapEffect(() => current(app)),
    Stream.filter(holds),
    Stream.runHead,
    Effect.andThen(drain(app)),
  );
const settled = (app: App) =>
  waitFor(
    app,
    (run) =>
      run.status !== "running" && (run.status !== "removing" || run.removal?.error !== undefined),
  );
const atDecide = (app: App) =>
  waitFor(app, (run) => run.step === "decide" && run.status === "waiting");

const start = Effect.fn("mergeFlow.test.start")(function* (app: App) {
  const started = yield* app.service.start({ projectId: PROJECT_ID, tag: TAG }, threads);
  app.host.runId = started.runId;
  yield* atDecide(app);
  return yield* current(app);
});

const item = (run: Run, path: string) => {
  const found = run.items.find((candidate) => candidate.path === path);
  if (found === undefined) throw new Error(`No item ${path}.`);
  return found;
};
const decideAll = Effect.fn("mergeFlow.test.decideAll")(function* (app: App) {
  let run = yield* current(app);
  const conflict = item(run, CONFLICT);
  yield* app.service.decide({
    runId: run.runId,
    path: CONFLICT,
    revision: conflict.revision,
    decision: { choice: "ours" },
  });
  run = yield* current(app);
  const clean = item(run, CLEAN);
  yield* app.service.decide({
    runId: run.runId,
    path: CLEAN,
    revision: clean.revision,
    decision: { choice: "upstream" },
  });
});

const awaitGate = <A, E>(entered: Deferred.Deferred<void>, fiber: Fiber.Fiber<A, E>) =>
  Effect.raceFirst(
    Deferred.await(entered),
    Fiber.await(fiber).pipe(
      Effect.flatMap((exit) =>
        Exit.isSuccess(exit) ? Effect.never : Effect.failCause(exit.cause),
      ),
    ),
  );

const interruptAtScript = Effect.fn("mergeFlow.test.interruptAtScript")(function* <A, E>(
  app: App,
  command: string,
  event: (event: ScriptEvent) => boolean,
  work: Effect.Effect<A, E>,
) {
  const entered = yield* Deferred.make<void>();
  app.host.scriptGate = { command, event, entered };
  const fiber = yield* Effect.forkChild(work);
  yield* awaitGate(entered, fiber);
  const next = yield* restart(app);
  yield* Fiber.await(fiber);
  return next;
});

const releaseSnapshot = (app: App) => app.state.release;

const openFakePull = (host: Host, headSha: string) => {
  host.pull = { number: 1, state: "open", headSha, body: "", labels: ["upstream-sync"] };
};

const layerGit = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-merge-flow-config-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(Layer.succeed(HostProcess.Environment, GIT_ENVIRONMENT)),
);

const inWorld = <A, E, R>(body: (app: App) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const host = yield* makeHost(driver);
    const app = yield* boot(host);
    return yield* body(app);
  }).pipe(Effect.scoped, Effect.provide(layerGit));

it.live("the real flow survives restarts, failed checks and a moved origin main", () =>
  inWorld((first) =>
    Effect.gen(function* () {
      const checked = yield* first.service.checkRelease({ projectId: PROJECT_ID });
      expect(checked).toMatchObject({ state: "ready", tag: TAG });
      yield* first.service.setOffer({ projectId: PROJECT_ID, tag: TAG, to: "later" });
      let app = yield* restart(first);
      expect(yield* releaseSnapshot(app)).toMatchObject({ attention: "quiet", skipped: [] });
      yield* app.service.setOffer({ projectId: PROJECT_ID, tag: TAG, to: "skip" });
      app = yield* restart(app);
      expect(yield* releaseSnapshot(app)).toMatchObject({ attention: "quiet", skipped: [TAG] });
      yield* app.service.setOffer({ projectId: PROJECT_ID, tag: TAG, to: "show" });
      expect(yield* releaseSnapshot(app)).toMatchObject({
        tag: TAG,
        attention: "new",
        skipped: [],
      });

      const entered = yield* Deferred.make<void>();
      app.host.scriptGate = {
        command: "prepare",
        event: (event) => event._tag === "progress",
        entered,
      };
      const starting = yield* Effect.forkChild(
        app.service.start({ projectId: PROJECT_ID, tag: TAG }, threads),
      );
      yield* awaitGate(entered, starting);
      app.host.runId = (yield* current(app)).runId;
      app = yield* restart(app);
      yield* Fiber.await(starting);
      expect(yield* current(app)).toMatchObject({ step: "rules", status: "interrupted" });
      yield* app.service.continueRun(input(app), threads);
      yield* atDecide(app);

      yield* decideAll(app);
      const choices = (yield* current(app)).items.map((item) => [item.path, item.decision]);
      app = yield* restart(app);
      expect((yield* current(app)).items.map((item) => [item.path, item.decision])).toEqual(
        choices,
      );
      yield* app.service.continueToChecks(input(app));

      app = yield* interruptAtScript(
        app,
        "verify",
        (event) => event._tag === "progress",
        app.service.runChecks(input(app)),
      );
      expect(yield* current(app)).toMatchObject({ step: "checks", status: "interrupted" });
      yield* app.service.continueRun(input(app), threads);
      yield* settled(app);
      const failed = yield* current(app);
      expect(failed.checks.state).toBe("failed");
      expect(failed.checks.results.find((check) => check.id === "check")?.state).toBe("failed");
      expect(failed.checks.results.find((check) => check.id === "release-smoke")?.state).toBe(
        "failed",
      );
      expect(
        failed.checks.results
          .find((check) => check.id === "check")
          ?.findings.map((finding) => finding.message)
          .join("\n"),
      ).toContain(CONFLICT);
      expect(
        failed.checks.results.find((check) => check.id === "release-smoke")?.findings[0]?.message,
      ).toContain("release smoke failed");

      app.host.failChecks = false;
      yield* app.service.saveFix({
        ...input(app),
        files: [{ path: CONFLICT, text: conflict("one-fixed", "six-fixed") }],
      });
      yield* settled(app);
      const passed = yield* current(app);
      expect(passed.checks.state).toBe("passed");
      expect(passed.checks.results.find((check) => check.id === "workflow-forge")?.state).toBe(
        "passed",
      );
      expect(NodeFS.readFileSync(app.host.ghLog, "utf8")).toContain(
        "repos/WianVDM/t3code/actions/workflows",
      );

      app = yield* interruptAtScript(
        app,
        "finish",
        (event) => event._tag === "committed",
        app.service.commit(input(app)),
      );
      expect(yield* current(app)).toMatchObject({ step: "commit", status: "interrupted" });
      const recoveredSha = git(app.host.checkout, "rev-parse", BRANCH_REF);
      yield* app.service.continueRun(input(app), threads);
      yield* settled(app);
      const committed = yield* current(app);
      expect(committed.commit?.parents).toEqual([
        committed.pins.baseSha,
        committed.pins.upstreamSha,
      ]);
      expect(committed.commit?.sha).toBe(recoveredSha);

      yield* app.service.continueToShip(input(app));
      app = yield* restart(app);
      expect(yield* current(app)).toMatchObject({ step: "ship", status: "waiting" });
      expect(app.host.pushes).toEqual([]);
      yield* app.service.push({ ...input(app), sha: committed.commit!.sha });
      yield* app.service.openPullRequest(input(app));
      yield* refresh(app);
      expect((yield* current(app)).ship?.stage).toBe("ready");
      const writes = [app.host.pushes.length, app.host.creates];
      app = yield* restart(app);
      yield* refresh(app);
      expect([app.host.pushes.length, app.host.creates]).toEqual(writes);
    }),
  ),
);

it.live("a rebuild after origin main moved keeps choices and reopens moved inputs", () =>
  inWorld((app) =>
    Effect.gen(function* () {
      yield* app.service.checkRelease({ projectId: PROJECT_ID });
      yield* start(app);
      yield* decideAll(app);
      yield* app.service.continueToChecks(input(app));
      app.host.failChecks = false;
      yield* app.service.runChecks(input(app));
      yield* settled(app);
      yield* app.service.commit(input(app));
      yield* settled(app);
      yield* app.service.continueToShip(input(app));
      const before = yield* current(app);
      yield* app.service.push({ ...input(app), sha: before.commit!.sha });
      yield* app.service.openPullRequest(input(app));
      yield* refresh(app);
      expect((yield* current(app)).ship?.stage).toBe("ready");

      NodeFS.writeFileSync(NodePath.join(app.host.checkout, CLEAN), clean("alpha", "eta moved"));
      git(app.host.checkout, "add", "--", CLEAN);
      git(app.host.checkout, "commit", "--quiet", "-m", "move main");
      git(app.host.checkout, "push", "--quiet", "origin", "main:main");
      app.host.conflicting = true;
      yield* refresh(app);
      expect((yield* current(app)).ship?.stage).toBe("main-moved");
      yield* app.service.rebuild(input(app), same);
      yield* settled(app);
      const after = yield* current(app);
      expect(after).toMatchObject({ step: "decide", status: "waiting" });
      expect(item(after, CONFLICT).decision?.result).toBe(item(before, CONFLICT).decision?.result);
      expect(item(after, CLEAN).decision).toBeUndefined();
      expect(item(after, CLEAN).draft).toBe(item(before, CLEAN).decision?.result);
      expect(after.pins.baseSha).not.toBe(before.pins.baseSha);
    }),
  ),
);

it.live.each([
  { github: true, seen: "landed" },
  { github: false, seen: "landed" },
  { github: false, seen: "committed" },
])("recognition of an outside merge, github=$github, first seen $seen", ({ github, seen }) =>
  inWorld((app) =>
    Effect.gen(function* () {
      const release = yield* app.service.checkRelease({ projectId: PROJECT_ID });
      expect(release.error).toBeUndefined();
      expect(release).toMatchObject({ state: "ready", tag: TAG });
      yield* start(app);
      if (github) {
        yield* decideAll(app);
        yield* app.service.continueToChecks(input(app));
        app.host.failChecks = false;
        yield* app.service.runChecks(input(app));
        yield* settled(app);
        const checked = yield* current(app);
        expect(checked.checks.results.filter((check) => check.state === "failed")).toEqual([]);
        expect(checked.checks.state).toBe("passed");
      } else {
        const run = yield* current(app);
        git(run.worktreePath, "checkout", "--theirs", "--", CONFLICT, CLEAN);
        git(run.worktreePath, "add", "--", CONFLICT, CLEAN);
      }
      const run = yield* current(app);
      git(run.worktreePath, "commit", "--quiet", "--no-gpg-sign", "-m", "merge outside the app");
      const sha = git(run.worktreePath, "rev-parse", "HEAD");
      expect(git(run.worktreePath, "show", "-s", "--format=%P", sha).split(" ")).toEqual([
        run.pins.baseSha,
        run.pins.upstreamSha,
      ]);
      if (seen === "committed") {
        yield* refresh(app);
        const adopted = yield* current(app);
        expect(adopted).toMatchObject({ commit: { sha }, step: "checks", status: "waiting" });
      }
      if (github) {
        git(run.worktreePath, "push", "--quiet", "origin", `${sha}:${BRANCH_REF}`);
        openFakePull(app.host, sha);
      }
      git(run.worktreePath, "push", "--quiet", "origin", `${sha}:${BASE_REF}`);
      yield* refresh(app);
      const landed = yield* current(app);
      expect(landed).toMatchObject({ step: "land", status: "done", outside: true });
      expect(landed.facts["merge-commit"].state).toBe("yes");
      expect(landed.facts["tag-in-main"].state).toBe("yes");
      if (github) {
        expect(Object.values(landed.facts).map((fact) => fact.state)).toEqual(Array(7).fill("yes"));
      } else {
        expect(
          Object.fromEntries(
            Object.entries(landed.facts).map(([name, fact]) => [name, fact.state]),
          ),
        ).toEqual({
          "no-conflicts": seen === "committed" ? "yes" : "no",
          "checks-pass": "no",
          "merge-commit": "yes",
          "branch-pushed": "no",
          "pr-open": "no",
          "ci-green": "no",
          "tag-in-main": "yes",
        });
      }
    }),
  ),
);

it.live("a restart during discard finishes it and the same tag can start again", () =>
  inWorld((first) =>
    Effect.gen(function* () {
      const release = yield* first.service.checkRelease({ projectId: PROJECT_ID });
      expect(release).toMatchObject({ state: "ready", tag: TAG });
      yield* start(first);
      const discardedId = first.host.runId;
      const entered = yield* Deferred.make<void>();
      first.host.gitGate = {
        operation: "CleanupModule.remove",
        args: ["branch", "-D"],
        entered,
      };
      const removing = yield* Effect.forkChild(first.service.discard(input(first), same));
      yield* awaitGate(entered, removing);
      let app = yield* restart(first);
      yield* Fiber.await(removing);
      yield* settled(app);
      expect(yield* current(app)).toMatchObject({ runId: discardedId, status: "discarded" });

      const checkedBase = (yield* app.state.release).trial?.baseSha;
      git(app.host.checkout, "commit", "--quiet", "--allow-empty", "-m", "move main");
      git(app.host.checkout, "push", "--quiet", "origin", "main:main");
      expect(yield* Effect.flip(start(app))).toMatchObject({ code: "stale" });
      expect(yield* current(app)).toMatchObject({ runId: discardedId });
      const checked = yield* app.service.checkRelease({ projectId: PROJECT_ID });
      expect(checked.trial?.baseSha).not.toBe(checkedBase);

      const again = yield* start(app);
      expect(again.runId).not.toBe(discardedId);
      expect(again.tag).toBe(TAG);
      expect(NodeFS.existsSync(again.worktreePath)).toBe(true);
    }),
  ),
);
