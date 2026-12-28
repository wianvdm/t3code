// oxlint-disable effecttsgo/node-builtin-import -- Real Git repositories are built, copied and compared.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import {
  type Decision,
  type Item,
  type Release,
  type Run,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import {
  SEAM_REGISTRY_PATH,
  type SeamRegistry,
  serializeRegistry,
} from "../../../../../scripts/seamRegistry.ts";
import { prepareFactsOf, recordResolution } from "../../../../../scripts/upstreamSync/apply.ts";
import {
  LOCKFILE_PATH,
  UPSTREAM_URL,
  upstreamReleaseRef,
} from "../../../../../scripts/upstreamSync/core.ts";
import { readResolverRecordIfPresent } from "../../../../../scripts/upstreamSync/records.ts";
import * as ServerConfig from "../../config.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { GitVcsDriver, ProcessRunner } from "../facade.server.ts";
import * as Checks from "./checks.ts";
import * as Decisions from "./decisions.ts";
import * as Folder from "./folder.ts";
import { layerChildProcesses } from "./layers.ts";
import { LegacyRuns } from "./legacyRuns.ts";
import { MergeConfig } from "./mergeConfig.ts";
import {
  ChecksModule,
  CleanupModule,
  DecisionsModule,
  notBuilt,
  RulesModule,
  RunStore,
  Script,
} from "./modules.ts";
import * as Process from "./process.ts";
import * as Rules from "./rules.ts";
import { acceptCommand, applyOutcome, createRun } from "./runMachine.ts";
import * as Store from "./runStore.ts";
import * as ScriptRunner from "./script.ts";

const TAG = "v1.2.3";
const RUN_ID = "run-1";
const AT = "2026-01-01T00:00:00.000Z";
const FORK_URL = "https://github.com/WianVDM/t3code.git";

const CONFLICT = "packages/area/conflict.txt";
const CLEAN = "packages/area/clean.txt";
const PLACED = "packages/area/placed.ts";
const REMOVED = "packages/area/removed.txt";
const FORK_TEST = "packages/area/feature.test.ts";
const GENERATED = "packages/area/generated.txt";
const MANIFEST = "packages/area/package.json";
const OLD_NAME = "packages/area/old-name.txt";
const RENAMED = "packages/area/new-name.txt";
const BINARY = "packages/area/logo.bin";
const REBUILT_LOCKFILE = "lockfileVersion: '9.0'\nsettings: rebuilt\n";

const lines = (...values: ReadonlyArray<string>) => values.map((value) => `${value}\n`).join("");
const manifest = (version: string) =>
  lines("{", '  "name": "@demo/area",', `  "version": "${version}"`, "}");
const greeting = (name: string, word: string) =>
  lines(`export function ${name}() {`, `  return "${word}";`, "}");
const conflictText = (first: string, sixth: string) =>
  lines(first, "two", "three", "four", "five", sixth, "seven");
const cleanText = (first: string, last: string) =>
  lines(first, "beta", "gamma", "delta", "epsilon", "zeta", last);
const testText = (expected: string) => lines("check the feature", expected, "done");
const generatedText = (value: string) => lines("generated header", `value = ${value}`, "end");
const renamedText = (first: string) =>
  lines(first, "apple", "banana", "cherry", "date", "elderberry", "fig", "grape");
const lockfileText = (side: string) => lines("lockfileVersion: '9.0'", `settings: ${side}`);

type Files = Readonly<Record<string, string | null>>;

const MERGE_BASE_FILES: Files = {
  [MANIFEST]: manifest("1.0.0"),
  [CONFLICT]: conflictText("one", "six"),
  [CLEAN]: cleanText("alpha", "eta"),
  [PLACED]: greeting("greet", "hello"),
  [REMOVED]: lines("legacy server", "listens on a port", "closes on exit"),
  [FORK_TEST]: testText("expects base"),
  [GENERATED]: generatedText("base"),
  [OLD_NAME]: renamedText("fruit list"),
  [BINARY]: "\0\u0001base",
  [LOCKFILE_PATH]: lockfileText("base"),
};

const RELEASE_FILES: Files = {
  [MANIFEST]: manifest("2.0.0"),
  [CONFLICT]: conflictText("one-upstream", "six-upstream"),
  [CLEAN]: cleanText("alpha-upstream", "eta"),
  [PLACED]: greeting("welcome", "welcome"),
  [REMOVED]: null,
  [FORK_TEST]: testText("expects upstream"),
  [GENERATED]: generatedText("upstream"),
  [OLD_NAME]: null,
  [RENAMED]: renamedText("fruit list from upstream"),
  [BINARY]: "\0\u0001upstream",
  [LOCKFILE_PATH]: lockfileText("upstream"),
};

const FORK_FILES: Files = {
  [MANIFEST]: manifest("1.5.0"),
  [CONFLICT]: conflictText("one-fork", "six-fork"),
  [CLEAN]: cleanText("alpha", "eta-fork"),
  [PLACED]: greeting("greet", "hello fork"),
  [REMOVED]: lines("legacy server", "listens on a port", "closes on exit", "fork logging"),
  [FORK_TEST]: testText("expects fork"),
  [GENERATED]: generatedText("fork"),
  [OLD_NAME]: renamedText("fruit list from the fork"),
  [BINARY]: "\0\u0001fork",
  [LOCKFILE_PATH]: lockfileText("fork"),
};

/** Only the gates compare it, and no gate runs here. */
const UNCHECKED_FINGERPRINT = "sha256:0000000000000000";

const registryAt = (upstreamRef: string): SeamRegistry => ({
  version: 2,
  upstreamRef,
  features: { demo: { title: "Demo" } },
  files: {
    [PLACED]: {
      delta: [1, 1],
      seams: [
        {
          id: "demo.greet",
          feature: "demo",
          mechanism: "hook",
          anchor: { symbol: "greet" },
          op: { kind: "insertStatement", text: "log();", position: "before" },
          fingerprint: UNCHECKED_FINGERPRINT,
        },
      ],
    },
    [GENERATED]: {
      delta: [1, 1],
      seams: [
        {
          id: "demo.generated",
          feature: "demo",
          mechanism: "generated",
          anchor: { file: true },
          fingerprint: UNCHECKED_FINGERPRINT,
        },
      ],
    },
  },
  siblings: [],
});

const inheritedEnvironment = HostProcess.Environment.defaultValue();
const GIT_ENVIRONMENT = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...inheritedEnvironment, ...GIT_ENVIRONMENT },
    stdio: ["ignore", "pipe", "pipe"],
  });

const writeFile = (cwd: string, path: string, text: string | null) => {
  const target = NodePath.join(cwd, path);
  if (text === null) return NodeFS.rmSync(target, { force: true });
  NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
  NodeFS.writeFileSync(target, text, "latin1");
};

const commitFiles = (cwd: string, message: string, files: Files) => {
  for (const [path, text] of Object.entries(files)) writeFile(cwd, path, text);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", message);
  return git(cwd, "rev-parse", "HEAD").trim();
};

const ROOT = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-decisions-restart-"));
const LIVE = NodePath.join(ROOT, "live");
const CHECKOUT = NodePath.join(LIVE, "checkout");
const FORK = NodePath.join(LIVE, "fork");
const STATE = NodePath.join(LIVE, "state");
const FOLDER = `${CHECKOUT}-upstream-sync-${TAG}`;

/** How far the shared merge of a snapshot got. */
type Stage = "prepared" | "decided" | "decidedAgain" | "handedToAi" | "chosenBeforeRebuild";

const copy = (from: string, to: string) =>
  NodeFS.cpSync(from, to, { recursive: true, preserveTimestamps: true });
const saveSnapshot = (stage: Stage) => copy(LIVE, NodePath.join(ROOT, stage));

/** Every test starts at the same paths, which git and the run store save. */
const restore = (stage: Stage) => {
  NodeFS.rmSync(LIVE, { recursive: true, force: true });
  copy(NodePath.join(ROOT, stage), LIVE);
};

const createRepositories = () => {
  const upstream = NodePath.join(LIVE, "upstream");
  for (const repository of [upstream, FORK, CHECKOUT]) {
    NodeFS.mkdirSync(repository, { recursive: true });
    git(repository, "init", "-q", "--initial-branch=main", "--template=");
    git(repository, "config", "core.autocrlf", "false");
    git(repository, "config", "commit.gpgsign", "false");
  }
  const mergeBaseSha = commitFiles(upstream, "shared", MERGE_BASE_FILES);
  git(upstream, "switch", "-q", "-c", "release");
  const upstreamSha = commitFiles(upstream, "release", {
    ...RELEASE_FILES,
    "upstream.txt": "only upstream has this\n",
  });
  git(upstream, "tag", TAG);
  git(FORK, "fetch", "-q", "--no-tags", upstream, "main");
  git(FORK, "reset", "-q", "--hard", mergeBaseSha);
  const baseSha = commitFiles(FORK, "fork", {
    ...FORK_FILES,
    [SEAM_REGISTRY_PATH]: serializeRegistry(registryAt(mergeBaseSha)),
  });
  const settings = [
    ["user.name", "Test"],
    ["user.email", "test@example.invalid"],
    ["remote.origin.url", FORK_URL],
    [`url.${NodeURL.pathToFileURL(FORK).href}.insteadOf`, FORK_URL],
    [`url.${NodeURL.pathToFileURL(upstream).href}.insteadOf`, UPSTREAM_URL],
  ];
  for (const [name, value] of settings) git(CHECKOUT, "config", name!, value!);
  git(CHECKOUT, "fetch", "-q", "--no-tags", FORK_URL, "+refs/heads/main:refs/remotes/origin/main");
  git(
    CHECKOUT,
    "fetch",
    "-q",
    "--no-tags",
    UPSTREAM_URL,
    `+refs/tags/${TAG}:${upstreamReleaseRef(TAG)}`,
  );
  return { baseSha, upstreamSha, mergeBaseSha };
};

/** Work is cut off right after the matching call, as a killed server would be. */
interface Point {
  readonly has: ReadonlyArray<string>;
  readonly nth?: number;
  /** Calls count only from the one that matches this on. */
  readonly since?: ReadonlyArray<string>;
}

const makeFault = () => {
  let armed: Point | null = null;
  let seen = 0;
  let started = false;
  return {
    arm: (point: Point) => {
      armed = point;
      seen = 0;
      started = point.since === undefined;
    },
    fired: () => armed === null,
    after: (call: ReadonlyArray<string>) =>
      Effect.suspend(() => {
        if (armed === null) return Effect.void;
        started ||= armed.since?.every((part) => call.includes(part)) === true;
        if (!started || !armed.has.every((part) => call.includes(part))) return Effect.void;
        seen++;
        if (seen < (armed.nth ?? 1)) return Effect.void;
        armed = null;
        return Effect.interrupt;
      }),
  };
};

type Fault = ReturnType<typeof makeFault>;

const layerGit = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-decisions-restart-config-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(
    Layer.succeed(HostProcess.Environment, { ...inheritedEnvironment, ...GIT_ENVIRONMENT }),
  ),
);

/** Stands in for `pnpm install` only; the rest is what the script's `rebuild` command does. */
const rebuildLockfileWithoutPnpm = Effect.fn("decisions.test.rebuildLockfile")(
  function* (cwd: string) {
    const record = yield* readResolverRecordIfPresent(cwd, "the pending merge");
    writeFile(cwd, LOCKFILE_PATH, REBUILT_LOCKFILE);
    git(cwd, "add", "--", LOCKFILE_PATH);
    if (record === undefined) return;
    yield* recordResolution(cwd, {
      entries: [{ path: LOCKFILE_PATH, halted: false }],
      kept: record.paths,
      carried: prepareFactsOf(record),
    });
  },
  Effect.provide(NodeServices.layer),
  Effect.orDie,
);

const layerStore = (fault: Fault) => {
  const real = Store.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ServerConfig.layerTest(STATE, STATE),
        Layer.succeed(LegacyRuns, { read: Effect.succeed({ runs: [], unreadable: [] }) }),
        layerChildProcesses.pipe(Layer.provide(Process.layer)),
        Digest.layerWebCrypto,
      ),
    ),
  );
  return Layer.effect(
    RunStore,
    Effect.map(RunStore, (store) =>
      RunStore.of({
        ...store,
        change: (runId, allowed, update) =>
          fault.after(["save"]).pipe(Effect.andThen(store.change(runId, allowed, update))),
      }),
    ),
  ).pipe(Layer.provide(real));
};

const layerProcesses = Layer.effect(
  Process.ProcessRunner,
  Effect.map(Process.ProcessRunner, (real) =>
    Process.ProcessRunner.of({
      // A workspace script puts its own `vp.cmd` first on PATH, which the runner refuses to start.
      run: (command) =>
        real.run(command.command === "vp" ? { ...command, command: "node" } : command),
    }),
  ),
).pipe(Layer.provide(Process.layer));

const layerScript = (fault: Fault) => {
  return Layer.effect(
    Script,
    Effect.map(Script, (real) =>
      Script.of({
        run: (command, args, options) => {
          if (command !== "rebuild") return real.run(command, args, options);
          return rebuildLockfileWithoutPnpm(args[1]!).pipe(
            Effect.andThen(fault.after(["rebuild-script"])),
            Effect.as({}),
          );
        },
      }),
    ),
  ).pipe(Layer.provide(ScriptRunner.layer.pipe(Layer.provide(layerProcesses))));
};

const layerCleanup = Layer.succeed(CleanupModule, {
  inspect: notBuilt,
  clear: notBuilt,
  resumeDeletes: () => Effect.void,
  remove: (run) =>
    Effect.sync(() => {
      git(run.forkCheckoutPath, "worktree", "remove", "--force", run.worktreePath);
      git(run.forkCheckoutPath, "update-ref", "-d", `refs/heads/${run.branch}`);
      return { next: "rules", status: "removing" } as const;
    }),
});

const layerApp = (fault: Fault) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const cutDriver = GitVcsDriver.GitVcsDriver.of({
        ...driver,
        execute: (input) => driver.execute(input).pipe(Effect.tap(() => fault.after(input.args))),
      });
      return Checks.layer.pipe(
        Layer.provideMerge(Rules.layer),
        Layer.provideMerge(Layer.mergeAll(Folder.layer, Decisions.layer, layerCleanup)),
        Layer.provide(
          Layer.mergeAll(
            layerScript(fault),
            layerProcesses,
            ProcessRunner.layer,
            Layer.succeed(GitVcsDriver.GitVcsDriver, cutDriver),
            Layer.succeed(MergeConfig, { tag: TAG, baseBranch: "main", error: null }),
          ),
        ),
        Layer.provideMerge(layerStore(fault)),
        Layer.provide(NodeServices.layer),
      );
    }),
  );

const makeApp = Effect.gen(function* () {
  const fault = makeFault();
  const services = yield* Layer.build(layerApp(fault));
  return {
    fault,
    store: yield* RunStore.pipe(Effect.provide(services)),
    rules: yield* RulesModule.pipe(Effect.provide(services)),
    decisions: yield* DecisionsModule.pipe(Effect.provide(services)),
    checks: yield* ChecksModule.pipe(Effect.provide(services)),
  };
});

type App = Effect.Success<typeof makeApp>;

/** One life of the server: leaving closes every layer, so the next one reads the run from disk. */
const serve = <A, E, R>(use: (app: App) => Effect.Effect<A, E, R>) =>
  Effect.scoped(Effect.flatMap(makeApp, use));

const itemOf = (run: Run, path: string): Item => {
  const item = run.items.find((candidate) => candidate.path === path);
  if (item === undefined) throw new Error(`No item for ${path}.`);
  return item;
};

const currentRun = (app: App) => app.store.get(RUN_ID);

const decide = Effect.fn("decisions.test.decide")(function* (
  app: App,
  path: string,
  decision: Decision,
) {
  const run = yield* currentRun(app);
  const { revision } = itemOf(run, path);
  return yield* app.decisions.decide(run, { runId: RUN_ID, path, revision, decision });
});

const changeIds = Effect.fn("decisions.test.changeIds")(function* (app: App, path: string) {
  const content = yield* app.decisions.content(yield* currentRun(app), path);
  return content.changes.map((change) => change.id);
});

const lock = (app: App, paths: ReadonlyArray<string> | "all") =>
  Effect.flatMap(currentRun(app), (run) => app.decisions.lock(run, paths));

const settle = (app: App) =>
  Effect.flatMap(currentRun(app), (run) => app.decisions.settleFromFolder(run));

const decideConflict = Effect.fn("decisions.test.decideConflict")(function* (app: App) {
  const [first, sixth] = yield* changeIds(app, CONFLICT);
  yield* decide(app, CONFLICT, {
    changes: [
      { id: first!, choice: "custom", upstreamLines: [1], oursLines: [1] },
      { id: sixth!, choice: "custom", text: "typed six\n" },
    ],
  });
});

const decidePlaced = Effect.fn("decisions.test.decidePlaced")(function* (app: App) {
  const ids = yield* changeIds(app, PLACED);
  yield* decide(app, PLACED, {
    changes: ids.map((id) => ({ id, choice: "custom" as const, text: "placed by hand" })),
  });
});

const WHOLE_DECISIONS: ReadonlyArray<readonly [string, Decision]> = [
  [CLEAN, { choice: "both" }],
  [REMOVED, { choice: "upstream" }],
  [FORK_TEST, { choice: "reapply" }],
  [GENERATED, { text: generatedText("typed"), complete: true }],
  [LOCKFILE_PATH, { choice: "rebuild" }],
  [MANIFEST, { choice: "ours" }],
  [RENAMED, { choice: "upstream" }],
  [BINARY, { choice: "upstream" }],
];

const decideEverything = Effect.fn("decisions.test.decideEverything")(function* (app: App) {
  yield* decideConflict(app);
  yield* decidePlaced(app);
  for (const [path, decision] of WHOLE_DECISIONS) yield* decide(app, path, decision);
});

const indexOf = () => git(FOLDER, "ls-files", "-s", "-z");
const treeOf = () => git(FOLDER, "write-tree").trim();
const staged = (path: string) => git(FOLDER, "cat-file", "-p", `:${path}`);
const filesDifferingFromIndex = () => git(FOLDER, "diff", "--name-only", "-z", "--");
const isUnmerged = (path: string) => git(FOLDER, "ls-files", "-u", "--", path) !== "";

/** What the user chose, without the times and revisions that a repeated run may give anew. */
const choicesOf = (run: Run) =>
  run.items.map((item) => ({
    path: item.path,
    inputs: item.inputs,
    changes: item.changes,
    picks: item.picks,
    draft: item.draft,
    assigned: item.assigned,
    locked: item.locked,
    by: item.decision?.by,
    choice: item.decision?.choice,
    result: item.decision?.result,
    skipped: item.decision?.skipped,
  }));

const expectCutOff = Effect.fn("decisions.test.expectCutOff")(function* <A, E, R>(
  app: App,
  point: Point,
  work: Effect.Effect<A, E, R>,
) {
  app.fault.arm(point);
  const exit = yield* Fiber.await(yield* Effect.forkChild(work));
  expect(Exit.hasInterrupts(exit)).toBe(true);
  expect(app.fault.fired()).toBe(true);
});

const prepareMerge = Effect.gen(function* () {
  const pins = createRepositories();
  const release: Release = { state: "ready", tag: TAG, attention: "new", skipped: [] };
  yield* serve((app) =>
    Effect.gen(function* () {
      const run = createRun({
        runId: RUN_ID,
        projectId: ProjectId.make("project-1"),
        forkCheckoutPath: CHECKOUT,
        tag: TAG,
        release,
        pins,
        now: AT,
      });
      yield* app.store.create(run);
      const outcome = yield* app.rules.run(run);
      if ("stopped" in outcome) return yield* Effect.die(outcome.stopped.lines.join("\n"));
      yield* app.store.change(RUN_ID, {}, (current) => applyOutcome(current, outcome, AT));
    }),
  );
  saveSnapshot("prepared");
});

/** The tree of a merge in which everything was decided and locked without an interruption. */
let uninterruptedTree = "";

const lockWithoutInterruption = serve((app) =>
  Effect.gen(function* () {
    yield* decideEverything(app);
    saveSnapshot("decided");
    const locked = yield* lock(app, "all");
    expect(locked.items.filter((item) => item.locked !== true)).toEqual([]);
    expect(staged(CONFLICT)).toBe(
      lines("one-upstream", "one-fork", "two", "three", "four", "five", "typed six", "seven"),
    );
    expect(staged(LOCKFILE_PATH)).toBe(REBUILT_LOCKFILE);
    expect(staged(GENERATED)).toBe(generatedText("typed"));
    expect(staged(RENAMED)).toBe(renamedText("fruit list from upstream"));
    expect(git(FOLDER, "ls-files", "--", REMOVED)).toBe("");
    uninterruptedTree = treeOf();
  }),
);

beforeAll(() => {
  const prepare = prepareMerge.pipe(
    Effect.andThen(lockWithoutInterruption),
    Effect.provide(layerGit),
  );
  return prepare;
});

afterAll(() => NodeFS.rmSync(ROOT, { recursive: true, force: true }));

const onMerge = <A, E, R>(stage: Stage, test: Effect.Effect<A, E, R>) =>
  Effect.sync(() => restore(stage)).pipe(Effect.andThen(test), Effect.provide(layerGit));

const contentAndRun = Effect.fn("decisions.test.contentAndRun")(function* (app: App, path: string) {
  const run = yield* currentRun(app);
  return { run, content: yield* app.decisions.content(run, path) };
});

const expectSurvivesRestart = Effect.fn("decisions.test.expectSurvivesRestart")(function* (
  path: string,
  decision: Decision,
) {
  const saved = yield* serve((app) =>
    decide(app, path, decision).pipe(Effect.andThen(contentAndRun(app, path))),
  );
  const read = yield* serve((app) => contentAndRun(app, path));
  expect(read).toEqual(saved);
  return itemOf(read.run, path);
});

describe("a restart after a choice was saved", () => {
  it.live("keeps a choice, ticked lines, typed text, a draft and a clear", () =>
    onMerge(
      "prepared",
      Effect.gen(function* () {
        const [first, sixth] = yield* serve((app) => changeIds(app, CONFLICT));

        const whole = yield* expectSurvivesRestart(CLEAN, { choice: "upstream" });
        expect(whole.decision?.choice).toBe("upstream");

        const ticked = yield* expectSurvivesRestart(CONFLICT, {
          changes: [{ id: first!, choice: "custom", upstreamLines: [1], oursLines: [1] }],
        });
        expect(ticked.changes.map((change) => change.choice)).toEqual(["custom", undefined]);

        const typed = yield* expectSurvivesRestart(CONFLICT, {
          changes: [{ id: sixth!, choice: "custom", text: "typed six\n" }],
        });
        expect(typed.decision?.result).toBeTypeOf("string");

        const draft = yield* expectSurvivesRestart(GENERATED, {
          text: "half typed",
          complete: false,
        });
        expect(draft.draft).toBeTypeOf("string");
        expect(draft.decision).toBeUndefined();

        const cleared = yield* expectSurvivesRestart(CLEAN, { clear: true });
        expect(cleared.decision).toBeUndefined();

        const content = yield* serve((app) => contentAndRun(app, CONFLICT));
        expect(content.content.changes).toMatchObject([
          { upstreamLines: [1], oursLines: [1] },
          { text: "typed six\n" },
        ]);
      }),
    ),
  );

  it.live("after the blob is written but the run is not saved, the choice can be made again", () =>
    onMerge(
      "prepared",
      Effect.gen(function* () {
        const before = yield* serve((app) =>
          Effect.gen(function* () {
            const run = yield* currentRun(app);
            yield* expectCutOff(app, { has: ["save"] }, decide(app, CLEAN, { choice: "both" }));
            return run;
          }),
        );
        yield* serve((app) =>
          Effect.gen(function* () {
            expect(yield* currentRun(app)).toEqual(before);
            yield* decideEverything(app);
            yield* lock(app, "all");
            expect(treeOf()).toBe(uninterruptedTree);
          }),
        );
      }),
    ),
  );
});

describe("a restart while choices are locked", () => {
  const points: ReadonlyArray<{ readonly name: string; readonly point: Point }> = [
    { name: "after the result blobs", point: { has: ["--no-filters"] } },
    { name: "after the index update", point: { has: ["--index-info"] } },
    { name: "after the checkout", point: { has: ["checkout-index"] } },
    { name: "before the run is saved", point: { has: ["save"] } },
    { name: "before the generated files are saved", point: { has: ["save"], nth: 2 } },
    { name: "after the lockfile script", point: { has: ["rebuild-script"] } },
    { name: "before the lockfile is saved", point: { has: ["save"], nth: 3 } },
  ];

  it.live.each(points)(
    "inside lock $name: locking again gives the uninterrupted tree",
    ({ point }) =>
      onMerge(
        "decided",
        Effect.gen(function* () {
          const decided = yield* serve((app) =>
            Effect.gen(function* () {
              const run = yield* currentRun(app);
              yield* expectCutOff(app, point, lock(app, "all"));
              return run;
            }),
          );
          yield* serve((app) =>
            Effect.gen(function* () {
              const read = yield* currentRun(app);
              const decisions = (run: Run) =>
                run.items.map((item) => [item.path, item.decision?.choice, item.picks]);
              expect(decisions(read)).toEqual(decisions(decided));
              const locked = yield* lock(app, "all");
              expect(locked.items.filter((item) => item.locked !== true)).toEqual([]);
              expect(treeOf()).toBe(uninterruptedTree);
              expect(filesDifferingFromIndex()).toBe("");
            }),
          );
        }),
      ),
  );

  it.live("after lock, the locks hold and nothing is written again", () =>
    onMerge(
      "decided",
      Effect.gen(function* () {
        const locked = yield* serve((app) => lock(app, "all"));
        yield* serve((app) =>
          Effect.gen(function* () {
            expect(yield* currentRun(app)).toEqual(locked);
            expect(yield* lock(app, "all")).toEqual(locked);
            const failure = yield* decide(app, CLEAN, { clear: true }).pipe(Effect.flip);
            expect(failure).toMatchObject({ code: "locked" });
            expect(treeOf()).toBe(uninterruptedTree);
          }),
        );
      }),
    ),
  );

  it.live("a rebuilt lockfile can be reopened, decided as ours and locked again", () =>
    onMerge(
      "decided",
      Effect.gen(function* () {
        yield* serve((app) => lock(app, "all"));
        yield* serve((app) =>
          Effect.flatMap(currentRun(app), (run) => app.decisions.reopenForUser(run, LOCKFILE_PATH)),
        );
        yield* serve((app) => decide(app, LOCKFILE_PATH, { choice: "ours" }));
        const locked = yield* serve((app) => lock(app, "all"));
        expect(itemOf(locked, LOCKFILE_PATH)).toMatchObject({
          assigned: "you",
          decision: { by: "you", choice: "ours" },
          locked: true,
        });
        expect(staged(LOCKFILE_PATH)).toBe(lockfileText("fork"));
        expect(filesDifferingFromIndex()).toBe("");
      }),
    ),
  );
});

const AI_PLACED = greeting("welcome", "welcome fork");
const AI_RENAMED = renamedText("fruit list from both");
const AI_FORK_TEST = testText("expects both");

const aiWrites = (path: string, text: string) => writeFile(FOLDER, path, text);
const aiStages = (path: string, text: string) => {
  aiWrites(path, text);
  git(FOLDER, "add", "--", path);
};

const startAiTurn = (app: App) =>
  app.store.change(RUN_ID, {}, (run) => ({
    ...run,
    step: "ai",
    ai: {
      threadId: ThreadId.make("thread-1"),
      purpose: "items",
      state: "working",
      requests: [],
    },
  }));

/** The user decides most files and leaves three to AI, which also overwrites one of the user's. */
const handToAi = Effect.fn("decisions.test.handToAi")(function* (app: App) {
  yield* decideConflict(app);
  const leftToAi = [PLACED, FORK_TEST, RENAMED];
  for (const [path, decision] of WHOLE_DECISIONS) {
    if (leftToAi.includes(path)) continue;
    yield* decide(app, path, decision);
  }
  for (const path of leftToAi) yield* decide(app, path, { leaveForAi: true });
  yield* startAiTurn(app);
  aiStages(PLACED, AI_PLACED);
  aiStages(RENAMED, AI_RENAMED);
  aiStages(CONFLICT, "AI overwrote the user's file\n");
  aiWrites(FORK_TEST, AI_FORK_TEST);
});

describe("a restart during settleFromFolder", () => {
  let uninterrupted: { readonly choices: ReturnType<typeof choicesOf>; readonly tree: string };

  beforeAll(() => {
    const settleOnce = serve((app) =>
      Effect.gen(function* () {
        yield* handToAi(app);
        saveSnapshot("handedToAi");
        const settled = yield* settle(app);
        uninterrupted = { choices: choicesOf(settled), tree: treeOf() };
        expect(staged(FORK_TEST)).toBe(AI_FORK_TEST);
        expect(staged(PLACED)).toBe(AI_PLACED);
      }),
    );
    return onMerge("prepared", settleOnce);
  });

  // AI's unstaged file is staged first, so the writes that follow that `add` are its own.
  const sinceStaged = ["add", FORK_TEST];
  const journaled = () => {
    const gitDir = git(FOLDER, "rev-parse", "--absolute-git-dir").trim();
    const journal = NodePath.join(gitDir, "upstream-merge-applied.json");
    return NodeFS.readFileSync(journal, "utf8").includes(FORK_TEST);
  };
  const points: ReadonlyArray<{
    readonly name: string;
    readonly point: Point;
    /** Whether the cut-off comes after this app recorded its write of AI's unstaged file. */
    readonly journaled?: boolean;
  }> = [
    { name: "while the user's file is restored", point: { has: ["--index-info"] } },
    { name: "after the result blobs of its lock", point: { has: ["--no-filters"] } },
    { name: "before its first locks are saved", point: { has: ["save"] } },
    {
      name: "after the result blob of a file AI did not stage",
      point: { since: sinceStaged, has: ["--no-filters"] },
      journaled: false,
    },
    {
      name: "after the index update of a file AI did not stage",
      point: { since: sinceStaged, has: ["--index-info"] },
      journaled: true,
    },
    {
      name: "after the checkout of a file AI did not stage",
      point: { since: sinceStaged, has: ["checkout-index"] },
      journaled: true,
    },
    { name: "before AI's results are saved", point: { has: ["save"], nth: 4 } },
  ];

  it.live.each(points)("$name: settling again gives the uninterrupted result", (cut) =>
    onMerge(
      "handedToAi",
      Effect.gen(function* () {
        yield* serve((app) => expectCutOff(app, cut.point, settle(app)));
        if (cut.journaled !== undefined) {
          expect(journaled()).toBe(cut.journaled);
          expect(staged(FORK_TEST)).toBe(AI_FORK_TEST);
        }
        const settled = yield* serve(settle);
        expect(choicesOf(settled)).toEqual(uninterrupted.choices);
        expect(treeOf()).toBe(uninterrupted.tree);
      }),
    ),
  );
});

const LOCKED_BEFORE_REBUILD = [CLEAN, PLACED, REMOVED, RENAMED, MANIFEST, LOCKFILE_PATH];

/** Locked items, a locked change of an open item, unlocked choices, a draft and a file left to AI. */
const chooseBeforeRebuild = Effect.fn("decisions.test.chooseBeforeRebuild")(function* (app: App) {
  const [first] = yield* changeIds(app, CONFLICT);
  yield* decide(app, CONFLICT, {
    changes: [{ id: first!, choice: "custom", upstreamLines: [1], oursLines: [] }],
  });
  yield* decidePlaced(app);
  for (const [path, decision] of WHOLE_DECISIONS) {
    if (LOCKED_BEFORE_REBUILD.includes(path)) yield* decide(app, path, decision);
  }
  yield* lock(app, "all");
  yield* decide(app, FORK_TEST, { choice: "reapply" });
  yield* decide(app, GENERATED, { text: "half typed", complete: false });
  yield* decide(app, BINARY, { leaveForAi: true });
});

const rebuild = Effect.fn("decisions.test.rebuild")(function* (app: App) {
  const rebuilding = yield* app.store.change(RUN_ID, {}, (run) =>
    acceptCommand({ name: "rebuild", input: { runId: RUN_ID } }, run, AT),
  );
  const outcome = yield* app.rules.rebuild(rebuilding);
  if ("stopped" in outcome) return yield* Effect.die(outcome.stopped.lines.join("\n"));
  return yield* app.store.change(RUN_ID, {}, (run) => applyOutcome(run, outcome, AT));
});

/** A rebuild finds the items in any order. */
const byPath = (run: Run) =>
  choicesOf(run).toSorted((left, right) => left.path.localeCompare(right.path));

describe("a rebuild", () => {
  beforeAll(() => {
    const choose = serve((app) =>
      chooseBeforeRebuild(app).pipe(
        Effect.andThen(Effect.sync(() => saveSnapshot("chosenBeforeRebuild"))),
      ),
    );
    return onMerge("prepared", choose);
  });

  it.live("keeps every choice, pick, draft and lock and stages the locked results again", () =>
    onMerge(
      "chosenBeforeRebuild",
      serve((app) =>
        Effect.gen(function* () {
          const before = yield* currentRun(app);
          const index = indexOf();
          expect(itemOf(before, CONFLICT).changes[0]).toMatchObject({ locked: true });
          expect(isUnmerged(FORK_TEST)).toBe(true);

          const after = yield* rebuild(app);

          expect(byPath(after)).toEqual(byPath(before));
          expect(indexOf()).toBe(index);
          expect(filesDifferingFromIndex()).not.toContain(CLEAN);
        }),
      ),
    ),
  );

  it.live("with one moved input reopens only that item, with its old text as the draft", () =>
    onMerge(
      "chosenBeforeRebuild",
      serve((app) =>
        Effect.gen(function* () {
          const before = yield* currentRun(app);
          const old = yield* app.decisions.content(before, CLEAN);
          commitFiles(FORK, "move one input", {
            [CLEAN]: cleanText("alpha", "eta moved on main"),
          });

          const after = yield* rebuild(app);

          const reopened = itemOf(after, CLEAN);
          expect(reopened.decision).toBeUndefined();
          expect(reopened.locked).toBeUndefined();
          expect(reopened.picks).toBeUndefined();
          expect(reopened.draft).toBe(itemOf(before, CLEAN).decision?.result);
          expect((yield* app.decisions.content(after, CLEAN)).result).toBe(old.result);
          expect(isUnmerged(CLEAN)).toBe(true);
          const others = (run: Run) => byPath(run).filter((item) => item.path !== CLEAN);
          expect(others(after)).toEqual(others(before));
        }),
      ),
    ),
  );

  it.live(
    "cut off after reapply saved but before the folder is written, reapplying stages the locks",
    () =>
      onMerge(
        "chosenBeforeRebuild",
        Effect.gen(function* () {
          const chosen = yield* serve((app) =>
            Effect.gen(function* () {
              const before = yield* currentRun(app);
              const index = indexOf();
              // The first call that writes the folder, after the run was saved.
              yield* expectCutOff(app, { has: ["--no-filters"] }, rebuild(app));
              return { choices: byPath(before), index };
            }),
          );
          yield* serve((app) =>
            Effect.gen(function* () {
              const read = yield* currentRun(app);
              expect(byPath(read)).toEqual(chosen.choices);
              const after = yield* app.decisions.reapply(read);
              expect(byPath(after)).toEqual(chosen.choices);
              expect(indexOf()).toBe(chosen.index);
            }),
          );
        }),
      ),
  );
});

const USER_TEXT = conflictText("one-mine", "six-mine");

const folderText = (path: string) => NodeFS.readFileSync(NodePath.join(FOLDER, path), "latin1");
const itemsBesides = (run: Run, path: string) => run.items.filter((item) => item.path !== path);

/**
 * `Decide it again myself` on a locked `ours`, AI edits the file twice while the server restarts,
 * and the user completes the text. Leaves only `Done` to do.
 */
const decideAgainWhileAiEdits = Effect.fn("decisions.test.decideAgainWhileAiEdits")(function* () {
  const locked = yield* serve((app) =>
    Effect.gen(function* () {
      yield* decide(app, CONFLICT, { choice: "ours" });
      yield* lock(app, "all");
      return yield* startAiTurn(app);
    }),
  );
  const reopened = yield* serve((app) =>
    Effect.flatMap(currentRun(app), (run) => app.decisions.reopenForUser(run, CONFLICT)),
  );
  const item = itemOf(reopened, CONFLICT);
  expect(item).toMatchObject({ assigned: "you", draft: expect.any(String) });
  expect(item.decision).toBeUndefined();
  const index = indexOf();
  const file = folderText(CONFLICT);

  const expectPutBack = Effect.fn("decisions.test.expectPutBack")(function* (app: App) {
    const before = yield* currentRun(app);
    const settled = yield* settle(app);
    expect(indexOf()).toBe(index);
    expect(folderText(CONFLICT)).toBe(file);
    expect(itemOf(settled, CONFLICT)).toEqual(item);
    expect(settled.activity.slice(before.activity.length)).toMatchObject([
      { by: "app", text: expect.stringContaining(CONFLICT) },
    ]);
  });

  yield* serve((app) =>
    Effect.gen(function* () {
      aiStages(CONFLICT, "AI staged an edit\n");
      yield* expectPutBack(app);
      aiWrites(CONFLICT, "AI left an edit unstaged\n");
    }),
  );
  yield* serve((app) =>
    expectPutBack(app).pipe(
      Effect.andThen(decide(app, CONFLICT, { text: USER_TEXT, complete: true })),
    ),
  );
  return locked;
});

/** As `finishItem` locks it. */
const done = serve((app) => lock(app, [CONFLICT]));

const expectDone = (run: Run) => {
  expect(itemOf(run, CONFLICT)).toMatchObject({ locked: true, decision: { by: "you" } });
  expect(staged(CONFLICT)).toBe(USER_TEXT);
  expect(folderText(CONFLICT)).toBe(USER_TEXT);
  expect(filesDifferingFromIndex()).toBe("");
};

describe("from `Decide it again myself` to `Done`", () => {
  it.live("puts AI's edits back and locks the user's text, changing no other item", () =>
    onMerge(
      "decided",
      Effect.gen(function* () {
        const before = yield* decideAgainWhileAiEdits();
        const finished = yield* done;
        expectDone(finished);
        expect(itemsBesides(finished, CONFLICT)).toEqual(itemsBesides(before, CONFLICT));
      }),
    ),
  );

  it.live("cut off after the index update of `Done`, locking again gives the same tree", () =>
    onMerge(
      "decided",
      Effect.gen(function* () {
        yield* decideAgainWhileAiEdits();
        saveSnapshot("decidedAgain");
        yield* done;
        const tree = treeOf();
        restore("decidedAgain");
        yield* serve((app) => expectCutOff(app, { has: ["--index-info"] }, lock(app, [CONFLICT])));
        expectDone(yield* done);
        expect(treeOf()).toBe(tree);
      }),
    ),
  );
});

/** A rebuild after `main` changed the last line of the file that both sides changed. */
const rebuildAfterMainMoved = (last: string) =>
  Effect.sync(() =>
    commitFiles(FORK, "move one input", { [CLEAN]: cleanText("alpha", last) }),
  ).pipe(Effect.andThen(serve(rebuild)));

const resultOfContent = (path: string) =>
  serve((app) => contentAndRun(app, path).pipe(Effect.map(({ content }) => content.result)));

describe("typed lines", () => {
  it.live("stay in the result or the draft through rebuilds and a check fix", () =>
    onMerge(
      "prepared",
      Effect.gen(function* () {
        yield* serve((app) =>
          Effect.gen(function* () {
            const [, sixth] = yield* changeIds(app, CONFLICT);
            yield* decide(app, CONFLICT, { choice: "upstream" });
            yield* decide(app, CONFLICT, {
              changes: [{ id: sixth!, choice: "custom", text: "typed conflict" }],
            });
            yield* decide(app, PLACED, { text: "typed placed\n", complete: true });
            const [, last] = yield* changeIds(app, CLEAN);
            yield* decide(app, CLEAN, {
              changes: [{ id: last!, choice: "custom", text: "typed clean" }],
            });
          }),
        );

        // The typed change is altered while the other change of its file is still open.
        const moved = yield* rebuildAfterMainMoved("eta moved on main");
        expect(itemOf(moved, CLEAN).decision).toBeUndefined();
        expect(itemOf(moved, CLEAN).picks).toBeUndefined();
        expect(yield* resultOfContent(CLEAN)).toBe(cleanText("alpha", "typed clean"));

        const fix = `${cleanText("alpha-upstream", "typed clean")}fixed for a check\n`;
        yield* serve((app) =>
          Effect.gen(function* () {
            const [first, last] = yield* changeIds(app, CLEAN);
            yield* decide(app, CLEAN, {
              changes: [
                { id: first!, choice: "upstream" },
                { id: last!, choice: "custom", text: "typed clean" },
              ],
            });
            yield* app.checks.saveFix(yield* currentRun(app), [{ path: CLEAN, text: fix }]);
          }),
        );

        const again = yield* rebuildAfterMainMoved("eta moved again");
        expect(itemOf(again, CLEAN).decision).toBeUndefined();
        expect(itemOf(again, CLEAN).picks).toBeUndefined();
        expect(yield* resultOfContent(CLEAN)).toBe(fix);
        expect(yield* resultOfContent(CONFLICT)).toContain("typed conflict\n");
        expect(yield* resultOfContent(PLACED)).toContain("typed placed\n");
      }),
    ),
  );
});
