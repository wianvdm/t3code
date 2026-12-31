import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { type Project, ProjectId, ThreadId } from "@t3tools/contracts";
import {
  type Access,
  type Item,
  MergeFailure,
  type Release,
  type Request,
  type Run,
  type Stop,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import { activityText } from "@t3tools/plusplus/upstreamMergeActivity";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import { ProjectService } from "../facade.ts";
import { GitVcsDriver } from "../facade.server.ts";
import { UpstreamMergeAccessState } from "../UpstreamMergeAccess.ts";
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
  type ReleaseProject,
  RulesModule,
  RunStore,
  ShipModule,
} from "./modules.ts";
import { createRun } from "./runMachine.ts";
import { MergeState } from "./runStore.ts";
import * as Service from "./UpstreamMergeService.ts";
import { snapshotOf } from "./view.ts";

const PROJECT_ID = ProjectId.make("project-1");
const RUN_ID = "run-1";
const TAG = "v1.2.3";
const NEWER = "v1.2.4";
const NOW = "2026-01-01T00:00:00.000Z";
const SHA = "a".repeat(40);
const INPUT = { runId: RUN_ID };
const START = { projectId: PROJECT_ID, tag: TAG };
const TRIAL = {
  baseSha: "base",
  upstreamSha: "upstream",
  commits: 1,
  filesChanged: 2,
  filesBoth: 1,
  estimate: 7,
  durationMs: 1,
};
const READY: Release = {
  state: "ready",
  tag: TAG,
  attention: "new",
  skipped: [],
  trial: TRIAL,
};
const STOP: Stop = {
  step: "checks",
  code: "folder",
  lines: ["fatal: the folder is gone"],
  action: "rebuild",
  hasOutput: false,
};

const failed = (message: string) => new MergeFailure({ code: "operation_failed", message });

const base = createRun({
  runId: RUN_ID,
  projectId: PROJECT_ID,
  forkCheckoutPath: "/checkout",
  tag: TAG,
  release: READY,
  pins: { baseSha: "base", upstreamSha: "upstream", mergeBaseSha: "merge-base" },
  now: NOW,
});
const runOf = (fields: Partial<Run>): Run => ({ ...base, ...fields });

const itemOf = (path: string, fields: Partial<Item> = {}): Item => ({
  path,
  kind: "both-changed",
  area: "web",
  title: "title",
  summary: "summary",
  inputs: { base: null, ours: null, theirs: null },
  changes: [],
  revision: 1,
  ...fields,
});
const DECIDED: Partial<Item> = {
  decision: { by: "you", choice: "ours", result: SHA, at: NOW },
};

const aiOf = (fields: Partial<NonNullable<Run["ai"]>> = {}): NonNullable<Run["ai"]> => ({
  threadId: ThreadId.make("thread-1"),
  purpose: "items",
  state: "working",
  requests: [],
  ...fields,
});
const questionOf = (fields: Partial<Request> = {}): Request => ({
  id: "request-1",
  kind: "question",
  path: "a.ts",
  text: "Which one?",
  options: ["first"],
  askedAt: NOW,
  ...fields,
});

const COMMIT = { sha: SHA, parents: ["base", "upstream"], tree: "tree" } as const;
const checksOf = (state: Run["checks"]["state"]) => ({ checks: { state, results: [] } });
const AI_FIXING = runOf({
  step: "checks",
  ...checksOf("failed"),
  commit: COMMIT,
  ai: aiOf({ purpose: "checks" }),
});
const DONE = runOf({
  step: "land",
  status: "done",
  commit: COMMIT,
  ai: aiOf({ state: "finished" }),
});
const DISCARDED = { ...DONE, status: "discarded" } as const;

/** What a module does instead of only recording its call and returning the run. */
interface Behaviour {
  readonly validate?: Effect.Effect<Stop | null, MergeFailure>;
  readonly rules?: Effect.Effect<Outcome, MergeFailure>;
  readonly rebuild?: Effect.Effect<Outcome, MergeFailure>;
  readonly remove?: Effect.Effect<Outcome, MergeFailure>;
  readonly checks?: Effect.Effect<Outcome, MergeFailure>;
  readonly decide?: Effect.Effect<never, MergeFailure>;
  readonly lock?: Effect.Effect<never, MergeFailure>;
  readonly watch?: (run: Run) => Run;
  readonly facts?: Effect.Effect<Run["facts"], MergeFailure>;
  readonly endChildren?: Effect.Effect<void, MergeFailure>;
  readonly releaseCheck?: (project: ReleaseProject) => Effect.Effect<Release, MergeFailure>;
  readonly fixBlocker?: (
    project: ReleaseProject,
    confirmation: unknown,
  ) => Effect.Effect<Release, MergeFailure>;
}

interface WorldOptions {
  readonly run?: Run;
  readonly release?: Release;
  readonly access?: Access;
  readonly configError?: string;
  readonly mergeBase?: string;
  /** What origin holds as the base branch now, or null when origin cannot be reached. */
  readonly originBase?: string | null;
  /** What a check saves right after the service reads the release for the first time. */
  readonly releaseAfterFirstRead?: Release;
  /** Exit code of the lookup for the merge branch. */
  readonly branch?: Effect.Effect<number>;
  readonly files?: Partial<FileSystem.FileSystem>;
  readonly behaviour?: Behaviour;
  /** Uses the modules of the server build, which are not built yet. */
  readonly stubs?: true;
}

const projectsAt = (workspaceRoot: string) =>
  ({
    getById: () => Effect.succeedSome({ workspaceRoot } as Project),
  }) as Pick<
    ProjectService.ProjectService["Service"],
    "getById"
  > as ProjectService.ProjectService["Service"];

const removed = (status: Run["status"]): Outcome => ({ next: "land", status });
const closedOrDiscarded = (reason: string) => removed(reason === "close" ? "closed" : "discarded");

const makeWorld = Effect.fn("test.makeWorld")(function* (options: WorldOptions = {}) {
  const { behaviour = {} } = options;
  const calls = yield* SubscriptionRef.make<ReadonlyArray<string>>([]);
  const runs = yield* SubscriptionRef.make<ReadonlyMap<string, Run>>(
    new Map(options.run === undefined ? [] : [[options.run.runId, options.run]]),
  );
  const release = yield* Ref.make(options.release ?? READY);
  const shown = yield* Ref.make<ReadonlyArray<Release>>([]);
  const access = yield* Ref.make<Access>(options.access ?? "allowed");
  const diskFull = yield* Ref.make(false);
  const logs: Array<string> = [];

  const record = <A, E = never>(call: string, result: Effect.Effect<A, E>) =>
    SubscriptionRef.update(calls, (before) => [...before, call]).pipe(Effect.andThen(result));

  const requireDisk = Effect.flatMap(Ref.get(diskFull), (full) =>
    full
      ? Effect.fail(new MergeFailure({ code: "save_failed", message: "disk full" }))
      : Effect.void,
  );
  const get = (runId: string) =>
    Effect.flatMap(SubscriptionRef.get(runs), (all) => {
      const run = all.get(runId);
      return run === undefined
        ? Effect.fail(new MergeFailure({ code: "run_not_found", message: "no such run" }))
        : Effect.succeed(run);
    });
  const put = (run: Run) =>
    SubscriptionRef.update(runs, (all) => new Map(all).set(run.runId, run)).pipe(Effect.as(run));
  const open = Effect.map(SubscriptionRef.get(runs), (all) =>
    [...all.values()].filter((run) => run.status !== "closed"),
  );
  const current = Effect.map(open, (all) => all.at(-1) ?? null);

  const store = RunStore.of({
    get,
    current: () => current,
    byWorktree: () => current,
    create: (run) => record(`create ${run.tag}`, requireDisk.pipe(Effect.andThen(put(run)))),
    change: Effect.fnUntraced(function* (runId, allowed, f) {
      yield* requireDisk;
      return yield* Effect.flatMap(get(runId), (run) => {
        const refused =
          allowed.step?.includes(run.step) === false ||
          allowed.status?.includes(run.status) === false;
        return refused
          ? Effect.fail(new MergeFailure({ code: "invalid_state", message: "not allowed" }))
          : put({ ...f(run), revision: run.revision + 1 });
      });
    }),
    report: () => Effect.void,
    putBlob: () => Effect.succeed(SHA),
    getBlob: () => Effect.succeed(new Uint8Array()),
    appendOutput: () => Effect.void,
    trackChild: () => Effect.void,
    changes: () => Stream.empty,
    showUndeleted: () => Effect.void,
  });
  const state = MergeState.of({
    runs: open,
    release: Ref.getAndUpdate(release, (now) => options.releaseAfterFirstRead ?? now),
    changeRelease: (f) => Ref.updateAndGet(release, f),
    showRelease: (next) => Ref.update(shown, (before) => [...before, next]),
    showAccess: (next) => record(`showAccess ${next}`, Effect.void),
    subscribe: (_projectId, shownAccess) =>
      Stream.concat(
        Stream.fromEffect(
          Effect.gen(function* () {
            return snapshotOf({
              access: shownAccess,
              release: yield* Ref.get(release),
              run: yield* current,
              unreadable: [],
            });
          }),
        ),
        Stream.never,
      ),
    unreadable: Effect.succeed([]),
    readOutput: () => Effect.succeed({ text: "output", truncated: false }),
    clearOutput: (_runId, step) => record(`clearOutput ${step}`, Effect.void),
    endChildren: () => record("endChildren", behaviour.endChildren ?? Effect.void),
  });

  const same = (call: string) => (run: Run) => record(call, get(run.runId).pipe(Effect.orDie));
  const outcome = (call: string, result: Effect.Effect<Outcome, MergeFailure>) =>
    record(call, result);
  const passed = Effect.succeed<Outcome>({
    next: "checks",
    status: "waiting",
    patch: checksOf("passed"),
  });
  const decideNext = Effect.succeed<Outcome>({ next: "decide", status: "waiting" });

  const layerFakes = Layer.mergeAll(
    Layer.succeed(ReleaseModule, {
      check: (project) =>
        record("release.check", behaviour.releaseCheck?.(project) ?? Effect.succeed(READY)),
      setOffer: (project, tag, to) => {
        const others = project.release.skipped.filter((skipped) => skipped !== tag);
        return Effect.succeed({
          ...project.release,
          attention: to === "show" ? ("new" as const) : ("quiet" as const),
          ...(to !== "later" && { skipped: to === "skip" ? [...others, tag] : others }),
        });
      },
      fixBlocker: (project, _kind, confirmation) =>
        record(
          "release.fixBlocker",
          behaviour.fixBlocker?.(project, confirmation) ?? Effect.succeed(READY),
        ),
      cancelFix: (project) => record("release.cancelFix", Effect.succeed(project.release)),
    }),
    Layer.succeed(FolderModule, {
      validate: () => record("validate", behaviour.validate ?? Effect.succeed(null)),
    }),
    Layer.succeed(RulesModule, {
      run: () => outcome("rules.run", behaviour.rules ?? decideNext),
      rebuild: () => outcome("rules.rebuild", behaviour.rebuild ?? decideNext),
    }),
    Layer.succeed(DecisionsModule, {
      content: notBuilt,
      decide: (run) =>
        behaviour.decide === undefined ? same("decide")(run) : record("decide", behaviour.decide),
      decideMany: same("decideMany"),
      lock: (run, paths) => {
        const call = `lock ${paths === "all" ? "all" : paths.join()}`;
        return behaviour.lock === undefined ? same(call)(run) : record(call, behaviour.lock);
      },
      reopenForAi: notBuilt,
      reopenForUser: notBuilt,
      reapply: notBuilt,
      settleFromFolder: notBuilt,
    }),
    Layer.succeed(ChecksModule, {
      install: same("install"),
      run: (_run, fixedBy) =>
        outcome(`checks.run ${fixedBy ?? "nobody"}`, behaviour.checks ?? passed),
      saveFix: same("saveFix"),
      commit: () =>
        outcome(
          "checks.commit",
          Effect.succeed({ next: "commit", status: "waiting", patch: { commit: COMMIT } }),
        ),
    }),
    Layer.succeed(AiModule, {
      start: notBuilt,
      resume: notBuilt,
      answer: notBuilt,
      takeBack: notBuilt,
      stop: notBuilt,
      archive: notBuilt,
      watch: (run) =>
        record(
          "ai.watch",
          Effect.flatMap(get(run.runId), (now) => put((behaviour.watch ?? ((it) => it))(now))),
        ),
      agent: {
        item: notBuilt,
        resolved: same("ai.resolved"),
        ask: (run, { kind, path, text, options: choices }) =>
          same(`ai.ask ${[kind, path, text, ...choices].join("|")}`)(run),
      },
    }),
    Layer.succeed(FactsModule, {
      read: (run) => record("facts.read", behaviour.facts ?? Effect.succeed(run.facts)),
    }),
    Layer.succeed(ShipModule, {
      push: same("push"),
      openPullRequest: same("openPullRequest"),
      merge: same("merge"),
      refresh: same("ship.refresh"),
    }),
    Layer.succeed(CleanupModule, {
      inspect: notBuilt,
      remove: (_run, reason) =>
        outcome(`remove ${reason}`, behaviour.remove ?? Effect.succeed(closedOrDiscarded(reason))),
      clear: notBuilt,
      resumeDeletes: () => record("resumeDeletes", Effect.void),
    }),
  );
  const layerStubs = Layer.mergeAll(
    Layer.succeed(ReleaseModule, {
      check: notBuilt,
      setOffer: notBuilt,
      fixBlocker: notBuilt,
      cancelFix: notBuilt,
    }),
    Layer.succeed(FolderModule, { validate: notBuilt }),
    Layer.succeed(RulesModule, { run: notBuilt, rebuild: notBuilt }),
    Layer.succeed(DecisionsModule, {
      content: notBuilt,
      decide: notBuilt,
      decideMany: notBuilt,
      lock: notBuilt,
      reopenForAi: notBuilt,
      reopenForUser: notBuilt,
      reapply: notBuilt,
      settleFromFolder: notBuilt,
    }),
    Layer.succeed(ChecksModule, {
      install: notBuilt,
      run: notBuilt,
      saveFix: notBuilt,
      commit: notBuilt,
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
    Layer.succeed(FactsModule, { read: notBuilt }),
    Layer.succeed(ShipModule, {
      push: notBuilt,
      openPullRequest: notBuilt,
      merge: notBuilt,
      refresh: notBuilt,
    }),
    Layer.succeed(CleanupModule, {
      inspect: notBuilt,
      remove: notBuilt,
      clear: notBuilt,
      resumeDeletes: notBuilt,
    }),
  );
  const logger = Logger.make(({ message, logLevel }) => {
    if (logLevel === "Warn" || logLevel === "Error") logs.push(String([message].flat()[0]));
  });

  const layerLogger = Logger.layer([logger], { mergeWithExisting: false });

  const gitResult = (exitCode: number, stdout: string, stderr = "") => ({
    exitCode: exitCode as GitVcsDriver.ExecuteGitResult["exitCode"],
    stdout,
    stderr,
    stdoutTruncated: false,
    stderrTruncated: false,
  });
  const gitAnswer = (command: string | undefined) => {
    if (command === "fetch") {
      return options.originBase === null ? gitResult(128, "", "fatal: no route") : gitResult(0, "");
    }
    if (command === "rev-parse") return gitResult(0, `${options.originBase ?? "base"}\n`);
    return gitResult(options.mergeBase === "" ? 1 : 0, options.mergeBase ?? "merge-base\n");
  };
  const branchLookup = Effect.map(options.branch ?? Effect.succeed(1), (exitCode) =>
    gitResult(exitCode, "", exitCode > 1 ? "fatal: no repository\n" : ""),
  );
  const layerFiles = Layer.effect(
    FileSystem.FileSystem,
    Effect.map(FileSystem.FileSystem, (real) => ({ ...real, ...options.files })),
  ).pipe(Layer.provideMerge(NodeServices.layer));

  const layer = Service.layer.pipe(
    Layer.provide(options.stubs === true ? layerStubs : layerFakes),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(RunStore, store),
        Layer.succeed(MergeState, state),
        Layer.succeed(MergeConfig, {
          tag: null,
          baseBranch: "main",
          error: options.configError ?? null,
        }),
        Layer.succeed(UpstreamMergeAccessState, { access: Ref.get(access) }),
        Layer.succeed(ProjectService.ProjectService, projectsAt("/checkout")),
        Layer.succeed(GitVcsDriver.GitVcsDriver, {
          execute: ({ args }) =>
            args[0] === "show-ref" ? branchLookup : Effect.succeed(gitAnswer(args[0])),
        } as Pick<
          GitVcsDriver.GitVcsDriver["Service"],
          "execute"
        > as GitVcsDriver.GitVcsDriver["Service"]),
        SecureRandom.layerWebCrypto,
        layerFiles,
      ),
    ),
    Layer.provideMerge(layerLogger),
  );
  const services = yield* Layer.build(layer);
  const service = Context.get(services, Service.UpstreamMergeService);

  const until = <A>(ref: SubscriptionRef.SubscriptionRef<A>, holds: (value: A) => boolean) =>
    SubscriptionRef.changes(ref).pipe(Stream.filter(holds), Stream.runHead, Effect.asVoid);
  const allCalls = SubscriptionRef.get(calls);
  return {
    service,
    paused: Context.get(services, Service.PausedMerges),
    logs,
    /** A command logs through its caller's logger, a timer through the service's. */
    layerLogger,
    access,
    diskFull,
    release: Ref.get(release),
    shown: Ref.get(shown),
    run: Effect.map(current, (run) => run ?? base),
    runs: Effect.map(SubscriptionRef.get(runs), (all) => [...all.values()]),
    calls: allCalls,
    count: (call: string) =>
      Effect.map(allCalls, (all) => all.filter((entry) => entry === call).length),
    called: (call: string, times = 1) =>
      until(calls, (all) => all.filter((entry) => entry === call).length >= times),
    reached: (holds: (run: Run) => boolean) => until(runs, (all) => [...all.values()].some(holds)),
    /** A thread call that records itself, then does `act` to the saved run. */
    thread: (name: string, act?: (run: Run) => Effect.Effect<Run, MergeFailure>) => (run: Run) =>
      record(name, act === undefined ? get(run.runId) : act(run)),
    put,
  };
});
type World = Effect.Success<ReturnType<typeof makeWorld>>;

const removalThreads = (world: World) => ({
  resume: world.thread("ai.resume"),
  stop: world.thread("ai.stop"),
  archive: world.thread("ai.archive"),
});
const threadFailure = failed("the thread is gone");
const failingThread = (world: World, name: string) =>
  world.thread(name, () => Effect.fail(threadFailure));

// Start

it.effect("start pins the merge base, runs the rules and installs while the user decides", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const started = yield* world.service.start(START, removalThreads(world));
    yield* world.called("install");

    expect(started.pins).toEqual(base.pins);
    expect(started.estimate).toBe(7);
    expect(yield* world.run).toMatchObject({ step: "decide", status: "waiting" });
    // The first rules run makes the folder, so there is none to validate.
    expect(yield* world.calls).toEqual([
      "resumeDeletes",
      `create ${TAG}`,
      "clearOutput rules",
      "rules.run",
      "install",
    ]);
  }),
);

it.effect("start refuses a release without a merge base before it closes the finished run", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld({ run: DONE, mergeBase: "" });
    const refusal = yield* Effect.flip(world.service.start(START, removalThreads(world)));

    expect(refusal.code).toBe("blocked");
    expect(yield* world.runs).toEqual([DONE]);
    expect(yield* world.calls).not.toContain("ai.stop");
  }),
);

const UNREADABLE = PlatformError.systemError({
  _tag: "PermissionDenied",
  module: "FileSystem",
  method: "access",
  description: "permission denied",
});
const IN_THE_WAY = "A folder or branch of an earlier merge is in the way. Check the release again.";
const takenNames = [
  {
    name: "the folder is there",
    options: { files: { exists: () => Effect.succeed(true) } },
    code: "blocked",
    message: IN_THE_WAY,
  },
  {
    name: "a link without a target is there",
    options: { files: { readLink: () => Effect.succeed("gone") } },
    code: "blocked",
    message: IN_THE_WAY,
  },
  {
    name: "the branch is there",
    options: { branch: Effect.succeed(0) },
    code: "blocked",
    message: IN_THE_WAY,
  },
  {
    name: "the folder cannot be checked",
    options: { files: { exists: () => Effect.fail(UNREADABLE) } },
    code: "operation_failed",
    message: "permission denied",
  },
  {
    name: "the branch cannot be checked",
    options: { branch: Effect.succeed(128) },
    code: "operation_failed",
    message: "fatal: no repository",
  },
] as const;

it.effect.each(takenNames)("start makes no run when $name", ({ options, code, message }) =>
  Effect.gen(function* () {
    const world = yield* makeWorld(options);
    const refusal = yield* Effect.flip(world.service.start(START, removalThreads(world)));

    expect(refusal.code).toBe(code);
    expect(refusal.message).toContain(message);
    expect(yield* world.runs).toEqual([]);
  }),
);

it.effect("start takes the names again once closing the finished run has freed them", () =>
  Effect.gen(function* () {
    const taken = yield* Ref.make(true);
    const world = yield* makeWorld({
      run: DONE,
      files: { exists: () => Ref.get(taken) },
      branch: Effect.map(Ref.get(taken), (isTaken) => (isTaken ? 0 : 1)),
      behaviour: { remove: Effect.as(Ref.set(taken, false), removed("closed")) },
    });
    const started = yield* world.service.start(START, removalThreads(world));

    yield* world.called("install");
    expect(started.branch).toBe(DONE.branch);
  }),
);

const NEWER_READY: Release = {
  ...READY,
  tag: NEWER,
  trial: { ...TRIAL, upstreamSha: "newer", estimate: 8 },
};

it.effect("start takes tag, estimate and pins from one read of the release", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld({ releaseAfterFirstRead: NEWER_READY });
    const started = yield* world.service.start(START, removalThreads(world));
    yield* world.called("install");

    expect(started).toMatchObject({ tag: TAG, estimate: 7, pins: base.pins });
  }),
);

it.effect("start is stale when another release is offered by now", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld({ run: DONE, release: NEWER_READY });
    const refusal = yield* Effect.flip(world.service.start(START, removalThreads(world)));

    expect(refusal.code).toBe("stale");
    expect(yield* world.runs).toEqual([DONE]);
    expect(yield* world.calls).not.toContain("ai.stop");
  }),
);

it.effect("start on a moved base is stale, starts nothing and checks the release again", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld({ run: DONE, originBase: "moved" });
    const refusal = yield* Effect.flip(world.service.start(START, removalThreads(world)));

    expect(refusal.code).toBe("stale");
    yield* world.called("release.check");
    expect(yield* world.runs).toEqual([DONE]);
    expect(yield* world.calls).not.toContain("ai.stop");
  }),
);

it.effect("start makes no run while origin cannot say where the base is", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld({ run: DONE, originBase: null });
    const refusal = yield* Effect.flip(world.service.start(START, removalThreads(world)));

    expect(refusal.code).toBe("operation_failed");
    expect(refusal.message).toContain("no route");
    expect(yield* world.runs).toEqual([DONE]);
    expect(yield* world.calls).not.toContain("ai.stop");
  }),
);

it.effect("start calls a malformed tag invalid, not stale", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const start = world.service.start({ ...START, tag: "bad" }, removalThreads(world));

    expect((yield* Effect.flip(start)).code).toBe("invalid_tag");
  }),
);

it.effect("an agent cannot start over a finished run", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld({ run: DONE });
    expect((yield* Effect.flip(world.service.agent.start(START))).code).toBe("run_active");
    expect(yield* world.runs).toEqual([DONE]);
  }),
);

it.effect("agents reach only their own six operations, and a question arrives whole", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld({
      run: runOf({ step: "ai", status: "waiting", ai: aiOf() }),
    });
    expect(Object.keys(world.service.agent).sort()).toEqual(
      ["start", "current", "status", "item", "resolved", "ask"].sort(),
    );
    yield* world.service.agent.ask({
      ...INPUT,
      kind: "question",
      path: "a.ts",
      text: "Which one?",
      options: ["first", "second"],
    });
    expect(yield* world.calls).toContain("ai.ask question|a.ts|Which one?|first|second");
  }),
);

const unsaved = [
  {
    name: "start",
    run: undefined,
    invoke: (world: World) => world.service.start(START, removalThreads(world)),
    expected: [`create ${TAG}`],
  },
  {
    name: "commit",
    run: runOf({ step: "checks", status: "waiting", checks: { state: "passed", results: [] } }),
    invoke: (world: World) => world.service.commit(INPUT),
    expected: ["validate"],
  },
  {
    name: "continueToShip",
    run: runOf({ step: "commit", status: "waiting", commit: COMMIT }),
    invoke: (world: World) => world.service.continueToShip(INPUT),
    expected: [],
  },
  {
    name: "markSeen",
    run: DONE,
    invoke: (world: World) => world.service.markSeen(INPUT),
    expected: [],
  },
] as const;

it.effect.each(unsaved)("$name fails and starts nothing when its state cannot be saved", (entry) =>
  Effect.gen(function* () {
    const { run } = entry;
    const world = yield* makeWorld(run === undefined ? {} : { run });
    yield* Ref.set(world.diskFull, true);

    expect((yield* Effect.flip(entry.invoke(world))).code).toBe("save_failed");
    yield* TestClock.adjust("1 second");
    expect((yield* world.calls).filter((call) => call !== "resumeDeletes")).toEqual(entry.expected);
    expect(yield* world.runs).toEqual(run === undefined ? [] : [run]);
  }),
);

// Order and failure of thread calls

const removals = [
  {
    name: "discard",
    run: runOf({ step: "decide", status: "waiting", ai: aiOf({ state: "finished" }) }),
    invoke: (world: World) => world.service.discard(INPUT, world.thread("ai.stop")),
    expected: ["ai.stop", "endChildren", "remove discard"],
    last: "remove discard",
  },
  {
    name: "rebuild",
    run: runOf({ step: "checks", status: "stopped", stop: STOP }),
    invoke: (world: World) => world.service.rebuild(INPUT, world.thread("ai.stop")),
    expected: ["ai.stop", "endChildren", "clearOutput rules", "rules.rebuild", "install"],
    last: "install",
  },
  {
    name: "close",
    run: DONE,
    invoke: (world: World) => world.service.close(INPUT, removalThreads(world)),
    expected: ["ai.stop", "endChildren", "remove close", "ai.archive"],
    last: "ai.archive",
  },
  {
    name: "a failed close that is continued",
    run: {
      ...DONE,
      status: "removing",
      removal: {
        reason: "close",
        stage: "folder",
        from: { step: "land", status: "done" },
        error: "locked",
      },
    } satisfies Run,
    invoke: (world: World) => world.service.continueRun(INPUT, removalThreads(world)),
    expected: ["ai.stop", "endChildren", "remove close", "ai.archive"],
    last: "ai.archive",
  },
  {
    name: "start over a done run",
    run: DONE,
    invoke: (world: World) => world.service.start(START, removalThreads(world)),
    expected: [
      "ai.stop",
      "endChildren",
      "remove close",
      "ai.archive",
      `create ${TAG}`,
      "clearOutput rules",
      "rules.run",
    ],
    last: "rules.run",
  },
  {
    name: "start over a discarded run",
    run: DISCARDED,
    invoke: (world: World) => world.service.start(START, removalThreads(world)),
    expected: [
      "ai.stop",
      "endChildren",
      "ai.archive",
      `create ${TAG}`,
      "clearOutput rules",
      "rules.run",
    ],
    last: "rules.run",
  },
] as const;
const ORDERED = new Set(removals.flatMap(({ expected }) => [...expected]));

it.effect.each(removals)("$name keeps its order", ({ name, run, invoke, expected, last }) =>
  Effect.gen(function* () {
    // The boot retry of the failed close fails again, as its folder is still locked.
    const attempts = yield* Ref.make(0);
    const remove = Effect.map(
      Ref.updateAndGet(attempts, (count) => count + 1),
      (attempt): Outcome =>
        name.startsWith("a failed") && attempt === 1
          ? { stopped: { ...STOP, lines: ["locked"] } }
          : closedOrDiscarded(name === "discard" ? "discard" : "close"),
    );
    const world = yield* makeWorld({ run, behaviour: { remove } });
    if (run.status === "removing") {
      const { turn } = yield* pausedThread(world);
      yield* Effect.forkChild(world.paused.keepPaused(turn));
      yield* TestClock.adjust("10 seconds");
      yield* world.called("remove close");
      yield* world.reached((saved) => saved.removal?.error !== undefined);
    }
    const before = (yield* world.calls).length;
    yield* invoke(world);
    yield* world.called(last);

    const ordered = (yield* world.calls).slice(before).filter((call) => ORDERED.has(call as never));
    expect(ordered.slice(0, expected.length)).toEqual(expected);
  }),
);

it.effect.each(removals.filter(({ name }) => !name.startsWith("a failed")))(
  "$name changes nothing when the thread cannot be stopped",
  ({ run, name }) =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ run });
      const stop = failingThread(world, "ai.stop");
      const threads = { ...removalThreads(world), stop };
      const attempts = {
        discard: () => world.service.discard(INPUT, stop),
        rebuild: () => world.service.rebuild(INPUT, stop),
        close: () => world.service.close(INPUT, threads),
      };
      const attempt =
        name in attempts
          ? attempts[name as keyof typeof attempts]
          : () => world.service.start(START, threads);

      expect(yield* Effect.flip(attempt())).toBe(threadFailure);
      expect(yield* world.runs).toEqual([run]);
      expect(yield* world.calls).toEqual(["resumeDeletes", "ai.stop"]);
    }),
);

it.effect("a failed archive leaves the run closed, is logged, and start creates the new run", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld({ run: DONE });
    const archive = failingThread(world, "ai.archive");
    const started = yield* world.service
      .start(START, { ...removalThreads(world), archive })
      .pipe(Effect.provide(world.layerLogger));

    yield* world.called("install");
    expect((yield* world.runs).map(({ runId, status }) => [runId, status])).toEqual([
      [RUN_ID, "closed"],
      [started.runId, "waiting"],
    ]);
    expect(world.logs).toEqual(["Upstream merge closed, but its thread was not archived"]);
  }),
);

it.effect("a failed handoff leaves the choices locked and can be pressed again", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld({
      run: runOf({ step: "decide", status: "waiting", items: [itemOf("a.ts")] }),
    });
    const claimThenFail = world.thread("ai.start", (run) =>
      world
        .put({ ...run, step: "ai", status: "running", ai: aiOf() })
        .pipe(Effect.andThen(Effect.fail(threadFailure))),
    );

    expect(yield* Effect.flip(world.service.handToAi(INPUT, claimThenFail))).toBe(threadFailure);
    expect(yield* world.run).toMatchObject({
      step: "decide",
      status: "waiting",
      ai: { threadId: "thread-1", state: "stopped" },
    });
    yield* world.service.handToAi(INPUT, world.thread("ai.start"));
    expect(yield* world.count("lock all")).toBe(2);
  }),
);

const AI_STOP: Stop = { step: "ai", code: "ai", lines: [], action: "retry", hasOutput: false };
const claimWork = (world: World) =>
  world.thread("claim", (run) =>
    world
      .put({ ...run, status: "running", ai: aiOf({ requests: run.ai?.requests ?? [] }) })
      .pipe(Effect.andThen(Effect.fail(threadFailure))),
  );

it.effect("a failed resume or take-back leaves the AI work stopped and open to a retry", () =>
  Effect.gen(function* () {
    const stopped = runOf({
      step: "ai",
      status: "stopped",
      stop: AI_STOP,
      ai: aiOf({ state: "stopped" }),
    });
    const world = yield* makeWorld({ run: stopped });
    const threads = { ...removalThreads(world), resume: claimWork(world) };

    expect(yield* Effect.flip(world.service.continueRun(INPUT, threads))).toBe(threadFailure);
    expect(yield* world.run).toMatchObject({ status: "stopped", ai: { state: "stopped" } });
    expect(yield* Effect.flip(world.service.takeBack(INPUT, claimWork(world)))).toBe(threadFailure);
    expect(yield* world.run).toMatchObject({ status: "stopped", stop: AI_STOP });
    yield* world.service.continueRun(INPUT, removalThreads(world));
    expect(yield* world.count("ai.resume")).toBe(1);
  }),
);

it.effect("an answer that was saved but not delivered can be sent by continuing", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld({
      run: runOf({
        step: "ai",
        status: "waiting",
        items: [itemOf("a.ts", { assigned: "ai" })],
        ai: aiOf({ state: "waiting", requests: [questionOf()] }),
      }),
    });
    const answer = (run: Run, request: Request) =>
      world
        .put({ ...run, status: "running", ai: aiOf({ requests: [request] }) })
        .pipe(Effect.andThen(Effect.fail(threadFailure)));
    const input = { ...INPUT, requestId: "request-1", answer: "first" };

    expect(yield* Effect.flip(world.service.answerRequest(input, answer))).toBe(threadFailure);
    expect(yield* world.run).toMatchObject({
      status: "stopped",
      stop: { action: "retry", lines: [threadFailure.message] },
      ai: { state: "stopped", requests: [{ answer: { value: "first" } }] },
    });
    yield* world.service.continueRun(INPUT, removalThreads(world));
    expect(yield* world.count("ai.resume")).toBe(1);
  }),
);

const REOPEN_ANSWER = { ...INPUT, requestId: "request-1", answer: "first" };
const hanging = [
  {
    name: "stop in discard",
    run: runOf({ step: "decide", status: "waiting" }),
    invoke: (world: World, hang: ReturnType<World["thread"]>) => world.service.discard(INPUT, hang),
  },
  {
    name: "stop in rebuild",
    run: runOf({ step: "checks", status: "stopped", stop: STOP }),
    invoke: (world: World, hang: ReturnType<World["thread"]>) => world.service.rebuild(INPUT, hang),
  },
  {
    name: "stop in close",
    run: DONE,
    invoke: (world: World, hang: ReturnType<World["thread"]>) =>
      world.service.close(INPUT, { ...removalThreads(world), stop: hang }),
  },
  {
    name: "start in handToAi",
    run: runOf({ step: "decide", status: "waiting", items: [itemOf("a.ts")] }),
    invoke: (world: World, hang: ReturnType<World["thread"]>) =>
      world.service.handToAi(INPUT, hang),
  },
  {
    name: "answer in answerRequest",
    run: runOf({
      step: "ai",
      status: "waiting",
      ai: aiOf({ state: "waiting", requests: [questionOf()] }),
    }),
    invoke: (world: World, hang: ReturnType<World["thread"]>) =>
      world.service.answerRequest(REOPEN_ANSWER, hang),
  },
  {
    name: "resume in continueRun",
    run: runOf({ step: "ai", status: "interrupted", ai: aiOf({ state: "stopped" }) }),
    invoke: (world: World, hang: ReturnType<World["thread"]>) =>
      world.service.continueRun(INPUT, { ...removalThreads(world), resume: hang }),
  },
  {
    name: "stop in continueRun on a failed removal",
    run: runOf({
      step: "decide",
      status: "removing",
      removal: {
        reason: "discard",
        stage: "folder",
        from: { step: "decide", status: "waiting" },
        error: "locked",
      },
    }),
    invoke: (world: World, hang: ReturnType<World["thread"]>) =>
      world.service.continueRun(INPUT, { ...removalThreads(world), stop: hang }),
  },
] as const;

it.effect.each(hanging)("a hanging $name fails after 2 minutes and frees the run", (entry) =>
  Effect.gen(function* () {
    // Boot retries the failed removal first, and it has to fail again.
    const remove = Effect.succeed<Outcome>({ stopped: STOP });
    const world = yield* makeWorld({ run: entry.run, behaviour: { remove } });
    yield* TestClock.adjust("1 second");
    const before = (yield* world.calls).length;
    const command = yield* Effect.forkChild(
      Effect.flip(
        entry.invoke(
          world,
          world.thread("hang", () => Effect.never),
        ),
      ),
    );
    yield* world.called("hang");
    yield* TestClock.adjust("119 seconds");
    expect(command.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust("1 second");

    const exit = command.pollUnsafe();
    expect(exit).toMatchObject({ _tag: "Success", value: { code: "operation_failed" } });
    const { step, status } = entry.run;
    expect(yield* world.run).toMatchObject({ step, status });
    const after = (yield* world.calls).slice(before);
    expect(after.filter((call) => /^remove|^rules/.test(call))).toEqual([]);
  }),
);

it.effect("discard works again after a stop that hung", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld({ run: runOf({ step: "decide", status: "waiting" }) });
    const hung = world.thread("hang", () => Effect.never);
    yield* Effect.forkChild(Effect.exit(world.service.discard(INPUT, hung)));
    yield* world.called("hang");
    yield* Effect.forkChild(world.service.discard(INPUT, world.thread("ai.stop")));
    yield* TestClock.adjust("2 minutes");
    expect(yield* world.run).toMatchObject({ status: "discarded" });
  }),
);

it.effect("a hanging archive does not keep the next merge from starting", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld({ run: DONE });
    const archive = world.thread("hang", () => Effect.never);
    yield* Effect.forkChild(world.service.start(START, { ...removalThreads(world), archive }));
    yield* world.called("hang");
    yield* TestClock.adjust("2 minutes");
    // Start looks at the real file system first, which the test clock does not wait for.
    yield* world.called(`create ${TAG}`);
    expect(yield* world.calls).toContain(`create ${TAG}`);
  }),
);

// Folder validation

const folderCommands = [
  ["handToAi", { step: "decide", items: [itemOf("a.ts")] }, "lock all"],
  ["continueToChecks", { step: "decide", items: [itemOf("a.ts", DECIDED)] }, "lock all"],
  ["finishItem", { step: "ai", ai: aiOf(), items: [itemOf("a.ts", DECIDED)] }, "lock a.ts"],
  ["decide", { step: "ai", ai: aiOf(), items: [itemOf("a.ts")] }, "decide"],
  ["resolved", { step: "ai", ai: aiOf(), items: [itemOf("a.ts")] }, "ai.resolved"],
  ["runChecks", { step: "checks", items: [itemOf("a.ts", DECIDED)] }, "lock all"],
  ["saveFix", { step: "checks", ...checksOf("failed") }, "saveFix"],
  ["askAiToFix", { step: "checks", ...checksOf("failed") }, "ai.start"],
  ["commit", { step: "checks", ...checksOf("passed") }, "checks.commit"],
  [
    "push",
    {
      step: "ship",
      ...checksOf("passed"),
      commit: COMMIT,
      ship: { stage: "push", requiredChecks: [] },
    },
    "push",
  ],
  ["continueRun", { step: "checks", status: "interrupted" }, "checks.run nobody"],
  [
    "continueRun of a rules step with a folder",
    { step: "rules", status: "interrupted", worktreePath: "." },
    "rules.run",
  ],
  ["continueRun of the AI step", { step: "ai", status: "interrupted", ai: aiOf() }, "ai.resume"],
] as const satisfies ReadonlyArray<readonly [string, Partial<Run>, string]>;

const folderCommand = (world: World, name: string): Effect.Effect<unknown, MergeFailure> => {
  const { service } = world;
  const item = { ...INPUT, path: "a.ts" };
  if (name.startsWith("continueRun")) return service.continueRun(INPUT, removalThreads(world));
  if (name === "handToAi") return service.handToAi(INPUT, world.thread("ai.start"));
  if (name === "askAiToFix") return service.askAiToFix(INPUT, world.thread("ai.start"));
  if (name === "continueToChecks") return service.continueToChecks(INPUT);
  if (name === "finishItem") return service.finishItem(item);
  if (name === "resolved") return service.agent.resolved(item);
  if (name === "runChecks") return service.runChecks(INPUT);
  if (name === "saveFix") return service.saveFix({ ...INPUT, files: [] });
  if (name === "commit") return service.commit(INPUT);
  if (name === "push") return service.push({ ...INPUT, sha: SHA });
  return service.decide({ ...item, revision: 1, decision: { choice: "ours" } });
};

const invokeFolderCommand = (world: World, name: string) =>
  Effect.asVoid(folderCommand(world, name));

it.effect.each(folderCommands)("%s validates the folder first", ([name, fields, work]) =>
  Effect.gen(function* () {
    const run = runOf({ status: "waiting", ...fields });
    const world = yield* makeWorld({ run });
    yield* invokeFolderCommand(world, name);
    yield* world.called(work);
    const calls = yield* world.calls;
    expect(calls.indexOf("validate")).toBeGreaterThan(-1);
    expect(calls.indexOf("validate")).toBeLessThan(calls.indexOf(work));

    const broken = yield* makeWorld({ run, behaviour: { validate: Effect.succeed(STOP) } });
    const refusal = yield* Effect.flip(invokeFolderCommand(broken, name));
    expect(refusal.message).toBe(STOP.lines[0]);
    expect(yield* broken.run).toMatchObject({ status: "stopped", stop: STOP });
    expect(yield* broken.calls).not.toContain(work);
  }),
);

it.effect("a rules step interrupted before it made the folder runs without validation", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const parent = yield* fileSystem.makeTempDirectoryScoped();
    const world = yield* makeWorld({
      run: runOf({ status: "interrupted", worktreePath: `${parent}/absent` }),
      behaviour: { validate: Effect.succeed(STOP) },
    });
    yield* world.service.continueRun(INPUT, removalThreads(world));
    yield* world.called("rules.run");
    expect(yield* world.calls).not.toContain("validate");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("choices that cannot be locked keep the run in the decision step", () =>
  Effect.gen(function* () {
    const run = runOf({ step: "decide", status: "waiting", items: [itemOf("a.ts", DECIDED)] });
    const world = yield* makeWorld({ run, behaviour: { lock: Effect.fail(failed("no lock")) } });
    yield* Effect.flip(world.service.continueToChecks(INPUT));
    expect(yield* world.run).toEqual(run);
  }),
);

it.effect("in the AI step a whole choice locks at once, except on a reopened item", () =>
  Effect.gen(function* () {
    const reopened = questionOf({
      kind: "reopen",
      path: "b.ts",
      answer: { value: "me", at: NOW },
    });
    const world = yield* makeWorld({
      run: runOf({
        step: "ai",
        status: "waiting",
        items: [itemOf("a.ts"), itemOf("b.ts", { assigned: "you" }), itemOf("c.ts")],
        ai: aiOf({ requests: [reopened] }),
      }),
    });
    const input = { ...INPUT, revision: 1 };
    yield* world.service.decide({ ...input, path: "a.ts", decision: { choice: "ours" } });
    yield* world.service.decide({ ...input, path: "b.ts", decision: { choice: "ours" } });
    yield* world.service.decide({
      ...input,
      path: "c.ts",
      decision: { text: "half", complete: false },
    });
    expect((yield* world.calls).filter((call) => call.startsWith("lock"))).toEqual(["lock a.ts"]);
  }),
);

// Fibers

it.effect("a client that disconnects does not end a close, archive included", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<Outcome>();
    const world = yield* makeWorld({ run: DONE, behaviour: { remove: Deferred.await(gate) } });
    const client = yield* Effect.forkChild(world.service.close(INPUT, removalThreads(world)));
    yield* world.called("remove close");
    yield* Fiber.interrupt(client);
    yield* Deferred.succeed(gate, removed("closed"));
    yield* world.called("ai.archive");

    expect((yield* world.runs)[0]?.status).toBe("closed");
    yield* TestClock.adjust("1 second");
    expect(yield* world.count("release.check")).toBe(1);
  }),
);

it.effect("cancel ends the checks that follow an AI fix without waiting for them", () =>
  Effect.gen(function* () {
    const interrupted = yield* Deferred.make<void>();
    const world = yield* makeWorld({
      run: AI_FIXING,
      behaviour: {
        // Boot marks a running run as interrupted, so the fix is put back below.
        watch: (run) => ({ ...run, ai: aiOf({ purpose: "checks", state: "finished" }) }),
        checks: Effect.never.pipe(
          Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
        ),
      },
    });
    yield* world.put(AI_FIXING);
    // The thread itself cannot be stopped from here.
    expect((yield* Effect.flip(world.service.cancel(INPUT))).code).toBe("invalid_state");
    yield* TestClock.adjust("10 seconds");
    yield* world.called("checks.run ai");
    expect(yield* world.run).toMatchObject({ status: "running", checks: { state: "running" } });

    const cancelled = yield* world.service.cancel(INPUT);
    expect(cancelled).toMatchObject({
      status: "stopped",
      stop: { code: "cancelled", action: "retry" },
    });
    expect(yield* Deferred.isDone(interrupted)).toBe(true);
    expect(yield* world.count("endChildren")).toBe(2);
    expect(yield* world.run).toEqual(cancelled);
  }),
);

it.effect(
  "checks after an AI fix fold it into the existing commit, and a failure does not loop",
  () =>
    Effect.gen(function* () {
      const finish = (run: Run): Run => ({
        ...run,
        ai: aiOf({ purpose: "checks", state: "finished" }),
      });
      const passing = yield* makeWorld({ behaviour: { watch: finish } });
      yield* passing.put(AI_FIXING);
      yield* TestClock.adjust("10 seconds");
      yield* passing.reached((run) => run.step === "commit" && run.status === "waiting");
      expect((yield* passing.calls).filter((call) => call.startsWith("checks."))).toEqual([
        "checks.run ai",
        "checks.commit",
      ]);

      const failing = yield* makeWorld({
        behaviour: {
          watch: finish,
          checks: Effect.succeed({
            next: "checks",
            status: "waiting",
            patch: checksOf("failed"),
          }),
        },
      });
      yield* failing.put(AI_FIXING);
      yield* TestClock.adjust("10 seconds");
      yield* failing.reached((run) => run.status === "waiting");
      yield* TestClock.adjust("30 seconds");
      expect(yield* failing.count("checks.run ai")).toBe(1);
      expect(yield* failing.count("checks.commit")).toBe(0);
    }),
);

it.effect("a module that crashes stops the run instead of leaving it running", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld({ behaviour: { rules: Effect.die(new Error("boom")) } });
    yield* world.service.start(START, removalThreads(world));
    yield* world.reached((run) => run.status === "stopped");
    expect(yield* world.run).toMatchObject({ step: "rules", stop: { action: "retry" } });
  }),
);

it.effect("a step whose result cannot be saved saves it once the disk takes it again", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<Outcome>();
    const world = yield* makeWorld({ behaviour: { rules: Deferred.await(gate) } });
    yield* world.service.start(START, removalThreads(world));
    yield* world.called("rules.run");
    yield* Ref.set(world.diskFull, true);
    yield* Deferred.succeed(gate, { next: "decide", status: "waiting" });
    yield* TestClock.adjust("30 seconds");
    expect(yield* world.run).toMatchObject({ step: "rules", status: "running" });

    yield* Ref.set(world.diskFull, false);
    yield* TestClock.adjust("10 seconds");
    expect(yield* world.run).toMatchObject({ step: "decide", status: "waiting" });
  }),
);

it.effect("a crash inside a command reaches the caller as operation_failed", () =>
  Effect.gen(function* () {
    const run = runOf({ step: "decide", status: "waiting", items: [itemOf("a.ts")] });
    const world = yield* makeWorld({ run, behaviour: { decide: Effect.die("disk full") } });
    const refusal = yield* Effect.flip(
      world.service.decide({ ...INPUT, path: "a.ts", revision: 1, decision: { clear: true } }),
    );
    expect(refusal.code).toBe("operation_failed");
    yield* world.service.decideMany({ ...INPUT, paths: ["a.ts"], choice: "ai" });
  }),
);

it.effect("a live child from before the restart blocks continue and discard", () =>
  Effect.gen(function* () {
    const run = runOf({ step: "checks", status: "interrupted" });
    const alive = new MergeFailure({ code: "invalid_state", message: "still alive" });
    const world = yield* makeWorld({ run, behaviour: { endChildren: Effect.fail(alive) } });

    expect(
      yield* Effect.flip(world.service.continueRun(INPUT, removalThreads(world))),
    ).toMatchObject(alive);
    expect(yield* Effect.flip(world.service.discard(INPUT, world.thread("ai.stop")))).toMatchObject(
      alive,
    );
    expect(yield* world.run).toEqual(run);
  }),
);

// Boot

it.effect("boot interrupts a running run and keeps what waits for the user", () =>
  Effect.gen(function* () {
    const items = [itemOf("a.ts", DECIDED)];
    const running = yield* makeWorld({ run: runOf({ step: "checks", status: "running", items }) });
    expect(yield* running.run).toMatchObject({ step: "checks", status: "interrupted", items });

    const kept = [
      runOf({ step: "decide", status: "waiting", items }),
      runOf({ step: "checks", status: "stopped", stop: STOP, items }),
      DONE,
    ];
    for (const run of kept) {
      const world = yield* makeWorld({ run });
      expect(yield* world.run).toEqual(run);
      expect(yield* world.calls).toEqual(["resumeDeletes"]);
    }
  }),
);

const removingFor = (reason: "discard" | "close" | "rebuild") =>
  runOf({
    step: "decide",
    status: "removing",
    removal: { reason, stage: "folder", from: { step: "decide", status: "waiting" } },
  });

it.effect("boot finishes a removal, and a rebuild goes on through the rules", () =>
  Effect.gen(function* () {
    const discarding = yield* makeWorld({ run: removingFor("discard") });
    yield* TestClock.adjust("1 second");
    expect((yield* discarding.run).status).toBe("discarded");
    expect((yield* discarding.calls).filter((call) => call !== "resumeDeletes")).toEqual([
      "endChildren",
      "remove discard",
    ]);

    const rebuilding = yield* makeWorld({ run: removingFor("rebuild") });
    yield* TestClock.adjust("1 second");
    expect((yield* rebuilding.run).status).toBe("waiting");
    expect(yield* rebuilding.calls).toContain("rules.rebuild");
    expect(yield* rebuilding.calls).not.toContain("remove rebuild");
  }),
);

it.effect.each(["discard", "close"] as const)(
  "a %s that fails again at boot can be tried again",
  (reason) =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<never, MergeFailure>();
      const removing = removingFor(reason);
      const run = { ...removing, removal: { ...removing.removal!, error: "old" } };
      const world = yield* makeWorld({ run, behaviour: { remove: Deferred.await(gate) } });
      yield* world.called(`remove ${reason}`);
      expect((yield* world.run).removal).not.toHaveProperty("error");

      yield* Deferred.fail(gate, failed("git is gone"));
      yield* world.reached(({ removal }) => removal?.error === "git is gone");
      // A close waits for its removal and reports the second failure, a discard does not.
      yield* Effect.exit(world.service.continueRun(INPUT, removalThreads(world)));
      yield* world.called(`remove ${reason}`, 2);
      expect(world.logs).toEqual(["Upstream merge: cleanup failed"]);
    }),
);

it.effect("with every stub a rebuild ends stopped, also one that boot retries", () =>
  Effect.gen(function* () {
    const expected = {
      step: "rules",
      status: "stopped",
      stop: { action: "rebuild", lines: ["not built yet"] },
    };
    const stopped = yield* makeWorld({
      run: runOf({ step: "checks", status: "stopped", stop: STOP }),
      stubs: true,
    });
    yield* stopped.service.rebuild(INPUT, stopped.thread("ai.stop"));
    yield* TestClock.adjust("1 second");
    expect(yield* stopped.run).toMatchObject(expected);

    const restarted = yield* makeWorld({ run: removingFor("rebuild"), stubs: true });
    yield* TestClock.adjust("1 second");
    expect(yield* restarted.run).toMatchObject(expected);
  }),
);

it.effect("a commit shows in the facts at once, and a failed read does not undo it", () =>
  Effect.gen(function* () {
    const run = runOf({ step: "checks", status: "waiting", ...checksOf("passed") });
    const facts: Run["facts"] = {
      ...run.facts,
      "merge-commit": { state: "yes", evidence: SHA, checkedAt: NOW },
    };
    const world = yield* makeWorld({ run, behaviour: { facts: Effect.succeed(facts) } });
    yield* world.service.commit(INPUT);
    yield* world.reached((saved) => saved.facts["merge-commit"].state === "yes");
    expect(yield* world.count("facts.read")).toBe(1);

    const offline = yield* makeWorld({ run, behaviour: { facts: Effect.fail(failed("offline")) } });
    yield* offline.service.commit(INPUT);
    yield* offline.called("facts.read");
    expect(yield* offline.run).toMatchObject({ step: "commit", status: "waiting", commit: COMMIT });
  }),
);

// Timers

it.effect("a subscribe refreshes once, and a tick waits for a running command", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>();
    const world = yield* makeWorld({
      run: runOf({ step: "decide", status: "waiting", items: [itemOf("a.ts")] }),
    });
    yield* world.service.subscribe({ projectId: PROJECT_ID }).pipe(Stream.runHead);
    yield* world.called("ship.refresh");
    expect([yield* world.count("facts.read"), yield* world.count("ship.refresh")]).toEqual([1, 1]);

    const slowStart = world.thread("ai.start", (run) => Deferred.await(gate).pipe(Effect.as(run)));
    const command = yield* Effect.forkChild(world.service.handToAi(INPUT, slowStart));
    yield* world.called("ai.start");
    yield* TestClock.adjust("60 seconds");
    expect(yield* world.count("facts.read")).toBe(1);
    yield* Deferred.succeed(gate, undefined);
    yield* Fiber.join(command);
    yield* world.called("facts.read", 2);
  }),
);

it.effect("timers keep their intervals and stay quiet for a run that is done", () =>
  Effect.gen(function* () {
    const inCi = runOf({
      step: "ship",
      status: "waiting",
      ship: { stage: "ci", requiredChecks: [] },
    });
    const world = yield* makeWorld({ run: inCi });
    const refreshesAfter = (duration: "30 seconds" | "60 seconds") =>
      Effect.gen(function* () {
        const before = yield* world.count("ship.refresh");
        yield* TestClock.adjust(duration);
        return (yield* world.count("ship.refresh")) - before;
      });

    expect(yield* refreshesAfter("30 seconds")).toBe(1);
    expect(yield* refreshesAfter("60 seconds")).toBe(2);
    expect(yield* world.count("facts.read")).toBe(3);
    yield* world.put(runOf({ step: "decide", status: "waiting" }));
    yield* TestClock.adjust("30 seconds");
    expect(yield* refreshesAfter("60 seconds")).toBe(1);
    yield* world.put(DONE);
    expect(yield* refreshesAfter("60 seconds")).toBe(0);
    expect(yield* world.count("ai.watch")).toBe(0);
    yield* world.put(runOf({ step: "ai", ai: aiOf() }));
    yield* TestClock.adjust("30 seconds");
    expect(yield* world.count("ai.watch")).toBe(3);
  }),
);

const PAUSED = runOf({
  step: "ai",
  status: "interrupted",
  items: [itemOf("a.ts", DECIDED), itemOf("b.ts", { assigned: "ai" })],
  ai: aiOf(),
});

/** The AI thread of a paused merge, whose turn `isActive` holds. */
const pausedThread = Effect.fn("test.pausedThread")(function* (world: World) {
  const isActive = yield* Ref.make(false);
  const work = (run: Run) =>
    Ref.set(isActive, true).pipe(Effect.andThen(world.put({ ...run, status: "running" })));
  return {
    isActive,
    turn: {
      isActive: () => Ref.get(isActive),
      stop: world.thread("ai.stop", (run) => Effect.as(Ref.set(isActive, false), run)),
    },
    threads: { ...removalThreads(world), resume: world.thread("ai.resume", work) },
  };
});

it.effect("a turn resumed after a restart is stopped, however late, until the user continues", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld({ run: PAUSED });
    const { isActive, turn, threads } = yield* pausedThread(world);
    const guard = yield* Effect.forkChild(world.paused.keepPaused(turn));
    yield* TestClock.adjust("1 minute");
    expect(yield* world.count("ai.stop")).toBe(0);

    yield* Ref.set(isActive, true);
    yield* TestClock.adjust("1 minute");
    expect(yield* world.count("ai.stop")).toBe(1);
    yield* TestClock.adjust("3 hours");
    yield* Ref.set(isActive, true);
    yield* TestClock.adjust("1 minute");
    expect(yield* world.count("ai.stop")).toBe(2);
    const { activity, revision: _revision, ...kept } = yield* world.run;
    const { activity: _none, revision: _first, ...before } = PAUSED;
    expect(kept).toEqual(before);
    expect(activity.map(({ text }) => text)).toEqual([activityText.aiStopped()]);

    yield* world.service.continueRun(INPUT, threads);
    yield* TestClock.adjust("1 minute");
    yield* Fiber.join(guard);
    expect(yield* world.count("ai.stop")).toBe(2);
    expect(yield* world.count("ai.resume")).toBe(1);
    expect(yield* world.run).toMatchObject({ status: "running", activity: [] });
  }),
);

it.effect("Continue during the stop waits for it and then starts one turn", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld({ run: PAUSED });
    const { isActive, turn, threads } = yield* pausedThread(world);
    yield* Ref.set(isActive, true);
    const ended = yield* Deferred.make<void>();
    const stop = (run: Run) => turn.stop(run).pipe(Effect.tap(() => Deferred.await(ended)));
    const guard = yield* Effect.forkChild(world.paused.keepPaused({ ...turn, stop }));
    yield* TestClock.adjust("1 second");
    expect(yield* world.count("ai.stop")).toBe(1);

    const command = yield* Effect.forkChild(world.service.continueRun(INPUT, threads));
    yield* TestClock.adjust("1 second");
    expect(yield* world.count("ai.resume")).toBe(0);
    yield* Deferred.succeed(ended, undefined);
    yield* Fiber.join(command);
    yield* TestClock.adjust("1 minute");
    yield* Fiber.join(guard);
    expect([yield* world.count("ai.stop"), yield* world.count("ai.resume")]).toEqual([1, 1]);
    expect((yield* world.run).status).toBe("running");
  }),
);

it.effect("a look during Continue leaves the turn alone that Continue took over", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld({ run: PAUSED });
    const { isActive, turn, threads } = yield* pausedThread(world);
    const guard = yield* Effect.forkChild(world.paused.keepPaused(turn));
    yield* TestClock.adjust("1 second");
    const started = yield* Deferred.make<void>();
    const resume = (run: Run) => Deferred.await(started).pipe(Effect.andThen(threads.resume(run)));
    const command = yield* Effect.forkChild(
      world.service.continueRun(INPUT, { ...threads, resume }),
    );
    yield* Ref.set(isActive, true);
    yield* TestClock.adjust("30 seconds");
    yield* Deferred.succeed(started, undefined);
    yield* Fiber.join(command);
    yield* TestClock.adjust("1 minute");
    yield* Fiber.join(guard);
    expect([yield* world.count("ai.stop"), yield* world.count("ai.resume")]).toEqual([0, 1]);
    expect((yield* world.run).status).toBe("running");
  }),
);

it.effect("a stop that fails is said once, is tried again, and leaves the merge paused", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld({ run: PAUSED });
    const { isActive, turn } = yield* pausedThread(world);
    yield* Ref.set(isActive, true);
    const stop = failingThread(world, "ai.stop");
    yield* Effect.forkChild(world.paused.keepPaused({ ...turn, stop }));
    yield* TestClock.adjust("25 seconds");
    expect(yield* world.count("ai.stop")).toBe(3);
    const { status, activity } = yield* world.run;
    expect(status).toBe("interrupted");
    expect(activity.map(({ text }) => text)).toEqual([
      activityText.aiNotStopped(threadFailure.message),
    ]);

    yield* Ref.set(isActive, false);
    yield* TestClock.adjust("10 seconds");
    expect(yield* world.run).toMatchObject({ status: "interrupted", activity: [] });
  }),
);

it.effect.each(["0 seconds", "5 seconds"] as const)(
  "boot retries a removal only after the turn resumed %s later is stopped",
  (later) =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ run: { ...removingFor("discard"), ai: aiOf() } });
      const { isActive, turn } = yield* pausedThread(world);
      const ended = yield* Deferred.make<void>();
      const stop = (run: Run) => Deferred.await(ended).pipe(Effect.andThen(turn.stop(run)));
      if (later === "0 seconds") yield* Ref.set(isActive, true);
      const guard = yield* Effect.forkChild(world.paused.keepPaused({ ...turn, stop }));
      yield* TestClock.adjust("5 seconds");
      yield* Ref.set(isActive, true);
      yield* TestClock.adjust("1 minute");
      expect(yield* world.count("remove discard")).toBe(0);

      yield* Deferred.succeed(ended, undefined);
      yield* TestClock.adjust("1 minute");
      yield* Fiber.join(guard);
      const order = ["ai.stop", "remove discard"];
      expect((yield* world.calls).filter((call) => order.includes(call))).toEqual(order);
      expect(yield* world.run).toMatchObject({ status: "discarded", activity: [] });
    }),
);

it.effect.each([
  { name: "without an AI thread", run: runOf({ step: "checks", status: "interrupted" }) },
  { name: "that is over", run: DONE },
])("no thread is read for a merge $name", ({ run }) =>
  Effect.gen(function* () {
    const world = yield* makeWorld({ run });
    const unread = () => Effect.die("read");
    yield* world.paused.keepPaused({ isActive: unread, stop: unread });
    expect((yield* world.run).activity).toEqual([]);
  }),
);

it.effect("the release is checked on the first subscribe and every 6 hours while subscribed", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const subscribe = world.service
      .subscribe({ projectId: PROJECT_ID })
      .pipe(Stream.runDrain, Effect.forkChild);
    yield* TestClock.adjust("7 hours");
    expect(yield* world.count("release.check")).toBe(0);

    const first = yield* subscribe;
    yield* world.called("release.check");
    const second = yield* subscribe;
    yield* TestClock.adjust("5 hours");
    expect(yield* world.count("release.check")).toBe(1);
    yield* TestClock.adjust("1 hour");
    expect(yield* world.count("release.check")).toBe(2);
    yield* Fiber.interrupt(first);
    yield* Fiber.interrupt(second);
    yield* TestClock.adjust("12 hours");
    expect(yield* world.count("release.check")).toBe(2);
  }),
);

it.effect.each([
  runOf({ step: "decide", status: "waiting" }),
  runOf({ step: "rules", status: "interrupted" }),
  runOf({ step: "ai", status: "waiting", ai: aiOf({ state: "waiting" }) }),
])("with every stub a tick changes nothing and each failure is logged once: $step", (run) =>
  Effect.gen(function* () {
    const world = yield* makeWorld({ run, stubs: true });
    const snapshot = yield* world.service
      .subscribe({ projectId: PROJECT_ID })
      .pipe(Stream.runHead, Effect.provide(world.layerLogger));
    expect(Option.getOrThrow(snapshot)).toMatchObject({ _tag: "snapshot", run });
    yield* TestClock.adjust("3 minutes");

    expect(yield* world.run).toEqual(run);
    const expected = ["cleanup", "facts", "release", "ship"].map(
      (name) => `Upstream merge: ${name} failed`,
    );
    const forAi = run.ai === undefined ? [] : ["Upstream merge: ai failed"];
    expect([...world.logs].sort()).toEqual([...forAi, ...expected].sort());
  }),
);

it.effect("a bad setting refuses every call and starts no timer, but subscribe works", () =>
  Effect.gen(function* () {
    const configError = "T3CODE_UPSTREAM_MERGE_BASE is not a valid git ref name";
    const world = yield* makeWorld({ run: removingFor("discard"), configError });
    const { service } = world;
    const snapshot = yield* service.subscribe({ projectId: PROJECT_ID }).pipe(Stream.runHead);
    expect(Option.getOrThrow(snapshot)._tag).toBe("snapshot");
    yield* TestClock.adjust("7 hours");

    const attempts: ReadonlyArray<Effect.Effect<unknown, MergeFailure>> = [
      service.checkRelease({ projectId: PROJECT_ID }),
      service.start(START, removalThreads(world)),
      service.mergeIntoMain({ ...INPUT, sha: SHA }),
      service.continueRun(INPUT, removalThreads(world)),
      service.agent.start(START),
      service.agent.resolved({ ...INPUT, path: "a.ts" }),
    ];
    for (const attempt of attempts) {
      expect(yield* Effect.flip(Effect.asVoid(attempt))).toMatchObject({
        code: "operation_failed",
        message: configError,
      });
    }
    expect(yield* world.calls).toEqual([]);
  }),
);

it.effect("unknown access permits reads and refuses what needs GitHub", () =>
  Effect.gen(function* () {
    const run = runOf({
      step: "ship",
      status: "waiting",
      ...checksOf("passed"),
      commit: COMMIT,
      ship: { stage: "push", requiredChecks: [] },
    });
    const world = yield* makeWorld({ run, access: "unknown" });
    const forGitHub = [
      world.service.push({ ...INPUT, sha: SHA }),
      world.service.openPullRequest(INPUT),
      world.service.mergeIntoMain({ ...INPUT, sha: SHA }),
    ];
    for (const command of forGitHub) {
      expect((yield* Effect.flip(command)).code).toBe("access_unknown");
    }
    expect(yield* world.service.agent.status(INPUT)).toMatchObject({ step: "ship" });
    expect(yield* world.calls).toEqual(["resumeDeletes"]);
  }),
);

// Release jobs

const BLOCKED: Release = {
  ...READY,
  state: "blocked",
  blocker: { kind: "folder", message: "old folder", fileCount: 1, files: ["a"], fix: "idle" },
};
const FIX = { projectId: PROJECT_ID, kind: "folder" } as const;

it.effect("passes the exact shown losses only with a complete confirmation", () =>
  Effect.gen(function* () {
    const confirmations: Array<unknown> = [];
    const world = yield* makeWorld({
      release: BLOCKED,
      behaviour: {
        fixBlocker: (_project, confirmation) =>
          Effect.sync(() => {
            confirmations.push(confirmation);
            return BLOCKED;
          }),
      },
    });
    const confirmed = { files: ["a"], commits: [SHA] };
    yield* world.service.fixBlocker({ ...FIX, confirmFiles: 1, confirmed });
    yield* world.service.fixBlocker({ ...FIX, confirmFiles: 1 });
    expect(confirmations).toEqual([{ fileCount: 1, ...confirmed }, undefined]);
  }),
);

it.effect("a cancelled repair ends, and an offer set meanwhile is kept", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld({
      release: BLOCKED,
      behaviour: { fixBlocker: () => Effect.never },
    });
    const repair = yield* Effect.forkChild(world.service.fixBlocker(FIX));
    yield* world.called("release.fixBlocker");
    expect((yield* world.shown).at(-1)?.blocker?.fix).toBe("running");
    expect((yield* Effect.flip(world.service.fixBlocker(FIX))).code).toBe("invalid_state");

    yield* world.service.setOffer({ ...START, to: "later" });
    yield* world.service.cancelFix({ projectId: PROJECT_ID });
    expect(Exit.isSuccess(yield* Fiber.await(repair))).toBe(true);
    expect(yield* world.release).toEqual({ ...BLOCKED, attention: "quiet" });
  }),
);

const QUIET: Release = { ...READY, attention: "quiet" };
const duringCheck = [
  {
    name: "Not now does not hide a newer release",
    saved: READY,
    to: "later",
    checked: { tag: NEWER },
    expected: { tag: NEWER, attention: "new", skipped: [] },
  },
  {
    name: "Skip does not hide a newer release",
    saved: READY,
    to: "skip",
    checked: { tag: NEWER },
    expected: { tag: NEWER, attention: "new", skipped: [TAG] },
  },
  {
    name: "Not now is kept for the same release",
    saved: READY,
    to: "later",
    checked: {},
    expected: { tag: TAG, attention: "quiet", skipped: [] },
  },
  {
    name: "Skip is kept when the check calls the same release news again",
    saved: QUIET,
    to: "skip",
    checked: { attention: "new" },
    expected: { tag: TAG, attention: "quiet", skipped: [TAG] },
  },
  {
    name: "Show brings a skipped release back",
    saved: { ...QUIET, skipped: [TAG] },
    to: "show",
    checked: {},
    expected: { tag: TAG, attention: "new", skipped: [] },
  },
] as const;

it.effect.each(duringCheck)("during a check, $name", ({ saved, to, checked, expected }) =>
  Effect.gen(function* () {
    const answer = yield* Deferred.make<void>();
    const world = yield* makeWorld({
      release: saved,
      behaviour: {
        releaseCheck: ({ release }) =>
          Effect.as(Deferred.await(answer), { ...release, ...checked }),
      },
    });
    const check = yield* Effect.forkChild(world.service.checkRelease({ projectId: PROJECT_ID }));
    yield* world.called("release.check");
    yield* world.service.setOffer({ ...START, to });
    yield* Deferred.succeed(answer, undefined);
    yield* Fiber.join(check);
    expect(yield* world.release).toMatchObject(expected);
  }),
);

it.effect("a repair refused for real files keeps the fresh list to confirm", () =>
  Effect.gen(function* () {
    const blocker = { ...BLOCKED.blocker!, fileCount: 2, files: ["a", "b"] };
    const hasFiles = new MergeFailure({ code: "has_files", message: "2 files" });
    const world = yield* makeWorld({
      release: BLOCKED,
      behaviour: {
        fixBlocker: ({ release, show }) =>
          show({ ...release, blocker }).pipe(Effect.andThen(Effect.fail(hasFiles))),
      },
    });
    expect((yield* Effect.flip(world.service.fixBlocker(FIX))).code).toBe("has_files");
    expect((yield* world.release).blocker).toEqual(blocker);
  }),
);

it.effect("denied access refuses agent ask and resolved without calling the AI module", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld({
      run: runOf({ step: "ai", status: "waiting", ai: aiOf() }),
      access: "denied",
    });

    const asked = yield* Effect.flip(
      world.service.agent.ask({
        ...INPUT,
        kind: "question",
        path: "a.ts",
        text: "Which one?",
        options: ["first"],
      }),
    );
    const resolved = yield* Effect.flip(world.service.agent.resolved({ ...INPUT, path: "a.ts" }));

    expect(asked.code).toBe("access_denied");
    expect(resolved.code).toBe("access_denied");
    expect(yield* world.calls).toEqual(["resumeDeletes"]);
  }),
);

it.effect("a watch tick after runChecks keeps the check outcome", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld({
      run: runOf({
        step: "ai",
        status: "waiting",
        items: [itemOf("a.ts", DECIDED)],
        ai: aiOf({ state: "waiting" }),
      }),
      behaviour: { watch: (run) => run },
    });

    yield* world.service.runChecks(INPUT);
    yield* world.reached((run) => run.step === "checks" && run.checks.state === "passed");
    yield* TestClock.adjust("10 seconds");

    expect(yield* world.count("ai.watch")).toBe(1);
    expect(yield* world.run).toMatchObject({
      step: "checks",
      status: "waiting",
      checks: { state: "passed" },
    });
  }),
);
