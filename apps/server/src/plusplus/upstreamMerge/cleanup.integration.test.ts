// oxlint-disable effecttsgo/node-builtin-import -- Real git, folders, junctions and processes are what is under test.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { GitCommandError, type Project, ProjectId } from "@t3tools/contracts";
import { FORK_HOST, FORK_REPOSITORY } from "@t3tools/plusplus/forkRepository";
import {
  type Item,
  MergeFailure,
  type Release,
  type RemovalReason,
  type Run,
  type Snapshot,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import { activityText, isImportantActivity } from "@t3tools/plusplus/upstreamMergeActivity";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { UPSTREAM_URL } from "../../../../../scripts/upstreamSync/core.ts";
import { finishUpstreamSync } from "../../../../../scripts/upstreamSync/finish.ts";
import { mergeStateGate } from "../../../../../scripts/upstreamSync/mergeState.ts";
import * as ServerConfig from "../../config.ts";
import { isProcessAlive, ProjectService } from "../facade.ts";
import { GitVcsDriver, ProcessRunner } from "../facade.server.ts";
import { UpstreamMergeAccessState } from "../UpstreamMergeAccess.ts";
import * as Cleanup from "./cleanup.ts";
import * as Decisions from "./decisions.ts";
import * as Folder from "./folder.ts";
import { DELETE_SET_ASIDE_FOLDER } from "./folderDelete.ts";
import * as LegacyRuns from "./legacyRuns.ts";
import { MergeConfig } from "./mergeConfig.ts";
import {
  AiModule,
  ChecksModule,
  CleanupModule,
  DecisionsModule,
  FactsModule,
  FolderModule,
  notBuilt,
  type Outcome,
  ReleaseModule,
  RulesModule,
  RunStore,
  Script,
  ScriptFailed,
  ShipModule,
} from "./modules.ts";
import * as Process from "./process.ts";
import { adopt } from "./outsideMerge.ts";
import * as ReleaseLayer from "./release.ts";
import { applyOutcome, createRun } from "./runMachine.ts";
import * as Rules from "./rules.ts";
import * as Store from "./runStore.ts";
import * as Service from "./UpstreamMergeService.ts";

const IS_WINDOWS = HostProcess.Platform.defaultValue() === "win32";
const PROJECT_ID = ProjectId.make("project-1");
// Real run ids are UUIDs, and the hyphens matter to whatever reads an aside's name.
const RUN_ID = "3f2b8c1e-9a47-4d0b-8e65-1c7a2f94d3b6";
const SECOND_RUN_ID = "b81d6a03-52ce-4f7a-a1d9-6e30c5b8f214";
const TAG = "v1.2.3";
const BRANCH = `sync/upstream-${TAG}`;
const TAG_REF = `refs/upstream-sync/${TAG}`;
const NOW = "2026-01-01T00:00:00.000Z";
const SENTINEL_TEXT = "outside the merge folder";
const WORKER_COMMANDS = ["__remove-worktree-contents", DELETE_SET_ASIDE_FOLDER];
const runsWorker = (args: ReadonlyArray<unknown>) =>
  WORKER_COMMANDS.some((command) => args.includes(command));
const SLOW_FILE_COUNT = 5_000;
const READY: Release = { state: "ready", tag: TAG, attention: "new", skipped: [] };
const FORK_URL = `https://${FORK_HOST}/${FORK_REPOSITORY}.git`;
/** The kind of name a rebuild or a close gives the old folder. */
const REBUILD_MOVE = /\.(rebuilding|removing|closing)-[^.]*$/u;
const STAGES = ["stop-work", "folder", "branch", "verify"] as const;
type Stage = (typeof STAGES)[number];

// Fixture: everything lives in a fresh folder under the OS temp folder.

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

const gitSucceeds = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.spawnSync("git", ["-C", cwd, ...args], { stdio: "ignore" }).status === 0;

const samePathKey = (value: string) => {
  const resolved = NodePath.resolve(value);
  return IS_WINDOWS ? resolved.toLowerCase() : resolved;
};

const unlinkLinks = (directory: string) => {
  for (const entry of NodeFS.readdirSync(directory, { withFileTypes: true })) {
    const child = NodePath.join(directory, entry.name);
    if (entry.isSymbolicLink()) NodeFS.unlinkSync(child);
    else if (entry.isDirectory()) unlinkLinks(child);
  }
};

const makeFixture = Effect.acquireRelease(
  Effect.sync(() => {
    const root = NodeFS.realpathSync.native(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-um-cleanup-")),
    );
    const checkout = NodePath.join(root, "repo");
    const sentinel = NodePath.join(root, "external", "sentinel.txt");
    NodeFS.mkdirSync(checkout);
    NodeFS.mkdirSync(NodePath.dirname(sentinel));
    NodeFS.writeFileSync(sentinel, SENTINEL_TEXT);
    git(checkout, "init", "--initial-branch=main");
    git(checkout, "config", "user.name", "test");
    git(checkout, "config", "user.email", "test@example.invalid");
    git(checkout, "config", "commit.gpgsign", "false");
    git(checkout, "config", "core.autocrlf", "false");
    NodeFS.writeFileSync(NodePath.join(checkout, "a.txt"), "a\n");
    NodeFS.writeFileSync(NodePath.join(checkout, "b.txt"), "b\n");
    git(checkout, "add", ".");
    git(checkout, "commit", "-m", "base");
    const head = git(checkout, "rev-parse", "HEAD");
    git(checkout, "update-ref", "refs/remotes/origin/main", head);
    return {
      root,
      checkout,
      sentinel,
      head,
      folder: `${checkout}-upstream-sync-${TAG}`,
      state: NodePath.join(root, "state"),
    };
  }),
  ({ root }) =>
    Effect.sync(() => {
      unlinkLinks(root);
      NodeFS.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }),
);
type Fixture = Effect.Success<typeof makeFixture>;

const assertInside = (fixture: Fixture, target: string) => {
  const relative = NodePath.relative(fixture.root, NodePath.resolve(target));
  expect(relative).not.toBe("");
  expect(relative.startsWith("..") || NodePath.isAbsolute(relative)).toBe(false);
};

const assertSentinel = (fixture: Fixture) =>
  expect(NodeFS.readFileSync(fixture.sentinel, "utf8")).toBe(SENTINEL_TEXT);

/** Links go first, so deleting by hand can never follow one out of the fixture. */
const removeByHand = (fixture: Fixture, target: string) => {
  assertInside(fixture, target);
  unlinkLinks(target);
  NodeFS.rmSync(target, { recursive: true, force: true });
  assertSentinel(fixture);
};

const addMergeFolder = (fixture: Fixture, ...flags: ReadonlyArray<string>) => {
  git(fixture.checkout, "worktree", "add", ...flags, "-b", BRANCH, fixture.folder, "main");
  git(fixture.checkout, "update-ref", TAG_REF, fixture.head);
  NodeFS.symlinkSync(
    NodePath.dirname(fixture.sentinel),
    NodePath.join(fixture.folder, "linked"),
    "junction",
  );
  NodeFS.mkdirSync(NodePath.join(fixture.folder, "empty"));
  NodeFS.writeFileSync(NodePath.join(fixture.folder, "untracked.txt"), "work\n");
};

const registeredPaths = (fixture: Fixture) =>
  git(fixture.checkout, "worktree", "list", "--porcelain")
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => samePathKey(line.slice("worktree ".length)));

const isRegistered = (fixture: Fixture, folder: string) =>
  registeredPaths(fixture).includes(samePathKey(folder));

const adminFolder = (fixture: Fixture) =>
  NodePath.join(fixture.checkout, ".git", "worktrees", NodePath.basename(fixture.folder));

const asidesOf = (fixture: Fixture) =>
  NodeFS.readdirSync(fixture.root).filter((name) => name.includes(".removing-"));

const expectGone = (fixture: Fixture) => {
  expect({
    folder: NodeFS.existsSync(fixture.folder),
    registered: isRegistered(fixture, fixture.folder),
    branch: gitSucceeds(
      fixture.checkout,
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/${BRANCH}`,
    ),
    tagRef: gitSucceeds(fixture.checkout, "show-ref", "--verify", "--quiet", TAG_REF),
  }).toEqual({ folder: false, registered: false, branch: false, tagRef: false });
  assertSentinel(fixture);
};

const removingRun = (fixture: Fixture, runId: string, reason: RemovalReason): Run => {
  const mark = `upstream-merge run ${runId}`;
  if (gitSucceeds(fixture.checkout, "show-ref", "--verify", "--quiet", `refs/heads/${BRANCH}`)) {
    const sha = git(fixture.checkout, "rev-parse", BRANCH);
    git(fixture.checkout, "reflog", "expire", "--expire=all", BRANCH);
    git(fixture.checkout, "update-ref", "-d", `refs/heads/${BRANCH}`);
    git(fixture.checkout, "update-ref", "--create-reflog", "-m", mark, `refs/heads/${BRANCH}`, sha);
  }
  const gitFile = NodePath.join(fixture.folder, ".git");
  if (NodeFS.existsSync(gitFile)) {
    const target = NodeFS.readFileSync(gitFile, "utf8")
      .replace(/^gitdir: /u, "")
      .trim();
    const admin = NodePath.resolve(fixture.folder, target);
    if (NodeFS.existsSync(admin)) {
      NodeFS.writeFileSync(NodePath.join(admin, "upstream-merge-run"), `${mark}\n`);
    }
  }
  if (reason === "close") {
    NodeFS.rmSync(NodePath.join(fixture.folder, "untracked.txt"), { force: true });
  }
  const run = createRun({
    runId,
    projectId: PROJECT_ID,
    forkCheckoutPath: fixture.checkout,
    tag: TAG,
    release: READY,
    pins: { baseSha: fixture.head, upstreamSha: fixture.head, mergeBaseSha: fixture.head },
    now: NOW,
  });
  const step = reason === "close" ? ("land" as const) : ("decide" as const);
  const status = reason === "close" ? ("done" as const) : ("waiting" as const);
  return {
    ...run,
    step,
    status: "removing",
    removal: { reason, stage: "stop-work", from: { step, status } },
    commit: { sha: fixture.head, parents: [fixture.head, fixture.head], tree: fixture.head },
  };
};

const resultOf = (run: Run, reason: RemovalReason) => {
  if (reason === "rebuild") return { next: "rules", status: "removing" };
  return { next: run.step, status: reason === "close" ? "closed" : "discarded" };
};

const projectsAt = (workspaceRoot: string) =>
  ({
    getById: () => Effect.succeedSome({ workspaceRoot } as Project),
    listShells: () => Effect.succeed([{ workspaceRoot } as Project]),
  }) as unknown as ProjectService.ProjectService["Service"];

// The real store, git and process runner, with hooks around them.

interface Hooks {
  /** Runs after a change to a run is saved, before the caller goes on. */
  readonly onSaved: (run: Run) => Effect.Effect<void>;
  /** Holds the contents worker back. */
  readonly workerGate: Effect.Effect<void>;
  /** Runs after the worker moved the files but before it moved .git. */
  readonly duringWorker?: Effect.Effect<void>;
  readonly leaveWorkerAside?: boolean;
  readonly afterDeregistrationFailure?: Effect.Effect<void>;
  readonly children: Store.ChildProcesses["Service"];
  readonly failDeregistration: Ref.Ref<boolean>;
  /** Called at each named point of a rebuild. Hanging there and closing the server is a kill. */
  readonly at: (point: string) => Effect.Effect<void>;
  /** Whether git cannot run with these arguments. */
  readonly failsGit?: (args: ReadonlyArray<string>) => boolean;
  /** Whether the answer of git is cut off. */
  readonly cutsGit?: (args: ReadonlyArray<string>) => boolean;
  /** Whether the disk refuses to save this run. */
  readonly refusesSave?: (run: Run) => boolean;
  readonly onProgress?: (label: string) => Effect.Effect<void>;
  readonly heldFolderLimit?: "1 second" | "60 seconds";
}

const noChildren: Store.ChildProcesses["Service"] = {
  isAlive: (pid) => Effect.sync(() => isProcessAlive(pid)),
  processStartedAt: () => Effect.succeed(null),
  end: notBuilt,
};

const makeHarness = Effect.fnUntraced(function* (fixture: Fixture) {
  const workers = yield* SubscriptionRef.make({ started: 0, finished: 0 });
  const saved = yield* SubscriptionRef.make<Run | null>(null);
  const failDeregistration = yield* Ref.make(false);
  const endedWorkers: Array<{ readonly target: string; readonly exitCode: number }> = [];
  const layerSpawner = Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.map(ChildProcessSpawner.ChildProcessSpawner, (real) =>
      ChildProcessSpawner.make((command) =>
        real.spawn(command).pipe(
          Effect.tap((handle) => {
            if (command._tag !== "StandardCommand") return Effect.void;
            if (!runsWorker(command.args)) return Effect.void;
            const target = String(command.args.at(-1) ?? "");
            return Effect.addFinalizer(() =>
              handle.exitCode.pipe(
                Effect.map((exitCode) => void endedWorkers.push({ target, exitCode })),
                Effect.ignore,
              ),
            );
          }),
        ),
      ),
    ),
  );
  const defaults: Hooks = {
    onSaved: () => Effect.void,
    workerGate: Effect.void,
    children: noChildren,
    failDeregistration,
    at: () => Effect.void,
  };

  const layerFor = (hooks: Hooks) => {
    const layerFiles = Layer.effect(
      FileSystem.FileSystem,
      Effect.map(FileSystem.FileSystem, (real) => ({
        ...real,
        rename: (from: string, to: string) => {
          const move = `${REBUILD_MOVE.exec(from)?.[1] ?? "folder"} to ${REBUILD_MOVE.exec(to)?.[1]}`;
          return hooks
            .at(`before ${move}`)
            .pipe(Effect.andThen(real.rename(from, to)), Effect.andThen(hooks.at(`after ${move}`)));
        },
        writeFileString: (...args: Parameters<typeof real.writeFileString>) =>
          hooks
            .at(`before write ${NodePath.basename(args[0])}`)
            .pipe(Effect.andThen(real.writeFileString(...args))),
      })),
    ).pipe(Layer.provideMerge(NodeServices.layer));
    const layerBase = Layer.mergeAll(
      ServerConfig.layerTest(fixture.checkout, fixture.state),
      SecureRandom.layerWebCrypto,
      Digest.layerWebCrypto,
    ).pipe(Layer.provideMerge(layerSpawner.pipe(Layer.provideMerge(layerFiles))));
    const layerState = Store.layer.pipe(
      Layer.provide(Layer.succeed(Store.ChildProcesses, hooks.children)),
      Layer.provideMerge(LegacyRuns.layer),
    );
    const publish = (run: Run) => SubscriptionRef.set(saved, run).pipe(Effect.as(run));
    const layerStore = Layer.effect(
      RunStore,
      Effect.map(RunStore, (real) => ({
        ...real,
        create: (run: Run) => real.create(run).pipe(Effect.flatMap(publish)),
        report: (...args: Parameters<typeof real.report>) =>
          real
            .report(...args)
            .pipe(Effect.andThen(hooks.onProgress?.(args[1].label) ?? Effect.void)),
        change: (...args: Parameters<typeof real.change>) =>
          Effect.gen(function* () {
            const [runId, , change] = args;
            if (hooks.refusesSave?.(change(yield* real.get(runId))) === true) {
              return yield* new MergeFailure({ code: "save_failed", message: "The disk is full." });
            }
            return yield* real.change(...args);
          }).pipe(Effect.flatMap(publish), Effect.tap(hooks.onSaved)),
      })),
    ).pipe(Layer.provideMerge(layerState));
    const layerRunner = Layer.effect(
      ProcessRunner.ProcessRunner,
      Effect.map(ProcessRunner.ProcessRunner, (real) => ({
        run: (input: Parameters<typeof real.run>[0]) => {
          if (!runsWorker(input.args)) return real.run(input);
          return Effect.suspend(() => {
            assertInside(fixture, input.args.at(-1) ?? "");
            return SubscriptionRef.update(workers, (count) => ({
              ...count,
              started: count.started + 1,
            }));
          }).pipe(
            Effect.andThen(hooks.workerGate),
            Effect.andThen(
              hooks.duringWorker === undefined
                ? real.run(input)
                : Effect.sync(() => {
                    const aside = `${fixture.folder}.removing-race`;
                    NodeFS.mkdirSync(aside);
                    for (const entry of NodeFS.readdirSync(fixture.folder)) {
                      if (entry === ".git") continue;
                      NodeFS.renameSync(
                        NodePath.join(fixture.folder, entry),
                        NodePath.join(aside, entry),
                      );
                    }
                    return aside;
                  }).pipe(
                    Effect.tap(() => hooks.duringWorker!),
                    Effect.tap((aside) =>
                      Effect.sync(() => {
                        if (hooks.leaveWorkerAside !== true) removeByHand(fixture, aside);
                        removeByHand(fixture, fixture.folder);
                      }),
                    ),
                    Effect.as({
                      stdout: "",
                      stderr: "",
                      code: ChildProcessSpawner.ExitCode(0),
                      timedOut: false,
                      stdoutTruncated: false,
                      stderrTruncated: false,
                      stdoutInvalidUtf8: false,
                      stderrInvalidUtf8: false,
                    }),
                  ),
            ),
            Effect.ensuring(
              SubscriptionRef.update(workers, (count) => ({
                ...count,
                finished: count.finished + 1,
              })),
            ),
          );
        },
      })),
    ).pipe(Layer.provide(ProcessRunner.layer));
    const layerGit = Layer.effect(
      GitVcsDriver.GitVcsDriver,
      Effect.map(GitVcsDriver.GitVcsDriver, (real) => ({
        ...real,
        execute: (input: Parameters<typeof real.execute>[0]) =>
          (hooks.failsGit?.(input.args) === true
            ? Effect.fail(
                new GitCommandError({
                  operation: "test",
                  command: "git",
                  cwd: input.cwd,
                  detail: "injected git failure",
                }),
              )
            : real.execute(input)
          ).pipe(
            Effect.map((result) =>
              hooks.cutsGit?.(input.args) === true ? { ...result, stdoutTruncated: true } : result,
            ),
            Effect.tap(() =>
              input.args.includes("restore") ? hooks.at("after restore") : Effect.void,
            ),
            Effect.tap(() =>
              /^refs\/heads\/keep-/u.test(input.args.at(-1) ?? "")
                ? hooks.at("after a look at the kept branch")
                : Effect.void,
            ),
          ),
        removeWorktree: (input: Parameters<typeof real.removeWorktree>[0]) =>
          Effect.flatMap(Ref.get(hooks.failDeregistration), (fail) =>
            fail
              ? Effect.fail(
                  new GitCommandError({
                    operation: "test",
                    command: "git worktree remove",
                    cwd: input.cwd,
                    detail: "injected failure",
                  }),
                ).pipe(Effect.tapError(() => hooks.afterDeregistrationFailure ?? Effect.void))
              : real.removeWorktree(input).pipe(Effect.tap(() => hooks.at("after deregistration"))),
          ),
      })),
    ).pipe(Layer.provide(GitVcsDriver.layer));
    return Layer.mergeAll(
      layerStore,
      layerRunner,
      layerGit,
      Layer.succeed(MergeConfig, { tag: null, baseBranch: "main", error: null }),
      Layer.succeed(Cleanup.HeldFolderLimit, hooks.heldFolderLimit ?? "1 second"),
      Layer.succeed(ProjectService.ProjectService, projectsAt(fixture.checkout)),
    ).pipe(Layer.provideMerge(layerBase));
  };

  const workersIdle = (holds: () => boolean) =>
    SubscriptionRef.changes(workers).pipe(
      Stream.filter(({ started, finished }) => started === finished && holds()),
      Stream.runHead,
      Effect.asVoid,
    );
  const reached = (holds: (run: Run) => boolean) =>
    SubscriptionRef.changes(saved).pipe(
      Stream.filter((run) => run !== null && holds(run)),
      Stream.runHead,
      Effect.asVoid,
    );
  return {
    defaults,
    layerFor,
    saved,
    failDeregistration,
    endedWorkers,
    reached,
    workersStarted: SubscriptionRef.changes(workers).pipe(
      Stream.filter(({ started }) => started > 0),
      Stream.runHead,
      Effect.asVoid,
    ),
    workersFinished: SubscriptionRef.get(workers).pipe(Effect.map((count) => count.finished)),
    asidesGone: workersIdle(() => asidesOf(fixture).length === 0),
  };
});
type Harness = Effect.Success<ReturnType<typeof makeHarness>>;

/** Builds the module over the state folder for the length of one scope, like one server run. */
const inServer = <A, E>(
  harness: Harness,
  hooks: Partial<Hooks>,
  body: (services: {
    readonly cleanup: CleanupModule["Service"];
    readonly store: RunStore["Service"];
    readonly state: Store.MergeState["Service"];
  }) => Effect.Effect<A, E>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const layer = Cleanup.layer.pipe(
        Layer.provideMerge(harness.layerFor({ ...harness.defaults, ...hooks })),
      );
      const context = yield* Layer.build(layer);
      return yield* body({
        cleanup: Context.get(context, CleanupModule),
        store: Context.get(context, RunStore),
        state: Context.get(context, Store.MergeState),
      });
    }),
  );

const releaseProcesses = Layer.succeed(Process.ProcessRunner, {
  run: (input) =>
    Effect.succeed({
      exitCode: 0,
      stdoutTail:
        input.command === "gh"
          ? [
              JSON.stringify({
                tag_name: TAG,
                draft: false,
                prerelease: false,
                published_at: NOW,
                html_url: "https://example.invalid/release",
              }),
            ]
          : ["1.0.0"],
      stderrTail: [],
      errorLines: [],
    }),
});

const inReleaseServer = <A, E>(
  fixture: Fixture,
  harness: Harness,
  body: (services: {
    readonly cleanup: CleanupModule["Service"];
    readonly release: ReleaseModule["Service"];
    readonly store: RunStore["Service"];
  }) => Effect.Effect<A, E>,
  hooks: Partial<Hooks> = {},
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const layer = ReleaseLayer.layer.pipe(
        Layer.provideMerge(Cleanup.layer),
        Layer.provideMerge(harness.layerFor({ ...harness.defaults, ...hooks })),
        Layer.provideMerge(
          Layer.mergeAll(
            releaseProcesses,
            Layer.succeed(Script, { run: () => Effect.die("Unexpected release script") }),
          ),
        ),
      );
      const context = yield* Layer.build(layer);
      return yield* body({
        cleanup: Context.get(context, CleanupModule),
        release: Context.get(context, ReleaseModule),
        store: Context.get(context, RunStore),
      });
    }),
  );

const configureReleaseCheck = (fixture: Fixture) => {
  git(fixture.checkout, "config", "remote.origin.url", FORK_URL);
  git(fixture.checkout, "config", `url.${fixture.checkout}.insteadOf`, FORK_URL);
  git(fixture.checkout, "config", `url.${fixture.checkout}.insteadOf`, UPSTREAM_URL);
  git(fixture.checkout, "update-ref", `refs/tags/${TAG}`, fixture.head);
};

const commitLeftover = (fixture: Fixture, name: string) => {
  NodeFS.writeFileSync(NodePath.join(fixture.folder, name), `${name}\n`);
  git(fixture.folder, "add", name);
  git(fixture.folder, "commit", "-m", name);
  return git(fixture.folder, "rev-parse", "HEAD");
};

const blockedFolderRelease = (): Release => ({
  ...READY,
  state: "blocked",
  blocker: { kind: "folder", message: "An older merge left this behind.", fix: "idle" },
});

const confirmationOf = (blocker: NonNullable<Release["blocker"]>) => ({
  fileCount: blocker.fileCount ?? 0,
  files: blocker.files ?? [],
  commits: blocker.commits ?? [],
});

const holdReleaseElsewhere = (store: RunStore["Service"], fixture: Fixture) =>
  store.create({
    ...createRun({
      runId: RUN_ID,
      projectId: PROJECT_ID,
      forkCheckoutPath: fixture.checkout,
      tag: TAG,
      release: READY,
      pins: { baseSha: fixture.head, upstreamSha: fixture.head, mergeBaseSha: fixture.head },
      now: NOW,
    }),
    worktreePath: NodePath.join(fixture.root, "active-elsewhere"),
  });

const releaseProject = (fixture: Fixture, release: Release, shown: Array<Release>) => ({
  projectId: PROJECT_ID,
  forkCheckoutPath: fixture.checkout,
  release,
  show: (next: Release) => Effect.sync(() => void shown.push(next)),
});

it.live("fixBlocker loss confirmation names an unpushed branch commit beside files", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const harness = yield* makeHarness(fixture);
    addMergeFolder(fixture);
    configureReleaseCheck(fixture);
    const loose = commitLeftover(fixture, "committed.txt");
    const shown: Array<Release> = [];
    yield* inReleaseServer(fixture, harness, ({ release, store }) =>
      Effect.gen(function* () {
        yield* holdReleaseElsewhere(store, fixture);
        const initial = blockedFolderRelease();
        yield* Effect.flip(
          release.fixBlocker(releaseProject(fixture, initial, shown), "folder", undefined),
        );
        const first = shown.at(-1)?.blocker;
        const confirmed = yield* release.fixBlocker(
          releaseProject(fixture, { ...initial, blocker: first! }, shown),
          "folder",
          confirmationOf(first!),
        );
        expect(first).toMatchObject({ fileCount: 4, commits: [loose] });
        expect(first?.message).toContain(
          `Commit '${loose}' would be lost. Put it on another branch with 'git branch keep-${loose.slice(0, 7)} ${loose}', then try again.`,
        );
        expect(first?.message).toContain("Confirming removes");
        expect(confirmed.checkedAt).toBeDefined();
        expectGone(fixture);
      }),
    );
  }),
);

it.live("fixBlocker loss confirmation names an unpushed detached HEAD beside files", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const harness = yield* makeHarness(fixture);
    addMergeFolder(fixture);
    configureReleaseCheck(fixture);
    git(fixture.folder, "checkout", "--detach");
    const loose = commitLeftover(fixture, "detached.txt");
    const shown: Array<Release> = [];
    yield* inReleaseServer(fixture, harness, ({ release, store }) =>
      Effect.gen(function* () {
        yield* holdReleaseElsewhere(store, fixture);
        const initial = blockedFolderRelease();
        yield* Effect.flip(
          release.fixBlocker(releaseProject(fixture, initial, shown), "folder", undefined),
        );
        const first = shown.at(-1)?.blocker;
        const confirmed = yield* release.fixBlocker(
          releaseProject(fixture, { ...initial, blocker: first! }, shown),
          "folder",
          confirmationOf(first!),
        );
        expect(first).toMatchObject({ fileCount: 4, commits: [loose] });
        expect(first?.message).toContain(`Commit '${loose}' would be lost.`);
        expect(confirmed.checkedAt).toBeDefined();
        expectGone(fixture);
      }),
    );
  }),
);

it.live.each(["detached", "detached with sync", "branch", "collision", "restart"] as const)(
  "a commit written while files move is kept and removal finishes: %s",
  (mode) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      const harness = yield* makeHarness(fixture);
      addMergeFolder(fixture);
      configureReleaseCheck(fixture);
      if (mode !== "branch") git(fixture.folder, "checkout", "--detach");
      if (mode !== "branch" && mode !== "detached with sync") {
        git(fixture.checkout, "update-ref", "-d", `refs/heads/${BRANCH}`);
      }
      const shown: Array<Release> = [];
      let later = "";
      const duringWorker = Effect.sync(() => {
        NodeFS.writeFileSync(NodePath.join(fixture.folder, "during-worker.txt"), "work\\n");
        git(fixture.folder, "add", "during-worker.txt");
        git(fixture.folder, "commit", "-m", "during worker");
        later = git(fixture.folder, "rev-parse", "HEAD");
        if (mode === "collision") {
          git(fixture.checkout, "branch", `keep-${later.slice(0, 7)}`, fixture.head);
        }
      });
      const initial = blockedFolderRelease();
      let interrupted: Release | undefined;

      yield* inReleaseServer(
        fixture,
        harness,
        ({ release, store }) =>
          Effect.gen(function* () {
            yield* holdReleaseElsewhere(store, fixture);
            yield* Effect.flip(
              release.fixBlocker(releaseProject(fixture, initial, shown), "folder", undefined),
            );
            const first = shown.at(-1)!;
            interrupted = yield* release.fixBlocker(
              releaseProject(fixture, first, shown),
              "folder",
              confirmationOf(first.blocker!),
            );
            const keep = `keep-${later.slice(0, 7)}${mode === "collision" ? "-2" : ""}`;
            expect(interrupted).toMatchObject({
              state: "blocked",
              blocker: {
                fix: "failed",
                error: `A commit was made while '${NodePath.basename(fixture.folder)}' was being removed. It is now on branch '${keep}'. The folder is gone; check again.`,
              },
            });
            expectGone(fixture);
            expect(git(fixture.checkout, "rev-parse", keep)).toBe(later);
            git(fixture.checkout, "worktree", "prune");
            expect(git(fixture.checkout, "rev-parse", keep)).toBe(later);
            if (mode !== "restart") {
              expect(
                yield* release.fixBlocker(
                  releaseProject(fixture, interrupted, shown),
                  "folder",
                  undefined,
                ),
              ).toMatchObject({ checkedAt: expect.any(String) });
            } else {
              expect(asidesOf(fixture)).not.toEqual([]);
            }
          }),
        { duringWorker, leaveWorkerAside: mode === "restart" },
      );

      if (mode === "restart") {
        yield* inReleaseServer(fixture, harness, ({ cleanup, release }) =>
          Effect.gen(function* () {
            yield* cleanup.resumeDeletes();
            yield* harness.asidesGone;
            expect(
              yield* release.fixBlocker(
                releaseProject(fixture, interrupted!, shown),
                "folder",
                undefined,
              ),
            ).toMatchObject({ checkedAt: expect.any(String) });
            expect(git(fixture.checkout, "rev-parse", `keep-${later.slice(0, 7)}`)).toBe(later);
          }),
        );
      }
    }),
);

it.live("a failed keep stops before deregistration and the retry names the commit", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const harness = yield* makeHarness(fixture);
    addMergeFolder(fixture);
    configureReleaseCheck(fixture);
    git(fixture.folder, "checkout", "--detach");
    const shown: Array<Release> = [];
    let later = "";
    yield* inReleaseServer(
      fixture,
      harness,
      ({ release, store }) =>
        Effect.gen(function* () {
          yield* holdReleaseElsewhere(store, fixture);
          const initial = blockedFolderRelease();
          yield* Effect.flip(
            release.fixBlocker(releaseProject(fixture, initial, shown), "folder", undefined),
          );
          const first = shown.at(-1)!;
          const stopped = yield* release.fixBlocker(
            releaseProject(fixture, first, shown),
            "folder",
            confirmationOf(first.blocker!),
          );
          expect(isRegistered(fixture, fixture.folder)).toBe(true);
          expect(git(fixture.checkout, "rev-parse", BRANCH)).toBe(fixture.head);
          expect(git(fixture.checkout, "worktree", "list", "--porcelain")).toContain(later);
          git(fixture.checkout, "branch", "-D", `keep-${later.slice(0, 7)}/x`);
          yield* Effect.flip(
            release.fixBlocker(releaseProject(fixture, stopped, shown), "folder", undefined),
          );
          expect(shown.at(-1)?.blocker?.commits).toEqual([later]);
        }),
      {
        duringWorker: Effect.sync(() => {
          NodeFS.writeFileSync(NodePath.join(fixture.folder, "during-worker.txt"), "work\\n");
          git(fixture.folder, "add", "during-worker.txt");
          git(fixture.folder, "commit", "-m", "during worker");
          later = git(fixture.folder, "rev-parse", "HEAD");
          git(fixture.checkout, "branch", `keep-${later.slice(0, 7)}/x`, fixture.head);
        }),
      },
    );
  }),
);

it.live.each(["second succeeds", "second fails"] as const)(
  "a kept branch is reported when deregistration fails and the %s",
  (mode) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      const harness = yield* makeHarness(fixture);
      addMergeFolder(fixture);
      configureReleaseCheck(fixture);
      git(fixture.folder, "checkout", "--detach");
      git(fixture.checkout, "update-ref", "-d", `refs/heads/${BRANCH}`);
      const shown: Array<Release> = [];
      let later = "";
      yield* inReleaseServer(
        fixture,
        harness,
        ({ release, store }) =>
          Effect.gen(function* () {
            yield* holdReleaseElsewhere(store, fixture);
            const initial = blockedFolderRelease();
            yield* Effect.flip(
              release.fixBlocker(releaseProject(fixture, initial, shown), "folder", undefined),
            );
            const first = shown.at(-1)!;
            yield* Ref.set(harness.failDeregistration, true);
            const stopped = yield* release.fixBlocker(
              releaseProject(fixture, first, shown),
              "folder",
              confirmationOf(first.blocker!),
            );
            const keep = `keep-${later.slice(0, 7)}`;
            expect(stopped.blocker?.error).toContain(
              `A commit was made while '${NodePath.basename(fixture.folder)}' was being removed. It is now on branch '${keep}'.`,
            );
            expect(stopped.blocker?.error).toContain("injected failure");
            expect(git(fixture.checkout, "rev-parse", keep)).toBe(later);
            expect(NodeFS.existsSync(fixture.folder)).toBe(false);
            if (mode === "second fails") {
              expect(isRegistered(fixture, fixture.folder)).toBe(true);
            } else {
              expectGone(fixture);
            }
          }),
        {
          duringWorker: Effect.sync(() => {
            NodeFS.writeFileSync(NodePath.join(fixture.folder, "during-worker.txt"), "work\\n");
            git(fixture.folder, "add", "during-worker.txt");
            git(fixture.folder, "commit", "-m", "during worker");
            later = git(fixture.folder, "rev-parse", "HEAD");
          }),
          afterDeregistrationFailure:
            mode === "second succeeds" ? Ref.set(harness.failDeregistration, false) : Effect.void,
        },
      );
    }),
);

it.live("clear stops when the second reading fails after the worker", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const harness = yield* makeHarness(fixture);
    addMergeFolder(fixture);
    configureReleaseCheck(fixture);
    const shown: Array<Release> = [];
    const baseObject = NodePath.join(
      fixture.checkout,
      ".git",
      "objects",
      fixture.head.slice(0, 2),
      fixture.head.slice(2),
    );
    yield* inReleaseServer(
      fixture,
      harness,
      ({ release, store }) =>
        Effect.gen(function* () {
          yield* holdReleaseElsewhere(store, fixture);
          const initial = blockedFolderRelease();
          yield* Effect.flip(
            release.fixBlocker(releaseProject(fixture, initial, shown), "folder", undefined),
          );
          const first = shown.at(-1)!;
          const stopped = yield* release.fixBlocker(
            releaseProject(fixture, first, shown),
            "folder",
            confirmationOf(first.blocker!),
          );
          expect(stopped.blocker?.error).toContain("fatal:");
          expect(stopped.blocker?.error).toContain(`'${fixture.folder}' was not fully removed.`);
          expect(stopped.blocker?.error).not.toContain("was not removed, because");
          expect(isRegistered(fixture, fixture.folder)).toBe(true);
          expect(git(fixture.checkout, "rev-parse", BRANCH)).toBe(fixture.head);
        }),
      {
        duringWorker: Effect.sync(() => NodeFS.unlinkSync(baseObject)),
      },
    );
  }),
);

it.live.each(["commit", "file"] as const)(
  "fixBlocker loss confirmation asks again when a %s appears between clicks",
  (kind) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      const harness = yield* makeHarness(fixture);
      addMergeFolder(fixture);
      configureReleaseCheck(fixture);
      const shown: Array<Release> = [];
      yield* inReleaseServer(fixture, harness, ({ release, store }) =>
        Effect.gen(function* () {
          yield* holdReleaseElsewhere(store, fixture);
          const initial = blockedFolderRelease();
          yield* Effect.flip(
            release.fixBlocker(releaseProject(fixture, initial, shown), "folder", undefined),
          );
          const first = shown.at(-1)?.blocker;
          let later = "";
          if (kind === "commit") {
            git(fixture.folder, "add", "untracked.txt");
            git(fixture.folder, "commit", "-m", "later work");
            later = git(fixture.folder, "rev-parse", "HEAD");
          } else {
            NodeFS.writeFileSync(NodePath.join(fixture.folder, "later.txt"), "later\n");
          }
          const refusal = yield* Effect.flip(
            release.fixBlocker(
              releaseProject(fixture, { ...initial, blocker: first! }, shown),
              "folder",
              confirmationOf(first!),
            ),
          );
          const fresh = shown.at(-1)?.blocker;
          expect(refusal.code).toBe("has_files");
          expect(fresh?.fileCount).toBe(kind === "commit" ? 3 : 4);
          if (kind === "file") {
            expect(fresh?.files?.some((file) => file.endsWith("later.txt"))).toBe(true);
            expect(fresh?.message).toContain("later.txt");
          } else {
            expect(fresh?.commits).toEqual([later]);
          }
          expect(NodeFS.existsSync(fixture.folder)).toBe(true);
          expect(git(fixture.checkout, "rev-parse", BRANCH)).toBe(
            kind === "commit" ? later : fixture.head,
          );
        }),
      );
      assertSentinel(fixture);
    }),
);

it.live("fixBlocker refuses an older screen after another client reveals a commit", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const harness = yield* makeHarness(fixture);
    addMergeFolder(fixture);
    configureReleaseCheck(fixture);
    const shown: Array<Release> = [];
    yield* inReleaseServer(fixture, harness, ({ release, store }) =>
      Effect.gen(function* () {
        yield* holdReleaseElsewhere(store, fixture);
        const initial = blockedFolderRelease();
        yield* Effect.flip(
          release.fixBlocker(releaseProject(fixture, initial, shown), "folder", undefined),
        );
        const clientA = shown.at(-1)!;
        const fileCount = clientA.blocker?.fileCount;
        git(fixture.folder, "add", "untracked.txt");
        git(fixture.folder, "commit", "-m", "later work");
        const loose = git(fixture.folder, "rev-parse", "HEAD");

        yield* Effect.flip(
          release.fixBlocker(
            releaseProject(fixture, clientA, shown),
            "folder",
            confirmationOf(clientA.blocker!),
          ),
        );
        const stored = shown.at(-1)!;
        expect(stored.blocker).toMatchObject({ fileCount, commits: [loose] });

        const refusal = yield* Effect.flip(
          release.fixBlocker(
            releaseProject(fixture, stored, shown),
            "folder",
            confirmationOf(clientA.blocker!),
          ),
        );
        expect(refusal.code).toBe("has_files");
        expect(refusal.message).toContain(loose);
        expect(NodeFS.existsSync(fixture.folder)).toBe(true);
        expect(git(fixture.checkout, "rev-parse", BRANCH)).toBe(loose);
      }),
    );
    assertSentinel(fixture);
  }),
);

const removeAndSave = Effect.fnUntraced(function* (
  services: { readonly cleanup: CleanupModule["Service"]; readonly store: RunStore["Service"] },
  fixture: Fixture,
  run: Run,
) {
  const reason = run.removal?.reason ?? "discard";
  assertInside(fixture, run.worktreePath);
  const outcome = yield* services.cleanup.remove(run, reason);
  expect(outcome).toMatchObject(resultOf(run, reason));
  expectGone(fixture);
  return yield* services.store.change(run.runId, { status: ["removing"] }, (current) =>
    applyOutcome(current, outcome, NOW),
  );
});

// Real git

const BROKEN_STATES = {
  "deregistered but present": (fixture: Fixture) => {
    addMergeFolder(fixture);
    removeByHand(fixture, adminFolder(fixture));
    expect(isRegistered(fixture, fixture.folder)).toBe(false);
  },
  "deleted by hand but registered": (fixture: Fixture) => {
    addMergeFolder(fixture);
    removeByHand(fixture, fixture.folder);
    expect(isRegistered(fixture, fixture.folder)).toBe(true);
  },
  locked: (fixture: Fixture) => {
    addMergeFolder(fixture);
    git(
      fixture.checkout,
      "worktree",
      "lock",
      "--reason",
      `upstream-merge run ${RUN_ID}`,
      fixture.folder,
    );
  },
  "left by an interrupted add": (fixture: Fixture) => {
    addMergeFolder(fixture, "--no-checkout");
    git(fixture.folder, "checkout", "HEAD", "--", "a.txt");
    git(
      fixture.checkout,
      "worktree",
      "lock",
      "--reason",
      `upstream-merge run ${RUN_ID}`,
      fixture.folder,
    );
  },
};

const BROKEN_CASES = (Object.keys(BROKEN_STATES) as Array<keyof typeof BROKEN_STATES>)
  .filter((state) => state !== "deregistered but present")
  .flatMap((state) => (["discard", "rebuild"] as const).map((reason) => ({ state, reason })));

it.live.each(BROKEN_CASES)("$reason removes a folder that is $state", ({ state, reason }) =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const harness = yield* makeHarness(fixture);
    BROKEN_STATES[state](fixture);
    yield* inServer(harness, {}, (services) =>
      Effect.gen(function* () {
        const run = yield* services.store.create(removingRun(fixture, RUN_ID, reason));
        yield* removeAndSave(services, fixture, run);
        yield* harness.asidesGone;
      }),
    );
    assertSentinel(fixture);
  }),
);

it.live("discard keeps another missing worktree registered, and the path can be used again", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const harness = yield* makeHarness(fixture);
    const other = NodePath.join(fixture.root, "other");
    git(fixture.checkout, "worktree", "add", "-b", "other", other, "main");
    removeByHand(fixture, other);
    addMergeFolder(fixture);
    yield* inServer(harness, {}, (services) =>
      Effect.gen(function* () {
        const first = yield* services.store.create(removingRun(fixture, RUN_ID, "discard"));
        yield* removeAndSave(services, fixture, first);
        expect(isRegistered(fixture, other)).toBe(true);

        addMergeFolder(fixture);
        const second = yield* services.store.create(removingRun(fixture, SECOND_RUN_ID, "discard"));
        yield* removeAndSave(services, fixture, second);
        expect(isRegistered(fixture, other)).toBe(true);
        yield* harness.asidesGone;
      }),
    );
  }),
);

// Restarts

const RESTARTS: ReadonlyArray<{ readonly stage: Stage; readonly reason: RemovalReason }> = [
  { stage: "stop-work", reason: "discard" },
  { stage: "folder", reason: "close" },
  { stage: "branch", reason: "discard" },
  { stage: "verify", reason: "rebuild" },
  { stage: "verify", reason: "close" },
];

it.live.each(RESTARTS)(
  "a $reason cut off in stage $stage finishes after a restart, and can be repeated",
  ({ stage, reason }) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      const harness = yield* makeHarness(fixture);
      addMergeFolder(fixture);
      const reachedStage = yield* Deferred.make<void>();
      const stopThere = (run: Run) =>
        run.removal?.stage === stage
          ? Deferred.succeed(reachedStage, undefined).pipe(
              // Interruptible even when the save is made where interrupts are held back.
              Effect.andThen(Effect.interruptible(Effect.never)),
            )
          : Effect.void;

      yield* inServer(harness, { onSaved: stopThere }, ({ cleanup, store }) =>
        Effect.gen(function* () {
          const run = yield* store.create(removingRun(fixture, RUN_ID, reason));
          const removal = yield* Effect.forkChild(cleanup.remove(run, reason));
          const first = yield* Effect.raceFirst(
            Deferred.await(reachedStage).pipe(Effect.as("reached the stage" as const)),
            Fiber.await(removal).pipe(Effect.as("ended without saving the stage" as const)),
          );
          expect(first).toBe("reached the stage");
          yield* Fiber.interrupt(removal);
        }),
      );

      yield* inServer(harness, {}, (services) =>
        Effect.gen(function* () {
          const cutOff = yield* services.store.get(RUN_ID);
          expect(cutOff.status).toBe("removing");
          expect(cutOff.removal?.stage).toBe(stage);
          const resumed = yield* services.cleanup.remove(cutOff, reason);
          expect(resumed).toMatchObject(resultOf(cutOff, reason));
          expectGone(fixture);

          // Repeated while the run still says "removing", as after a crash before the last save.
          const done = yield* removeAndSave(services, fixture, cutOff);
          expect(done.status).toBe(
            reason === "close" ? "closed" : reason === "rebuild" ? "removing" : "discarded",
          );
          if (reason === "rebuild") expect(done.commit).toBeUndefined();
          yield* services.cleanup.resumeDeletes();
          yield* harness.asidesGone;
        }),
      );
      assertSentinel(fixture);
    }),
);

// Slow deletion

const writeManyFiles = (folder: string) => {
  for (let index = 0; index < SLOW_FILE_COUNT; index++) {
    const directory = NodePath.join(folder, `many-${index % 50}`);
    if (index < 50) NodeFS.mkdirSync(directory);
    NodeFS.writeFileSync(NodePath.join(directory, `file-${index}.txt`), "x");
  }
};

it.live("frees the slot while 5,000 files still wait to be deleted", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const harness = yield* makeHarness(fixture);
    addMergeFolder(fixture);
    writeManyFiles(fixture.folder);
    const release = yield* Deferred.make<void>();
    yield* inServer(harness, { workerGate: Deferred.await(release) }, (services) =>
      Effect.gen(function* () {
        const first = yield* services.store.create(removingRun(fixture, RUN_ID, "discard"));
        const done = yield* removeAndSave(services, fixture, first);
        expect(done.status).toBe("discarded");
        yield* harness.workersStarted;
        yield* services.store.create(removingRun(fixture, SECOND_RUN_ID, "discard"));
        expect(yield* harness.workersFinished).toBe(0);
        expect(asidesOf(fixture)).not.toEqual([]);

        yield* Deferred.succeed(release, undefined);
        yield* harness.asidesGone;
      }),
    );
    assertSentinel(fixture);
  }),
);

// Background deletion after a restart

const asideAsLeft = (_aside: string) => {};

/** What a contents worker leaves when it is killed: part of the tree already moved out. */
const asideOfCutOffWorker = (aside: string) => {
  const moved = `${aside}.removing-Ab3dE9`;
  NodeFS.mkdirSync(moved);
  NodeFS.renameSync(NodePath.join(aside, "untracked.txt"), NodePath.join(moved, "untracked.txt"));
};

/** Earlier builds moved the files to one more folder at each restart. */
const threeAsidesOfOneRun = (aside: string) => {
  asideOfCutOffWorker(aside);
  const second = `${aside}.removing-Cd4eF0`;
  NodeFS.mkdirSync(second);
  NodeFS.renameSync(NodePath.join(aside, "a.txt"), NodePath.join(second, "a.txt"));
};

it.live.each([
  { left: "a held back deletion", leave: asideAsLeft },
  { left: "a cut off contents worker", leave: asideOfCutOffWorker },
  { left: "two restarts of an earlier build", leave: threeAsidesOfOneRun },
])("resumeDeletes after a restart removes what $left left behind", ({ leave }) =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const harness = yield* makeHarness(fixture);
    addMergeFolder(fixture);
    yield* inServer(harness, { workerGate: Effect.never }, (services) =>
      Effect.gen(function* () {
        const run = yield* services.store.create(removingRun(fixture, RUN_ID, "discard"));
        yield* removeAndSave(services, fixture, run);
        yield* harness.workersStarted;
      }),
    );
    const [aside] = asidesOf(fixture);
    expect(aside).toBe(`${NodePath.basename(fixture.folder)}.removing-${RUN_ID}`);
    leave(NodePath.join(fixture.root, aside ?? ""));

    yield* inServer(harness, {}, ({ cleanup }) =>
      Effect.gen(function* () {
        yield* cleanup.resumeDeletes();
        yield* harness.asidesGone;
      }),
    );
    assertSentinel(fixture);
  }),
);

/** Resolves at the first change in a folder. Deleting that folder ends the watch with an error. */
const firstChangeIn = (directory: string) =>
  Effect.acquireRelease(
    Effect.sync(() => NodeFS.watch(directory)),
    (watcher) => Effect.sync(() => watcher.close()),
  ).pipe(
    Effect.map((watcher) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            watcher.once("change", () => resolve());
            watcher.on("error", () => resolve());
          }),
      ),
    ),
  );

it.live("a deletion cut off halfway goes on under the same name", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const harness = yield* makeHarness(fixture);
    addMergeFolder(fixture);
    writeManyFiles(fixture.folder);
    const aside = `${fixture.folder}.removing-${RUN_ID}`;
    NodeFS.renameSync(fixture.folder, aside);
    const firstChange = yield* firstChangeIn(NodePath.join(aside, "many-0"));

    // Leaving the server while its worker is busy ends that worker.
    yield* inServer(harness, {}, ({ cleanup }) =>
      cleanup.resumeDeletes().pipe(Effect.andThen(firstChange)),
    );
    expect(asidesOf(fixture).filter((name) => name !== NodePath.basename(aside))).toEqual([]);

    yield* inServer(harness, {}, ({ cleanup }) =>
      cleanup.resumeDeletes().pipe(Effect.andThen(harness.asidesGone)),
    );
    assertSentinel(fixture);
  }),
);

// The real service

interface RulesHooks {
  readonly at?: Hooks["at"];
  readonly prepareFails?: () => boolean;
  readonly stopsAfterMerge?: () => boolean;
  /** What the script writes and stages where it does not keep git's merge. */
  readonly applies?: (folder: string) => void;
  readonly items?: () => ReadonlyArray<Item>;
  /** What the script says when it rebuilds the lockfile and cannot. */
  readonly lockfileFails?: string;
  /** Whether the script accepts a changed manifest only with its row in the staged registry. */
  readonly needsRow?: boolean;
  readonly realDecisions?: boolean;
}

const layerOtherModules = (
  rebuildWithCleanup = false,
  realRules = false,
  {
    at = () => Effect.void,
    prepareFails = () => false,
    stopsAfterMerge = () => false,
    applies = () => {},
    items = () => [PREPARED_ITEM],
    lockfileFails,
    needsRow = false,
    realDecisions = false,
  }: RulesHooks,
) => {
  const folder = realRules
    ? Folder.layer
    : Layer.succeed(FolderModule, { validate: () => Effect.succeed(null) });
  const script = Layer.succeed(Script, {
    run: (command, args, { onEvent }) =>
      Effect.gen(function* () {
        const folder = args[args.indexOf("--cwd") + 1];
        if (command === "rebuild" && folder !== undefined) {
          const manifest = NodeFS.readFileSync(NodePath.join(folder, "package.json"), "utf8");
          writeFiles(folder, { "pnpm-lock.yaml": lockfileFails ?? `lock of ${manifest}` });
          if (lockfileFails !== undefined) {
            return yield* new ScriptFailed({ code: "tool", lines: [lockfileFails] });
          }
          const isChanged = manifest !== git(folder, "show", "HEAD:package.json").concat("\n");
          if (needsRow && isChanged) {
            const registry = JSON.parse(git(folder, "show", `:${SEAMS}`));
            if (registry.files["package.json"] === undefined) {
              const reason = "install changed packages outside ++ scope: importers/.";
              return yield* new ScriptFailed({ code: "tool", lines: [reason] });
            }
          }
          git(folder, "add", "pnpm-lock.yaml");
          return {};
        }
        if (command !== "prepare") return yield* Effect.die(`Unexpected script: ${command}`);
        const upstream = args[args.indexOf("--upstream-sha") + 1];
        if (folder === undefined || upstream === undefined) {
          return yield* Effect.die("Prepare arguments are missing.");
        }
        if (prepareFails()) {
          return yield* new ScriptFailed({ code: "git", lines: ["injected prepare failure"] });
        }
        if (!gitSucceeds(folder, "rev-parse", "--quiet", "--verify", "MERGE_HEAD")) {
          // Fails when it leaves conflicts, which is no failure of the script.
          gitSucceeds(folder, "merge", "--no-commit", "--no-ff", upstream);
        }
        if (stopsAfterMerge()) {
          return yield* new ScriptFailed({ code: "tool", lines: ["injected stop"] });
        }
        applies(folder);
        yield* at("during prepare");
        for (const item of items()) yield* onEvent({ _tag: "item", item });
        return {};
      }),
  });
  const layerNoDecisions = Layer.succeed(DecisionsModule, {
    content: notBuilt,
    decide: notBuilt,
    decideMany: notBuilt,
    lock: notBuilt,
    reopenForAi: notBuilt,
    reopenForUser: notBuilt,
    reapply: realRules ? (run: Run) => at("after rules").pipe(Effect.as(run)) : notBuilt,
    settleFromFolder: notBuilt,
  });
  const decisions = realDecisions
    ? Decisions.layer.pipe(Layer.provide(script), Layer.provide(ProcessRunner.layer))
    : layerNoDecisions;
  const rules = realRules
    ? Rules.layer.pipe(
        Layer.provideMerge(Cleanup.layer),
        Layer.provideMerge(folder),
        Layer.provideMerge(script),
        Layer.provideMerge(decisions),
        Layer.provideMerge(Process.layer),
      )
    : rebuildWithCleanup
      ? Layer.effect(
          RulesModule,
          Effect.map(CleanupModule, (cleanup) => ({
            run: notBuilt,
            rebuild: (run: Run) => cleanup.remove(run, "rebuild"),
          })),
        ).pipe(Layer.provide(Cleanup.layer))
      : Layer.succeed(RulesModule, { run: notBuilt, rebuild: notBuilt });
  return Layer.mergeAll(
    Layer.succeed(ReleaseModule, {
      check: () => Effect.succeed(READY),
      setOffer: notBuilt,
      fixBlocker: notBuilt,
      cancelFix: notBuilt,
    }),
    folder,
    rules,
    script,
    decisions,
    Layer.succeed(ChecksModule, {
      install: notBuilt,
      run: notBuilt,
      saveFix: notBuilt,
      commit: realRules
        ? (run: Run) =>
            Effect.sync(() => {
              git(run.worktreePath, "commit", "--no-edit");
              const sha = git(run.worktreePath, "rev-parse", "HEAD");
              const tree = git(run.worktreePath, "rev-parse", "HEAD^{tree}");
              return {
                next: "commit" as const,
                status: "waiting" as const,
                patch: {
                  commit: { sha, parents: [run.pins.baseSha, run.pins.upstreamSha], tree },
                },
              };
            })
        : notBuilt,
    }),
    Layer.succeed(AiModule, {
      start: notBuilt,
      resume: notBuilt,
      answer: notBuilt,
      takeBack: notBuilt,
      stop: notBuilt,
      archive: notBuilt,
      watch: notBuilt,
      agent: { item: notBuilt, resolved: notBuilt, ask: notBuilt },
    }),
    Layer.succeed(FactsModule, { read: (run) => Effect.succeed(run.facts) }),
    Layer.succeed(ShipModule, {
      push: realRules
        ? (run: Run, sha: string) =>
            run.commit?.sha === sha && run.ship !== undefined
              ? Effect.succeed({ ...run, ship: { ...run.ship, pushedSha: sha } })
              : Effect.die(`Push named ${sha}, not the current commit ${run.commit?.sha}.`)
        : notBuilt,
      openPullRequest: notBuilt,
      merge: notBuilt,
      refresh: notBuilt,
    }),
    Layer.succeed(UpstreamMergeAccessState, { access: Effect.succeed("allowed" as const) }),
  );
};

const mergeItem = (decided: boolean): Item => ({
  path: "a.txt",
  kind: "both-changed",
  area: "server",
  title: "A",
  summary: "A changed",
  inputs: { base: "base", ours: "ours", theirs: "theirs" },
  changes: [],
  revision: 1,
  ...(decided
    ? { decision: { by: "you" as const, choice: "ours" as const, result: "ours", at: NOW } }
    : {}),
});
const OLD_ITEM = mergeItem(true);
const PREPARED_ITEM = mergeItem(false);

const unchanged = (run: Run) => Effect.succeed(run);
const THREADS = { stop: unchanged, resume: unchanged, archive: unchanged };

/** A run that waits for the user, which `discard` accepts. */
const waitingRun = (fixture: Fixture): Run => {
  const { removal: _removal, ...run } = removingRun(fixture, RUN_ID, "discard");
  return { ...run, status: "waiting" };
};

/** Saves a run the way an earlier server process left it. */
const seed = (harness: Harness, run: Run) =>
  inServer(harness, {}, ({ store }) => store.create(run));

const serve = <A, E>(
  fixture: Fixture,
  harness: Harness,
  options: {
    readonly hooks?: Partial<Hooks>;
    readonly rebuildWithCleanup?: boolean;
    readonly realRules?: boolean;
    readonly rules?: RulesHooks;
    readonly body: (services: {
      readonly service: Service.UpstreamMergeService["Service"];
      readonly store: RunStore["Service"];
    }) => Effect.Effect<A, E, Scope.Scope>;
  },
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const layer = Service.layer.pipe(
        Layer.provide(Cleanup.layer),
        Layer.provide(
          layerOtherModules(options.rebuildWithCleanup === true, options.realRules === true, {
            ...(options.hooks?.at === undefined ? {} : { at: options.hooks.at }),
            ...options.rules,
          }),
        ),
        Layer.provideMerge(harness.layerFor({ ...harness.defaults, ...options.hooks })),
      );
      const context = yield* Layer.build(layer);
      return yield* options.body({
        service: Context.get(context, Service.UpstreamMergeService),
        store: Context.get(context, RunStore),
      });
    }),
  );

const refusedStart = (service: Service.UpstreamMergeService["Service"]) =>
  service.start({ projectId: PROJECT_ID, tag: TAG }, THREADS).pipe(
    Effect.flip,
    Effect.map((failure: MergeFailure) => failure.code),
  );

const isDiscarded = (run: Run) => run.status === "discarded";

const rebuildStart = (fixture: Fixture, state: "stopped" | "main-moved"): Run => {
  const run = waitingRun(fixture);
  if (state === "main-moved") {
    return { ...run, step: "ship", ship: { stage: "main-moved", requiredChecks: [] } };
  }
  return {
    ...run,
    status: "stopped",
    stop: { step: "rules", code: "folder", lines: [], action: "rebuild", hasOutput: false },
  };
};

const committedRebuild = (fixture: Fixture) => {
  addMergeFolder(fixture);
  git(fixture.checkout, "remote", "add", "origin", FORK_URL);
  git(fixture.checkout, "config", `url.${fixture.checkout}.insteadOf`, FORK_URL);
  const upstreamSha = git(
    fixture.checkout,
    "commit-tree",
    "HEAD^{tree}",
    "-p",
    "HEAD",
    "-m",
    "release",
  );
  git(fixture.checkout, "update-ref", TAG_REF, upstreamSha);
  git(fixture.folder, "merge", "--no-ff", "--no-edit", upstreamSha);
  const oldCommit = git(fixture.folder, "rev-parse", "HEAD");
  git(fixture.checkout, "update-ref", `refs/remotes/origin/${BRANCH}`, oldCommit);
  const tree = git(fixture.folder, "rev-parse", "HEAD^{tree}");
  NodeFS.writeFileSync(NodePath.join(fixture.checkout, "main-moved.txt"), "moved\n");
  git(fixture.checkout, "add", "main-moved.txt");
  git(fixture.checkout, "commit", "-m", "main moved");
  const baseSha = git(fixture.checkout, "rev-parse", "HEAD");
  git(fixture.checkout, "update-ref", "refs/remotes/origin/main", baseSha);
  const initial = rebuildStart(fixture, "main-moved");
  const run: Run = {
    ...initial,
    pins: { baseSha: fixture.head, upstreamSha, mergeBaseSha: fixture.head },
    commit: { sha: oldCommit, parents: [fixture.head, upstreamSha], tree },
    ship: { stage: "main-moved", requiredChecks: [], pushedSha: oldCommit },
    items: [OLD_ITEM],
  };
  return { run, oldCommit, upstreamSha, baseSha };
};

it.live("a main-moved rebuild accepts its own commit and a later push names only the new one", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const harness = yield* makeHarness(fixture);
    const { run, oldCommit, upstreamSha, baseSha } = committedRebuild(fixture);
    yield* seed(harness, run);
    yield* serve(fixture, harness, {
      realRules: true,
      body: ({ service, store }) =>
        Effect.gen(function* () {
          yield* service.rebuild({ runId: RUN_ID }, unchanged);
          const finished = yield* Effect.raceFirst(
            harness
              .reached((current) => current.step === "decide" && current.status === "waiting")
              .pipe(Effect.as("decide" as const)),
            harness
              .reached((current) => current.status === "stopped")
              .pipe(Effect.as("stopped" as const)),
          );
          const rebuilt = yield* store.get(RUN_ID);
          expect({ finished, stop: rebuilt.stop?.lines }).toEqual({
            finished: "decide",
            stop: undefined,
          });
          expect(rebuilt.commit).toBeUndefined();
          expect(rebuilt.pins).toEqual({ baseSha, upstreamSha, mergeBaseSha: fixture.head });
          expect(rebuilt.items[0]?.decision).toEqual(OLD_ITEM.decision);
          expect(git(fixture.folder, "rev-parse", "HEAD")).toBe(baseSha);
          expect(git(fixture.folder, "rev-parse", "MERGE_HEAD")).toBe(upstreamSha);
          const savedText = NodeFS.readFileSync(
            NodePath.join(
              fixture.state,
              "userdata",
              "plusplus",
              "upstream-merge",
              "runs",
              RUN_ID,
              "run.json",
            ),
            "utf8",
          );
          const oldPushLease = `"pushedSha":"${oldCommit}"`;
          expect(savedText).toContain(oldPushLease);
          expect(savedText.replace(oldPushLease, "")).not.toContain(oldCommit);

          yield* store.change(RUN_ID, {}, (current) => ({
            ...current,
            step: "checks",
            status: "waiting",
            checks: { state: "passed", results: [] },
          }));
          yield* service.commit({ runId: RUN_ID });
          yield* harness.reached(
            (current) =>
              current.step === "commit" &&
              current.status === "waiting" &&
              current.commit !== undefined,
          );
          const committed = yield* store.get(RUN_ID);
          const newCommit = committed.commit!.sha;
          expect(newCommit).not.toBe(oldCommit);
          yield* service.continueToShip({ runId: RUN_ID });
          const pushed = yield* service.push({ runId: RUN_ID, sha: newCommit });
          expect(pushed.commit?.sha).toBe(newCommit);
          expect(pushed.ship?.pushedSha).toBe(newCommit);
        }),
    });
    yield* harness.asidesGone;
    assertSentinel(fixture);
  }),
);

const amendedRebuild = (fixture: Fixture) => {
  const current = committedRebuild(fixture);
  NodeFS.writeFileSync(NodePath.join(fixture.folder, "by-user.txt"), "user amend\n");
  git(fixture.folder, "add", "by-user.txt");
  git(fixture.folder, "commit", "--amend", "--no-edit");
  const sha = git(fixture.folder, "rev-parse", "HEAD");
  git(fixture.checkout, "update-ref", `refs/remotes/origin/${BRANCH}`, sha);
  const tree = git(fixture.folder, "rev-parse", "HEAD^{tree}");
  return {
    ...current,
    previous: current.run,
    commit: {
      sha,
      parents: [current.run.pins.baseSha, current.run.pins.upstreamSha] as const,
      tree,
    },
  };
};

it.live(
  "a pushed adopted amend survives a restart and rebuild refuses it until it is rescued",
  () =>
    Effect.gen(function* () {
      const exercise = (mode: "discard" | "retry") =>
        Effect.gen(function* () {
          const fixture = yield* makeFixture;
          const harness = yield* makeHarness(fixture);
          const { previous, commit, baseSha, upstreamSha } = amendedRebuild(fixture);
          const userSha = commit.sha;
          yield* seed(harness, previous);
          yield* Effect.gen(function* () {
            const adopted = yield* adopt(previous, commit);
            expect(adopted.commit?.byUser).toBe(true);
            const store = yield* RunStore;
            yield* store.change(RUN_ID, {}, (current) => ({
              ...current,
              status: "stopped",
              ship: { stage: "main-moved", requiredChecks: [], pushedSha: userSha },
              stop: {
                step: "checks",
                code: "git",
                lines: [],
                action: "rebuild",
                hasOutput: false,
              },
            }));
          }).pipe(Effect.provide(harness.layerFor(harness.defaults)));
          yield* serve(fixture, harness, {
            realRules: true,
            body: ({ service, store }) =>
              Effect.gen(function* () {
                yield* service.rebuild({ runId: RUN_ID }, unchanged);
                const result = yield* Effect.raceFirst(
                  harness
                    .reached(
                      (current) =>
                        current.status === "stopped" &&
                        current.stop?.lines.join("\n").includes(userSha) === true,
                    )
                    .pipe(Effect.as("refused" as const)),
                  harness
                    .reached((current) => current.step === "decide" && current.status === "waiting")
                    .pipe(Effect.as("removed" as const)),
                );
                expect(result).toBe("refused");
                const refused = yield* store.get(RUN_ID);
                expect(refused.stop?.lines.join("\n")).toContain(
                  `git branch keep-${userSha.slice(0, 7)} ${userSha}`,
                );
                expect(git(fixture.folder, "rev-parse", "HEAD")).toBe(userSha);
                expect(git(fixture.checkout, "rev-parse", BRANCH)).toBe(userSha);
              }),
          });

          if (mode === "retry") git(fixture.checkout, "branch", "keep-adopted", userSha);
          yield* serve(fixture, harness, {
            realRules: true,
            body: ({ service, store }) =>
              Effect.gen(function* () {
                if (mode === "discard") {
                  yield* store.change(RUN_ID, {}, (current) => ({
                    ...current,
                    ship: { ...current.ship!, stage: "pr-closed" },
                  }));
                  yield* service.discard({ runId: RUN_ID }, unchanged);
                  yield* harness.reached(isDiscarded);
                  expectGone(fixture);
                  return;
                }
                yield* service.rebuild({ runId: RUN_ID }, unchanged);
                yield* harness.reached(
                  (current) => current.step === "decide" && current.status === "waiting",
                );
                expect(git(fixture.checkout, "rev-parse", "keep-adopted")).toBe(userSha);
                expect(git(fixture.folder, "rev-parse", "HEAD")).toBe(baseSha);
                expect(git(fixture.folder, "rev-parse", "MERGE_HEAD")).toBe(upstreamSha);

                yield* store.change(RUN_ID, {}, (current) => ({
                  ...current,
                  step: "checks",
                  status: "waiting",
                  checks: { state: "passed", results: [] },
                }));
                yield* service.commit({ runId: RUN_ID });
                yield* harness.reached(
                  (current) =>
                    current.step === "commit" &&
                    current.status === "waiting" &&
                    current.commit !== undefined,
                );
                const newCommit = (yield* store.get(RUN_ID)).commit!.sha;
                yield* service.continueToShip({ runId: RUN_ID });
                yield* service.push({ runId: RUN_ID, sha: newCommit });
                expect(git(fixture.checkout, "rev-parse", "keep-adopted")).toBe(userSha);
              }),
          });
          yield* harness.asidesGone;
          assertSentinel(fixture);
        });

      yield* exercise("discard");
      yield* exercise("retry");
    }),
);

it.live("a rebuild stops at a folder that an earlier removal left half empty", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const harness = yield* makeHarness(fixture);
    const { run } = committedRebuild(fixture);
    const aside = `${fixture.folder}.removing-abc123`;
    assertInside(fixture, aside);
    NodeFS.mkdirSync(aside);
    NodeFS.renameSync(NodePath.join(fixture.folder, "a.txt"), NodePath.join(aside, "a.txt"));
    yield* seed(harness, run);
    yield* serve(fixture, harness, {
      realRules: true,
      body: ({ service, store }) =>
        Effect.gen(function* () {
          yield* service.rebuild({ runId: RUN_ID }, unchanged);
          yield* harness.reached((current) => current.status === "stopped");
          const text = (yield* store.get(RUN_ID)).stop?.lines.join("\n");
          expect(text).toContain(fixture.folder);
          expect(text).toContain(aside);
          expect(NodeFS.existsSync(NodePath.join(aside, "a.txt"))).toBe(true);
          expect(NodeFS.existsSync(NodePath.join(fixture.folder, "untracked.txt"))).toBe(true);
        }),
    });
    assertSentinel(fixture);
  }),
);

it.live.each(["folder", "branch"] as const)("real rebuild leaves a foreign %s untouched", (kind) =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const harness = yield* makeHarness(fixture);
    const { run } = committedRebuild(fixture);
    if (kind === "folder") {
      removeByHand(fixture, fixture.folder);
      NodeFS.mkdirSync(fixture.folder);
      NodeFS.writeFileSync(NodePath.join(fixture.folder, "foreign.txt"), "keep\n");
    } else {
      git(fixture.checkout, "reflog", "expire", "--expire=all", BRANCH);
    }
    const branchBefore = git(fixture.checkout, "rev-parse", BRANCH);
    yield* seed(harness, run);
    yield* serve(fixture, harness, {
      realRules: true,
      body: ({ service }) =>
        Effect.gen(function* () {
          yield* service.rebuild({ runId: RUN_ID }, unchanged);
          yield* harness.reached((current) => current.status === "stopped");
          expect(NodeFS.existsSync(fixture.folder)).toBe(true);
          expect(git(fixture.checkout, "rev-parse", BRANCH)).toBe(branchBefore);
        }),
    });
    assertSentinel(fixture);
  }),
);

it.live("a rebuild refusal accepts Discard and retry from stopped and main-moved states", () =>
  Effect.gen(function* () {
    const exercise = (mode: "discard" | "retry", state: "stopped" | "main-moved") =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture;
        const harness = yield* makeHarness(fixture);
        addMergeFolder(fixture);
        NodeFS.writeFileSync(NodePath.join(fixture.folder, "user-commit.txt"), "keep\n");
        git(fixture.folder, "add", "user-commit.txt");
        git(fixture.folder, "commit", "-m", "user work");
        const loose = git(fixture.folder, "rev-parse", "HEAD");
        const before = yield* seed(harness, rebuildStart(fixture, state));
        const runState = (current: Run) => ({
          commit: current.commit,
          pins: current.pins,
          items: current.items,
          pushedSha: current.ship?.pushedSha,
        });
        const diskState = () => ({
          folder: NodeFS.existsSync(fixture.folder),
          head: git(fixture.folder, "rev-parse", "HEAD"),
          branch: git(fixture.checkout, "rev-parse", BRANCH),
          tag: git(fixture.checkout, "rev-parse", TAG_REF),
        });
        const beforeState = runState(before);
        const beforeDisk = diskState();
        yield* serve(fixture, harness, {
          rebuildWithCleanup: true,
          body: ({ service, store }) =>
            Effect.gen(function* () {
              yield* service.rebuild({ runId: RUN_ID }, unchanged);
              const first = yield* Effect.raceFirst(
                harness
                  .reached(
                    (run) =>
                      run.status === "stopped" &&
                      run.stop?.lines.join("\n").includes(loose) === true,
                  )
                  .pipe(Effect.as("refused" as const)),
                harness
                  .reached(
                    (run) => run.status === "removing" && !isRegistered(fixture, fixture.folder),
                  )
                  .pipe(Effect.as("removed" as const)),
              );
              expect(first).toBe("refused");
              const refused = yield* store.get(RUN_ID);
              expect(refused).toMatchObject({
                step: "rules",
                status: "stopped",
                stop: { action: "rebuild" },
              });
              expect(runState(refused)).toEqual(beforeState);
              expect(diskState()).toEqual(beforeDisk);
            }),
        });

        yield* serve(fixture, harness, {
          rebuildWithCleanup: true,
          body: ({ service, store }) =>
            Effect.gen(function* () {
              const restarted = yield* store.get(RUN_ID);
              expect(runState(restarted)).toEqual(beforeState);
              expect(diskState()).toEqual(beforeDisk);
              if (mode === "discard") {
                yield* service.discard({ runId: RUN_ID }, unchanged);
                yield* harness.reached(isDiscarded);
              } else {
                git(fixture.checkout, "branch", "keep-from-service", loose);
                yield* service.rebuild({ runId: RUN_ID }, unchanged);
                yield* harness.reached((run) => run.removal?.stage === "verify");
              }
              expectGone(fixture);
              yield* harness.asidesGone;
              if (mode === "retry") {
                expect(git(fixture.checkout, "rev-parse", "keep-from-service")).toBe(loose);
              }
            }),
        });
        assertSentinel(fixture);
      });

    for (const state of ["stopped", "main-moved"] as const) {
      yield* exercise("discard", state);
      yield* exercise("retry", state);
    }
  }),
);

it.live("interrupting the caller of discard does not stop the removal", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const harness = yield* makeHarness(fixture);
    addMergeFolder(fixture);
    yield* seed(harness, waitingRun(fixture));
    const stopping = yield* Deferred.make<void>();
    const released = yield* Deferred.make<void>();
    yield* serve(fixture, harness, {
      body: ({ service }) =>
        Effect.gen(function* () {
          const caller = yield* Effect.forkChild(
            service.discard({ runId: RUN_ID }, (run) =>
              Deferred.succeed(stopping, undefined).pipe(
                Effect.andThen(Deferred.await(released)),
                Effect.as(run),
              ),
            ),
          );
          yield* Deferred.await(stopping);
          yield* Fiber.interrupt(caller);
          yield* Deferred.succeed(released, undefined);
          yield* harness.reached(isDiscarded);
          expectGone(fixture);
          yield* harness.asidesGone;
        }),
    });
  }),
);

it.live("finishes a persisted removal at boot", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const harness = yield* makeHarness(fixture);
    addMergeFolder(fixture);
    yield* seed(harness, removingRun(fixture, RUN_ID, "discard"));
    yield* serve(fixture, harness, {
      body: () =>
        Effect.gen(function* () {
          yield* harness.reached(isDiscarded);
          expectGone(fixture);
          yield* harness.asidesGone;
        }),
    });
  }),
);

it.live("refuses start while removing and after a failed removal, which continueRun retries", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const harness = yield* makeHarness(fixture);
    addMergeFolder(fixture);
    yield* seed(harness, waitingRun(fixture));
    yield* Ref.set(harness.failDeregistration, true);
    const inFolderStage = yield* Deferred.make<void>();
    const released = yield* Deferred.make<void>();
    const pauseInFolder = (run: Run) =>
      run.removal?.stage === "folder" && run.removal.error === undefined
        ? Deferred.succeed(inFolderStage, undefined).pipe(Effect.andThen(Deferred.await(released)))
        : Effect.void;
    yield* serve(fixture, harness, {
      hooks: { onSaved: pauseInFolder },
      body: ({ service, store }) =>
        Effect.gen(function* () {
          yield* service.discard({ runId: RUN_ID }, unchanged);
          yield* Deferred.await(inFolderStage);
          expect(yield* refusedStart(service)).toBe("run_active");
          yield* Deferred.succeed(released, undefined);

          yield* harness.reached((run) => run.removal?.error !== undefined);
          expect((yield* store.get(RUN_ID)).status).toBe("removing");
          expect(yield* refusedStart(service)).toBe("run_active");

          yield* Ref.set(harness.failDeregistration, false);
          yield* service.continueRun({ runId: RUN_ID }, THREADS);
          yield* harness.reached(isDiscarded);
          expectGone(fixture);
          yield* harness.asidesGone;
        }),
    });
  }),
);

const spawnChild = (command: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      NodeChildProcess.spawn(command, args, {
        env: { ...HostProcess.Environment.defaultValue(), ...env },
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      }),
    ),
    (child) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            if (child.exitCode !== null || child.signalCode !== null) return resolve();
            child.once("exit", () => resolve());
            child.kill();
          }),
      ),
  );

const firstOutput = (child: NodeChildProcess.ChildProcess) =>
  Effect.promise(() => new Promise<void>((resolve) => child.stdout?.once("data", () => resolve())));

const endOf = (child: NodeChildProcess.ChildProcess) =>
  Effect.promise(
    () =>
      new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        child.once("exit", () => resolve());
      }),
  );

it.live("ends a recorded live child before the folder goes", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const harness = yield* makeHarness(fixture);
    addMergeFolder(fixture);
    yield* seed(harness, waitingRun(fixture));
    const child = yield* spawnChild(process.execPath, [
      "-e",
      "console.log('ready'); setInterval(() => {}, 1000)",
    ]);
    yield* firstOutput(child);
    const pid = child.pid ?? 0;
    const startedAt = yield* Process.processStartedAt(pid);
    expect(startedAt).not.toBeNull();
    const folderAtEnd: Array<boolean> = [];
    // Only the child spawned above can be ended.
    const children: Store.ChildProcesses["Service"] = {
      isAlive: (target) => Effect.sync(() => isProcessAlive(target)),
      processStartedAt: Process.processStartedAt,
      end: (target) => {
        if (target !== pid) return Effect.die(new Error(`not the test child: ${target}`));
        folderAtEnd.push(NodeFS.existsSync(fixture.folder));
        return Effect.suspend(() => {
          child.kill();
          return endOf(child);
        });
      },
    };
    yield* serve(fixture, harness, {
      hooks: { children },
      body: ({ service, store }) =>
        Effect.gen(function* () {
          yield* store.trackChild(RUN_ID, { pid, startedAt: startedAt ?? 0, label: "test" });
          yield* service.discard({ runId: RUN_ID }, unchanged);
          yield* harness.reached(isDiscarded);
          expect(folderAtEnd).toEqual([true]);
          expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
          expectGone(fixture);
          yield* harness.asidesGone;
        }),
    });
  }),
);

// A handle opened without sharing is the lock only Windows has.
const HOLD_FILE_SCRIPT = [
  "$handle = [System.IO.File]::Open($env:T3_HELD_FILE, 'Open', 'Read', 'None')",
  "[Console]::Out.WriteLine('ready')",
  "$null = [Console]::In.ReadLine()",
  "$handle.Close()",
].join("; ");

it.live.runIf(IS_WINDOWS)(
  "a held file blocks the removal with its path, and the retry succeeds once it closes",
  () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      const harness = yield* makeHarness(fixture);
      addMergeFolder(fixture);
      yield* seed(harness, waitingRun(fixture));
      const holder = yield* spawnChild(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", HOLD_FILE_SCRIPT],
        { T3_HELD_FILE: NodePath.join(fixture.folder, "a.txt") },
      );
      yield* firstOutput(holder);
      yield* serve(fixture, harness, {
        body: ({ service, store }) =>
          Effect.gen(function* () {
            yield* service.discard({ runId: RUN_ID }, unchanged);
            yield* harness.reached((run) => run.removal?.error !== undefined);
            const blocked = yield* store.get(RUN_ID);
            expect(blocked.status).toBe("removing");
            // The folder could not be renamed, so deleting it in place was tried and gave up.
            const inPlace = harness.endedWorkers.filter(
              ({ target }) => samePathKey(target) === samePathKey(fixture.folder),
            );
            expect(inPlace).not.toEqual([]);
            expect(inPlace.map(({ exitCode }) => exitCode)).not.toContain(0);
            expect(samePathKey(blocked.removal?.lockedPath ?? "")).toBe(
              samePathKey(NodePath.join(fixture.folder, "a.txt")),
            );
            expect(NodeFS.existsSync(fixture.folder)).toBe(true);
            expect(yield* refusedStart(service)).toBe("run_active");

            holder.stdin?.end("\n");
            yield* endOf(holder);
            yield* service.continueRun({ runId: RUN_ID }, THREADS);
            yield* harness.reached(isDiscarded);
            expectGone(fixture);
            yield* harness.asidesGone;
          }),
      });
    }),
);

/** What an open page holds, once it is as expected. */
const pageShows = (state: Store.MergeState["Service"], holds: (page: Snapshot) => boolean) =>
  state.subscribe(PROJECT_ID, "allowed").pipe(
    Stream.filter((event) => event._tag === "snapshot"),
    Stream.filter(holds),
    Stream.runHead,
    Effect.flatMap(Effect.fromOption),
  );

it.live.runIf(IS_WINDOWS)(
  "a file held in a set aside folder keeps only itself, is named once, and leaves Start free",
  () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      const harness = yield* makeHarness(fixture);
      addMergeFolder(fixture);
      const aside = `${fixture.folder}.removing-${RUN_ID}`;
      NodeFS.renameSync(fixture.folder, aside);
      const held = NodePath.join(aside, "a.txt");
      const holder = yield* spawnChild(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", HOLD_FILE_SCRIPT],
        { T3_HELD_FILE: held },
      );
      yield* firstOutput(holder);

      yield* inServer(harness, {}, ({ cleanup, store, state }) =>
        Effect.gen(function* () {
          yield* cleanup.resumeDeletes();
          const page = yield* pageShows(state, ({ unreadable = [] }) => unreadable.length > 0);
          expect(page.unreadable).toEqual([{ path: aside, error: expect.stringContaining(held) }]);
          expect(page.unreadable?.[0]?.error).toMatch(
            /^An old merge folder could not be deleted\. .* T3 Code tries again at the next start\.$/su,
          );
          expect(NodeFS.readdirSync(aside)).toEqual(["a.txt"]);
          expect(asidesOf(fixture)).toEqual([NodePath.basename(aside)]);
          yield* store.create(removingRun(fixture, SECOND_RUN_ID, "discard"));

          const cleared = yield* Effect.forkChild(
            pageShows(state, ({ unreadable = [] }) => unreadable.length === 0),
          );
          holder.stdin?.end("\n");
          yield* endOf(holder);
          yield* cleanup.resumeDeletes();
          yield* Fiber.join(cleared);
          expect(asidesOf(fixture)).toEqual([]);
        }),
      );
      assertSentinel(fixture);
    }),
);

it.live("discard leaves a damaged own folder for inspection and clear", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const harness = yield* makeHarness(fixture);
    addMergeFolder(fixture);
    yield* seed(harness, waitingRun(fixture));
    NodeFS.rmSync(NodePath.join(fixture.folder, ".git"));
    yield* serve(fixture, harness, {
      body: ({ service }) =>
        Effect.gen(function* () {
          yield* service.discard({ runId: RUN_ID }, unchanged);
          yield* harness.reached(isDiscarded);
          expect(NodeFS.existsSync(fixture.folder)).toBe(true);
        }),
    });
    yield* inServer(harness, {}, ({ cleanup }) =>
      Effect.gen(function* () {
        const leftover = yield* cleanup.inspect(fixture.folder);
        expect(leftover.ownedBy).toBe("pattern");
        expect(
          yield* cleanup.clear(leftover, { realFiles: leftover.realFiles, commits: [] }),
        ).toBeNull();
        expect(NodeFS.existsSync(fixture.folder)).toBe(false);
      }),
    );
    assertSentinel(fixture);
  }),
);

// A rebuild keeps the work in the merge folder.

const REBUILDING = ".rebuilding-";
const KEEPER_LINES = "one\ntwo\nthree\nfour\nfive\n";

const writeFiles = (folder: string, files: Readonly<Record<string, string | null>>) => {
  for (const [name, text] of Object.entries(files)) {
    const target = NodePath.join(folder, name);
    if (text === null) {
      NodeFS.rmSync(target, { recursive: true, force: true });
      continue;
    }
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.writeFileSync(target, text);
  }
};

const commitMain = (fixture: Fixture, files: Readonly<Record<string, string | null>>) => {
  writeFiles(fixture.checkout, files);
  git(fixture.checkout, "add", "--all");
  git(fixture.checkout, "commit", "--quiet", "-m", "main");
  const sha = git(fixture.checkout, "rev-parse", "HEAD");
  git(fixture.checkout, "update-ref", "refs/remotes/origin/main", sha);
  return sha;
};

const keepBranches = (fixture: Fixture) =>
  git(fixture.checkout, "branch", "--list", "keep-*", "--format=%(refname:short)")
    .split("\n")
    .filter((name) => name !== "");

/** What the next carry-over takes, as the app recorded it. */
const carryRecord = (
  fixture: Fixture,
): { readonly branch: string; readonly commit: string } | null => {
  const file = NodePath.join(fixture.checkout, ".git", `upstream-merge-carry-${RUN_ID}.json`);
  return NodeFS.existsSync(file) ? JSON.parse(NodeFS.readFileSync(file, "utf8")) : null;
};

const unmergedIn = (folder: string) =>
  git(folder, "diff", "--name-only", "--diff-filter=U").split("\n").filter(Boolean).toSorted();

const activityOf = (run: Run) => run.activity.map(({ text }) => text).join("\n");
const importanceOf = (run: Run) =>
  run.activity.map(({ text }) => [isImportantActivity(text), text] as const);

const settledRebuild = (harness: Harness) =>
  harness.reached(({ step, status }) => status === "stopped" || step === "decide");

const stoppedAt = (run: Run): Run => ({
  ...run,
  step: "rules",
  status: "stopped",
  stop: { step: "rules", code: "git", lines: [], action: "rebuild", hasOutput: false },
});

type Served = Parameters<Parameters<typeof serve>[2]["body"]>[0];

const rebuildAgain = Effect.fnUntraced(function* (harness: Harness, { service, store }: Served) {
  yield* store.change(RUN_ID, {}, stoppedAt);
  yield* service.rebuild({ runId: RUN_ID }, unchanged);
  yield* settledRebuild(harness);
  return yield* store.get(RUN_ID);
});

/** A run whose folder the real rules made, so it holds the marker. */
const makeRebuildWorld = Effect.fnUntraced(function* (
  files: Readonly<Record<string, string>> = { "lines.txt": KEEPER_LINES },
  release: Readonly<Record<string, string | null>> = {},
) {
  const fixture = yield* makeFixture;
  const harness = yield* makeHarness(fixture);
  git(fixture.checkout, "config", "remote.origin.url", FORK_URL);
  git(fixture.checkout, "config", `url.${fixture.checkout}.insteadOf`, FORK_URL);
  const baseSha = commitMain(fixture, files);
  git(fixture.checkout, "checkout", "--quiet", "--detach");
  writeFiles(fixture.checkout, { "upstream.txt": "release\n", ...release });
  git(fixture.checkout, "add", "--all");
  git(fixture.checkout, "commit", "--quiet", "-m", "release");
  const upstreamSha = git(fixture.checkout, "rev-parse", "HEAD");
  git(fixture.checkout, "checkout", "--quiet", "main");
  const { commit: _commit, ...run } = rebuildStart(fixture, "stopped");
  yield* seed(harness, {
    ...run,
    pins: { baseSha, upstreamSha, mergeBaseSha: baseSha },
    items: [],
  });
  const during = <A, E>(
    body: (services: Served) => Effect.Effect<A, E, Scope.Scope>,
    options: { readonly hooks?: Partial<Hooks>; readonly rules?: RulesHooks } = {},
  ) => serve(fixture, harness, { realRules: true, ...options, body });
  return { fixture, harness, during, upstreamSha };
});

const worked = { "lines.txt": KEEPER_LINES.replace("five", "five-user"), "new.txt": "new work\n" };
const movedMain = {
  "lines.txt": KEEPER_LINES.replace("one", "one-main"),
  "main.txt": "main moved\n",
};

const expectCarried = (fixture: Fixture) => {
  const text = (name: string) => NodeFS.readFileSync(NodePath.join(fixture.folder, name), "utf8");
  expect({
    lines: text("lines.txt"),
    added: text("new.txt"),
    main: text("main.txt"),
    upstream: text("upstream.txt"),
    unstaged: git(fixture.folder, "status", "--porcelain").match(/^.[MD?]/gmu),
  }).toEqual({
    lines: "one-main\ntwo\nthree\nfour\nfive-user\n",
    added: "new work\n",
    main: "main moved\n",
    upstream: "release\n",
    unstaged: null,
  });
};

const KILL_POINTS = [
  "before folder to rebuilding",
  "after folder to rebuilding",
  "before rebuilding to removing",
  "after rebuilding to removing",
  "after deregistration",
  "during prepare",
  "after rules",
  "after restore",
  "before write upstream-merge-rules.tmp",
];

it.live.each(KILL_POINTS)("a rebuild killed %s ends with the same work after a restart", (point) =>
  Effect.gen(function* () {
    const { fixture, harness, during } = yield* makeRebuildWorld();
    const reached = yield* Deferred.make<void>();
    let first = { branch: "", commit: "" };
    yield* during(
      Effect.fnUntraced(function* (services) {
        yield* rebuildAgain(harness, services);
        writeFiles(fixture.folder, worked);
        commitMain(fixture, movedMain);
      }),
    );
    yield* during(
      Effect.fnUntraced(function* ({ service, store }) {
        yield* store.change(RUN_ID, {}, stoppedAt);
        yield* service.rebuild({ runId: RUN_ID }, unchanged);
        yield* Deferred.await(reached);
        first = carryRecord(fixture)!;
      }),
      {
        hooks: {
          at: (current) =>
            current === point
              ? Deferred.succeed(reached, undefined).pipe(
                  Effect.andThen(Effect.interruptible(Effect.never)),
                )
              : Effect.void,
        },
      },
    );
    yield* during(
      Effect.fnUntraced(function* ({ store }) {
        yield* settledRebuild(harness);
        const run = yield* store.get(RUN_ID);
        expect(run.stop?.lines).toBeUndefined();
        expectCarried(fixture);
        const { branch, commit } = first;
        expect(activityOf(run)).toContain(`in 2 files from branch ${branch}: lines.txt, new.txt.`);
        expect(git(fixture.checkout, "rev-parse", branch)).toBe(commit);
        expect(git(fixture.checkout, "show", `${branch}:new.txt`)).toBe("new work");
        expect(carryRecord(fixture)).toBeNull();
        // A retry of an unchanged folder makes no second branch. A half-made new folder has its own.
        const isNewFolder =
          KILL_POINTS.indexOf(point) > KILL_POINTS.indexOf("after deregistration");
        expect(keepBranches(fixture)).toHaveLength(isNewFolder ? 2 : 1);
        yield* harness.asidesGone;
        expect(
          NodeFS.readdirSync(fixture.root).filter((name) => name.includes(REBUILDING)),
        ).toEqual([]);
      }),
    );
  }),
);

/** Seeds a first rebuild, then lets `work` change the folder and main before the second. */
const rebuildTwice = <A, E>(
  world: Effect.Success<ReturnType<typeof makeRebuildWorld>>,
  work: () => void,
  body: (services: Served, run: Run) => Effect.Effect<A, E, Scope.Scope>,
  options: { readonly hooks?: Partial<Hooks>; readonly rules?: RulesHooks } = {},
) =>
  world.during(
    Effect.fnUntraced(function* (services) {
      yield* rebuildAgain(world.harness, services);
      work();
      const run = yield* rebuildAgain(world.harness, services);
      const result = yield* body(services, run);
      yield* world.harness.asidesGone;
      return result;
    }),
    options,
  );

it.live("a rebuild without work still saves the folder and carries nothing", () =>
  Effect.gen(function* () {
    const { fixture, harness, during } = yield* makeRebuildWorld();
    yield* during(
      Effect.fnUntraced(function* (services) {
        yield* rebuildAgain(harness, services);
        const tree = git(fixture.folder, "write-tree");
        commitMain(fixture, movedMain);
        const run = yield* rebuildAgain(harness, services);
        const [branch, ...others] = keepBranches(fixture);
        expect({ step: run.step, others }).toEqual({ step: "decide", others: [] });
        expect(importanceOf(run)).toEqual([
          ["always", activityText.folderSaved(branch!, fixture.checkout)],
        ]);
        expect(git(fixture.checkout, "rev-parse", `${branch}^{tree}`)).toBe(tree);
        expect(NodeFS.existsSync(NodePath.join(fixture.folder, "main.txt"))).toBe(true);
        yield* harness.asidesGone;
      }),
    );
  }),
);

it.live("a folder without the rules marker is saved on a branch and not carried", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const harness = yield* makeHarness(fixture);
    const { run } = committedRebuild(fixture);
    yield* seed(harness, run);
    yield* serve(fixture, harness, {
      realRules: true,
      body: ({ service, store }) =>
        Effect.gen(function* () {
          yield* service.rebuild({ runId: RUN_ID }, unchanged);
          yield* settledRebuild(harness);
          const rebuilt = yield* store.get(RUN_ID);
          expect(rebuilt.step).toBe("decide");
          const [branch] = keepBranches(fixture);
          expect(git(fixture.checkout, "show", `${branch}:untracked.txt`)).toBe("work");
          expect(activityOf(rebuilt)).toContain(`saved on branch ${branch}`);
          expect(NodeFS.existsSync(NodePath.join(fixture.folder, "untracked.txt"))).toBe(false);
          yield* harness.asidesGone;
        }),
    });
  }),
);

it.live(
  "work saved before a failed prepare is carried by the next rebuild and reverts nothing",
  () =>
    Effect.gen(function* () {
      const { fixture, harness, during } = yield* makeRebuildWorld();
      let fails = false;
      yield* during(
        Effect.fnUntraced(function* (services) {
          yield* rebuildAgain(harness, services);
          writeFiles(fixture.folder, worked);
          commitMain(fixture, movedMain);
          fails = true;
          const stopped = yield* rebuildAgain(harness, services);
          expect(stopped.stop?.lines).toContain("injected prepare failure");
          fails = false;
          yield* rebuildAgain(harness, services);
          expectCarried(fixture);
          yield* harness.asidesGone;
        }),
        { rules: { prepareFails: () => fails } },
      );
    }),
);

/** Runs in the folder, as git does while it counts changes, until its input ends. */
const RUN_IN_FOLDER_SCRIPT =
  "process.chdir(process.argv[1]); process.stdin.on('end', () => process.exit()).resume(); console.log('ready')";

it.live.runIf(IS_WINDOWS)(
  "a rebuild and a discard say that they wait for a process in the folder, and then go on",
  () =>
    Effect.gen(function* () {
      const { fixture, harness, during } = yield* makeRebuildWorld();
      const holder = yield* Ref.make<NodeChildProcess.ChildProcess | null>(null);
      const holdFolder = Effect.gen(function* () {
        const child = yield* spawnChild(process.execPath, [
          "-e",
          RUN_IN_FOLDER_SCRIPT,
          fixture.folder,
        ]);
        yield* firstOutput(child);
        yield* Ref.set(holder, child);
      });
      // It ends only once the page was told, which is after the wait that used to be the limit.
      const onProgress = (label: string) =>
        label.includes("still uses the merge folder")
          ? Ref.getAndSet(holder, null).pipe(Effect.map((child) => void child?.stdin?.end()))
          : Effect.void;
      yield* during(
        Effect.fnUntraced(function* (services) {
          yield* rebuildAgain(harness, services);
          yield* holdFolder;
          const rebuilt = yield* rebuildAgain(harness, services);
          expect(rebuilt.stop).toBeUndefined();
          expect(yield* Ref.get(holder)).toBeNull();

          yield* holdFolder;
          yield* services.service.discard({ runId: RUN_ID }, unchanged);
          yield* harness.reached((run) => isDiscarded(run) || run.removal?.error !== undefined);
          expect((yield* services.store.get(RUN_ID)).status).toBe("discarded");
          expectGone(fixture);
          yield* harness.asidesGone;
        }),
        { hooks: { onProgress, heldFolderLimit: "60 seconds" } },
      );
    }),
);

it.live.runIf(IS_WINDOWS)(
  "a held folder stops the rebuild with path and branch, and newer edits survive",
  () =>
    Effect.gen(function* () {
      const { fixture, harness, during } = yield* makeRebuildWorld();
      yield* during(
        Effect.fnUntraced(function* (services) {
          yield* rebuildAgain(harness, services);
          writeFiles(fixture.folder, { ...worked, "new.txt": "older work\n" });
          commitMain(fixture, movedMain);
          const handle = NodeFS.openSync(NodePath.join(fixture.folder, "lines.txt"), "r");
          const stopped = yield* rebuildAgain(harness, services).pipe(
            Effect.ensuring(Effect.sync(() => NodeFS.closeSync(handle))),
          );
          const [branch] = keepBranches(fixture);
          const text = stopped.stop?.lines.join("\n") ?? "";
          expect(stopped.stop?.action).toBe("rebuild");
          expect(text).toMatch(/Something still has the merge folder .* open/u);
          expect(activityOf(stopped)).not.toContain("carried");
          expect(text).toContain(fixture.folder);
          expect(text).toContain(`branch ${branch}`);
          expect(NodeFS.readdirSync(fixture.root).filter((name) => name.includes("ing-"))).toEqual(
            [],
          );
          expect(git(fixture.folder, "status", "--porcelain")).toContain("lines.txt");

          writeFiles(fixture.folder, worked);
          const rebuilt = yield* rebuildAgain(harness, services);
          expectCarried(fixture);
          expect(keepBranches(fixture)).toHaveLength(2);
          for (const name of keepBranches(fixture)) expect(activityOf(rebuilt)).toContain(name);
          yield* harness.asidesGone;
        }),
      );
    }),
);

it.live("edits between the save and the renames end up on a branch and in the new folder", () =>
  Effect.gen(function* () {
    const world = yield* makeRebuildWorld();
    const { fixture } = world;
    const edit = (folder: string, name: string) =>
      Effect.sync(() => {
        if (NodeFS.existsSync(NodePath.join(folder, "new.txt"))) {
          writeFiles(folder, { [name]: "late\n" });
        }
      });
    const aside = `${fixture.folder}${REBUILDING}${RUN_ID}`;
    yield* rebuildTwice(
      world,
      () => {
        writeFiles(fixture.folder, worked);
        commitMain(fixture, movedMain);
      },
      (_services, run) =>
        Effect.sync(() => {
          expectCarried(fixture);
          const newest = keepBranches(fixture).find((branch) =>
            activityOf(run).includes(`from branch ${branch}: `),
          );
          expect(keepBranches(fixture)).toHaveLength(2);
          for (const name of ["before.txt", "after.txt"]) {
            expect(git(fixture.checkout, "show", `${newest}:${name}`)).toBe("late");
            expect(NodeFS.existsSync(NodePath.join(fixture.folder, name))).toBe(true);
          }
        }),
      {
        hooks: {
          at: (point) => {
            if (point === "before folder to rebuilding") return edit(fixture.folder, "before.txt");
            return point === "after folder to rebuilding" ? edit(aside, "after.txt") : Effect.void;
          },
        },
      },
    );
  }),
);

it.live("an old folder that cannot be proven stays where it is and is named", () =>
  Effect.gen(function* () {
    const world = yield* makeRebuildWorld();
    const { fixture } = world;
    const old = `${fixture.folder}${REBUILDING}old`;
    yield* rebuildTwice(
      world,
      () => {
        const gitFile = NodeFS.readFileSync(NodePath.join(fixture.folder, ".git"), "utf8");
        writeFiles(old, { ".git": gitFile, "work.txt": "old work\n" });
        commitMain(fixture, movedMain);
      },
      (_services, run) =>
        Effect.sync(() => {
          expect(run.step).toBe("decide");
          expect(importanceOf(run)).toContainEqual([
            "always",
            `An old merge folder is still at '${old}'. The app leaves it alone. Delete it when you no longer need it.`,
          ]);
        }),
    );
    yield* inServer(world.harness, {}, ({ cleanup }) =>
      cleanup.resumeDeletes().pipe(Effect.andThen(world.harness.asidesGone)),
    );
    expect(NodeFS.readFileSync(NodePath.join(old, "work.txt"), "utf8")).toBe("old work\n");
    expect(NodeFS.existsSync(NodePath.join(fixture.folder, "main.txt"))).toBe(true);
  }),
);

it.live("a rebuild after an undone merge names only listed files with work, and counts them", () =>
  Effect.gen(function* () {
    const names = Array.from({ length: 13 }, (_, index) => `many/${index + 10}.txt`);
    const filled = (text: string, of = names) => Object.fromEntries(of.map((name) => [name, text]));
    const world = yield* makeRebuildWorld(
      { ...filled("old\n"), "gone.txt": "old\n" },
      { ...filled("released\n"), "gone.txt": null, "new.txt": "released\n" },
    );
    const { fixture, harness, during } = world;
    const listed = [...names, "gone.txt", "new.txt"].map((path) => ({ ...PREPARED_ITEM, path }));
    yield* during(
      Effect.fnUntraced(function* (services) {
        yield* rebuildAgain(harness, services);
        git(fixture.folder, "merge", "--abort");
        const edited = names.slice(1);
        writeFiles(fixture.folder, filled("by hand\n", edited));
        const run = yield* rebuildAgain(harness, services);
        const [branch] = keepBranches(fixture);
        expect(importanceOf(run)).toContainEqual([
          "always",
          activityText.unfinishedWork(branch!, `${edited.slice(0, 10).join(", ")} and 2 more`),
        ]);
        yield* harness.asidesGone;
      }),
      { rules: { items: () => listed } },
    );
  }),
);

it.live("open conflicts of a carry-over block, refuse a rebuild, and do not come back", () =>
  Effect.gen(function* () {
    const base = { "lines.txt": KEEPER_LINES, "binary.dat": "base\0", "gone.txt": "base\n" };
    const world = yield* makeRebuildWorld(base);
    const { fixture, harness, upstreamSha } = world;
    const user = { "lines.txt": "user\n", "binary.dat": "user\0", "gone.txt": "user\n" };
    yield* rebuildTwice(
      world,
      () => {
        writeFiles(fixture.folder, user);
        commitMain(fixture, { "lines.txt": "main\n", "binary.dat": "main\0", "gone.txt": null });
      },
      Effect.fnUntraced(function* (services, run) {
        const { service, store } = services;
        const [branch] = keepBranches(fixture);
        expect(unmergedIn(fixture.folder)).toEqual(["binary.dat", "gone.txt"]);
        expect(git(fixture.folder, "show", ":lines.txt")).toContain("<<<<<<<");
        expect(importanceOf(run)).toContainEqual([
          "always",
          `Settle the conflicts in binary.dat, gone.txt, lines.txt before you go on. Your version is on branch ${branch}.`,
        ]);
        expect(activityOf(run)).not.toContain("Carried over");
        const shas = { baseSha: run.pins.baseSha, upstreamSha };
        const gate = yield* mergeStateGate(fixture.folder, TAG, { kind: "pending", ...shas }).pipe(
          Effect.provide(NodeServices.layer),
        );
        expect(gate.findings.map(({ path }) => path)).toContain("binary.dat");
        const finish = yield* finishUpstreamSync(
          { cwd: fixture.folder, tag: TAG },
          { shas: run.pins },
        ).pipe(Effect.flip, Effect.provide(NodeServices.layer));
        expect(finish.message).toContain("Unmerged paths remain");

        const stopped = yield* store.change(RUN_ID, {}, (current) => ({
          ...stoppedAt(current),
          step: "ai",
        }));
        const refused = yield* service.rebuild({ runId: RUN_ID }, unchanged).pipe(Effect.flip);
        for (const name of [...Object.keys(user), branch!]) expect(refused.message).toContain(name);
        expect(yield* store.get(RUN_ID)).toEqual(stopped);

        writeFiles(fixture.folder, { "lines.txt": "settled\n" });
        git(fixture.folder, "add", "lines.txt", "binary.dat");
        git(fixture.folder, "rm", "--quiet", "--cached", "gone.txt");
        for (const name of ["again.txt", "once-more.txt"]) {
          commitMain(fixture, { [name]: "moved\n" });
          const again = yield* rebuildAgain(harness, services);
          expect(again.step).toBe("decide");
          expect(unmergedIn(fixture.folder)).toEqual([]);
          expect(NodeFS.readFileSync(NodePath.join(fixture.folder, "lines.txt"), "utf8")).toBe(
            "settled\n",
          );
          expect(NodeFS.existsSync(NodePath.join(fixture.folder, "gone.txt"))).toBe(false);
        }
      }),
    );
  }),
);

it.live("carries every other file when one is on the list now, and names that one", () =>
  Effect.gen(function* () {
    const base = { "[ab].txt": "base\n", "listed.txt": "base\n", "lines.txt": KEEPER_LINES };
    const world = yield* makeRebuildWorld(base);
    const { fixture } = world;
    let listed: ReadonlyArray<string> = [];
    yield* rebuildTwice(
      world,
      () => {
        writeFiles(fixture.folder, { ...worked, "[ab].txt": "user\n", "listed.txt": "user\n" });
        commitMain(fixture, movedMain);
        listed = ["listed.txt", "a.txt"];
      },
      (_services, run) =>
        Effect.sync(() => {
          expectCarried(fixture);
          const read = (name: string) =>
            NodeFS.readFileSync(NodePath.join(fixture.folder, name), "utf8");
          expect(read("[ab].txt")).toBe("user\n");
          // A name with brackets is no pattern: `a.txt` is on the list and stays.
          expect(read("a.txt")).toBe("a\n");
          expect(read("listed.txt")).toBe("base\n");
          const [branch] = keepBranches(fixture);
          expect(git(fixture.checkout, "show", `${branch}:listed.txt`)).toBe("user");
          expect(importanceOf(run)).toContainEqual([
            "always",
            `Not carried over: listed.txt. They are on the list now, or below a file that is in conflict. Your version is on branch ${branch}; git show --stat ${branch} lists all of it.`,
          ]);
          expect(activityOf(run)).toContain("in 3 files");
        }),
      { rules: { items: () => listed.map((path) => ({ ...PREPARED_ITEM, path })) } },
    );
  }),
);

/** Conflicts where git reports more names than one, or makes one up. */
const NAME_CONFLICTS = [
  {
    name: "a file renamed on both sides",
    user: { "old.txt": null, "user.txt": KEEPER_LINES },
    main: { "old.txt": null, "main-name.txt": KEEPER_LINES },
    named: ["main-name.txt", "old.txt", "user.txt"],
  },
  {
    name: "a file the user edited and main made a folder",
    user: { "old.txt": KEEPER_LINES.replace("one", "user") },
    main: { "old.txt": null, "old.txt/inner.txt": "main\n" },
    named: ["old.txt"],
  },
  {
    name: "a file main edited and the user made a folder",
    user: { "old.txt": null, "old.txt/inner.txt": "user\n" },
    main: { "old.txt": KEEPER_LINES.replace("one", "main") },
    named: ["old.txt"],
  },
];

it.live.each(NAME_CONFLICTS)("keeps $name open under its real name", ({ user, main, named }) =>
  Effect.gen(function* () {
    const world = yield* makeRebuildWorld({ "old.txt": KEEPER_LINES });
    const { fixture } = world;
    yield* rebuildTwice(
      world,
      () => {
        writeFiles(fixture.folder, { ...user, "new.txt": "new work\n" });
        commitMain(fixture, main);
      },
      (_services, run) =>
        Effect.sync(() => {
          expect(run.stop?.lines).toBeUndefined();
          expect(unmergedIn(fixture.folder)).toEqual(named);
          expect(activityOf(run)).toContain(named.join(", "));
          expect(activityOf(run)).not.toContain("~");
          expect(git(fixture.folder, "show", ":new.txt")).toBe("new work");
          const [branch] = keepBranches(fixture);
          expect(git(fixture.checkout, "ls-tree", "-r", "--name-only", branch!)).toContain(
            "new.txt",
          );
        }),
    );
  }),
);

const LIST_FILES = [
  { state: "an open item edited in the folder", saved: null, text: "half done\n", named: true },
  { state: "an open item edited during the rename", saved: null, text: "late\n", named: true },
  { state: "a locked item that differs", saved: "result\n", text: "changed\n", named: true },
  { state: "settled items only", saved: "result\n", text: "result\n", named: false },
];

it.live.each(LIST_FILES)("a rebuild with $state names the file: $named", (row) =>
  Effect.gen(function* () {
    const { fixture, harness, during } = yield* makeRebuildWorld();
    const isLate = row.state.includes("during");
    const aside = `${fixture.folder}${REBUILDING}${RUN_ID}`;
    yield* during(
      Effect.fnUntraced(function* (services) {
        const { store } = services;
        yield* rebuildAgain(harness, services);
        if (!isLate) writeFiles(fixture.folder, { "a.txt": row.text });
        if (row.saved !== null) {
          const result = yield* store.putBlob(RUN_ID, new TextEncoder().encode(row.saved));
          const decision = { by: "you", choice: "custom", result, at: NOW } as const;
          yield* store.change(RUN_ID, {}, (run) => ({
            ...run,
            items: run.items.map((item) => ({ ...item, decision, locked: true as const })),
          }));
        }
        const run = yield* rebuildAgain(harness, services);
        expect(run.step).toBe("decide");
        expect(NodeFS.readFileSync(NodePath.join(fixture.folder, "a.txt"), "utf8")).toBe("a\n");
        const branches = keepBranches(fixture).filter(
          (branch) => git(fixture.checkout, "show", `${branch}:a.txt`) === row.text.trim(),
        );
        expect(branches).toHaveLength(1);
        const unfinished = ["always", activityText.unfinishedWork(branches[0]!, "a.txt")];
        if (row.named) expect(importanceOf(run)).toContainEqual(unfinished);
        else expect(importanceOf(run)).not.toContainEqual(unfinished);
        yield* harness.asidesGone;
      }),
      {
        hooks: {
          at: (point) =>
            isLate && point === "after folder to rebuilding"
              ? Effect.sync(() => {
                  if (keepBranches(fixture).length === 1) writeFiles(aside, { "a.txt": row.text });
                })
              : Effect.void,
        },
      },
    );
  }),
);

it.live("a pruned rules result carries nothing, also not an older branch", () =>
  Effect.gen(function* () {
    const world = yield* makeRebuildWorld();
    const { fixture, harness } = world;
    yield* rebuildTwice(
      world,
      () => void writeFiles(fixture.folder, worked),
      Effect.fnUntraced(function* (services) {
        const marker = NodePath.join(adminFolder(fixture), "upstream-merge-rules");
        const text = NodeFS.readFileSync(marker, "utf8");
        NodeFS.writeFileSync(marker, text.replace(/"tree":"\w+"/u, `"tree":"${"1".repeat(40)}"`));
        writeFiles(fixture.folder, { "new.txt": "newer work\n" });
        const run = yield* rebuildAgain(harness, services);
        expect(run.step).toBe("decide");
        expect(NodeFS.existsSync(NodePath.join(fixture.folder, "new.txt"))).toBe(false);
        const saved = keepBranches(fixture).map((branch) =>
          git(fixture.checkout, "show", `${branch}:new.txt`),
        );
        expect(saved.toSorted()).toEqual(["new work", "newer work"]);
      }),
    );
  }),
);

it.live("an edit of the same size in the second of the last index write is saved", () =>
  Effect.gen(function* () {
    const world = yield* makeRebuildWorld();
    const { fixture } = world;
    const target = NodePath.join(fixture.folder, "lines.txt");
    const edited = KEEPER_LINES.replace("five", "FIVE");
    yield* rebuildTwice(
      world,
      () => {
        const index = NodePath.join(adminFolder(fixture), "index");
        // Older than any "written just now" rule, so only the time of the index can give it away.
        NodeFS.utimesSync(target, 1_700_000_000, 1_700_000_000);
        git(fixture.folder, "update-index", "--refresh");
        NodeFS.writeFileSync(target, edited);
        NodeFS.utimesSync(target, 1_700_000_000, 1_700_000_000);
        NodeFS.utimesSync(index, 1_700_000_000, 1_700_000_000);
      },
      () =>
        Effect.sync(() => {
          const [branch] = keepBranches(fixture);
          expect(git(fixture.checkout, "show", `${branch}:lines.txt`)).toBe(edited.trim());
        }),
    );
  }),
);

it.live("a file written while the rules run is somebody's work", () =>
  Effect.gen(function* () {
    const world = yield* makeRebuildWorld();
    const { fixture } = world;
    let isFirst = true;
    yield* rebuildTwice(
      world,
      () => {
        isFirst = false;
        commitMain(fixture, movedMain);
      },
      (_services, run) =>
        Effect.sync(() => {
          const [branch] = keepBranches(fixture);
          expect(git(fixture.checkout, "show", `${branch}:stray.txt`)).toBe("stray");
          expect(git(fixture.folder, "show", ":stray.txt")).toBe("stray");
          expect(git(fixture.folder, "show", ":lines.txt")).toContain("five-stray");
          expect(activityOf(run)).toContain(`in 2 files from branch ${branch}: `);
        }),
      {
        hooks: {
          at: (point) =>
            isFirst && point === "during prepare"
              ? Effect.sync(() =>
                  writeFiles(fixture.folder, {
                    "stray.txt": "stray\n",
                    "lines.txt": KEEPER_LINES.replace("five", "five-stray"),
                  }),
                )
              : Effect.void,
        },
      },
    );
  }),
);

it.live("a folder without the marker that only misses files is saved too", () =>
  Effect.gen(function* () {
    const world = yield* makeRebuildWorld();
    const { fixture } = world;
    yield* rebuildTwice(
      world,
      () => {
        git(fixture.folder, "merge", "--abort");
        NodeFS.rmSync(NodePath.join(adminFolder(fixture), "upstream-merge-rules"));
        writeFiles(fixture.folder, { "b.txt": null });
      },
      (_services, run) =>
        Effect.sync(() => {
          const [branch] = keepBranches(fixture);
          expect(git(fixture.checkout, "ls-tree", "--name-only", branch!)).not.toContain("b.txt");
          expect(activityOf(run)).toContain(`saved on branch ${branch} in `);
          expect(importanceOf(run)).toContainEqual([
            "always",
            `The changes on branch ${branch} were not carried over, because nothing tells them from what the rules did.`,
          ]);
        }),
    );
  }),
);

it.live("an older save is never carried in place of the one the app recorded", () =>
  Effect.gen(function* () {
    const { fixture, harness, during } = yield* makeRebuildWorld();
    let fails = false;
    yield* during(
      Effect.fnUntraced(function* (services) {
        yield* rebuildAgain(harness, services);
        writeFiles(fixture.folder, { "new.txt": "older\n" });
        yield* rebuildAgain(harness, services);
        writeFiles(fixture.folder, { "new.txt": "newer\n" });
        fails = true;
        yield* rebuildAgain(harness, services);
        fails = false;
        const { branch, commit } = carryRecord(fixture) ?? {
          branch: git(
            fixture.checkout,
            "for-each-ref",
            "--sort=-committerdate",
            "--count=1",
            "--format=%(refname:short)",
            "refs/heads/keep-*",
          ),
          commit: "",
        };
        git(fixture.checkout, "branch", "-m", branch, `my-${branch}`);
        const run = yield* rebuildAgain(harness, services);
        expect(run.step).toBe("decide");
        expect(NodeFS.existsSync(NodePath.join(fixture.folder, "new.txt"))).toBe(false);
        expect(importanceOf(run)).toContainEqual([
          "always",
          `Nothing was carried over: branch ${branch} is gone or no longer holds commit ${commit}, which the app saved there.`,
        ]);
        yield* harness.asidesGone;
      }),
      { rules: { prepareFails: () => fails } },
    );
  }),
);

it.live("work that is taken back during the rename does not return", () =>
  Effect.gen(function* () {
    const world = yield* makeRebuildWorld();
    const { fixture } = world;
    const aside = `${fixture.folder}${REBUILDING}${RUN_ID}`;
    yield* rebuildTwice(
      world,
      () => writeFiles(fixture.folder, worked),
      (_services, run) =>
        Effect.sync(() => {
          expect(NodeFS.existsSync(NodePath.join(fixture.folder, "new.txt"))).toBe(false);
          expect(git(fixture.folder, "show", ":lines.txt")).toBe(KEEPER_LINES.trim());
          expect(keepBranches(fixture)).toHaveLength(2);
          for (const branch of keepBranches(fixture)) expect(activityOf(run)).toContain(branch);
        }),
      {
        hooks: {
          at: (point) =>
            point === "after folder to rebuilding"
              ? Effect.sync(() => writeFiles(aside, { "lines.txt": KEEPER_LINES, "new.txt": null }))
              : Effect.void,
        },
      },
    );
  }),
);

it.live("a rebuild killed with open conflicts saves that folder and carries again", () =>
  Effect.gen(function* () {
    const { fixture, harness, during } = yield* makeRebuildWorld();
    const reached = yield* Deferred.make<void>();
    let first = { branch: "", commit: "" };
    const kill = Deferred.succeed(reached, undefined).pipe(
      Effect.andThen(Effect.interruptible(Effect.never)),
    );
    yield* during(
      Effect.fnUntraced(function* (services) {
        yield* rebuildAgain(harness, services);
        writeFiles(fixture.folder, { "lines.txt": "user\n" });
        commitMain(fixture, { "lines.txt": "main\n" });
      }),
    );
    yield* during(
      Effect.fnUntraced(function* ({ service, store }) {
        yield* store.change(RUN_ID, {}, stoppedAt);
        yield* service.rebuild({ runId: RUN_ID }, unchanged);
        yield* Deferred.await(reached);
        first = carryRecord(fixture)!;
      }),
      {
        hooks: {
          at: (point) =>
            point.startsWith("before write upstream-merge-rules") ? kill : Effect.void,
        },
      },
    );
    yield* during(
      Effect.fnUntraced(function* ({ service, store }) {
        yield* settledRebuild(harness);
        const run = yield* store.get(RUN_ID);
        const text = git(fixture.folder, "show", ":lines.txt");
        expect(text).toContain("<<<<<<<");
        expect(text.match(/<<<<<<</gu)).toHaveLength(1);
        expect(activityOf(run)).toContain(
          `lines.txt before you go on. Your version is on branch ${first.branch}.`,
        );
        const other = keepBranches(fixture).find((branch) => branch !== first.branch);
        expect(git(fixture.checkout, "show", `${other}:lines.txt`)).toContain("<<<<<<<");
        expect(activityOf(run)).toContain(`saved on branch ${other} in `);
        yield* store.change(RUN_ID, {}, stoppedAt);
        const refused = yield* service.rebuild({ runId: RUN_ID }, unchanged).pipe(Effect.flip);
        expect(refused.message).toContain("lines.txt");
        yield* harness.asidesGone;
      }),
    );
  }),
);

/** What a snapshot cannot hold. Each stops the rebuild with its path. */
const AS_TEST = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
const UNSAVABLE = [
  {
    name: "a repository without a commit",
    put: (folder: string) => {
      git(folder, "init", "--quiet", "empty");
      writeFiles(folder, { "empty/work.txt": "inside\n" });
    },
    path: "another repository in empty,",
  },
  {
    name: "an untracked repository",
    put: (folder: string) => {
      git(folder, "init", "--quiet", "nested");
      git(NodePath.join(folder, "nested"), ...AS_TEST, "commit", "--allow-empty", "-qm", "work");
    },
    path: "nested",
  },
  {
    name: "a submodule with changes inside and the same entry",
    put: (folder: string) => {
      const inner = NodePath.join(folder, "sub");
      git(folder, "init", "--quiet", "sub");
      git(inner, ...AS_TEST, "commit", "--allow-empty", "-qm", "work");
      writeFiles(inner, { "work.txt": "inside\n" });
      const sha = git(inner, "rev-parse", "HEAD");
      git(folder, "update-index", "--add", "--cacheinfo", `160000,${sha},sub`);
      const marker = NodePath.join(
        git(folder, "rev-parse", "--absolute-git-dir"),
        "upstream-merge-rules",
      );
      const rules = git(folder, "write-tree");
      const text = NodeFS.readFileSync(marker, "utf8");
      NodeFS.writeFileSync(marker, text.replace(/"tree":"\w+"/u, `"tree":"${rules}"`));
    },
    path: "sub",
  },
  {
    name: "a repository in a folder with tracked files",
    put: (folder: string) => {
      writeFiles(folder, { "area/inner.txt": "changed\n" });
      git(NodePath.join(folder, "area"), "init", "--quiet");
    },
    path: "area",
  },
  {
    name: "an assume-unchanged file",
    put: (folder: string) => {
      git(folder, "update-index", "--assume-unchanged", "lines.txt");
      writeFiles(folder, { "lines.txt": "hidden\n" });
    },
    path: "lines.txt",
  },
  {
    name: "a skip-worktree file",
    put: (folder: string) => {
      git(folder, "update-index", "--skip-worktree", "lines.txt");
      writeFiles(folder, { "lines.txt": "hidden\n" });
    },
    path: "lines.txt",
  },
];

it.live.each(UNSAVABLE)("$name stops the rebuild before anything changes", ({ put, path }) =>
  Effect.gen(function* () {
    const base = { "lines.txt": KEEPER_LINES, "area/inner.txt": "base\n" };
    const { fixture, harness, during } = yield* makeRebuildWorld(base);
    yield* during(
      Effect.fnUntraced(function* (services) {
        yield* rebuildAgain(harness, services);
        put(fixture.folder);
        const stopped = yield* rebuildAgain(harness, services);
        expect(stopped.stop?.lines.join("\n")).toContain(path);
        expect(stopped.stop?.lines.join("\n")).toContain(fixture.folder);
        expect(keepBranches(fixture)).toEqual([]);
        expect(asidesOf(fixture)).toEqual([]);
      }),
    );
  }),
);

it.live("the save leaves the index and ignored files alone, and a deletion is carried", () =>
  Effect.gen(function* () {
    const base = {
      "lines.txt": KEEPER_LINES,
      ".gitignore": "ignored.txt\n",
      "pnpm-lock.yaml": "base\n",
    };
    const world = yield* makeRebuildWorld(base);
    const { fixture } = world;
    const index = NodePath.join(adminFolder(fixture), "index");
    let before = Buffer.alloc(0);
    let after = Buffer.alloc(0);
    yield* rebuildTwice(
      world,
      () => {
        writeFiles(fixture.folder, {
          "b.txt": null,
          "ignored.txt": "x\n",
          "pnpm-lock.yaml": "x\n",
        });
        commitMain(fixture, movedMain);
        before = NodeFS.readFileSync(index);
      },
      (_services, run) =>
        Effect.sync(() => {
          const [branch] = keepBranches(fixture);
          expect(after.equals(before)).toBe(true);
          expect(git(fixture.checkout, "ls-tree", "--name-only", branch!)).not.toContain("ignored");
          expect(git(fixture.checkout, "show", "--name-status", "--format=", branch!)).toBe(
            "D\tb.txt",
          );
          expect(git(fixture.folder, "ls-files", "b.txt")).toBe("");
          expect(git(fixture.folder, "show", ":pnpm-lock.yaml")).toBe("base");
          expect(run.activity.slice(1).map(({ text }) => text)).toEqual([
            activityText.carriedOver(branch!, 1, "b.txt"),
            scriptFilesLeft(branch!, "pnpm-lock.yaml"),
          ]);
        }),
      {
        hooks: {
          at: (point) =>
            point === "before folder to rebuilding"
              ? Effect.sync(() => void (after = NodeFS.readFileSync(index)))
              : Effect.void,
        },
      },
    );
  }),
);

it.live("branch names outlive the other lines of the activity", () =>
  Effect.gen(function* () {
    const { fixture, harness, during } = yield* makeRebuildWorld();
    yield* during(
      Effect.fnUntraced(function* (services) {
        yield* rebuildAgain(harness, services);
        writeFiles(fixture.folder, { "new.txt": "older\n" });
        yield* rebuildAgain(harness, services);
        const [older] = keepBranches(fixture);
        yield* services.store.change(RUN_ID, {}, (run) => {
          const filler = Array.from({ length: 50 - run.activity.length }, (_, line) => ({
            at: NOW,
            by: "app" as const,
            text: `line ${line}`,
          }));
          return { ...run, activity: [...run.activity, ...filler] };
        });
        writeFiles(fixture.folder, { "new.txt": "newer\n" });
        const run = yield* rebuildAgain(harness, services);
        expect(run.activity).toHaveLength(50);
        expect(keepBranches(fixture)).toHaveLength(2);
        for (const branch of keepBranches(fixture)) expect(activityOf(run)).toContain(branch);
        expect(activityOf(run)).toContain(`from branch ${older}: `);
        yield* harness.asidesGone;
      }),
    );
  }),
);

it.live("a carry-over that cannot read the new folder names the branch", () =>
  Effect.gen(function* () {
    const { fixture, harness, during } = yield* makeRebuildWorld();
    let isSecond = false;
    let isPrepared = false;
    const mark = NodePath.join(adminFolder(fixture), "upstream-merge-run");
    yield* during(
      Effect.fnUntraced(function* (services) {
        yield* rebuildAgain(harness, services);
        writeFiles(fixture.folder, worked);
        isSecond = true;
        const stopped = yield* rebuildAgain(harness, services);
        const [branch] = keepBranches(fixture);
        expect(stopped.stop?.lines.join("\n")).toContain(`git branch -m ${branch} my-${branch}`);
      }),
      {
        hooks: {
          at: (point) =>
            Effect.sync(() => {
              isPrepared ||= isSecond && point === "during prepare";
              // The save looks at this branch too, before the new folder is there.
              if (!isPrepared || point !== "after a look at the kept branch") return;
              NodeFS.rmSync(mark, { force: true });
            }),
        },
      },
    );
  }),
);

it.live.each(["discard", "close"] as const)("%s names a folder an old rebuild left", (reason) =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const harness = yield* makeHarness(fixture);
    addMergeFolder(fixture);
    const old = `${fixture.folder}${REBUILDING}old`;
    writeFiles(old, { "work.txt": "old\n" });
    yield* inServer(harness, {}, (services) =>
      Effect.gen(function* () {
        const run = yield* services.store.create(removingRun(fixture, RUN_ID, reason));
        const done = yield* removeAndSave(services, fixture, run);
        expect(activityOf(done)).toContain(old);
        expect(NodeFS.existsSync(NodePath.join(old, "work.txt"))).toBe(true);
        yield* harness.asidesGone;
      }),
    );
  }),
);

const closingFolder = (fixture: Fixture) => `${fixture.folder}.closing-${RUN_ID}`;

const refusalOf = (outcome: Outcome) =>
  "stopped" in outcome ? outcome.stopped.lines.join("\n") : "";

it.live.runIf(IS_WINDOWS)("close keeps an edit saved while it waits for a program", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const harness = yield* makeHarness(fixture);
    addMergeFolder(fixture);
    const edited = NodePath.join(fixture.folder, "a.txt");
    const holder = yield* spawnChild(process.execPath, [
      "-e",
      RUN_IN_FOLDER_SCRIPT,
      fixture.folder,
    ]);
    yield* firstOutput(holder);
    const onProgress = (label: string) =>
      label.includes("still uses the merge folder")
        ? Effect.sync(() => {
            NodeFS.writeFileSync(edited, "late\n");
            holder.stdin?.end();
          })
        : Effect.void;
    yield* inServer(harness, { onProgress, heldFolderLimit: "60 seconds" }, (services) =>
      Effect.gen(function* () {
        const run = yield* services.store.create(removingRun(fixture, RUN_ID, "close"));
        expect(refusalOf(yield* services.cleanup.remove(run, "close"))).toContain(
          `uncommitted work in 1 path(s): a.txt. Commit it to another branch or move it out, or delete the folder '${fixture.folder}' yourself`,
        );
        expect(NodeFS.readFileSync(edited, "utf8")).toBe("late\n");
        expect(isRegistered(fixture, fixture.folder)).toBe(true);
        expect(NodeFS.existsSync(closingFolder(fixture))).toBe(false);
        expect(asidesOf(fixture)).toEqual([]);

        git(fixture.folder, "restore", "a.txt");
        yield* removeAndSave(services, fixture, run);
        yield* harness.asidesGone;
      }),
    );
  }),
);

it.live("a server stop before the second look of close deletes nothing", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const harness = yield* makeHarness(fixture);
    addMergeFolder(fixture);
    const renamed = yield* Deferred.make<void>();
    const at = (point: string) =>
      point === "after folder to closing"
        ? Deferred.succeed(renamed, undefined).pipe(
            Effect.andThen(Effect.interruptible(Effect.never)),
          )
        : Effect.void;
    yield* inServer(harness, { at }, ({ cleanup, store }) =>
      Effect.gen(function* () {
        const run = yield* store.create(removingRun(fixture, RUN_ID, "close"));
        const removal = yield* Effect.forkChild(cleanup.remove(run, "close"));
        const first = yield* Effect.raceFirst(
          Deferred.await(renamed).pipe(Effect.as("renamed" as const)),
          Fiber.await(removal).pipe(Effect.as("ended without a second look" as const)),
        );
        expect(first).toBe("renamed");
        yield* Fiber.interrupt(removal);
      }),
    );
    writeFiles(closingFolder(fixture), { "a.txt": "late\n" });

    yield* inServer(harness, {}, (services) =>
      Effect.gen(function* () {
        yield* services.cleanup.resumeDeletes();
        const run = yield* services.store.get(RUN_ID);
        expect(refusalOf(yield* services.cleanup.remove(run, "close"))).toContain("a.txt");
        const edited = NodePath.join(fixture.folder, "a.txt");
        expect(NodeFS.readFileSync(edited, "utf8")).toBe("late\n");

        git(fixture.folder, "restore", "a.txt");
        yield* removeAndSave(services, fixture, run);
        yield* harness.asidesGone;
      }),
    );
  }),
);

it.live("close names the folder it cannot put back, and keeps it", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const harness = yield* makeHarness(fixture);
    addMergeFolder(fixture);
    const aside = closingFolder(fixture);
    // An editor that saves by path makes the old folder again.
    const at = (point: string) =>
      point === "after folder to closing"
        ? Effect.sync(() => {
            writeFiles(aside, { "a.txt": "late\n" });
            writeFiles(fixture.folder, { "b.txt": "saved by path\n" });
          })
        : Effect.void;
    yield* inServer(harness, { at }, (services) =>
      Effect.gen(function* () {
        const run = yield* services.store.create(removingRun(fixture, RUN_ID, "close"));
        for (const attempt of ["first", "again"]) {
          const refusal = refusalOf(yield* services.cleanup.remove(run, "close"));
          expect(refusal, attempt).toContain(`The merge folder is now at '${aside}'`);
          yield* services.cleanup.resumeDeletes();
          expect(NodeFS.readFileSync(NodePath.join(aside, "a.txt"), "utf8")).toBe("late\n");
        }

        removeByHand(fixture, fixture.folder);
        expect(refusalOf(yield* services.cleanup.remove(run, "close"))).toContain("a.txt");
        expect(NodeFS.readFileSync(NodePath.join(fixture.folder, "a.txt"), "utf8")).toBe("late\n");
      }),
    );
  }),
);

it.live("discard puts a commit that only the entry of a missing folder holds on a branch", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const harness = yield* makeHarness(fixture);
    addMergeFolder(fixture);
    git(fixture.folder, "checkout", "--detach");
    const loose = commitLeftover(fixture, "detached.txt");
    git(fixture.checkout, "update-ref", "-d", `refs/heads/${BRANCH}`);
    removeByHand(fixture, fixture.folder);
    const branch = `keep-${loose.slice(0, 7)}`;
    yield* inServer(harness, {}, (services) =>
      Effect.gen(function* () {
        const run = yield* services.store.create(removingRun(fixture, RUN_ID, "discard"));
        const done = yield* removeAndSave(services, fixture, run);
        expect(git(fixture.checkout, "rev-parse", branch)).toBe(loose);
        expect(importanceOf(done)).toEqual([
          ["always", activityText.commitKept(branch, fixture.checkout)],
        ]);
      }),
    );
  }),
);

/** The way a user's own git settings hide a folder. Written to the test's repository only. */
const hideArtifacts = (fixture: Fixture) => {
  const rules = NodePath.join(fixture.root, "user-ignore");
  NodeFS.writeFileSync(rules, ".artifacts/\n*.note\n");
  git(fixture.checkout, "config", "core.excludesFile", rules);
};

const linesOf = (outcome: Outcome) => ("stopped" in outcome ? outcome.stopped.lines : []);

const moveOut = (fixture: Fixture, file: string) => {
  assertInside(fixture, file);
  NodeFS.renameSync(file, NodePath.join(fixture.root, "moved-out.md"));
};

it.live.each(["rebuild", "close"] as const)(
  "%s stops for a file that only the user's own ignore rules hide",
  (reason) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      const harness = yield* makeHarness(fixture);
      addMergeFolder(fixture);
      hideArtifacts(fixture);
      const report = NodePath.join(fixture.folder, ".artifacts", "deep", "report.md");
      NodeFS.mkdirSync(NodePath.dirname(report), { recursive: true });
      NodeFS.writeFileSync(report, "report\n");
      const isProbe = (args: ReadonlyArray<string>) => args.includes("--ignored");
      const run = removingRun(fixture, RUN_ID, reason);
      yield* inServer(harness, { failsGit: isProbe }, ({ cleanup, store }) =>
        Effect.gen(function* () {
          yield* store.create(run);
          expect(refusalOf(yield* cleanup.remove(run, reason))).toContain("injected git failure");
        }),
      );
      yield* inServer(harness, { cutsGit: isProbe }, ({ cleanup }) =>
        Effect.gen(function* () {
          expect(refusalOf(yield* cleanup.remove(run, reason))).toContain("was cut off");
        }),
      );
      yield* inServer(harness, {}, (services) =>
        Effect.gen(function* () {
          const lines = linesOf(yield* services.cleanup.remove(run, reason));
          expect(lines).toContain(NodePath.join(fixture.folder, ".artifacts"));
          expect(lines.at(-1)).toContain(`Move them out of '${fixture.folder}', then try again.`);
          expect(NodeFS.readFileSync(report, "utf8")).toBe("report\n");
          expect(NodeFS.readdirSync(fixture.root).filter((name) => /ing-/u.test(name))).toEqual([]);

          // The folder itself is not hidden, so the text must not ask for all of it.
          const notes = Array.from({ length: 12 }, (_, index) => `src/${index}.note`);
          writeFiles(fixture.folder, { "src/kept.txt": "x\n" });
          writeFiles(fixture.folder, Object.fromEntries(notes.map((name) => [name, "note\n"])));
          const many = linesOf(yield* services.cleanup.remove(run, reason));
          expect(many).toContain(`12 entries in ${NodePath.join(fixture.folder, "src")}`);
          expect(many).toContain(NodePath.join(fixture.folder, ".artifacts"));
          removeByHand(fixture, NodePath.join(fixture.folder, "src"));

          moveOut(fixture, report);
          yield* removeAndSave(services, fixture, run);
          yield* harness.asidesGone;
        }),
      );
    }),
);

it.live.each([
  { reason: "rebuild", suffix: `${REBUILDING}${RUN_ID}`, endsAt: `${REBUILDING}${RUN_ID}` },
  { reason: "close", suffix: `.closing-${RUN_ID}`, endsAt: "" },
] as const)("$reason keeps a hidden report written while it renames", ({ reason, ...names }) =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const harness = yield* makeHarness(fixture);
    addMergeFolder(fixture);
    hideArtifacts(fixture);
    let isWritten = false;
    const at = (point: string) =>
      /^after folder to (?:rebuilding|closing)$/u.test(point) && !isWritten
        ? Effect.sync(() => {
            isWritten = true;
            writeFiles(`${fixture.folder}${names.suffix}`, { ".artifacts/report.md": "report\n" });
          })
        : Effect.void;
    yield* inServer(harness, { at }, (services) =>
      Effect.gen(function* () {
        const run = yield* services.store.create(removingRun(fixture, RUN_ID, reason));
        const hidden = NodePath.join(`${fixture.folder}${names.endsAt}`, ".artifacts");
        expect(linesOf(yield* services.cleanup.remove(run, reason))).toContain(hidden);
        yield* services.cleanup.resumeDeletes();
        const report = NodePath.join(hidden, "report.md");
        expect(NodeFS.readFileSync(report, "utf8")).toBe("report\n");

        moveOut(fixture, report);
        yield* removeAndSave(services, fixture, run);
        yield* harness.asidesGone;
      }),
    );
  }),
);

it.live.runIf(IS_WINDOWS)("a rebuild saves an edit made while its last rename waits", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const harness = yield* makeHarness(fixture);
    addMergeFolder(fixture);
    const aside = `${fixture.folder}${REBUILDING}${RUN_ID}`;
    const holder = yield* Ref.make<NodeChildProcess.ChildProcess | null>(null);
    const scope = yield* Effect.scope;
    const at = (point: string) =>
      point === "after folder to rebuilding"
        ? spawnChild(process.execPath, ["-e", RUN_IN_FOLDER_SCRIPT, aside]).pipe(
            Effect.tap(firstOutput),
            Effect.flatMap((child) => Ref.set(holder, child)),
            Effect.provideService(Scope.Scope, scope),
          )
        : Effect.void;
    const onProgress = (label: string) =>
      label.includes("still uses the merge folder")
        ? Ref.getAndSet(holder, null).pipe(
            Effect.map((child) => {
              if (child === null) return;
              writeFiles(aside, { "a.txt": "late\n" });
              child.stdin?.end();
            }),
          )
        : Effect.void;
    yield* inServer(harness, { at, onProgress, heldFolderLimit: "60 seconds" }, (services) =>
      Effect.gen(function* () {
        const run = yield* services.store.create(removingRun(fixture, RUN_ID, "rebuild"));
        const done = yield* removeAndSave(services, fixture, run);
        const texts = keepBranches(fixture).map((branch) =>
          git(fixture.checkout, "show", `${branch}:a.txt`),
        );
        expect(texts.toSorted()).toEqual(["a", "late"]);
        for (const branch of keepBranches(fixture)) expect(activityOf(done)).toContain(branch);
        yield* harness.asidesGone;
      }),
    );
  }),
);

const RELEASED = {
  before: {
    "up/changed.txt": "old\n",
    "up/edited.txt": "old\n",
    "up/gone.txt": "old\n",
    "both.txt": KEEPER_LINES,
  },
  release: {
    "up/changed.txt": "released\n",
    "up/edited.txt": "released\n",
    "up/gone.txt": null,
    "up/new.txt": "released\n",
    "both.txt": KEEPER_LINES.replace("five", "five-released"),
  },
};
/** Merges without a conflict with the release, so the file is on no list. */
const forkEdit = { "both.txt": KEEPER_LINES.replace("one", "one-fork") };
const contentsOf = (folder: string) => {
  git(folder, "add", "--all");
  return git(folder, "ls-files", "--stage");
};

it.live.each([
  { name: "git merge --abort", undo: ["merge", "--abort"] },
  { name: "git reset --hard", undo: ["reset", "--hard", "HEAD"] },
  { name: "git checkout HEAD -- .", undo: ["checkout", "HEAD", "--", "."] },
])("a rebuild after $name holds the release again", ({ undo }) =>
  Effect.gen(function* () {
    const world = yield* makeRebuildWorld(RELEASED.before, RELEASED.release);
    const { fixture, harness, during, upstreamSha } = world;
    commitMain(fixture, forkEdit);
    yield* during(
      Effect.fnUntraced(function* (services) {
        yield* rebuildAgain(harness, services);
        const first = contentsOf(fixture.folder);
        expect(first).toContain("up/new.txt");
        git(fixture.folder, ...undo);
        const run = yield* rebuildAgain(harness, services);
        expect(contentsOf(fixture.folder)).toBe(first);
        expect(git(fixture.folder, "rev-parse", "MERGE_HEAD")).toBe(upstreamSha);
        const [branch] = keepBranches(fixture);
        expect(git(fixture.checkout, "show", `${branch}:up/gone.txt`)).toBe("old");
        expect(activityOf(run)).not.toContain("Carried over");
        const line = run.activity.find(({ text }) => text.includes("up/changed.txt"))?.text ?? "";
        expect(isImportantActivity(line)).toBe("always");
        expect(line).toContain(`branch ${branch}`);
        yield* harness.asidesGone;
      }),
    );
  }),
);

it.live("a rebuild carries the hand edit in a folder that was reset, and nothing old", () =>
  Effect.gen(function* () {
    const { fixture, harness, during } = yield* makeRebuildWorld(RELEASED.before, RELEASED.release);
    yield* during(
      Effect.fnUntraced(function* (services) {
        yield* rebuildAgain(harness, services);
        git(fixture.folder, "checkout", "HEAD", "--", "up");
        writeFiles(fixture.folder, { "up/edited.txt": "by hand\n" });
        const run = yield* rebuildAgain(harness, services);
        const [branch] = keepBranches(fixture);
        expect(activityOf(run)).toContain(activityText.carriedOver(branch!, 1, "up/edited.txt"));
        const text = (name: string) => git(fixture.folder, "show", `:up/${name}`);
        expect([text("edited.txt"), text("changed.txt")]).toEqual(["by hand", "released"]);
        expect(git(fixture.folder, "ls-files", "up/gone.txt")).toBe("");
        yield* harness.asidesGone;
      }),
    );
  }),
);

const FORK_BOTH = "one-fork\ntwo\nthree\nfour\nfive\n";
const MERGED_BOTH = "one-fork\ntwo\nthree\nfour\nfive-released\n";

it.live.each([
  {
    name: "after git checkout HEAD -- .",
    undo: ["checkout", "HEAD", "--", "."],
    edited: FORK_BOTH.replace("three", "three-hand"),
    expected: MERGED_BOTH.replace("three", "three-hand"),
  },
  {
    name: "after git merge --abort",
    undo: ["merge", "--abort"],
    edited: FORK_BOTH.replace("three", "three-hand"),
    expected: MERGED_BOTH.replace("three", "three-hand"),
  },
  {
    name: "after a checkout of that file alone",
    undo: ["checkout", "HEAD", "--", "both.txt"],
    edited: FORK_BOTH.replace("three", "three-hand"),
    expected: MERGED_BOTH.replace("three", "three-hand"),
  },
  {
    name: "on the merged text",
    undo: null,
    edited: MERGED_BOTH.replace("three", "three-hand"),
    expected: MERGED_BOTH.replace("three", "three-hand"),
  },
  {
    name: "beside upstream's line in the merged text",
    undo: null,
    edited: MERGED_BOTH.replace("four", "four-hand"),
    expected: MERGED_BOTH.replace("four", "four-hand"),
  },
  {
    name: "on several lines of the merged text",
    undo: null,
    edited: `${MERGED_BOTH.replace("one-fork", "one-hand")}six-hand\n`,
    expected: `${MERGED_BOTH.replace("one-fork", "one-hand")}six-hand\n`,
  },
])("a rebuild keeps the release and a hand edit $name", ({ undo, edited, expected }) =>
  Effect.gen(function* () {
    const { fixture, harness, during } = yield* makeRebuildWorld(RELEASED.before, RELEASED.release);
    commitMain(fixture, forkEdit);
    yield* during(
      Effect.fnUntraced(function* (services) {
        yield* rebuildAgain(harness, services);
        expect(git(fixture.folder, "show", ":both.txt")).toBe(MERGED_BOTH.trim());
        if (undo !== null) git(fixture.folder, ...undo);
        writeFiles(fixture.folder, { "both.txt": edited });
        const run = yield* rebuildAgain(harness, services);
        const [branch] = keepBranches(fixture);
        expect(NodeFS.readFileSync(NodePath.join(fixture.folder, "both.txt"), "utf8")).toBe(
          expected,
        );
        expect(git(fixture.checkout, "show", `${branch}:both.txt`)).toBe(edited.trim());
        expect(activityOf(run)).toContain(activityText.carriedOver(branch!, 1, "both.txt"));
        const moved = ["always", activityText.editsMoved(branch!, 1, "both.txt")];
        if (undo === null) expect(importanceOf(run)).not.toContainEqual(moved);
        else expect(importanceOf(run)).toContainEqual(moved);
        yield* harness.asidesGone;
      }),
    );
  }),
);

it.live.each([
  { name: "over upstream's line after a reset of the folder", undo: ".", line: "five" },
  { name: "over upstream's line after a reset of that file", undo: "both.txt", line: "five" },
  { name: "beside upstream's line after a reset of that file", undo: "both.txt", line: "four" },
  { name: "over upstream's line in the merged text", undo: null, line: "five" },
])("an edit $name becomes a named conflict", ({ undo, line }) =>
  Effect.gen(function* () {
    const { fixture, harness, during } = yield* makeRebuildWorld(RELEASED.before, RELEASED.release);
    commitMain(fixture, forkEdit);
    yield* during(
      Effect.fnUntraced(function* (services) {
        yield* rebuildAgain(harness, services);
        if (undo !== null) git(fixture.folder, "checkout", "HEAD", "--", undo);
        writeFiles(fixture.folder, { "both.txt": FORK_BOTH.replace(line, `${line}-hand`) });
        const run = yield* rebuildAgain(harness, services);
        const [branch] = keepBranches(fixture);
        const text = NodeFS.readFileSync(NodePath.join(fixture.folder, "both.txt"), "utf8");
        expect(text).toMatch(/^<<<<<<< [^]*five-released\n[^]*=======\n[^]*-hand\n[^]*>>>>>>> /mu);
        expect(importanceOf(run)).toContainEqual([
          "always",
          activityText.conflicts(branch!, "both.txt"),
        ]);
        yield* harness.asidesGone;
      }),
    );
  }),
);

const lines = (...text: ReadonlyArray<string>) => `${text.join("\n")}\n`;
const BEFORE_LINES = ["one", "two", "three", "two", "four", "five"];
const forked = (...text: ReadonlyArray<string>) => lines("one-fork", ...text);

it.live.each([
  {
    name: "names a reset file with one of upstream's two lines copied back",
    release: ["one", "two", "three", "two", "up-a", "four", "five", "up-b"],
    saved: forked("two", "three", "two", "four", "five", "up-b"),
    expected: forked("two", "three", "two", "four", "five", "up-b"),
    says: "checkRelease",
  },
  {
    name: "names it when the missing line repeats another one",
    release: ["one", "two", "three", "two", "four", "two", "five", "up-b"],
    saved: forked("two", "three", "two", "four", "five", "up-b"),
    expected: forked("two", "three", "two", "four", "five", "up-b"),
    says: "checkRelease",
  },
  {
    name: "names it when it still holds a repeated line that upstream removed",
    release: ["one", "two", "three", "four", "five", "up-b"],
    saved: forked("two", "three", "two", "four", "five", "up-b"),
    expected: forked("two", "three", "two", "four", "five", "up-b"),
    says: "checkRelease",
  },
  {
    name: "brings the release back when the file holds a line it removed",
    release: ["one", "two", "three-up", "two", "four", "five", "up-b"],
    saved: forked("two", "three", "two", "four", "five", "up-b"),
    expected: forked("two", "three-up", "two", "four", "five", "up-b"),
    says: "editsMoved",
  },
  {
    name: "shows a conflict for an edit of the only line that upstream removed",
    release: ["one", "two", "two", "four", "five"],
    saved: forked("two", "three-hand", "two", "four", "five"),
    expected: null,
    says: "conflicts",
  },
  {
    name: "does not name a file edited elsewhere",
    release: ["one", "two", "three", "two", "up-a", "four", "five", "up-b"],
    saved: lines("one-hand", "two", "three", "two", "up-a", "four", "five", "up-b"),
    expected: lines("one-hand", "two", "three", "two", "up-a", "four", "five", "up-b"),
    says: null,
  },
] as const)("a rebuild $name", ({ release, saved, expected, says }) =>
  Effect.gen(function* () {
    const world = yield* makeRebuildWorld(
      { "more.txt": lines(...BEFORE_LINES) },
      { "more.txt": lines(...release) },
    );
    const { fixture, harness, during } = world;
    commitMain(fixture, { "more.txt": forked(...BEFORE_LINES.slice(1)) });
    yield* during(
      Effect.fnUntraced(function* (services) {
        yield* rebuildAgain(harness, services);
        expect(git(fixture.folder, "show", ":more.txt")).toBe(forked(...release.slice(1)).trim());
        writeFiles(fixture.folder, { "more.txt": saved });
        const run = yield* rebuildAgain(harness, services);
        const [branch = ""] = keepBranches(fixture);
        const text = NodeFS.readFileSync(NodePath.join(fixture.folder, "more.txt"), "utf8");
        if (expected === null) expect(text).toMatch(/^<<<<<<< [^]*three-hand\n[^]*>>>>>>> /mu);
        else expect(text).toBe(expected);
        const namings = {
          checkRelease: activityText.checkRelease(branch, "more.txt"),
          editsMoved: activityText.editsMoved(branch, 1, "more.txt"),
          conflicts: activityText.conflicts(branch, "more.txt"),
        };
        const said = importanceOf(run).map(([, line]) => line);
        expect(said.includes(namings.checkRelease)).toBe(says === "checkRelease");
        if (says === null) expect(said).not.toContain(namings.editsMoved);
        else expect(said).toContain(namings[says]);
        yield* harness.asidesGone;
      }),
    );
  }),
);

it.live("60 hand edits in files that only upstream changed survive a rebuild", () =>
  Effect.gen(function* () {
    const names = Array.from({ length: 60 }, (_, index) => `many/file-${index}.txt`);
    const filled = (text: string) => Object.fromEntries(names.map((name) => [name, text]));
    const world = yield* makeRebuildWorld(filled("old\n"), filled("released\n"));
    const { fixture } = world;
    yield* rebuildTwice(
      world,
      () => {
        writeFiles(fixture.folder, filled("released\nby hand\n"));
        commitMain(fixture, { "main.txt": "main moved\n" });
      },
      (_services, run) =>
        Effect.sync(() => {
          for (const name of names) {
            expect(git(fixture.folder, "show", `:${name}`)).toBe("released\nby hand");
          }
          expect(activityOf(run)).toContain("Carried over your and AI's changes in 60 files");
          expect(activityOf(run)).not.toContain("from before the merge");
        }),
    );
  }),
);

it.live.each([
  { record: "its own record", isOld: false, said: "from before the merge" },
  { record: "the record of an older build", isOld: true, said: "were not carried over, because" },
])("a server stop after the save of an aborted merge, with $record", ({ isOld, said }) =>
  Effect.gen(function* () {
    const world = yield* makeRebuildWorld(RELEASED.before, RELEASED.release);
    const { fixture, harness, during } = world;
    const reached = yield* Deferred.make<void>();
    let first = "";
    yield* during(
      Effect.fnUntraced(function* (services) {
        yield* rebuildAgain(harness, services);
        first = contentsOf(fixture.folder);
        git(fixture.folder, "merge", "--abort");
      }),
    );
    yield* during(
      Effect.fnUntraced(function* ({ service, store }) {
        yield* store.change(RUN_ID, {}, stoppedAt);
        yield* service.rebuild({ runId: RUN_ID }, unchanged);
        yield* Deferred.await(reached);
      }),
      {
        hooks: {
          at: (point) =>
            point === "after deregistration"
              ? Deferred.succeed(reached, undefined).pipe(
                  Effect.andThen(Effect.interruptible(Effect.never)),
                )
              : Effect.void,
        },
      },
    );
    if (isOld) {
      const file = NodePath.join(fixture.checkout, ".git", `upstream-merge-carry-${RUN_ID}.json`);
      const { baseSha: _baseSha, ...older } = JSON.parse(NodeFS.readFileSync(file, "utf8"));
      NodeFS.writeFileSync(file, JSON.stringify(older));
    }
    yield* during(
      Effect.fnUntraced(function* ({ store }) {
        yield* settledRebuild(harness);
        const run = yield* store.get(RUN_ID);
        expect(run.stop?.lines).toBeUndefined();
        expect(contentsOf(fixture.folder)).toBe(first);
        expect(activityOf(run)).toContain(said);
        expect(activityOf(run)).toContain(keepBranches(fixture)[0]);
        yield* harness.asidesGone;
      }),
    );
  }),
);

it.live.each([
  { name: "git fails", hook: "failsGit", reason: "injected git failure" },
  { name: "the comparison with the old base is cut off", hook: "cutsGit", reason: "was cut off" },
] as const)("work whose carry-over stopped because $name comes with the next rebuild", (row) =>
  Effect.gen(function* () {
    const { fixture, harness, during } = yield* makeRebuildWorld();
    let oldBase = "none yet";
    // The save itself compares with the old base too, but names a tree and not this commit.
    const savedCommit = () => {
      const [branch] = keepBranches(fixture);
      return branch === undefined ? "none yet" : git(fixture.checkout, "rev-parse", branch);
    };
    const isCarry = (args: ReadonlyArray<string>) =>
      row.hook === "failsGit"
        ? args.some((arg) => arg.startsWith("--merge-base="))
        : args.includes("diff-tree") && args.at(-2) === oldBase && args.at(-1) === savedCommit();
    yield* during(
      Effect.fnUntraced(function* (services) {
        yield* rebuildAgain(harness, services);
        writeFiles(fixture.folder, worked);
        oldBase = git(fixture.folder, "rev-parse", "HEAD");
        commitMain(fixture, movedMain);
        const stopped = yield* rebuildAgain(harness, services);
        const [branch] = keepBranches(fixture);
        const text = stopped.stop?.lines.join("\n");
        expect(text).toContain(`branch ${branch} could not be carried over`);
        expect(text).toContain(row.reason);
        expect(NodeFS.existsSync(NodePath.join(fixture.folder, "new.txt"))).toBe(false);
      }),
      { hooks: { [row.hook]: isCarry } },
    );
    yield* during(
      Effect.fnUntraced(function* (services) {
        const [first] = keepBranches(fixture);
        const run = yield* rebuildAgain(harness, services);
        expect(run.stop).toBeUndefined();
        expectCarried(fixture);
        expect(activityOf(run)).toContain(`in 2 files from branch ${first}: lines.txt, new.txt.`);
        // Once more, now that the work is in the new folder and the record is gone.
        yield* rebuildAgain(harness, services);
        expectCarried(fixture);
        yield* harness.asidesGone;
      }),
    );
  }),
);

it.live("work survives a server stop before its carry-over and one more rebuild", () =>
  Effect.gen(function* () {
    const { fixture, harness, during } = yield* makeRebuildWorld();
    const reached = yield* Deferred.make<void>();
    let isPrepared = false;
    yield* during(
      Effect.fnUntraced(function* (services) {
        yield* rebuildAgain(harness, services);
        writeFiles(fixture.folder, worked);
        commitMain(fixture, movedMain);
      }),
    );
    yield* during(
      Effect.fnUntraced(function* ({ service, store }) {
        yield* store.change(RUN_ID, {}, stoppedAt);
        yield* service.rebuild({ runId: RUN_ID }, unchanged);
        yield* Deferred.await(reached);
      }),
      {
        hooks: {
          at: (point) => {
            if (point === "during prepare") isPrepared = true;
            // The first look after the rules is the carry-over's own, after `readRules`.
            return isPrepared && point === "after a look at the kept branch"
              ? Deferred.succeed(reached, undefined).pipe(
                  Effect.andThen(Effect.interruptible(Effect.never)),
                )
              : Effect.void;
          },
        },
      },
    );
    expect(NodeFS.existsSync(NodePath.join(fixture.folder, "new.txt"))).toBe(false);
    yield* during(
      Effect.fnUntraced(function* (services) {
        // The start goes on with a cut-off rebuild by itself.
        yield* settledRebuild(harness);
        expect((yield* services.store.get(RUN_ID)).stop).toBeUndefined();
        expectCarried(fixture);
        yield* rebuildAgain(harness, services);
        expectCarried(fixture);
        yield* harness.asidesGone;
      }),
    );
  }),
);

it.live("an edit made while a retry runs is saved by the next one", () =>
  Effect.gen(function* () {
    const { fixture, harness, during } = yield* makeRebuildWorld();
    let runs = 0;
    const stopsAfterMerge = () => {
      runs += 1;
      if (runs === 2) writeFiles(fixture.folder, { "new.txt": "second edit\n" });
      return runs < 3;
    };
    yield* during(
      Effect.fnUntraced(function* ({ service, store }) {
        const retry = Effect.gen(function* () {
          yield* store.change(RUN_ID, {}, (run) => ({
            ...stoppedAt(run),
            stop: { step: "rules", code: "tool", lines: [], action: "retry", hasOutput: false },
          }));
          yield* service.continueRun({ runId: RUN_ID }, THREADS);
        });
        const stopped = harness.reached(
          ({ stop }) => stop?.lines.includes("injected stop") === true,
        );
        yield* retry;
        yield* stopped;
        writeFiles(fixture.folder, { "new.txt": "first edit\n" });
        yield* retry;
        yield* stopped;
        yield* retry;
        yield* harness.reached(({ step }) => step === "decide");
        const texts = keepBranches(fixture).map((branch) =>
          git(fixture.checkout, "show", `${branch}:new.txt`),
        );
        expect(texts.toSorted()).toEqual(["first edit", "second edit"]);
      }),
      { rules: { stopsAfterMerge } },
    );
  }),
);

it.live("a retry stops when git cannot tell whether a merge is pending", () =>
  Effect.gen(function* () {
    const { fixture, harness, during } = yield* makeRebuildWorld();
    let phase: "stops" | "git fails" | "goes on" = "stops";
    let prepared = 0;
    const failsGit = (args: ReadonlyArray<string>) =>
      phase === "git fails" && args.join(" ") === "rev-parse --quiet --verify MERGE_HEAD";
    yield* during(
      Effect.fnUntraced(function* ({ service, store }) {
        yield* store.change(RUN_ID, {}, (run) => ({
          ...stoppedAt(run),
          stop: { step: "rules", code: "tool", lines: [], action: "retry", hasOutput: false },
        }));
        yield* service.continueRun({ runId: RUN_ID }, THREADS);
        yield* harness.reached(({ stop }) => stop?.lines.includes("injected stop") === true);
        writeFiles(fixture.folder, { "new.txt": "edit\n" });
        phase = "git fails";
        yield* service.continueRun({ runId: RUN_ID }, THREADS);
        yield* harness.reached(
          ({ step, stop }) => step === "decide" || stop?.lines.includes("injected stop") === false,
        );
        const stopped = yield* store.get(RUN_ID);
        expect(stopped.stop?.lines.join("\n")).toContain("injected git failure");
        expect(stopped.stop?.action).toBe("retry");
        expect(prepared).toBe(1);

        phase = "goes on";
        yield* service.continueRun({ runId: RUN_ID }, THREADS);
        yield* harness.reached(({ step }) => step === "decide");
        const [branch] = keepBranches(fixture);
        expect(git(fixture.checkout, "show", `${branch}:new.txt`)).toBe("edit");
      }),
      {
        hooks: { failsGit },
        rules: {
          stopsAfterMerge: () => {
            prepared += 1;
            return phase === "stops";
          },
        },
      },
    );
  }),
);

it.live("a plain retry of the rules leaves no branch, also after a cancel", () =>
  Effect.gen(function* () {
    const { fixture, harness, during } = yield* makeRebuildWorld();
    const hanging = yield* Deferred.make<void>();
    let phase: "stops" | "hangs" | "goes on" = "stops";
    yield* during(
      Effect.fnUntraced(function* ({ service, store }) {
        yield* store.change(RUN_ID, {}, (run) => ({
          ...stoppedAt(run),
          stop: { step: "rules", code: "tool", lines: [], action: "retry", hasOutput: false },
        }));
        yield* service.continueRun({ runId: RUN_ID }, THREADS);
        yield* harness.reached(({ stop }) => stop?.lines.includes("injected stop") === true);
        phase = "hangs";
        yield* service.continueRun({ runId: RUN_ID }, THREADS);
        yield* Deferred.await(hanging);
        yield* service.cancel({ runId: RUN_ID });
        yield* harness.reached(({ stop }) => stop?.code === "cancelled");
        phase = "goes on";
        yield* service.continueRun({ runId: RUN_ID }, THREADS);
        yield* harness.reached(({ step }) => step === "decide");
        expect(keepBranches(fixture)).toEqual([]);
      }),
      {
        hooks: {
          at: (point) =>
            point === "during prepare" && phase === "hangs"
              ? Deferred.succeed(hanging, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.void,
        },
        rules: { stopsAfterMerge: () => phase === "stops" },
      },
    );
  }),
);

it.live("an edit staged while prepare runs is somebody's work", () =>
  Effect.gen(function* () {
    const world = yield* makeRebuildWorld();
    const { fixture } = world;
    let isFirst = true;
    yield* rebuildTwice(
      world,
      () => {
        isFirst = false;
        commitMain(fixture, movedMain);
      },
      (_services, run) =>
        Effect.sync(() => {
          expectCarried(fixture);
          const [branch] = keepBranches(fixture);
          expect(activityOf(run)).toContain(`in 2 files from branch ${branch}: `);
        }),
      {
        hooks: {
          at: (point) =>
            isFirst && point === "during prepare"
              ? Effect.sync(() => {
                  writeFiles(fixture.folder, worked);
                  git(fixture.folder, "add", "--all");
                })
              : Effect.void,
        },
      },
    );
  }),
);

it.live("an edit staged after a stopped first rules step is somebody's work", () =>
  Effect.gen(function* () {
    const { fixture, harness, during } = yield* makeRebuildWorld();
    let stops = true;
    yield* during(
      Effect.fnUntraced(function* (services) {
        const { service, store } = services;
        yield* store.change(RUN_ID, {}, (run) => ({
          ...stoppedAt(run),
          stop: { step: "rules", code: "tool", lines: [], action: "retry", hasOutput: false },
        }));
        yield* service.continueRun({ runId: RUN_ID }, THREADS);
        yield* harness.reached(({ stop }) => stop?.lines.includes("injected stop") === true);
        writeFiles(fixture.folder, worked);
        git(fixture.folder, "add", "--all");
        stops = false;
        yield* service.continueRun({ runId: RUN_ID }, THREADS);
        yield* harness.reached(({ step }) => step === "decide");
        const [retried] = keepBranches(fixture);
        expect(git(fixture.checkout, "show", `${retried}:new.txt`)).toBe("new work");
        expect(importanceOf(yield* store.get(RUN_ID))).toContainEqual([
          "always",
          activityText.editsSaved(retried!, fixture.checkout),
        ]);
        commitMain(fixture, movedMain);
        const run = yield* rebuildAgain(harness, services);
        expectCarried(fixture);
        const branch = keepBranches(fixture).find((name) => name !== retried);
        expect(activityOf(run)).toContain(`in 2 files from branch ${branch}: `);
        yield* harness.asidesGone;
      }),
      { rules: { stopsAfterMerge: () => stops } },
    );
  }),
);

it.live("a failing activity write leaves the old folder where its text says", () =>
  Effect.gen(function* () {
    const { fixture, harness, during } = yield* makeRebuildWorld();
    let isFull = false;
    const aside = `${fixture.folder}${REBUILDING}${RUN_ID}`;
    yield* during(
      Effect.fnUntraced(function* (services) {
        yield* rebuildAgain(harness, services);
        writeFiles(fixture.folder, { ...worked, "a.txt": "half done\n" });
        commitMain(fixture, movedMain);
        isFull = true;
        const stopped = yield* rebuildAgain(harness, services);
        const text = stopped.stop?.lines.join("\n");
        expect(text).toContain("The disk is full.");
        expect(text).toContain(`'${aside}'`);
        expect(NodeFS.readFileSync(NodePath.join(aside, "a.txt"), "utf8")).toBe("half done\n");
        isFull = false;
        const run = yield* rebuildAgain(harness, services);
        expect(activityOf(run)).toContain("a file on the list gets its text from its decision");
        expectCarried(fixture);
        yield* harness.asidesGone;
      }),
      {
        hooks: {
          refusesSave: (run) =>
            isFull && activityOf(run).includes("gets its text from its decision"),
        },
      },
    );
  }),
);

it.live("generated files and translation catalogs are not carried, and named", () =>
  Effect.gen(function* () {
    const generated = "apps/web/src/routeTree.gen.ts";
    const catalog = "apps/web/src/plusplus/i18n/translations/de.json";
    const seams = { files: { [generated]: { seams: [{ mechanism: "generated" }] } } };
    const output = "src/plusplus/i18n/translations/[locale].json";
    const world = yield* makeRebuildWorld({
      "plusplus/seams.json": JSON.stringify(seams),
      "apps/web/gt.plusplus.config.json": JSON.stringify({ files: { gt: { output } } }),
      [generated]: "base\n",
      [catalog]: "{}\n",
    });
    const { fixture } = world;
    yield* rebuildTwice(
      world,
      () => writeFiles(fixture.folder, { [generated]: "new\n", [catalog]: '{ "a": "b" }\n' }),
      (_services, run) =>
        Effect.sync(() => {
          const [branch] = keepBranches(fixture);
          expect(git(fixture.checkout, "show", `${branch}:${generated}`)).toBe("new");
          expect(git(fixture.folder, "show", `:${generated}`)).toBe("base");
          expect(git(fixture.folder, "show", `:${catalog}`)).toBe("{}");
          expect(run.activity.map(({ text }) => text)).toEqual([
            activityText.folderSaved(branch!, fixture.checkout),
            scriptFilesLeft(branch!, catalog, generated),
          ]);
        }),
    );
  }),
);

const CATALOGS = "apps/web/src/plusplus/i18n/translations";
const HISTORY = "plusplus/sync-history.json";
const STATS = "plusplus/sync-stats.json";
const SEAMS = "plusplus/seams.json";
const LOCKFILE = "pnpm-lock.yaml";

const syncsOf = (...entries: ReadonlyArray<object>) =>
  `${JSON.stringify({ version: 1, syncs: entries }, null, 2)}\n`;

const seamRow = (id: string, more: { readonly fingerprint: string; readonly reason?: string }) => ({
  delta: [more.fingerprint.length, 0],
  seams: [{ id, feature: "sample", mechanism: "hook", anchor: { file: true }, ...more }],
});

const registryOf = (
  upstreamRef: string,
  files: Readonly<Record<string, object>>,
  more: object = {},
) => `${JSON.stringify({ version: 2, upstreamRef, features: {}, files, siblings: [], ...more })}\n`;

/** A fork with a registry, and a release that renames one of the files it has a row for. */
const makeScriptedWorld = Effect.gen(function* () {
  const output = "src/plusplus/i18n/translations/[locale].json";
  const world = yield* makeRebuildWorld({
    "old.txt": KEEPER_LINES,
    "gone.txt": KEEPER_LINES,
    "kept.txt": KEEPER_LINES,
    [LOCKFILE]: "lock\n",
    [HISTORY]: syncsOf({ tag: "v1.0.0", conflicts: [] }),
    [STATS]: syncsOf({ tag: "v1.0.0", rates: 1 }),
    [`${CATALOGS}/en.json`]: '{"one":"One","stale":"Stale"}\n',
    [`${CATALOGS}/de.json`]: '{"one":"Eins","stale":"Alt"}\n',
    "apps/web/gt.plusplus.config.json": JSON.stringify({ files: { gt: { output } } }),
  });
  const { fixture, harness } = world;
  const mergeBaseSha = git(fixture.checkout, "rev-parse", "HEAD");
  git(fixture.checkout, "checkout", "--quiet", "--detach");
  git(fixture.checkout, "mv", "old.txt", "new.txt");
  git(fixture.checkout, "commit", "--quiet", "-m", "release");
  const upstreamSha = git(fixture.checkout, "rev-parse", "HEAD");
  git(fixture.checkout, "checkout", "--quiet", "main");
  const forkText = KEEPER_LINES.replace("one", "one-fork");
  const rows = {
    "gone.txt": seamRow("gone", { fingerprint: "1" }),
    "kept.txt": seamRow("kept", { fingerprint: "1" }),
    "old.txt": seamRow("moved", { fingerprint: "1" }),
  };
  const baseSha = commitMain(fixture, {
    "old.txt": forkText,
    "gone.txt": forkText,
    "kept.txt": forkText,
    [SEAMS]: registryOf(mergeBaseSha, rows),
  });
  yield* inServer(harness, {}, ({ store }) =>
    store.change(RUN_ID, {}, (run) => ({ ...run, pins: { baseSha, upstreamSha, mergeBaseSha } })),
  );
  // As `verify` and the translation script leave them once a person took upstream's `gone.txt`.
  const checked = {
    "gone.txt": KEEPER_LINES,
    [SEAMS]: registryOf(upstreamSha, {
      "kept.txt": seamRow("kept", { fingerprint: "22" }),
      "new.txt": seamRow("moved", { fingerprint: "22" }),
    }),
    [HISTORY]: syncsOf({ tag: "v1.0.0", conflicts: [] }, { tag: TAG, conflicts: ["a.txt"] }),
    [STATS]: syncsOf({ tag: "v1.0.0", rates: 1 }, { tag: TAG, rates: 2 }),
    [`${CATALOGS}/en.json`]: '{\n  "one": "One",\n  "two": "Two"\n}\n',
    [`${CATALOGS}/de.json`]: '{\n  "one": "Eins",\n  "two": "Two"\n}\n',
  };
  return { ...world, rows, checked, mergeBaseSha, upstreamSha };
});

const scriptFilesLeft = (branch: string, ...files: ReadonlyArray<string>) =>
  `Not carried over: ${files.join(", ")}. The merge's scripts write them, without the changes made since. Your version is on branch ${branch}.`;

it.live("what the checks wrote into the script's files is not named after a rebuild", () =>
  Effect.gen(function* () {
    const world = yield* makeScriptedWorld;
    const { fixture, checked } = world;
    yield* rebuildTwice(
      world,
      () => {
        writeFiles(fixture.folder, checked);
        commitMain(fixture, movedMain);
      },
      (_services, run) =>
        Effect.sync(() => {
          const [branch] = keepBranches(fixture);
          expect(run.stop?.lines).toBeUndefined();
          expect(git(fixture.checkout, "show", `${branch}:${HISTORY}`)).toContain(TAG);
          expect(run.activity.map(({ text }) => text)).toEqual([
            activityText.folderSaved(branch!, fixture.checkout),
            activityText.carriedOver(branch!, 1, "gone.txt"),
          ]);
        }),
    );
  }),
);

it.live("names each file of the scripts that holds work the rebuild did not bring back", () =>
  Effect.gen(function* () {
    const world = yield* makeScriptedWorld;
    const { fixture, checked, upstreamSha } = world;
    const stats = syncsOf({ tag: "v1.0.0", rates: 7 });
    const translated = ["de", "es", "fr", "ja", "ko", "pl", "pt-BR", "ru", "sv", "zh"].map(
      (locale) => `${CATALOGS}/${locale}.json`,
    );
    yield* rebuildTwice(
      world,
      () => {
        writeFiles(fixture.folder, {
          ...checked,
          [SEAMS]: registryOf(upstreamSha, {
            "kept.txt": seamRow("kept", { fingerprint: "22", reason: "somebody's" }),
            "new.txt": seamRow("moved", { fingerprint: "22" }),
          }),
          [HISTORY]: syncsOf({ tag: "v1.0.0", conflicts: ["b.txt"] }),
          [STATS]: stats,
          [LOCKFILE]: "somebody's lock\n",
          ...Object.fromEntries(translated.map((file) => [file, '{ "one": "1", "two": "2" }\n'])),
        });
        // Main has this one meanwhile.
        commitMain(fixture, { [STATS]: stats });
      },
      (_services, run) =>
        Effect.sync(() => {
          const [branch] = keepBranches(fixture);
          // All of them, because each has to be fetched by its name.
          const left = [...translated, SEAMS, HISTORY, LOCKFILE];
          expect(importanceOf(run)).toContainEqual(["always", scriptFilesLeft(branch!, ...left)]);
          expect(git(fixture.checkout, "show", `${branch}:${SEAMS}`)).toContain("somebody's");
        }),
    );
  }),
);

it.live.each([
  { name: "a row added", change: { "side.txt": seamRow("side", { fingerprint: "1" }) } },
  { name: "a row taken out", change: { "kept.txt": undefined } },
])("names the registry after a rebuild that lost $name", ({ change }) =>
  Effect.gen(function* () {
    const world = yield* makeScriptedWorld;
    const { fixture, rows, mergeBaseSha } = world;
    yield* rebuildTwice(
      world,
      () => {
        const files = Object.entries({ ...rows, ...change }).filter(([, row]) => row !== undefined);
        const text = registryOf(mergeBaseSha, Object.fromEntries(files) as typeof rows);
        writeFiles(fixture.folder, { [SEAMS]: text });
      },
      (_services, run) =>
        Effect.sync(() => {
          const [branch] = keepBranches(fixture);
          expect(run.activity.map(({ text }) => text)).toEqual([
            activityText.folderSaved(branch!, fixture.checkout),
            scriptFilesLeft(branch!, SEAMS),
          ]);
        }),
    );
  }),
);

const LOCK_ITEM: Item = {
  ...PREPARED_ITEM,
  path: LOCKFILE,
  kind: "generated",
  canRebuild: true,
  inputs: { base: null, ours: null, theirs: null },
};

it.live.each([
  { name: "on the list", isListed: true, fails: undefined },
  { name: "not on the list", isListed: false, fails: undefined },
  { name: "not on the list, offline", isListed: false, fails: "offline" },
])("a carried manifest gets its lockfile: $name", ({ isListed, fails }) =>
  Effect.gen(function* () {
    const first = '{"v":1}\n';
    const second = '{"v":2}\n';
    const { fixture, harness, during } = yield* makeRebuildWorld({
      "package.json": first,
      [LOCKFILE]: `lock of ${first}`,
    });
    yield* during(
      Effect.fnUntraced(function* (services) {
        const { store } = services;
        yield* rebuildAgain(harness, services);
        const result = yield* store.putBlob(RUN_ID, new TextEncoder().encode(`lock of ${first}`));
        const decision = { by: "you", choice: "rebuild", result, at: NOW } as const;
        yield* store.change(RUN_ID, {}, (run) => ({
          ...run,
          items: run.items.map((item) => ({ ...item, decision, locked: true as const })),
        }));
        writeFiles(fixture.folder, { "package.json": second });
        const run = yield* rebuildAgain(harness, services);

        expect(run.stop?.lines).toBeUndefined();
        const read = (name: string) =>
          NodeFS.readFileSync(NodePath.join(fixture.folder, name), "utf8");
        expect(read("package.json")).toBe(second);
        const lockfile = `lock of ${fails === undefined ? second : first}`;
        expect(read(LOCKFILE)).toBe(lockfile);
        expect(git(fixture.folder, "show", `:${LOCKFILE}`)).toBe(lockfile.trim());
        expect(activityOf(run).includes(`Could not rebuild ${LOCKFILE}: offline`)).toBe(
          fails !== undefined,
        );
        yield* harness.asidesGone;
      }),
      {
        rules: {
          realDecisions: true,
          items: () => (isListed ? [LOCK_ITEM] : []),
          ...(fails === undefined ? {} : { lockfileFails: fails }),
        },
      },
    );
  }),
);

it.live.each([
  { name: "on the list", isListed: true, fails: undefined },
  { name: "not on the list", isListed: false, fails: undefined },
  { name: "on the list, offline", isListed: true, fails: "offline" },
])("says how to get a lockfile that needs a row of the kept registry: $name", (row) =>
  Effect.gen(function* () {
    const first = '{"v":1}\n';
    const second = '{"v":2}\n';
    const { fixture, harness, during } = yield* makeRebuildWorld({
      "package.json": first,
      [LOCKFILE]: `lock of ${first}`,
      [SEAMS]: registryOf("0".repeat(40), {}),
    });
    yield* during(
      Effect.fnUntraced(function* (services) {
        const { service, store } = services;
        yield* rebuildAgain(harness, services);
        const result = yield* store.putBlob(RUN_ID, new TextEncoder().encode(`lock of ${first}`));
        const decision = { by: "ai", choice: "rebuild", result, at: NOW } as const;
        yield* store.change(RUN_ID, {}, (run) => ({
          ...run,
          items: run.items.map((item) => ({ ...item, decision })),
        }));
        const rows = { "package.json": seamRow("manifest", { fingerprint: "1" }) };
        writeFiles(fixture.folder, {
          "package.json": second,
          [SEAMS]: registryOf("0".repeat(40), rows),
        });
        const run = yield* rebuildAgain(harness, services);
        const [branch] = keepBranches(fixture);

        expect(run.stop?.lines).toBeUndefined();
        const command = ["checkout", branch!, "--", SEAMS];
        const why = `Could not rebuild ${LOCKFILE}, because it needs a row of ${SEAMS}, which was not carried over. Get that file back first, then`;
        const how = row.isListed
          ? `choose "Rebuild it" for ${LOCKFILE}`
          : `run vp i --lockfile-only and git add ${LOCKFILE} in the merge folder`;
        const line = `${why} ${how}: git -C "${fixture.folder}" ${command.join(" ")}`;
        const important = importanceOf(run).filter(([, text]) => text.includes("because it needs"));
        expect(important).toEqual(row.fails === undefined ? [["always", line]] : []);
        if (!row.isListed || row.fails !== undefined) return yield* harness.asidesGone;

        expect(run.items[0]?.decision).toBeUndefined();
        git(fixture.folder, ...command);
        expect(git(fixture.folder, "rev-parse", "--verify", "MERGE_HEAD")).not.toBe("");
        const { path, revision } = run.items[0]!;
        const input = { runId: RUN_ID, path, revision };
        yield* service.decide({ ...input, decision: { choice: "rebuild" } });
        const locked = yield* service.continueToChecks({ runId: RUN_ID });
        expect(locked.items[0]?.locked).toBe(true);
        expect(git(fixture.folder, "show", `:${LOCKFILE}`)).toBe(`lock of ${second.trim()}`);
        yield* harness.asidesGone;
      }),
      {
        rules: {
          realDecisions: true,
          needsRow: true,
          items: () => (row.isListed ? [LOCK_ITEM] : []),
          ...(row.fails === undefined ? {} : { lockfileFails: row.fails }),
        },
      },
    );
  }),
);

// Where the script does not keep git's own merge: it takes a side, or replays the registry's seams.

const DECIDED = {
  "side.txt": KEEPER_LINES,
  "ours.txt": KEEPER_LINES,
  "seam.txt": KEEPER_LINES,
  "ported.txt": KEEPER_LINES,
  "plusplus/seams.json": JSON.stringify({
    files: {
      "seam.txt": { seams: [{ mechanism: "hook" }] },
      "ported.txt": { seams: [{ mechanism: "hook" }] },
    },
  }),
};

const replay = (main: string) => `seam of ${main}\n${KEEPER_LINES}`;

/** The base of the merge has a fork change, upstream another, and the script writes a third text. */
const makeDecidedWorld = Effect.fnUntraced(function* (
  more: {
    readonly base: Readonly<Record<string, string>>;
    readonly fork: Readonly<Record<string, string | null>>;
    readonly upstream: Readonly<Record<string, string | null>>;
  } = {
    base: {},
    fork: {},
    upstream: {},
  },
) {
  const world = yield* makeRebuildWorld({ ...DECIDED, ...more.base });
  const { fixture, harness } = world;
  const forkText = KEEPER_LINES.replace("one", "one-fork");
  const upstreamText = KEEPER_LINES.replace("five", "five-upstream");
  const mergeBaseSha = git(fixture.checkout, "rev-parse", "HEAD");
  git(fixture.checkout, "checkout", "--quiet", "--detach");
  writeFiles(fixture.checkout, {
    "upstream.txt": "release\n",
    ...more.upstream,
    "side.txt": upstreamText,
    "ours.txt": upstreamText,
    "seam.txt": upstreamText,
    "ported.txt": upstreamText,
  });
  git(fixture.checkout, "add", "--all");
  git(fixture.checkout, "commit", "--quiet", "-m", "release");
  const upstreamSha = git(fixture.checkout, "rev-parse", "HEAD");
  git(fixture.checkout, "checkout", "--quiet", "main");
  const texts = {
    ...more.fork,
    "side.txt": forkText,
    "ours.txt": forkText,
    "seam.txt": forkText,
    "ported.txt": forkText,
  };
  const baseSha = commitMain(fixture, texts);
  yield* inServer(harness, {}, ({ store }) =>
    store.change(RUN_ID, {}, (run) => ({ ...run, pins: { baseSha, upstreamSha, mergeBaseSha } })),
  );
  let main = "first main";
  const applies = (folder: string) => {
    git(folder, "checkout", upstreamSha, "--", "side.txt");
    git(folder, "checkout", "HEAD", "--", "ours.txt");
    writeFiles(folder, { "seam.txt": replay(main), "ported.txt": replay(main) });
    git(folder, "add", "seam.txt", "ported.txt");
  };
  const read = (name: string) =>
    NodeFS.readFileSync(NodePath.join(fixture.folder, name), "utf8").replaceAll("\r\n", "\n");
  const moveMain = (name: string) => {
    main = name;
    commitMain(fixture, {
      "side.txt": forkText.replace("two", "two-moved"),
      "ours.txt": forkText.replace("two", "two-moved"),
      "main.txt": `${name}\n`,
    });
  };
  return { ...world, applies, read, moveMain, upstreamText, forkText, upstreamSha };
});

it.live(
  "what the script decides is not carried again, inverted or named when main stands still",
  () =>
    Effect.gen(function* () {
      const world = yield* makeDecidedWorld();
      const { fixture, applies, read, upstreamText, forkText } = world;
      yield* rebuildTwice(
        world,
        () => writeFiles(fixture.folder, { "new.txt": "new work\n" }),
        (_services, run) =>
          Effect.sync(() => {
            const [branch] = keepBranches(fixture);
            expect([read("side.txt"), read("ours.txt")]).toEqual([upstreamText, forkText]);
            expect([read("seam.txt"), read("new.txt")]).toEqual([
              replay("first main"),
              "new work\n",
            ]);
            expect(importanceOf(run)).toEqual([
              ["always", activityText.folderSaved(branch!, fixture.checkout)],
              [
                "always",
                `Carried over your and AI's changes in 1 file from branch ${branch}: new.txt.`,
              ],
            ]);
            expect(git(fixture.checkout, "show", "--name-only", "--format=", branch!)).toBe(
              "new.txt",
            );
          }),
        { rules: { applies } },
      );
    }),
);

it.live("after main moved the script's new text stands, and only work on top is carried", () =>
  Effect.gen(function* () {
    const world = yield* makeDecidedWorld();
    const { fixture, applies, read, moveMain, upstreamText, forkText } = world;
    yield* rebuildTwice(
      world,
      () => {
        writeFiles(fixture.folder, {
          "ported.txt": replay("first main").replace("four", "four-port"),
        });
        moveMain("second main");
      },
      (_services, run) =>
        Effect.sync(() => {
          const [branch] = keepBranches(fixture);
          expect(run.stop?.lines).toBeUndefined();
          expect(read("side.txt")).toBe(upstreamText);
          expect(read("ours.txt")).toBe(forkText.replace("two", "two-moved"));
          expect(read("seam.txt")).toBe(replay("second main"));
          expect(read("ported.txt")).toBe(replay("second main").replace("four", "four-port"));
          expect(unmergedIn(fixture.folder)).toEqual([]);
          expect(activityOf(run)).toContain("Not carried over, check it: ours.txt, seam.txt.");
          expect(activityOf(run)).toContain(`in 1 file from branch ${branch}: `);
        }),
      { rules: { applies } },
    );
  }),
);

it.live("an edit in a replayed file while the rules run is named, not carried", () =>
  Effect.gen(function* () {
    const world = yield* makeDecidedWorld();
    const { fixture, applies, read } = world;
    let isFirst = true;
    yield* rebuildTwice(
      world,
      () => void (isFirst = false),
      (_services, run) =>
        Effect.sync(() => {
          const [branch] = keepBranches(fixture);
          expect(read("seam.txt")).toBe(replay("first main"));
          expect(git(fixture.checkout, "show", `${branch}:seam.txt`)).toBe("somebody's text");
          expect(importanceOf(run)).toContainEqual([
            "always",
            `Not carried over, check it: seam.txt. The new text differs from the old one, which may hold somebody's edit from while the rules ran. The old text is on branch ${branch}.`,
          ]);
        }),
      {
        rules: { applies },
        hooks: {
          at: (point) =>
            isFirst && point === "during prepare"
              ? Effect.sync(() => {
                  writeFiles(fixture.folder, { "seam.txt": "somebody's text\n" });
                  git(fixture.folder, "add", "seam.txt");
                })
              : Effect.void,
        },
      },
    );
  }),
);

it.live("an edit while the rules run is named when it reads like the script's choice", () =>
  Effect.gen(function* () {
    const world = yield* makeDecidedWorld({
      base: { "clash.txt": "base\n" },
      fork: { "clash.txt": "fork\n", "fork-only.txt": "fork\n" },
      upstream: { "clash.txt": "upstream\n" },
    });
    const { fixture, read, upstreamText, forkText } = world;
    let isFirst = true;
    const settle = (folder: string) => {
      writeFiles(folder, { "clash.txt": "settled by the script\n" });
      git(folder, "add", "clash.txt");
    };
    yield* rebuildTwice(
      world,
      () => void (isFirst = false),
      (_services, run) =>
        Effect.sync(() => {
          const [branch] = keepBranches(fixture);
          const merged = forkText.replace("five", "five-upstream");
          expect([read("side.txt"), read("ours.txt")]).toEqual([merged, merged]);
          expect(read("clash.txt")).toBe("settled by the script\n");
          // A deletion is somebody's work, so it is carried and not in the list below.
          expect(NodeFS.existsSync(NodePath.join(fixture.folder, "fork-only.txt"))).toBe(false);
          expect(activityOf(run)).toContain(`in 1 file from branch ${branch}: `);
          expect(git(fixture.checkout, "show", `${branch}:clash.txt`)).toBe("settled by somebody");
          expect(activityOf(run)).toContain(
            "Not carried over, check it: clash.txt, ours.txt, side.txt. The new text differs from the old one, which may hold somebody's edit",
          );
        }),
      {
        rules: { applies: settle },
        hooks: {
          at: (point) =>
            isFirst && point === "during prepare"
              ? Effect.sync(() => {
                  writeFiles(fixture.folder, {
                    "side.txt": upstreamText,
                    "ours.txt": forkText,
                    "clash.txt": "settled by somebody\n",
                  });
                  git(fixture.folder, "add", "side.txt", "ours.txt", "clash.txt");
                  git(fixture.folder, "rm", "--quiet", "fork-only.txt");
                })
              : Effect.void,
        },
      },
    );
  }),
);

it.live("a fork file moved aside does not return once main no longer has it", () =>
  Effect.gen(function* () {
    const world = yield* makeDecidedWorld({
      base: { "importer.txt": "uses tool\n" },
      fork: { "tool.txt": "fork tool\n", "importer.txt": "uses tool, fork\n" },
      upstream: { "tool.txt": "upstream tool\n" },
    });
    const { fixture, read, upstreamSha } = world;
    let isMoved = true;
    const applies = (folder: string) => {
      if (!isMoved) return;
      git(folder, "checkout", upstreamSha, "--", "tool.txt");
      writeFiles(folder, {
        "tool.plusplus.txt": "fork tool\n",
        "importer.txt": "uses tool.plusplus, fork\n",
      });
      git(folder, "add", "tool.plusplus.txt", "importer.txt");
    };
    yield* rebuildTwice(
      world,
      () => {
        isMoved = false;
        writeFiles(fixture.folder, { "new.txt": "new work\n" });
        commitMain(fixture, { "tool.txt": null });
      },
      (_services, run) =>
        Effect.sync(() => {
          expect(run.stop?.lines).toBeUndefined();
          expect(NodeFS.existsSync(NodePath.join(fixture.folder, "tool.plusplus.txt"))).toBe(false);
          expect(read("importer.txt")).toBe("uses tool, fork\n");
          expect(read("new.txt")).toBe("new work\n");
          expect(activityOf(run)).toContain("check it: importer.txt, tool.plusplus.txt.");
        }),
      { rules: { applies } },
    );
  }),
);

it.live("a replayed file that upstream renamed keeps the script's new text", () =>
  Effect.gen(function* () {
    const world = yield* makeDecidedWorld({
      base: { "old-name.txt": KEEPER_LINES.repeat(4) },
      fork: { "old-name.txt": `fork\n${KEEPER_LINES.repeat(4)}` },
      upstream: { "old-name.txt": null, "new-name.txt": KEEPER_LINES.repeat(4) },
    });
    const { fixture, read } = world;
    let text = "first replay\n";
    const applies = (folder: string) => {
      git(folder, "rm", "--quiet", "--force", "--ignore-unmatch", "old-name.txt");
      writeFiles(folder, { "new-name.txt": `${text}${KEEPER_LINES.repeat(4)}` });
      git(folder, "add", "new-name.txt");
    };
    yield* rebuildTwice(
      world,
      () => {
        text = "second replay\n";
        commitMain(fixture, { "main.txt": "moved\n" });
      },
      (_services, run) =>
        Effect.sync(() => {
          expect(read("new-name.txt")).toBe(`second replay\n${KEEPER_LINES.repeat(4)}`);
          expect(NodeFS.existsSync(NodePath.join(fixture.folder, "old-name.txt"))).toBe(false);
          expect(unmergedIn(fixture.folder)).toEqual([]);
          expect(activityOf(run)).toContain("check it: new-name.txt.");
        }),
      { rules: { applies } },
    );
  }),
);
