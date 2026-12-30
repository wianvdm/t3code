import { describe, expect, it } from "@effect/vitest";
import { type PullRequestActionInput, ProjectId } from "@t3tools/contracts";
import {
  type Check,
  MergeFailure,
  type Run,
  type Ship,
  Status,
  Step,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import { isImportantActivity } from "@t3tools/plusplus/upstreamMergeActivity";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import { GitManager, GitVcsDriver, ProcessRunner, PullRequestService } from "../facade.server.ts";
import {
  type ChecksReading,
  type Observation,
  type PullRequestReading,
  type Reading,
  RepositoryReader,
  REQUIRED_CHECKS,
} from "./facts.ts";
import { MergeConfig } from "./mergeConfig.ts";
import { RunStore, ShipModule } from "./modules.ts";
import { pullRequestBody } from "./pullRequestBody.ts";
import { applyOutcome, createRun } from "./runMachine.ts";
import * as ShipLayer from "./ship.ts";

const BASE = "b".repeat(40);
const UPSTREAM = "a".repeat(40);
const COMMIT = "c".repeat(40);
const OTHER = "d".repeat(40);
const BRANCH = "sync/upstream-v1.2.0";
/** Where the test clock starts. */
const CLOCK_START = "1970-01-01T00:00:00.000Z";
const STAGES: ReadonlyArray<Ship["stage"]> = [
  "push",
  "open-pr",
  "ci",
  "ci-failed",
  "push-fix",
  "pr-closed",
  "main-moved",
  "ready",
];
const STATUSES = Status.literals.filter((status) => status !== "closed");

const runAt = (ship: Partial<Ship> & Pick<Ship, "stage">): Run => ({
  ...createRun({
    runId: "run-1",
    projectId: ProjectId.make("project-1"),
    forkCheckoutPath: "/fork",
    tag: "v1.2.0",
    release: { state: "ready", attention: "new", skipped: [] },
    pins: { baseSha: BASE, upstreamSha: UPSTREAM, mergeBaseSha: BASE },
    now: CLOCK_START,
  }),
  step: "ship",
  status: "waiting",
  commit: { sha: COMMIT, parents: [BASE, UPSTREAM], tree: "tree" },
  checks: { state: "passed", results: [] },
  ship: { requiredChecks: [], ...ship },
});

const pullRequest = (change: Partial<PullRequestReading> = {}): PullRequestReading => ({
  number: 7,
  url: "https://example.invalid/pull/7",
  state: "open",
  headSha: COMMIT,
  conflicting: false,
  createdAt: "2026-12-28T00:00:00.000Z",
  mergedAt: null,
  mergeCommitSha: null,
  labels: ["upstream-sync"],
  ...change,
});

const check = (label: string, state: Check["state"]): Check => ({
  id: label.toLowerCase().replaceAll(" ", "-"),
  label,
  state,
  url: `https://example.invalid/${label}`,
  findings: [],
});

const checksOf = (states: Partial<Record<string, Check["state"]>> = {}): ChecksReading => ({
  headSha: COMMIT,
  required: REQUIRED_CHECKS.map((name) => check(name, states[name] ?? "passed")),
  otherFailed: [],
});

const forgeResult: Check = {
  id: "workflow-forge",
  label: "Workflows disabled on GitHub",
  state: "passed",
  findings: [{ message: "Disable it.", userOnly: true }],
};

/** `silent` reports success although the remote took nothing. */
type Answer = "ok" | "lost" | "refused" | "silent";

interface World {
  run: Run;
  saves: number;
  saveFails: boolean;
  remote: string | null;
  pullRequest: PullRequestReading | null;
  checks: ChecksReading | null;
  upstreamInBase: boolean;
  mergeCommitInBase: boolean;
  baseSha: string;
  tagSha: string | null;
  unknown: Set<keyof Observation>;
  answer: Answer;
  isFork: boolean;
  pushRemote: string | null;
  /** The labels of a pull request that the fake creates. */
  createdLabels: ReadonlyArray<string>;
  /** The local merge commit, where it is not the run's. */
  localSha: string | null;
  /** The local branch no longer points at a merge of the pins. */
  localGone: boolean;
  /** The local branch of the run does not exist. */
  branchMissing: boolean;
  landedWithoutMerge: boolean;
  logDelay: Duration.Input | null;
  logsOpen: number;
  logsPeak: number;
  /** What a remote says when it does not answer well. */
  reason: string;
  trackFails: boolean;
  /** Git's view of the merge folder, where it differs from a pushed branch. */
  folder: { branch?: string; upstreamRef?: string; aheadCount?: number };
  moveOnCreate: boolean;
  body: string;
  updateFails: boolean;
  log: string;
  logReads: number;
  /** Calls that write to a remote. */
  writes: Array<string>;
  /** Every call of `runAction`, also one that it refuses. */
  actions: Array<PullRequestActionInput>;
  localWrites: Array<string>;
  pushArgs: Array<ReadonlyArray<string>>;
}

const OLD = "e".repeat(40);

/** The description of the pull request for the merge commit `sha`. */
const recordOf = (sha: string) =>
  pullRequestBody({
    ...runAt({ stage: "push-fix" }),
    commit: { sha, parents: [BASE, UPSTREAM], tree: "tree" },
  });

const worldOf = (run: Run, change: Partial<World> = {}): World => ({
  run,
  saves: 0,
  saveFails: false,
  remote: null,
  pullRequest: null,
  checks: null,
  upstreamInBase: false,
  mergeCommitInBase: false,
  baseSha: BASE,
  tagSha: null,
  unknown: new Set(),
  answer: "ok",
  isFork: true,
  pushRemote: null,
  createdLabels: ["upstream-sync"],
  localSha: null,
  localGone: false,
  branchMissing: false,
  landedWithoutMerge: false,
  logDelay: null,
  logsOpen: 0,
  logsPeak: 0,
  reason: "",
  trackFails: false,
  folder: {},
  moveOnCreate: false,
  body: "",
  updateFails: false,
  log: "",
  logReads: 0,
  writes: [],
  actions: [],
  localWrites: [],
  pushArgs: [],
  ...change,
});

const localCommitOf = (world: World, run: Run) => {
  if (world.localGone) return null;
  if (world.localSha === null) return run.commit ?? null;
  return { ...run.commit!, sha: world.localSha };
};

const observationOf = (world: World, run: Run): Observation => {
  const reading = <A>(name: keyof Observation, value: A): Reading<A> =>
    world.unknown.has(name) ? { known: false, reason: "offline" } : { known: true, value };
  return {
    localCommit: reading("localCommit", localCommitOf(world, run)),
    remoteSha: reading("remoteSha", world.remote),
    baseSha: reading("baseSha", world.baseSha),
    upstreamInBase: reading("upstreamInBase", world.upstreamInBase),
    commitInBase: reading("commitInBase", world.upstreamInBase),
    landedWithoutMerge: reading("landedWithoutMerge", world.landedWithoutMerge),
    pullRequest: reading("pullRequest", world.pullRequest),
    checks: reading("checks", world.checks),
    upstreamTagSha: world.tagSha === null ? null : reading("upstreamTagSha", world.tagSha),
  };
};

/** The remote takes the write unless it refuses, and a lost answer fails after it did. */
const remoteWrite = (world: World, name: string, apply: () => void) =>
  Effect.suspend(() => {
    world.writes.push(name);
    if (world.answer === "ok" || world.answer === "lost") apply();
    return world.answer === "ok" || world.answer === "silent"
      ? Effect.void
      : Effect.fail({
          message: `${name} ${world.answer} by https://user:token@example.invalid ${world.reason}`,
        });
  });

const gitResult = (exitCode: number, stderr = "") => ({
  exitCode: ChildProcessSpawner.ExitCode(exitCode),
  stdout: "",
  stderr,
  stdoutTruncated: false,
  stderrTruncated: false,
});

const gitExecute = (world: World, args: ReadonlyArray<string>) => {
  if (args[0] === "update-ref") {
    world.localWrites.push("update-ref");
    return Effect.succeed(gitResult(0));
  }
  if (args[0] === "rev-parse") return Effect.succeed(gitResult(world.branchMissing ? 1 : 0));
  if (args.includes("merge-base")) {
    return Effect.succeed(gitResult(world.mergeCommitInBase ? 0 : 1));
  }
  if (args[0] !== "push") return Effect.die(`unexpected git ${args.join(" ")}`);
  world.pushArgs.push(args);
  return remoteWrite(world, "push", () => {
    world.remote = COMMIT;
  }).pipe(
    Effect.as(gitResult(0)),
    Effect.catch((failure) => Effect.succeed(gitResult(1, `fatal: ${failure.message}`))),
  );
};

/** A method that a fake does not define is not there to call, so the test dies. */
const fakeOf = <Id, Shape extends object>(
  service: Context.Key<Id, Shape>,
  methods: Partial<Shape>,
) => Layer.succeed(service, methods as Shape);

const storeFake = (world: World) =>
  fakeOf(RunStore, {
    change: (_runId, allowed, f) =>
      Effect.suspend(() => {
        if (world.saveFails) {
          return Effect.fail(new MergeFailure({ code: "save_failed", message: "disk full" }));
        }
        const stepAllowed = allowed.step?.includes(world.run.step) ?? true;
        const statusAllowed = allowed.status?.includes(world.run.status) ?? true;
        if (!stepAllowed || !statusAllowed) {
          return Effect.fail(new MergeFailure({ code: "invalid_state", message: "not allowed" }));
        }
        world.saves += 1;
        world.run = { ...f(world.run), revision: world.run.revision + 1 };
        return Effect.succeed(world.run);
      }),
  });

const readerFake = (world: World) =>
  Layer.succeed(RepositoryReader, {
    observe: (run) => Effect.sync(() => observationOf(world, run)),
    requireFork: () =>
      world.isFork
        ? Effect.void
        : Effect.fail(new MergeFailure({ code: "operation_failed", message: "not the fork" })),
  });

const gitFake = (world: World) =>
  fakeOf(GitVcsDriver.GitVcsDriver, {
    execute: ({ args }) => gitExecute(world, args),
    setBranchUpstream: () =>
      world.trackFails
        ? Effect.fail({ message: "config is locked" } as never)
        : Effect.sync(() => void world.localWrites.push("upstream")),
    statusDetails: () =>
      Effect.succeed({
        branch: BRANCH,
        upstreamRef: `origin/${BRANCH}`,
        aheadCount: 0,
        ...world.folder,
      } as never),
    resolvePushTarget: () =>
      Effect.succeed(
        world.pushRemote === null
          ? null
          : { remoteName: world.pushRemote, branchName: BRANCH, viaPushRemote: true },
      ),
    readConfigValue: () => Effect.succeed(world.pushRemote),
  });

const gitManagerFake = (world: World) =>
  fakeOf(GitManager.GitManager, {
    createPullRequest: () =>
      remoteWrite(world, "create", () => {
        world.pullRequest = pullRequest({ labels: world.createdLabels });
        if (world.moveOnCreate) world.remote = OTHER;
      }).pipe(
        Effect.map(() => ({ labelsAdded: true }) as never),
        Effect.mapError((failure) => failure as never),
      ),
  });

const pullRequestFake = (world: World) =>
  fakeOf(PullRequestService.PullRequestService, {
    runAction: (input) =>
      Effect.suspend(() => {
        world.actions.push(input);
        const { action, mergeMethod, expectedHeadSha } = input;
        if (action !== "merge" || mergeMethod !== "merge" || expectedHeadSha !== COMMIT) {
          return Effect.fail({ message: `${action} is not the merge of this run` } as never);
        }
        return remoteWrite(world, "merge", () => {
          world.upstreamInBase = true;
          world.pullRequest = pullRequest({ state: "merged" });
        }).pipe(
          Effect.as(undefined),
          Effect.mapError((failure) => failure as never),
        );
      }),
    invalidate: () => Effect.void,
    detail: () => Effect.sync(() => ({ body: world.body }) as never),
    update: ({ body }) =>
      Effect.suspend(() => {
        world.writes.push("update");
        if (world.updateFails) return Effect.fail({ message: "GitHub is down" } as never);
        world.body = body!;
        return Effect.void;
      }),
    checkLogs: ({ check: name }) =>
      Effect.gen(function* () {
        world.logReads += 1;
        world.logsOpen += 1;
        world.logsPeak = Math.max(world.logsPeak, world.logsOpen);
        if (world.logDelay !== null) yield* Effect.sleep(world.logDelay);
        world.logsOpen -= 1;
        return [{ name: name ?? "", url: null, log: world.log, truncated: false, detail: null }];
      }),
  });

const layerFor = (world: World) =>
  ShipLayer.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        storeFake(world),
        readerFake(world),
        Layer.succeed(MergeConfig, { tag: null, baseBranch: "main", error: null }),
        gitFake(world),
        gitManagerFake(world),
        pullRequestFake(world),
        fakeOf(ProcessRunner.ProcessRunner, {
          run: () => Effect.die("Unexpected process in ship test"),
        }),
        FileSystem.layerNoop({}),
        Path.layer,
      ),
    ),
  );

const withShip = <A, E>(world: World, use: (ship: ShipModule["Service"]) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    return yield* use(yield* ShipModule);
  }).pipe(Effect.provide(layerFor(world)));

/** Passes the pauses between the reads after a merge. */
const settle = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(effect);
    yield* TestClock.adjust("1 minute");
    return yield* Fiber.join(fiber);
  });

const refresh = (world: World) => withShip(world, (ship) => ship.refresh(world.run));

/** The lines that count only for the step the run is in, as the merge page picks them. */
const stepLines = ({ activity, stepStartedAt }: Run) =>
  activity
    .filter(({ at, text }) => isImportantActivity(text) === "step" && at >= stepStartedAt)
    .map(({ text }) => text);

const LABEL_LINE =
  "The pull request has no upstream-sync label. Run: gh pr edit 7 -R WianVDM/t3code --add-label upstream-sync";
const FOREIGN_MERGE_LINE = `Origin has merge commit ${OTHER} that this folder does not have. This run will not move the local branch to take it over.`;

const readyShip = { stage: "ready", pushedSha: COMMIT, prNumber: 7 } as const;

const readyWorld = (change: Partial<World> = {}) =>
  worldOf(runAt(readyShip), {
    remote: COMMIT,
    pullRequest: pullRequest(),
    checks: checksOf(),
    ...change,
  });

const COMMANDS = [
  {
    name: "push",
    write: "push",
    world: () => worldOf(runAt({ stage: "push" })),
    call: (ship: ShipModule["Service"], run: Run) => ship.push(run, COMMIT),
    unread: "remoteSha",
    after: { step: "ship", stage: "open-pr" },
  },
  {
    name: "openPullRequest",
    write: "create",
    world: () => worldOf(runAt({ stage: "open-pr", pushedSha: COMMIT }), { remote: COMMIT }),
    call: (ship: ShipModule["Service"], run: Run) => ship.openPullRequest(run),
    unread: "pullRequest",
    after: { step: "ship", stage: "ci" },
  },
  {
    name: "merge",
    write: "merge",
    world: () => readyWorld(),
    call: (ship: ShipModule["Service"], run: Run) => ship.merge(run, COMMIT),
    unread: "checks",
    after: { step: "land", stage: "ready" },
  },
] as const;

const command = (world: World, of: (typeof COMMANDS)[number]) =>
  settle(withShip(world, (ship) => of.call(ship, world.run)));

const failureOf = (world: World, of: (typeof COMMANDS)[number]) =>
  settle(Effect.flip(withShip(world, (ship) => of.call(ship, world.run))));

describe("refresh", () => {
  it.effect("never writes to a remote, in any step, status or stage", () =>
    Effect.gen(function* () {
      const readings = [
        null,
        pullRequest(),
        pullRequest({ conflicting: true }),
        pullRequest({ state: "closed" }),
        pullRequest({ state: "merged", mergeCommitSha: OTHER }),
      ];
      const shipped = [COMMIT, OTHER, undefined].flatMap((pushedSha) =>
        [null, COMMIT, OTHER].flatMap((remote) =>
          readings.map((reading) => ({ pushedSha, remote, reading })),
        ),
      );
      const requiredChecks = [
        checksOf({ Check: "failed" }),
        checksOf({ Check: "running" }),
        checksOf(),
      ];
      // Only a run that waits in step `ship` reads the checks.
      const positions = Step.literals.flatMap((step) =>
        STATUSES.flatMap((status) => {
          const isShipping = step === "ship" && status === "waiting";
          const checks = isShipping ? requiredChecks : requiredChecks.slice(0, 1);
          return STAGES.flatMap((stage) =>
            checks.map((reading) => ({ step, status, stage, checks: reading })),
          );
        }),
      );
      // A record of an older commit, which a rewrite of the description would replace.
      const world = worldOf(runAt({ stage: "push" }), {
        mergeCommitInBase: true,
        body: recordOf(OLD),
      });
      const ship = yield* Effect.provide(ShipModule, layerFor(world));
      for (const { step, status, stage, checks } of positions) {
        for (const { pushedSha, remote, reading } of shipped) {
          const pushed = pushedSha === undefined ? {} : { pushedSha };
          world.run = { ...runAt({ stage, prNumber: 7, ...pushed }), step, status };
          world.remote = remote;
          world.pullRequest = reading;
          world.checks = checks;
          yield* ship.refresh(world.run);
        }
      }
      expect(world.writes).toEqual([]);
      expect(world.actions).toEqual([]);
      expect(world.localWrites).toEqual([]);
    }),
  );

  it.effect("saves nothing when nothing changed", () =>
    Effect.gen(function* () {
      const world = worldOf(runAt({ stage: "push" }), {
        remote: COMMIT,
        pullRequest: pullRequest(),
        checks: checksOf({ Check: "failed" }),
        log: "##[error]broken",
      });
      yield* refresh(world);
      const saved = world.run;
      expect(yield* refresh(world)).toBe(saved);
      expect(world.saves).toBe(1);
      expect(world.logReads).toBe(1);
    }),
  );

  it.effect("lands from any waiting step with facts computed from the finished run", () =>
    Effect.gen(function* () {
      const pending = runAt({ stage: "push" });
      const { commit: _commit, ...withoutCommit } = pending;
      const world = worldOf(
        { ...withoutCommit, step: "checks", status: "waiting" },
        {
          localSha: COMMIT,
          remote: COMMIT,
          pullRequest: pullRequest(),
          checks: checksOf(),
          upstreamInBase: true,
        },
      );
      yield* refresh(world);
      expect(world.run).toMatchObject({ step: "land", status: "done", outside: true });
      expect(Object.values(world.run.facts).map((fact) => fact.state)).toEqual(
        Array(7).fill("yes"),
      );
      expect(world.writes).toEqual([]);
    }),
  );

  it.effect("is ready only with every required check passed on the pushed head", () =>
    Effect.gen(function* () {
      const stageFor = (checks: ChecksReading | null, stage: Ship["stage"] = "ci") =>
        Effect.gen(function* () {
          const world = worldOf(runAt({ stage, pushedSha: COMMIT }), {
            remote: COMMIT,
            pullRequest: pullRequest(),
            checks,
          });
          yield* refresh(world);
          return world.run.ship!.stage;
        });
      expect(yield* stageFor(checksOf())).toBe("ready");
      expect(yield* stageFor(checksOf({ "Fork Boundaries": "skipped" }))).toBe("ci-failed");
      expect(yield* stageFor(checksOf({ Check: "failed" }))).toBe("ci-failed");
      expect(yield* stageFor(checksOf({ Check: "running" }))).toBe("ci");
      const missing = { ...checksOf(), required: checksOf().required.slice(1) };
      expect(yield* stageFor(missing, "ready")).toBe("ci");
      expect(yield* stageFor({ ...checksOf(), headSha: OTHER }, "ready")).toBe("ci");
      expect(yield* stageFor(null, "ready")).toBe("ci");
    }),
  );

  it.effect("leaves a ready run with what the merge page needs to offer the merge", () =>
    Effect.gen(function* () {
      const world = readyWorld();
      world.run = runAt({ stage: "ci", pushedSha: COMMIT });
      yield* refresh(world);
      const { ship, commit } = world.run;
      expect(ship!.stage).toBe("ready");
      expect(ship!.pushedSha).toBe(commit!.sha);
      expect(ship!.requiredChecks.map(({ label, state }) => [label, state])).toEqual([
        ["Check", "passed"],
        ["Agent context budget", "passed"],
        ["Fork Boundaries", "passed"],
      ]);
    }),
  );

  it.effect("keeps the workflow finding with the three checks of a ready head", () =>
    Effect.gen(function* () {
      const world = readyWorld();
      world.run = {
        ...runAt({ stage: "ci", pushedSha: COMMIT }),
        checks: { state: "passed", results: [forgeResult] },
      };
      yield* refresh(world);
      expect(world.run.ship!.requiredChecks.map((each) => each.label)).toEqual([
        forgeResult.label,
        ...REQUIRED_CHECKS,
      ]);
    }),
  );

  it.effect("follows the pull request: conflict, closed and reopened", () =>
    Effect.gen(function* () {
      const world = readyWorld({ pullRequest: pullRequest({ conflicting: true }) });
      yield* refresh(world);
      expect(world.run.ship!.stage).toBe("main-moved");

      world.pullRequest = pullRequest({ state: "closed" });
      yield* refresh(world);
      expect(world.run.ship!.stage).toBe("pr-closed");

      world.pullRequest = pullRequest();
      world.checks = checksOf({ Check: "running" });
      yield* refresh(world);
      expect(world.run.ship!.stage).toBe("ci");
    }),
  );

  it.effect("never calls a squash merge done", () =>
    Effect.gen(function* () {
      const squashed = pullRequest({ state: "merged", mergeCommitSha: OTHER });
      const world = readyWorld({ pullRequest: squashed, mergeCommitInBase: true });
      yield* refresh(world);
      yield* refresh(world);
      expect(world.run.status).toBe("waiting");
      expect(world.run.ship).toMatchObject({ stage: "pr-closed" });
      expect(world.run.ship).not.toHaveProperty("mergedAt");
      expect(world.run.activity).toHaveLength(1);
      expect(world.run.activity[0]!.text).toContain("squashed");
    }),
  );

  it.effect("goes back to push or push-fix when origin lost the commit", () =>
    Effect.gen(function* () {
      const gone = readyWorld({ remote: null });
      yield* refresh(gone);
      expect(gone.run.ship).toMatchObject({ stage: "push", requiredChecks: [] });
      expect(gone.run.ship).not.toHaveProperty("pushedSha");

      const older = worldOf(runAt({ stage: "ci", pushedSha: OTHER }), { remote: OTHER });
      yield* refresh(older);
      expect(older.run.ship!.stage).toBe("push-fix");

      const foreign = readyWorld({ remote: OTHER });
      yield* refresh(foreign);
      yield* refresh(foreign);
      expect(foreign.run.ship!.stage).toBe("push-fix");
      expect(foreign.run.activity).toHaveLength(1);

      // Without the local commit the outside merge says nothing, so this line does.
      const unread = readyWorld({ remote: OTHER, unknown: new Set(["localCommit"]) });
      yield* refresh(unread);
      expect(stepLines(unread.run)).toEqual([
        `origin/${BRANCH} is at ${OTHER}, which this merge did not push.`,
      ]);
    }),
  );

  it.effect("says a line that counts for one step once in every step it is true in", () =>
    Effect.gen(function* () {
      const world = readyWorld({ remote: OTHER });
      yield* refresh(world);
      yield* refresh(world);
      expect(stepLines(world.run)).toEqual([FOREIGN_MERGE_LINE]);

      yield* TestClock.adjust("1 second");
      const next = { next: "checks", status: "waiting" } as const;
      world.run = applyOutcome(world.run, next, "1970-01-01T00:00:01.000Z");
      expect(stepLines(world.run)).toEqual([]);
      yield* refresh(world);
      yield* refresh(world);
      expect(stepLines(world.run)).toEqual([FOREIGN_MERGE_LINE]);
      expect(world.run.activity).toHaveLength(2);
    }),
  );

  it.effect("says that a squash is not done in every step until the run is done", () =>
    Effect.gen(function* () {
      const line =
        "Release content landed in the base by squash or rebase; git does not know the release as merged, so this run is not done.";
      const world = readyWorld({ landedWithoutMerge: true });
      yield* refresh(world);
      expect(stepLines(world.run)).toEqual([line]);

      yield* TestClock.adjust("1 second");
      const next = { next: "checks", status: "waiting" } as const;
      world.run = applyOutcome(world.run, next, "1970-01-01T00:00:01.000Z");
      yield* refresh(world);
      expect(stepLines(world.run)).toEqual([line]);

      yield* TestClock.adjust("1 second");
      world.landedWithoutMerge = false;
      world.upstreamInBase = true;
      yield* refresh(world);
      expect(world.run.status).toBe("done");
      expect(stepLines(world.run)).toEqual([]);
      expect(
        world.run.activity.filter(({ text }) => isImportantActivity(text) === "always"),
      ).toEqual([]);
    }),
  );

  it.effect.each<{ name: string; ship: Ship; step: Step; outside?: true }>([
    {
      name: "a commit the app never pushed",
      ship: { stage: "push", requiredChecks: [] },
      step: "ship",
      outside: true,
    },
    {
      name: "a commit made after the last push of the app",
      ship: { stage: "push-fix", pushedSha: OLD, prNumber: 7, requiredChecks: [] },
      step: "ship",
      outside: true,
    },
    {
      name: "the pushed commit, merged on GitHub",
      ship: { ...readyShip, requiredChecks: [] },
      step: "ship",
    },
    {
      name: "the pushed commit, merged on GitHub during a fix",
      ship: { ...readyShip, stage: "ci-failed", requiredChecks: [] },
      step: "checks",
    },
  ])("knows whose merge $name is", ({ ship, step, outside }) =>
    Effect.gen(function* () {
      const world = readyWorld({ upstreamInBase: true });
      world.run = { ...runAt(ship), step };
      yield* refresh(world);
      expect(world.run).toMatchObject({ step: "land", status: "done" });
      expect(world.run.outside).toBe(outside);
    }),
  );

  it.effect("does not call the merge of the app itself outside", () =>
    Effect.gen(function* () {
      const world = readyWorld();
      yield* settle(withShip(world, (ship) => ship.merge(world.run, COMMIT)));
      expect(world.writes).toEqual(["merge"]);
      expect(world.run).toMatchObject({ step: "land", status: "done" });
      expect(world.run.outside).toBeUndefined();
    }),
  );

  it.effect("writes one line for each moved pin over many refreshes", () =>
    Effect.gen(function* () {
      const world = readyWorld({ baseSha: OTHER, tagSha: OTHER });
      yield* refresh(world);
      world.baseSha = COMMIT;
      yield* refresh(world);
      yield* refresh(world);
      const texts = world.run.activity.map((entry) => entry.text);
      expect(texts).toHaveLength(2);
      expect(texts[0]).toContain(BASE);
      expect(texts[1]).toBe(`The upstream tag v1.2.0 no longer points at ${UPSTREAM}.`);
      expect(texts.map(isImportantActivity)).toEqual([null, "always"]);
    }),
  );

  it.effect("keeps a failed CI while the local checks have not passed", () =>
    Effect.gen(function* () {
      const world = readyWorld();
      world.run = {
        ...runAt({
          stage: "ci-failed",
          pushedSha: COMMIT,
          requiredChecks: [{ ...check("Check", "failed"), findings: [{ message: "broken" }] }],
        }),
        checks: { state: "not-run", results: [] },
      };
      yield* refresh(world);
      expect(world.run.ship!.stage).toBe("ci-failed");
      expect(world.run.ship!.requiredChecks[0]!.findings).toEqual([{ message: "broken" }]);
    }),
  );

  it.effect("reads the annotations of a failed check from its log", () =>
    Effect.gen(function* () {
      const world = readyWorld({
        checks: checksOf({ Check: "failed" }),
        log: [
          "2026-12-28T00:00:00.0000000Z ##[error]::error file=src/a.ts,line=3,col=1::Type is wrong",
          "2026-12-28T00:00:01.0000000Z ##[error]Process completed with exit code 1.",
        ].join("\n"),
      });
      yield* refresh(world);
      const failed = world.run.ship!.requiredChecks.find((each) => each.label === "Check");
      expect(failed!.findings).toEqual([{ message: "Type is wrong", path: "src/a.ts", line: 3 }]);
    }),
  );

  it.effect("offers only the label for agent context growth", () =>
    Effect.gen(function* () {
      const world = readyWorld({
        checks: checksOf({ "Agent context budget": "failed" }),
        log: "##[error]Agent context grew compared to main",
      });
      yield* refresh(world);
      const failed = world.run.ship!.requiredChecks.find(
        (each) => each.label === "Agent context budget",
      );
      expect(failed!.findings).toHaveLength(1);
      expect(failed!.findings[0]).toMatchObject({
        userOnly: true,
        commands: ["gh pr edit 7 -R WianVDM/t3code --add-label agent-context-increase"],
      });
    }),
  );
});

describe("commands", () => {
  it.effect("reuse an already pushed branch and an open pull request without a write", () =>
    Effect.gen(function* () {
      const pushed = worldOf(runAt({ stage: "push" }), { remote: COMMIT });
      yield* withShip(pushed, (ship) => ship.push(pushed.run, COMMIT));
      expect(pushed.writes).toEqual([]);
      expect(pushed.run.ship).toMatchObject({ stage: "open-pr", pushedSha: COMMIT });

      const opened = worldOf(runAt({ stage: "open-pr" }), {
        remote: COMMIT,
        pullRequest: pullRequest(),
      });
      yield* withShip(opened, (ship) => ship.openPullRequest(opened.run));
      expect(opened.writes).toEqual([]);
      expect(opened.run.ship).toMatchObject({ stage: "ci", prNumber: 7 });
    }),
  );

  describe.each(COMMANDS)("$name", (each) => {
    const expectDone = (world: World) => {
      expect(world.writes).toEqual([each.write]);
      expect(world.run.step).toBe(each.after.step);
      expect(world.run.ship!.stage).toBe(each.after.stage);
    };

    it.effect("writes once, also when repeated", () =>
      Effect.gen(function* () {
        const world = each.world();
        yield* command(world, each);
        yield* Effect.exit(command(world, each));
        expectDone(world);
      }),
    );

    it.effect("succeeds when the remote took the write and the answer was lost", () =>
      Effect.gen(function* () {
        const world = { ...each.world(), answer: "lost" as const };
        yield* command(world, each);
        expectDone(world);
      }),
    );

    it.effect("keeps the stage and says why when the remote refused", () =>
      Effect.gen(function* () {
        const world = { ...each.world(), answer: "refused" as const };
        const stage = world.run.ship!.stage;
        const failure = yield* failureOf(world, each);
        expect(failure).toMatchObject({ code: "operation_failed" });
        expect(failure.message).toContain(`${each.write} refused by https://example.invalid`);
        expect(world.run.ship!.stage).toBe(stage);
        expect(world.writes).toEqual([each.write]);
      }),
    );

    it.effect("writes nothing more after a save that failed", () =>
      Effect.gen(function* () {
        const world = { ...each.world(), saveFails: true };
        expect(yield* failureOf(world, each)).toMatchObject({ code: "save_failed" });
        world.saveFails = false;
        yield* command(world, each);
        expectDone(world);
      }),
    );

    it.effect("refuses on a reading it needs and does not have", () =>
      Effect.gen(function* () {
        const world = { ...each.world(), unknown: new Set([each.unread]) };
        expect(yield* failureOf(world, each)).toMatchObject({ code: "operation_failed" });
        expect(world.writes).toEqual([]);
      }),
    );

    it.effect("refuses a target that is not the fork", () =>
      Effect.gen(function* () {
        const world = { ...each.world(), isFork: false };
        expect(yield* failureOf(world, each)).toMatchObject({ message: "not the fork" });
        expect(world.writes).toEqual([]);
      }),
    );
  });

  const pushArgs = (lease: string) => [
    "push",
    "--no-verify",
    "--porcelain",
    "--no-follow-tags",
    "--recurse-submodules=no",
    `--force-with-lease=refs/heads/${BRANCH}:${lease}`,
    "origin",
    `${COMMIT}:refs/heads/${BRANCH}`,
  ];

  it.effect("pushes the exact commit under the lease of what it pushed before", () =>
    Effect.gen(function* () {
      const first = worldOf(runAt({ stage: "push" }));
      yield* withShip(first, (ship) => ship.push(first.run, COMMIT));
      expect(first.pushArgs).toEqual([pushArgs("")]);

      const fix = worldOf(runAt({ stage: "push-fix", pushedSha: OTHER }), { remote: OTHER });
      yield* withShip(fix, (ship) => ship.push(fix.run, COMMIT));
      expect(fix.pushArgs).toEqual([pushArgs(OTHER)]);
    }),
  );

  it.effect("fails a push that exits 0 while origin does not show the commit", () =>
    Effect.gen(function* () {
      const world = worldOf(runAt({ stage: "push" }), { answer: "silent" });
      const failure = yield* Effect.flip(withShip(world, (ship) => ship.push(world.run, COMMIT)));
      expect(failure.code).toBe("operation_failed");
      expect(failure.message).toContain(`does not show ${COMMIT}`);
      expect(world.run.ship).toMatchObject({ stage: "push" });
      expect(world.run.ship).not.toHaveProperty("pushedSha");
    }),
  );

  it.effect("does not push over a commit that this merge did not push", () =>
    Effect.gen(function* () {
      const world = worldOf(runAt({ stage: "push" }), { remote: OTHER });
      const failure = yield* Effect.flip(withShip(world, (ship) => ship.push(world.run, COMMIT)));
      expect(failure.message).toContain(OTHER);
      expect(failure.message).toContain("Nothing was pushed");
      expect(world.writes).toEqual([]);
    }),
  );

  it.effect("keeps the workflow finding beside the next stage after a push", () =>
    Effect.gen(function* () {
      const world = worldOf({
        ...runAt({ stage: "push" }),
        checks: { state: "passed", results: [forgeResult] },
      });
      yield* withShip(world, (ship) => ship.push(world.run, COMMIT));
      expect(world.run.ship!.requiredChecks).toEqual([forgeResult]);
    }),
  );

  it.effect("does not open a pull request when that would push elsewhere", () =>
    Effect.gen(function* () {
      const world = worldOf(runAt({ stage: "open-pr" }), { remote: COMMIT, pushRemote: "other" });
      const failure = yield* Effect.flip(
        withShip(world, (ship) => ship.openPullRequest(world.run)),
      );
      expect(failure.message).toContain("pushRemote");
      expect(world.writes).toEqual([]);
    }),
  );

  it.effect("says how to add a label that could not be added", () =>
    Effect.gen(function* () {
      const world = worldOf(runAt({ stage: "open-pr" }), { remote: COMMIT, createdLabels: [] });
      yield* withShip(world, (ship) => ship.openPullRequest(world.run));
      expect(world.run.activity.at(-1)!.text).toContain(
        "gh pr edit 7 -R WianVDM/t3code --add-label upstream-sync",
      );
    }),
  );

  it.effect("refuses to merge what moved or is not green", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [Partial<World>, string]> = [
        [{ pullRequest: pullRequest({ headSha: OTHER }) }, "stale"],
        [{ remote: OTHER }, "stale"],
        [{ checks: { ...checksOf(), headSha: OTHER } }, "stale"],
        [{ checks: checksOf({ Check: "skipped" }) }, "operation_failed"],
        [{ checks: { ...checksOf(), required: checksOf().required.slice(1) } }, "operation_failed"],
        [{ pullRequest: pullRequest({ conflicting: true }) }, "operation_failed"],
        [{ pullRequest: pullRequest({ state: "closed" }) }, "invalid_state"],
      ];
      for (const [change, code] of cases) {
        const world = readyWorld(change);
        const failure = yield* Effect.flip(
          withShip(world, (ship) => ship.merge(world.run, COMMIT)),
        );
        expect([change, failure.code]).toEqual([change, code]);
        expect(world.writes).toEqual([]);
        expect(world.run.status).toBe("waiting");
      }
    }),
  );

  it.effect("saves main-moved when the pull request conflicts", () =>
    Effect.gen(function* () {
      const world = readyWorld({ pullRequest: pullRequest({ conflicting: true }) });
      yield* Effect.flip(withShip(world, (ship) => ship.merge(world.run, COMMIT)));
      expect(world.run.ship!.stage).toBe("main-moved");
    }),
  );

  it.effect("is not done while GitHub says merged and the base lacks the release", () =>
    Effect.gen(function* () {
      const world = readyWorld({ pullRequest: pullRequest({ state: "merged" }) });
      yield* settle(withShip(world, (ship) => ship.merge(world.run, COMMIT)));
      expect(world.writes).toEqual([]);
      expect(world.run).toMatchObject({ step: "ship", status: "waiting" });
      expect(world.run.ship).toHaveProperty("mergedAt");
    }),
  );
});

const stale = (change: Partial<World> = {}) => worldOf(runAt(readyShip), change);

describe("a way out of every stage", () => {
  const squashed = pullRequest({ state: "merged", mergeCommitSha: OTHER });
  const closed = pullRequest({ state: "closed" });

  it.effect("sees a closed pull request when origin holds another commit", () =>
    Effect.gen(function* () {
      const world = stale({ remote: OTHER, pullRequest: closed });
      yield* refresh(world);
      expect(world.run.ship).toMatchObject({ stage: "pr-closed" });
    }),
  );

  it.effect("explains how to get out when origin holds a commit it did not push", () =>
    Effect.gen(function* () {
      const world = stale({ remote: OTHER, pullRequest: pullRequest({ headSha: OTHER }) });
      yield* refresh(world);
      expect(world.run.ship!.stage).toBe("push-fix");
      const failure = yield* Effect.flip(withShip(world, (ship) => ship.push(world.run, COMMIT)));
      expect(failure.message).toContain(OTHER);
      expect(failure.message).toContain("close the pull request and discard this merge");
      expect(world.writes).toEqual([]);
    }),
  );

  it.effect("leaves no dead end at open-pr with a foreign branch and no pull request", () =>
    Effect.gen(function* () {
      const world = worldOf(runAt({ stage: "open-pr", pushedSha: COMMIT }), { remote: OTHER });
      yield* refresh(world);
      expect(world.run.ship!.stage).toBe("push-fix");
    }),
  );

  it.effect("moves only the stage of a closed or squashed pull request outside step ship", () =>
    Effect.gen(function* () {
      for (const reading of [closed, squashed]) {
        const world = stale({ remote: OTHER, pullRequest: reading, mergeCommitInBase: true });
        world.run = { ...world.run, step: "checks" };
        const before = world.run.ship!;
        yield* refresh(world);
        expect(world.run.ship).toEqual({ ...before, stage: "pr-closed" });

        world.pullRequest = pullRequest();
        yield* refresh(world);
        expect(world.run.ship!.stage).toBe("push-fix");
      }
      const unread = stale({ pullRequest: closed, unknown: new Set(["pullRequest"]) });
      unread.run = { ...unread.run, step: "checks" };
      yield* refresh(unread);
      expect(unread.saves).toBe(0);
    }),
  );

  it.effect("notices a squash after GitHub deleted the branch, and never recreates it", () =>
    Effect.gen(function* () {
      const world = stale({ remote: null, pullRequest: squashed, mergeCommitInBase: true });
      yield* refresh(world);
      expect(world.run.ship).toMatchObject({ stage: "pr-closed", pushedSha: COMMIT });
      expect(world.run.activity.at(-1)!.text).toContain("squashed");

      for (const stage of ["push", "open-pr"] as const) {
        const behind = worldOf(runAt({ stage, pushedSha: COMMIT }), {
          remote: null,
          pullRequest: squashed,
          mergeCommitInBase: true,
        });
        const call = (ship: ShipModule["Service"]) =>
          stage === "push" ? ship.push(behind.run, COMMIT) : ship.openPullRequest(behind.run);
        const failure = yield* Effect.flip(withShip(behind, call));
        expect(failure.message).toContain("squashed");
        expect(behind.writes).toEqual([]);
        expect(behind.run.ship!.stage).toBe("pr-closed");
      }
    }),
  );

  it.effect("finishes instead of writing when the base already holds the release", () =>
    Effect.gen(function* () {
      for (const stage of ["push", "open-pr"] as const) {
        const world = worldOf(runAt({ stage }), { upstreamInBase: true });
        yield* withShip(world, (ship) =>
          stage === "push" ? ship.push(world.run, COMMIT) : ship.openPullRequest(world.run),
        );
        expect(world.run).toMatchObject({ step: "land", status: "done" });
        expect(world.writes).toEqual([]);
      }
    }),
  );

  const refusedMerge = (reason: string, baseSha: string) =>
    Effect.gen(function* () {
      const world = readyWorld({ answer: "refused", reason, baseSha });
      yield* settle(Effect.flip(withShip(world, (ship) => ship.merge(world.run, COMMIT))));
      return world;
    });

  it.effect("goes to main-moved when GitHub refuses on a moved base, whatever it says", () =>
    Effect.gen(function* () {
      for (const reason of ["Head branch is out of date", "Server error"]) {
        const world = yield* refusedMerge(reason, OTHER);
        expect(world.run.ship!.stage).toBe("main-moved");
        yield* refresh(world);
        expect(world.run.ship!.stage).toBe("main-moved");
      }
      expect((yield* refusedMerge("out of date", BASE)).run.ship!.stage).toBe("ready");

      const accepted = readyWorld({ answer: "silent", baseSha: OTHER });
      yield* settle(Effect.flip(withShip(accepted, (ship) => ship.merge(accepted.run, COMMIT))));
      expect(accepted.run.ship!.stage).toBe("ready");
    }),
  );

  it.effect("leaves ship alone while AI fixes CI, whatever the remotes say", () =>
    Effect.gen(function* () {
      const changes: ReadonlyArray<Partial<World>> = [
        { pullRequest: pullRequest({ conflicting: true }) },
        { pullRequest: closed },
        { remote: null },
        { remote: OTHER },
      ];
      for (const change of changes) {
        const world = readyWorld(change);
        world.run = {
          ...runAt({ stage: "ci-failed", pushedSha: COMMIT, prNumber: 7 }),
          ai: { threadId: "t" as never, purpose: "ci", state: "working", requests: [] },
        };
        const before = world.run.ship;
        yield* refresh(world);
        expect([change, world.run.ship]).toEqual([change, before]);
      }
    }),
  );

  it.effect("keeps a landed push when the local tracking branch cannot be set", () =>
    Effect.gen(function* () {
      const world = worldOf(runAt({ stage: "push" }), { trackFails: true });
      yield* withShip(world, (ship) => ship.push(world.run, COMMIT));
      expect(world.run.ship).toMatchObject({ stage: "open-pr", pushedSha: COMMIT });
      expect(world.run.activity.at(-1)!.text).toContain("config is locked");
      const failure = yield* Effect.flip(
        withShip(world, (ship) => ship.openPullRequest(world.run)),
      );
      expect(failure.message).toContain("config is locked");
      expect(world.writes).toEqual(["push"]);
    }),
  );

  it.effect("reads a log again after an unreadable one or a new run of the check", () =>
    Effect.gen(function* () {
      const world = readyWorld({ checks: checksOf({ Check: "failed" }) });
      const findings = () =>
        world.run.ship!.requiredChecks.find((each) => each.label === "Check")!.findings;
      yield* refresh(world);
      expect(findings()[0]!.message).toContain("Could not read the log");

      world.log = "##[error]first";
      yield* refresh(world);
      expect(findings()).toEqual([{ message: "first" }]);

      world.log = "##[error]second";
      const rerun = checksOf({ Check: "failed" });
      world.checks = {
        ...rerun,
        required: rerun.required.map((each) => ({ ...each, url: `${each.url}/2` })),
      };
      yield* refresh(world);
      expect(findings()).toEqual([{ message: "second" }]);
    }),
  );
});

describe("the pull request description", () => {
  const fixWorld = (change: Partial<World> = {}) =>
    worldOf(runAt({ stage: "push-fix", pushedSha: OTHER, prNumber: 7 }), {
      remote: OTHER,
      pullRequest: pullRequest({ headSha: OTHER }),
      body: `Mine above\n\n${recordOf(OLD)}\n\nMine below`,
      ...change,
    });
  const push = (world: World) => withShip(world, (ship) => ship.push(world.run, COMMIT));

  it.effect("gets the new commit after a fix and keeps the rest", () =>
    Effect.gen(function* () {
      const world = fixWorld();
      yield* push(world);
      expect(world.writes).toEqual(["push", "update"]);
      expect(world.body).toBe(`Mine above\n\n${recordOf(COMMIT)}\n\nMine below`);
    }),
  );

  it.effect("never fails the push when it cannot be updated", () =>
    Effect.gen(function* () {
      for (const change of [{ updateFails: true }, { body: "no markers" }]) {
        const world = fixWorld(change);
        yield* push(world);
        expect(world.run.ship).toMatchObject({ stage: "ci", pushedSha: COMMIT });
        expect(stepLines(world.run)).toEqual([
          expect.stringMatching(/^The pull request description was not updated: ./),
        ]);
      }
    }),
  );
});

describe("readings that are missing or moved", () => {
  it.effect("keeps the pushed commit when origin or the pull request cannot be read", () =>
    Effect.gen(function* () {
      const cases = [
        ["remoteSha", "ready", "ready"],
        ["pullRequest", "ci", "ci"],
        ["pullRequest", "ready", "ci"],
      ] as const;
      for (const [unread, stage, after] of cases) {
        const world = worldOf(runAt({ stage, pushedSha: COMMIT, prNumber: 7 }), {
          remote: COMMIT,
          unknown: new Set([unread]),
        });
        yield* refresh(world);
        expect(world.run.ship).toMatchObject({ stage: after, pushedSha: COMMIT });
      }
    }),
  );

  it.effect("opens no pull request from a folder that would push", () =>
    Effect.gen(function* () {
      for (const folder of [
        { aheadCount: 1 },
        { upstreamRef: "origin/main" },
        { branch: "main" },
      ]) {
        const world = worldOf(runAt({ stage: "open-pr" }), { remote: COMMIT, folder });
        yield* Effect.flip(withShip(world, (ship) => ship.openPullRequest(world.run)));
        expect(world.writes).toEqual([]);
      }
    }),
  );

  it.effect("says when the branch moved while the pull request was opened", () =>
    Effect.gen(function* () {
      const world = worldOf(runAt({ stage: "open-pr" }), { remote: COMMIT, moveOnCreate: true });
      const failure = yield* Effect.flip(
        withShip(world, (ship) => ship.openPullRequest(world.run)),
      );
      expect(failure.message).toContain("moved while");
      expect(world.run.ship!.stage).toBe("open-pr");
    }),
  );

  it.effect("merges nothing on a reading it does not have", () =>
    Effect.gen(function* () {
      for (const unread of ["remoteSha", "pullRequest", "upstreamInBase", "checks"] as const) {
        const world = readyWorld({ unknown: new Set([unread]) });
        const failure = yield* Effect.flip(
          withShip(world, (ship) => ship.merge(world.run, COMMIT)),
        );
        expect([unread, failure.code]).toEqual([unread, "operation_failed"]);
        expect(world.writes).toEqual([]);
      }
    }),
  );
});

/** A line as `gh` prints it: job, step and time in front. */
const logLine = (text: string) => `Check\tRun checks\t2026-12-27T20:11:02.1234567Z ${text}`;
const echoed = [
  "##[group]Run ./check.sh",
  '\u001b[36;1mecho "::error file=a.ts,line=1::Not real"\u001b[0m',
  '\u001b[36;1mecho "##[error]Agent context grew compared to main"\u001b[0m',
  "##[endgroup]",
].map(logLine);
const logOf = (...texts: ReadonlyArray<string>) =>
  [...echoed, ...texts.map(logLine), logLine("##[error]Process completed with exit code 1.")].join(
    "\n",
  );

describe("council round 1", () => {
  const findingsOf = (label: string, log: string) =>
    Effect.gen(function* () {
      const world = readyWorld({ checks: checksOf({ [label]: "failed" }), log });
      yield* refresh(world);
      return world.run.ship!.requiredChecks.find((each) => each.label === label)!.findings;
    });

  it.effect("reads only real error lines, not the script that GitHub prints", () =>
    Effect.gen(function* () {
      const log = logOf(
        "\u001b[31m##[error]src/real.ts(3,7): Real problem\u001b[0m",
        "##[error]::error file=b.ts,line=4::Second",
      );
      expect(yield* findingsOf("Check", log)).toEqual([
        { message: "Real problem", path: "src/real.ts", line: 3 },
        { message: "Second", path: "b.ts", line: 4 },
      ]);
      const other = yield* findingsOf("Agent context budget", logOf("##[error]Other failure"));
      expect(other).toEqual([{ message: "Other failure" }]);
      const growth = logOf("##[error]Agent context grew compared to main by 2 kB");
      expect((yield* findingsOf("Agent context budget", growth))[0]!.userOnly).toBe(true);
      const noise = yield* findingsOf("Check", logOf("the last words"));
      expect(noise[0]!.message).toContain("the last words");
    }),
  );

  it.effect("lets the new commit be pushed although the pull request is closed", () =>
    Effect.gen(function* () {
      const world = worldOf(runAt({ stage: "pr-closed", pushedSha: OTHER, prNumber: 7 }), {
        remote: OTHER,
        pullRequest: pullRequest({ state: "closed", headSha: OTHER }),
      });
      yield* refresh(world);
      yield* refresh(world);
      expect(world.run.ship).toMatchObject({ stage: "push-fix", prNumber: 7 });
      expect(world.run.activity).toHaveLength(1);
      expect(stepLines(world.run)).toEqual([
        "Pull request #7 is closed. Push the new merge commit; after that you can open a new pull request or discard the merge.",
      ]);
      yield* withShip(world, (ship) => ship.push(world.run, COMMIT));
      expect(world.run.ship!.stage).toBe("pr-closed");
    }),
  );

  it.effect("says how to add the label whenever the pull request lacks it", () =>
    Effect.gen(function* () {
      const created = worldOf(runAt({ stage: "open-pr" }), { remote: COMMIT, createdLabels: [] });
      const existing = worldOf(runAt({ stage: "open-pr" }), {
        remote: COMMIT,
        pullRequest: pullRequest({ labels: ["other"] }),
      });
      for (const world of [created, existing]) {
        yield* withShip(world, (ship) => ship.openPullRequest(world.run));
        expect(stepLines(world.run)).toEqual([LABEL_LINE]);
      }
    }),
  );

  it.effect("says that the description may be old when the push was not recorded", () =>
    Effect.gen(function* () {
      const world = worldOf(runAt({ stage: "push-fix", pushedSha: OTHER, prNumber: 7 }), {
        remote: COMMIT,
        pullRequest: pullRequest(),
        checks: checksOf(),
        body: recordOf(OLD),
      });
      yield* refresh(world);
      yield* refresh(world);
      expect(world.run.activity).toHaveLength(1);
      expect(stepLines(world.run)).toEqual([
        `origin holds the merge commit ${COMMIT}, but the description of pull request #7 may still name an older one.`,
      ]);
      expect(world.writes).toEqual([]);
      expect(world.body).toBe(recordOf(OLD));
    }),
  );

  it.effect("leaves the line of a squash to the outside merge", () =>
    Effect.gen(function* () {
      const change = {
        remote: null,
        pullRequest: pullRequest({ state: "merged", mergeCommitSha: OTHER }),
        mergeCommitInBase: true,
        landedWithoutMerge: true,
      } as const;
      const pushed = worldOf(runAt({ stage: "push", pushedSha: COMMIT }), change);
      yield* Effect.flip(withShip(pushed, (ship) => ship.push(pushed.run, COMMIT)));
      const merged = readyWorld(change);
      yield* settle(withShip(merged, (ship) => ship.merge(merged.run, COMMIT)));
      for (const world of [pushed, merged]) {
        expect(world.run.ship!.stage).toBe("pr-closed");
        expect(world.run.activity).toEqual([]);
        yield* refresh(world);
        expect(world.run.activity).toHaveLength(1);
      }
    }),
  );

  const failedFive = () =>
    readyWorld({
      log: "##[error]broken",
      checks: {
        ...checksOf({
          Check: "failed",
          "Agent context budget": "failed",
          "Fork Boundaries": "failed",
        }),
        otherFailed: [check("Lint", "failed"), check("Smoke", "failed")],
      },
    });
  const readAll = (world: World) =>
    Effect.gen(function* () {
      yield* settle(refresh(world));
      return world.run.ship!.requiredChecks.map((each) => each.findings[0]!.message);
    });

  it.effect("reads four logs at once, within one minute for all of them", () =>
    Effect.gen(function* () {
      const slow = { ...failedFive(), logDelay: "40 seconds" as const };
      const messages = yield* readAll(slow);
      expect(slow.logsPeak).toBe(4);
      expect(messages.slice(0, 4)).toEqual(["broken", "broken", "broken", "broken"]);
      expect(messages[4]).toContain("Could not read the log of Smoke");

      const stuck = { ...failedFive(), logDelay: "2 minutes" as const };
      const unread = yield* readAll(stuck);
      expect(stuck.logReads).toBe(4);
      expect(unread.every((message) => message.startsWith("Could not read the log of"))).toBe(true);
    }),
  );

  it.effect("does not merge when the local merge commit changed", () =>
    Effect.gen(function* () {
      const world = readyWorld({ localSha: OTHER });
      const failure = yield* Effect.flip(withShip(world, (ship) => ship.merge(world.run, COMMIT)));
      expect(failure.code).toBe("stale");
      expect(world.writes).toEqual([]);

      const landed = readyWorld({ localSha: OTHER, upstreamInBase: true });
      yield* withShip(landed, (ship) => ship.merge(landed.run, COMMIT));
      expect(landed.run.status).toBe("done");
    }),
  );
});

describe("council round 2", () => {
  const GONE = "f".repeat(40);
  const otherRun = pullRequest({
    number: 3,
    state: "merged",
    headSha: GONE,
    mergeCommitSha: GONE,
  });

  it.effect("ignores the squashed pull request of an earlier run of the same branch", () =>
    Effect.gen(function* () {
      const world = worldOf(runAt({ stage: "push" }), {
        pullRequest: otherRun,
        mergeCommitInBase: true,
      });
      yield* refresh(world);
      expect(world.run.ship!.stage).toBe("push");
      yield* withShip(world, (ship) => ship.push(world.run, COMMIT));
      expect(world.run.ship!.stage).toBe("open-pr");
      yield* withShip(world, (ship) => ship.openPullRequest(world.run));
      expect(world.run.ship).toMatchObject({ stage: "ci", prNumber: 7 });
      expect(world.writes).toEqual(["push", "create"]);
    }),
  );

  it.effect("never takes that pull request for its own while the base is unread", () =>
    Effect.gen(function* () {
      const world = worldOf(runAt({ stage: "push" }), {
        pullRequest: otherRun,
        mergeCommitInBase: true,
        unknown: new Set(["upstreamInBase"]),
      });
      yield* refresh(world);
      expect(world.run.ship).not.toHaveProperty("prNumber");
      expect(world.run.ship).not.toHaveProperty("mergedAt");
    }),
  );

  it.effect("names the command that brings the branch back to the merge commit", () =>
    Effect.gen(function* () {
      for (const [stage, call] of [
        ["ready", (ship: ShipModule["Service"], run: Run) => ship.merge(run, COMMIT)],
        ["push", (ship: ShipModule["Service"], run: Run) => ship.push(run, COMMIT)],
        ["open-pr", (ship: ShipModule["Service"], run: Run) => ship.openPullRequest(run)],
      ] as const) {
        const failureFor = (branchMissing: boolean) =>
          Effect.gen(function* () {
            const world = readyWorld({ localGone: true, branchMissing });
            world.run = runAt({ ...readyShip, stage });
            const failure = yield* Effect.flip(withShip(world, (ship) => call(ship, world.run)));
            expect(failure.message).toContain(`${BRANCH} no longer points at ${COMMIT}`);
            expect(world.writes).toEqual([]);
            return { message: failure.message, worktreePath: world.run.worktreePath };
          });
        const moved = yield* failureFor(false);
        expect(moved.message).toContain(`git branch <name> ${BRANCH}`);
        expect(moved.message).toContain(`git -C "${moved.worktreePath}" reset --keep ${COMMIT}`);
        const missing = yield* failureFor(true);
        expect(missing.message).toContain(`git branch ${BRANCH} ${COMMIT}`);
        expect(missing.message).not.toContain("<name>");
      }
    }),
  );

  it.effect("names the way out when open finds a commit it did not push", () =>
    Effect.gen(function* () {
      const world = worldOf(runAt({ stage: "open-pr" }), { remote: OTHER });
      const failure = yield* Effect.flip(
        withShip(world, (ship) => ship.openPullRequest(world.run)),
      );
      expect(failure.message).toContain(`delete origin/${BRANCH}`);
      expect(failure.message).not.toContain("close the pull request");
      expect(world.writes).toEqual([]);
    }),
  );

  it.effect("allows discard again when the pushed branch is gone and nothing is open", () =>
    Effect.gen(function* () {
      for (const reading of [null, pullRequest({ state: "closed" })]) {
        const world = worldOf(runAt(readyShip), { remote: null, pullRequest: reading });
        world.run = { ...world.run, step: "checks" };
        yield* refresh(world);
        expect(world.run.ship).not.toHaveProperty("pushedSha");
      }
      for (const unread of ["remoteSha", "pullRequest"] as const) {
        const world = worldOf(runAt(readyShip), { unknown: new Set([unread]) });
        world.run = { ...world.run, step: "checks" };
        yield* refresh(world);
        expect(world.run.ship).toHaveProperty("pushedSha");
      }
    }),
  );

  it.effect("keeps the lines before the last error, not the clean-up after it", () =>
    Effect.gen(function* () {
      const cleanUp = Array.from({ length: 20 }, (_, index) => `git config --unset ${index}`);
      const world = readyWorld({
        checks: checksOf({ Check: "failed" }),
        log: ["the cause", "##[error]Process completed with exit code 1.", ...cleanUp]
          .map(logLine)
          .join("\n"),
      });
      yield* refresh(world);
      const [finding] = world.run.ship!.requiredChecks.find(
        (each) => each.label === "Check",
      )!.findings;
      expect(finding!.message).toContain("the cause");
      expect(finding!.message).not.toContain("--unset");
    }),
  );

  it.effect("says once how to add a missing label when push finds the pull request", () =>
    Effect.gen(function* () {
      const world = worldOf(runAt({ stage: "push-fix", pushedSha: OTHER, prNumber: 7 }), {
        remote: OTHER,
        pullRequest: pullRequest({ headSha: OTHER, labels: [] }),
        body: "no markers",
      });
      const labelLines = () =>
        world.run.activity.filter((entry) => entry.text.includes("--add-label upstream-sync"));
      yield* withShip(world, (ship) => ship.push(world.run, COMMIT));
      expect(labelLines()).toHaveLength(1);
      world.run = { ...world.run, ship: { ...world.run.ship!, stage: "push" } };
      yield* withShip(world, (ship) => ship.push(world.run, COMMIT));
      expect(labelLines()).toHaveLength(1);
    }),
  );
});
