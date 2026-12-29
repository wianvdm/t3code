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
} from "@t3tools/contracts/plusplus/upstreamMerge";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { UPSTREAM_URL } from "../../../../../scripts/upstreamSync/core.ts";
import * as ServerConfig from "../../config.ts";
import { isProcessAlive, ProjectService } from "../facade.ts";
import { GitVcsDriver, ProcessRunner } from "../facade.server.ts";
import { UpstreamMergeAccessState } from "../UpstreamMergeAccess.ts";
import * as Cleanup from "./cleanup.ts";
import * as Folder from "./folder.ts";
import * as KeptWork from "./keptWork.ts";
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
const WORKER_COMMAND = "__remove-worktree-contents";
const SLOW_FILE_COUNT = 5_000;
const READY: Release = { state: "ready", tag: TAG, attention: "new", skipped: [] };
const FORK_URL = `https://${FORK_HOST}/${FORK_REPOSITORY}.git`;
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
            if (!command.args.includes(WORKER_COMMAND)) return Effect.void;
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
  };

  const layerFor = (hooks: Hooks) => {
    const layerBase = Layer.mergeAll(
      ServerConfig.layerTest(fixture.checkout, fixture.state),
      SecureRandom.layerWebCrypto,
      Digest.layerWebCrypto,
    ).pipe(Layer.provideMerge(layerSpawner.pipe(Layer.provideMerge(NodeServices.layer))));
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
        change: (...args: Parameters<typeof real.change>) =>
          real.change(...args).pipe(Effect.flatMap(publish), Effect.tap(hooks.onSaved)),
      })),
    ).pipe(Layer.provideMerge(layerState));
    const layerRunner = Layer.effect(
      ProcessRunner.ProcessRunner,
      Effect.map(ProcessRunner.ProcessRunner, (real) => ({
        run: (input: Parameters<typeof real.run>[0]) => {
          if (!input.args.includes(WORKER_COMMAND)) return real.run(input);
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
              : real.removeWorktree(input),
          ),
      })),
    ).pipe(Layer.provide(GitVcsDriver.layer));
    return Layer.mergeAll(
      layerStore,
      layerRunner,
      layerGit,
      Layer.succeed(MergeConfig, { tag: null, baseBranch: "main", error: null }),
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

it.live.each(["discard", "close"] as const)(
  "%s removes private run refs and keeps the rescue branch",
  (reason) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      const harness = yield* makeHarness(fixture);
      addMergeFolder(fixture);
      const saved = git(
        fixture.checkout,
        "commit-tree",
        `${fixture.head}^{tree}`,
        "-p",
        fixture.head,
        "-m",
        "saved work",
      );
      const root = `refs/upstream-sync-run/${RUN_ID}`;
      git(fixture.checkout, "update-ref", `${root}/rules`, saved);
      git(fixture.checkout, "update-ref", `${root}/kept`, saved);
      yield* inServer(harness, {}, (services) =>
        Effect.gen(function* () {
          const run = yield* services.store.create(removingRun(fixture, RUN_ID, reason));
          const done = yield* removeAndSave(services, fixture, run);
          expect(done.activity.at(-1)?.text).toContain(`keep-${saved.slice(0, 7)}`);
          expect(
            gitSucceeds(fixture.checkout, "show-ref", "--verify", "--quiet", `${root}/rules`),
          ).toBe(false);
          expect(
            gitSucceeds(fixture.checkout, "show-ref", "--verify", "--quiet", `${root}/kept`),
          ).toBe(false);
          expect(git(fixture.checkout, "rev-parse", `keep-${saved.slice(0, 7)}`)).toBe(saved);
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

it.live.each([
  { left: "a held back deletion", leave: asideAsLeft },
  { left: "a cut off contents worker", leave: asideOfCutOffWorker },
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

// The real service

const layerOtherModules = (
  rebuildWithCleanup = false,
  realRules = false,
  prepareFails?: Ref.Ref<boolean>,
) => {
  const folder = realRules
    ? Folder.layer
    : Layer.succeed(FolderModule, { validate: () => Effect.succeed(null) });
  const script = Layer.succeed(Script, {
    run: (command, args, { onEvent }) =>
      Effect.gen(function* () {
        if (command !== "prepare") return yield* Effect.die(`Unexpected script: ${command}`);
        if (prepareFails !== undefined && (yield* Ref.get(prepareFails))) {
          return yield* new ScriptFailed({ code: "git", lines: ["injected prepare failure"] });
        }
        const folder = args[args.indexOf("--cwd") + 1];
        const upstream = args[args.indexOf("--upstream-sha") + 1];
        if (folder === undefined || upstream === undefined) {
          return yield* Effect.die("Prepare arguments are missing.");
        }
        git(folder, "merge", "--no-commit", "--no-ff", upstream);
        yield* onEvent({ _tag: "item", item: PREPARED_ITEM });
        return {};
      }),
  });
  const decisions = Layer.succeed(DecisionsModule, {
    content: notBuilt,
    decide: notBuilt,
    decideMany: notBuilt,
    lock: notBuilt,
    reopenForAi: notBuilt,
    reopenForUser: notBuilt,
    reapply: realRules ? Effect.succeed : notBuilt,
    settleFromFolder: notBuilt,
  });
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
    readonly prepareFails?: Ref.Ref<boolean>;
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
          layerOtherModules(
            options.rebuildWithCleanup === true,
            options.realRules === true,
            options.prepareFails,
          ),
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
  NodeFS.writeFileSync(NodePath.join(fixture.checkout, "upstream.txt"), "release\n");
  git(fixture.checkout, "add", "upstream.txt");
  const releaseTree = git(fixture.checkout, "write-tree");
  const upstreamSha = git(
    fixture.checkout,
    "commit-tree",
    releaseTree,
    "-p",
    "HEAD",
    "-m",
    "release",
  );
  git(fixture.checkout, "reset", "--hard", "--quiet", fixture.head);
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

it.live("rebuild keeps chained work that was saved without a rules base", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const harness = yield* makeHarness(fixture);
    const { run } = committedRebuild(fixture);
    const head = git(fixture.folder, "rev-parse", "HEAD");
    git(fixture.folder, "add", "untracked.txt");
    const first = git(
      fixture.folder,
      "commit-tree",
      "HEAD^{tree}",
      "-p",
      head,
      "-m",
      "Keep upstream merge work\n\nBase: none\nPrevious: none\nActivity: 0",
    );
    git(fixture.checkout, "update-ref", `refs/upstream-sync-run/${RUN_ID}/kept`, first);
    NodeFS.writeFileSync(NodePath.join(fixture.folder, "untracked.txt"), "newer work\n");
    git(fixture.folder, "add", "untracked.txt");
    const second = git(
      fixture.folder,
      "commit-tree",
      "HEAD^{tree}",
      "-p",
      head,
      "-p",
      first,
      "-m",
      `Keep upstream merge work\n\nBase: none\nPrevious: ${first}\nActivity: 0`,
    );
    git(fixture.checkout, "update-ref", `refs/upstream-sync-run/${RUN_ID}/kept`, second);
    yield* seed(harness, run);
    yield* serve(fixture, harness, {
      realRules: true,
      body: ({ service, store }) =>
        Effect.gen(function* () {
          yield* service.rebuild({ runId: RUN_ID }, unchanged);
          yield* harness.reached(
            (current) => current.step === "decide" && current.status === "waiting",
          );
          const rebuilt = yield* store.get(RUN_ID);
          expect(rebuilt.activity.at(-1)?.text).toContain("no saved rules result");
          expect(NodeFS.existsSync(NodePath.join(fixture.folder, "untracked.txt"))).toBe(false);
          expect(git(fixture.checkout, "rev-parse", `keep-${second.slice(0, 7)}`)).toBe(second);
          expect(git(fixture.checkout, "rev-list", "--parents", "-n", "1", second)).toContain(
            first,
          );
          expect(
            gitSucceeds(
              fixture.checkout,
              "show-ref",
              "--verify",
              "--quiet",
              `refs/upstream-sync-run/${RUN_ID}/kept`,
            ),
          ).toBe(false);
        }),
    });
    yield* harness.asidesGone;
  }),
);

it.live("a failed prepare followed by rebuild does not revert upstream", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const harness = yield* makeHarness(fixture);
    const { run } = committedRebuild(fixture);
    const prepareFails = yield* Ref.make(true);
    yield* seed(harness, run);
    yield* serve(fixture, harness, {
      realRules: true,
      prepareFails,
      body: ({ service, store }) =>
        Effect.gen(function* () {
          yield* service.rebuild({ runId: RUN_ID }, unchanged);
          yield* harness.reached((current) => current.status === "stopped");
          expect((yield* store.get(RUN_ID)).stop?.lines).toContain("injected prepare failure");

          yield* Ref.set(prepareFails, false);
          yield* service.rebuild({ runId: RUN_ID }, unchanged);
          yield* harness.reached(
            (current) => current.step === "decide" && current.status === "waiting",
          );
          expect(NodeFS.readFileSync(NodePath.join(fixture.folder, "upstream.txt"), "utf8")).toBe(
            "release\n",
          );
        }),
    });
    yield* harness.asidesGone;
  }),
);

it.live("a service rebuild leaves a binary conflict open with KEPT preserved", () =>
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
          yield* harness.reached(
            (current) => current.step === "decide" && current.status === "waiting",
          );
          const decided = yield* store.get(RUN_ID);
          NodeFS.writeFileSync(NodePath.join(fixture.folder, "binary.dat"), "base\0binary");
          git(fixture.folder, "add", "binary.dat");
          yield* KeptWork.saveRules(decided).pipe(
            Effect.provide(harness.layerFor(harness.defaults)),
          );
          NodeFS.writeFileSync(NodePath.join(fixture.folder, "binary.dat"), "user\0binary");
          yield* KeptWork.saveKept(decided).pipe(
            Effect.provide(harness.layerFor(harness.defaults)),
          );

          NodeFS.writeFileSync(NodePath.join(fixture.checkout, "binary.dat"), "ours\0binary");
          git(fixture.checkout, "add", "binary.dat");
          git(fixture.checkout, "commit", "--quiet", "-m", "binary on main");
          git(fixture.checkout, "update-ref", "refs/remotes/origin/main", "HEAD");
          yield* store.change(RUN_ID, {}, (current) => ({
            ...current,
            status: "stopped",
            stop: { step: "rules", code: "git", lines: [], action: "rebuild", hasOutput: false },
          }));
          yield* service.rebuild({ runId: RUN_ID }, unchanged);
          yield* harness.reached(
            (current) => current.step === "decide" && current.status === "waiting",
          );
          expect(git(fixture.folder, "diff", "--name-only", "--diff-filter=U")).toBe("binary.dat");
          expect(
            gitSucceeds(
              fixture.checkout,
              "show-ref",
              "--verify",
              "--quiet",
              `refs/upstream-sync-run/${RUN_ID}/kept`,
            ),
          ).toBe(true);
        }),
    });
    yield* harness.asidesGone;
  }),
);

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
                expect(refused.stop?.lines.join("\n")).toContain(`git branch keep-1 ${userSha}`);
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

it.live("a rebuild cut off while moving back continues through the real rules", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const harness = yield* makeHarness(fixture);
    const { run } = committedRebuild(fixture);
    const stats = NodeFS.statSync(fixture.folder, { bigint: true });
    const aside = `${fixture.folder}.removing-abc123`;
    assertInside(fixture, aside);
    NodeFS.mkdirSync(aside);
    for (const name of NodeFS.readdirSync(fixture.folder)) {
      NodeFS.renameSync(NodePath.join(fixture.folder, name), NodePath.join(aside, name));
    }
    NodeFS.writeFileSync(
      NodePath.join(adminFolder(fixture), "upstream-merge-folder-identity"),
      JSON.stringify({
        device: stats.dev.toString(),
        fileId: stats.ino.toString(),
        createdAtNs: stats.birthtimeNs.toString(),
      }),
    );
    yield* seed(harness, run);
    yield* serve(fixture, harness, {
      realRules: true,
      body: ({ service }) =>
        Effect.gen(function* () {
          yield* service.rebuild({ runId: RUN_ID }, unchanged);
          const result = yield* Effect.raceFirst(
            harness
              .reached((current) => current.step === "decide" && current.status === "waiting")
              .pipe(Effect.as("decide" as const)),
            harness
              .reached((current) => current.status === "stopped")
              .pipe(Effect.as("stopped" as const)),
          );
          expect(result).toBe("decide");
        }),
    });
    yield* harness.asidesGone;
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
