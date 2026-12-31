import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import type { Run, Ship } from "@t3tools/contracts/plusplus/upstreamMerge";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { commitMerge } from "./commit.ts";
import { layerChildProcesses } from "./layers.ts";
import * as LegacyRuns from "./legacyRuns.ts";
import { RunStore, Script, ScriptFailed } from "./modules.ts";
import * as Process from "./process.ts";
import * as Store from "./runStore.ts";

const TAG = "v1.2.3";
const AT = "2026-01-01T00:00:00.000Z";
const NOT_VERIFIED = "The staged tree is not the verified one.";

const layerGit = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-merge-commit-git-" })),
  Layer.provide(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const layerStore = (root: string) =>
  Store.layer.pipe(
    Layer.provide(LegacyRuns.layer),
    Layer.provide(
      Layer.mergeAll(
        ServerConfig.layerTest(root, root),
        layerChildProcesses.pipe(Layer.provide(Process.layer)),
        Digest.layerWebCrypto,
      ),
    ),
  );

/** A repository in which the release is merged into the fork and not yet committed. */
const makePendingMerge = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const folder = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-merge-commit-" });
  const git = (...args: ReadonlyArray<string>) =>
    driver.execute({ operation: "commit.test", cwd: folder, args }).pipe(
      Effect.map(({ stdout }) => stdout.trim()),
      Effect.orDie,
    );
  const stage = (name: string, text: string) =>
    fileSystem
      .writeFileString(path.join(folder, name), text)
      .pipe(Effect.orDie, Effect.andThen(git("add", name)));

  yield* git("init", "--quiet", "--initial-branch=main");
  yield* git("config", "user.email", "test@test.com");
  yield* git("config", "user.name", "Test");
  yield* git("config", "commit.gpgsign", "false");
  yield* git("config", "core.autocrlf", "false");
  yield* stage("shared.txt", "shared\n");
  yield* git("commit", "--quiet", "-m", "shared");
  yield* git("checkout", "--quiet", "-b", "release");
  yield* stage("release.txt", "release\n");
  yield* git("commit", "--quiet", "-m", TAG);
  const upstreamSha = yield* git("rev-parse", "HEAD");
  yield* git("checkout", "--quiet", "main");
  yield* stage("fork.txt", "fork\n");
  yield* git("commit", "--quiet", "-m", "fork change");
  const baseSha = yield* git("rev-parse", "HEAD");
  const mergeBaseSha = yield* git("rev-parse", "HEAD~1");
  yield* git("merge", "--quiet", "--no-ff", "--no-commit", "release");
  return { folder, git, stage, pins: { baseSha, upstreamSha, mergeBaseSha } };
});

type Repository = Effect.Success<typeof makePendingMerge>;

const makeRun = ({ folder, pins }: Repository, overrides: Partial<Run> = {}): Run => {
  const fact = { state: "unknown" } as const;
  return {
    version: 2,
    revision: 1,
    runId: "run-1",
    projectId: ProjectId.make("project-1"),
    tag: TAG,
    forkCheckoutPath: folder,
    worktreePath: folder,
    branch: "main",
    pins,
    step: "commit",
    status: "running",
    startedAt: AT,
    stepStartedAt: AT,
    updatedAt: AT,
    items: [],
    checks: { state: "passed", results: [] },
    facts: {
      "no-conflicts": fact,
      "checks-pass": fact,
      "merge-commit": fact,
      "branch-pushed": fact,
      "pr-open": fact,
      "ci-green": fact,
      "tag-in-main": fact,
    },
    activity: [],
    ...overrides,
  };
};

const pushedShip = (pushedSha: string): Ship => ({
  stage: "ci",
  pushedSha,
  prNumber: 7,
  requiredChecks: [{ id: "ci", label: "CI", state: "passed", findings: [] }],
});

/**
 * Stands in for `finish`: it commits, amends or adopts with real git, but only a tree that
 * `verify` recorded.
 */
const makeFinishScript = (repository: Repository) => {
  const { git, pins } = repository;
  const calls: ReadonlyArray<string>[] = [];
  let verifiedTree = "";
  let failure: ScriptFailed | undefined;

  const isVerifiedCommit = Effect.fnUntraced(function* () {
    const parents = yield* git("rev-list", "--parents", "-n", "1", "HEAD");
    if (!parents.endsWith(` ${pins.baseSha} ${pins.upstreamSha}`)) return false;
    return (yield* git("rev-parse", "HEAD^{tree}")) === verifiedTree;
  });

  const commitVerified = Effect.fnUntraced(function* (args: ReadonlyArray<string>) {
    // As the script does: the verified commit is adopted before anything else is looked at.
    if (yield* isVerifiedCommit()) return true;
    if ((yield* git("write-tree")) !== verifiedTree) return false;
    const mergeHead = yield* git("rev-parse", "--verify", "--quiet", "MERGE_HEAD").pipe(
      Effect.catchDefect(() => Effect.succeed("")),
    );
    if (mergeHead !== "") {
      yield* git("commit", "--quiet", "--no-edit");
      return true;
    }
    if (!args.includes("--amend")) return false;
    yield* git("commit", "--quiet", "--amend", "--no-edit");
    return true;
  });

  const layer = Layer.succeed(Script, {
    run: (_command, args, { onEvent }) =>
      Effect.gen(function* () {
        calls.push(args);
        if (failure !== undefined) return yield* failure;
        if (!(yield* commitVerified(args))) {
          const findings = [{ message: NOT_VERIFIED }];
          const check = { id: "merge-state", label: "Merge state", state: "failed" } as const;
          yield* onEvent({ _tag: "check", check: { ...check, findings } });
          return {};
        }
        yield* onEvent({
          _tag: "committed",
          sha: yield* git("rev-parse", "HEAD"),
          parents: [pins.baseSha, pins.upstreamSha],
          tree: yield* git("rev-parse", "HEAD^{tree}"),
        });
        return {};
      }),
  });

  return {
    layer,
    calls,
    verify: Effect.map(git("write-tree"), (tree) => {
      verifiedTree = tree;
    }),
    fail: (next: ScriptFailed) => {
      failure = next;
    },
  };
};

const withMerge = <A, E, R>(
  body: (
    test: Repository & {
      readonly script: ReturnType<typeof makeFinishScript>;
      readonly readOutput: (step: "checks" | "commit") => Effect.Effect<string>;
    },
  ) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const repository = yield* makePendingMerge;
    const script = makeFinishScript(repository);
    const stateRoot = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-merge-commit-" });
    return yield* Effect.gen(function* () {
      const store = yield* RunStore;
      const state = yield* Store.MergeState;
      yield* store.create(makeRun(repository));
      const readOutput = (step: "checks" | "commit") =>
        state.readOutput("run-1", step).pipe(
          Effect.map(({ text }) => text),
          Effect.orDie,
        );
      return yield* body({ ...repository, script, readOutput });
    }).pipe(Effect.provide(Layer.mergeAll(script.layer, layerStore(stateRoot))));
  }).pipe(Effect.scoped, Effect.provide(layerGit));

const committedPatch = Effect.fnUntraced(function* ({ git, pins }: Repository) {
  return {
    sha: yield* git("rev-parse", "HEAD"),
    parents: [pins.baseSha, pins.upstreamSha] as const,
    tree: yield* git("rev-parse", "HEAD^{tree}"),
  };
});

const MERGE_STATE_FILES = ["MERGE_HEAD", "MERGE_MODE", "MERGE_MSG"] as const;

/** A verified merge whose commit was killed after it moved HEAD: git's merge state is still there. */
const leaveUnfinished = Effect.fnUntraced(function* (
  test: Repository & { readonly script: ReturnType<typeof makeFinishScript> },
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* test.script.verify;
  const files = MERGE_STATE_FILES.map((name) => path.join(test.folder, ".git", name));
  const texts = yield* Effect.forEach(files, (file) => fileSystem.readFileString(file));
  yield* test.git("commit", "--quiet", "--no-edit");
  yield* Effect.forEach(files, (file, index) => fileSystem.writeFileString(file, texts[index]!));
  return yield* committedPatch(test);
});

const remainingMergeState = Effect.fnUntraced(function* ({ folder }: Repository) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* Effect.filter(MERGE_STATE_FILES, (name) =>
    fileSystem.exists(path.join(folder, ".git", name)),
  );
});

const leftoverWork = [
  ["a staged change", { name: "fork.txt", isStaged: true }],
  ["an unstaged change", { name: "fork.txt", isStaged: false }],
  ["an untracked file", { name: "notes.txt", isStaged: false }],
] as const;

describe("commitMerge on a merge git left unfinished", () => {
  it.live("adopts the commit and removes git's merge state", () =>
    withMerge(
      Effect.fnUntraced(function* (test) {
        const commit = yield* leaveUnfinished(test);

        const outcome = yield* commitMerge(makeRun(test));
        const found = { ...commit, byUser: true as const };

        expect(outcome).toEqual({ next: "commit", status: "waiting", patch: { commit: found } });
        expect(yield* test.git("rev-parse", "HEAD")).toBe(commit.sha);
        expect(yield* remainingMergeState(test)).toEqual([]);
      }),
    ),
  );

  it.live("saves the commit before it deletes, and finishes a removal that was killed", () =>
    withMerge(
      Effect.fnUntraced(function* (test) {
        const fileSystem = yield* FileSystem.FileSystem;
        const store = yield* RunStore;
        const commit = yield* leaveUnfinished(test);
        const killed = { ...fileSystem, remove: () => Effect.die("killed") };

        const exit = yield* commitMerge(makeRun(test)).pipe(
          Effect.provideService(FileSystem.FileSystem, killed),
          Effect.exit,
        );
        const saved = yield* store.get("run-1");
        expect(exit._tag).toBe("Failure");
        expect(saved.commit).toEqual({ ...commit, byUser: true });
        expect(yield* remainingMergeState(test)).toEqual(MERGE_STATE_FILES);

        expect(yield* commitMerge(saved)).toMatchObject({
          patch: { commit: { ...commit, byUser: true } },
        });
        expect(yield* remainingMergeState(test)).toEqual([]);
      }),
    ),
  );

  it.live.each(leftoverWork)("stops and keeps everything with %s", ([, { name, isStaged }]) =>
    withMerge(
      Effect.fnUntraced(function* (test) {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const store = yield* RunStore;
        const commit = yield* leaveUnfinished(test);
        const file = path.join(test.folder, name);
        yield* fileSystem.writeFileString(file, "work\n");
        if (isStaged) yield* test.git("add", name);

        const outcome = yield* commitMerge(makeRun(test));

        expect(outcome).toMatchObject({
          stopped: { step: "commit", code: "folder", action: "retry" },
        });
        expect(yield* test.readOutput("commit")).toContain(name);
        expect((yield* store.get("run-1")).commit).toEqual({ ...commit, byUser: true });
        expect(yield* remainingMergeState(test)).toEqual(MERGE_STATE_FILES);
        expect(yield* fileSystem.readFileString(file)).toBe("work\n");
        expect(yield* test.git("rev-parse", "HEAD")).toBe(commit.sha);
        expect(test.script.calls.some((args) => args.includes("--amend"))).toBe(false);
      }),
    ),
  );

  it.live("refuses another commit in MERGE_HEAD", () =>
    withMerge(
      Effect.fnUntraced(function* (test) {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* leaveUnfinished(test);
        yield* fileSystem.writeFileString(
          path.join(test.folder, ".git", "MERGE_HEAD"),
          `${test.pins.mergeBaseSha}\n`,
        );

        expect(yield* commitMerge(makeRun(test))).toMatchObject({
          stopped: { code: "git", action: "rebuild" },
        });
        expect(test.script.calls).toEqual([]);
        expect(yield* remainingMergeState(test)).toEqual(MERGE_STATE_FILES);
      }),
    ),
  );
});

describe("commitMerge", () => {
  it.live("commits the pending merge and adopts the same commit on a repeat", () =>
    withMerge(
      Effect.fnUntraced(function* (test) {
        yield* test.script.verify;

        const first = yield* commitMerge(makeRun(test));
        const commit = yield* committedPatch(test);
        expect(first).toEqual({ next: "commit", status: "waiting", patch: { commit } });

        // As after a restart: MERGE_HEAD is gone and the run has not saved the commit.
        const repeat = yield* commitMerge(makeRun(test));
        expect(repeat).toEqual({
          ...first,
          patch: { commit: { ...commit, byUser: true } },
        });
        expect(yield* test.git("rev-list", "--count", "HEAD")).toBe("4");
        expect(test.script.calls.map((args) => args.includes("--amend"))).toEqual([false, false]);
      }),
    ),
  );

  it.live("repeats the app's own recorded commit without marking it as the user's", () =>
    withMerge(
      Effect.fnUntraced(function* (test) {
        yield* test.git("commit", "--quiet", "--no-edit");
        const commit = yield* committedPatch(test);
        yield* test.script.verify;

        expect(yield* commitMerge(makeRun(test, { commit }))).toEqual({
          next: "commit",
          status: "waiting",
          patch: { commit },
        });
        expect(test.script.calls.map((args) => args.includes("--amend"))).toEqual([false]);
      }),
    ),
  );

  it.live("keeps a commit made outside the app and sends another tree back to the checks", () =>
    withMerge(
      Effect.fnUntraced(function* (test) {
        yield* test.script.verify;
        yield* test.stage("fork.txt", "changed after the checks\n");
        yield* test.git("commit", "--quiet", "--no-edit");
        const outside = yield* committedPatch(test);

        const fixed = { you: 2, ai: 1 };
        const checks: Run["checks"] = { state: "passed", results: [], fixed };
        const outcome = yield* commitMerge(makeRun(test, { checks }));

        expect(outcome).toEqual({
          next: "checks",
          status: "waiting",
          patch: {
            checks: { state: "not-run", results: [], fixed },
            commit: { ...outside, byUser: true },
          },
        });
        expect(yield* test.git("rev-parse", "HEAD")).toBe(outside.sha);
        expect(yield* test.readOutput("checks")).toContain(NOT_VERIFIED);
      }),
    ),
  );

  it.live("amends a staged fix and asks for a push only of a commit that was pushed", () =>
    withMerge(
      Effect.fnUntraced(function* (test) {
        yield* test.git("commit", "--quiet", "--no-edit");
        const pushed = yield* test.git("rev-parse", "HEAD");
        yield* test.stage("fork.txt", "fixed\n");
        yield* test.script.verify;

        const ship = pushedShip(pushed);
        const made = { sha: pushed, parents: [test.pins.baseSha, test.pins.upstreamSha] as const };
        const tree = yield* test.git("rev-parse", "HEAD^{tree}");
        const outcome = yield* commitMerge(makeRun(test, { ship, commit: { ...made, tree } }));
        const commit = yield* committedPatch(test);
        expect(commit.sha).not.toBe(pushed);
        expect(test.script.calls[0]).toContain("--amend");
        expect(outcome).toEqual({
          next: "commit",
          status: "waiting",
          patch: { commit, ship: { ...ship, stage: "push-fix", requiredChecks: [] } },
        });

        yield* test.stage("fork.txt", "fixed again\n");
        yield* test.script.verify;
        const unpushed = yield* commitMerge(makeRun(test, { commit }));
        expect(unpushed).toEqual({
          next: "commit",
          status: "waiting",
          patch: { commit: yield* committedPatch(test) },
        });
      }),
    ),
  );

  it.live("keeps the user's mark when the app amends their commit", () =>
    withMerge(
      Effect.fnUntraced(function* (test) {
        yield* test.git("commit", "--quiet", "--no-edit");
        const original = yield* committedPatch(test);
        yield* test.stage("fork.txt", "fixed by the app\n");
        yield* test.script.verify;

        const outcome = yield* commitMerge(
          makeRun(test, { commit: { ...original, byUser: true } }),
        );

        expect(outcome).toEqual({
          next: "commit",
          status: "waiting",
          patch: { commit: { ...(yield* committedPatch(test)), byUser: true } },
        });
      }),
    ),
  );

  it.live.each(["recorded", "unrecorded"] as const)(
    "replaces no commit the user made, with the merge commit %s",
    (record) =>
      withMerge(
        Effect.fnUntraced(function* (test) {
          yield* test.git("commit", "--quiet", "--no-edit");
          const commit = yield* committedPatch(test);
          yield* test.git("commit", "--quiet", "--amend", "-m", "by hand");
          const own = yield* test.git("rev-parse", "HEAD");
          yield* test.stage("fork.txt", "staged after it\n");
          yield* test.script.verify;
          const run = makeRun(test, record === "recorded" ? { commit } : {});

          const outcome = yield* commitMerge(run);

          expect(outcome).toMatchObject({ stopped: { code: "git", action: "retry" } });
          expect(yield* test.git("rev-parse", "HEAD")).toBe(own);
          expect(yield* test.git("diff", "--cached", "--name-only")).toBe("fork.txt");
          expect(test.script.calls).toEqual([]);
        }),
      ),
  );

  it.live("stops for a rebuild, changing nothing, when the folder holds something else", () =>
    withMerge(
      Effect.fnUntraced(function* (test) {
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const rebuild = { stopped: { step: "commit", code: "git", action: "rebuild" } };
        const { baseSha, upstreamSha } = test.pins;
        yield* fileSystem.writeFileString(
          path.join(test.folder, ".git", "MERGE_HEAD"),
          `${upstreamSha}\n${test.pins.mergeBaseSha}\n`,
        );

        expect(yield* commitMerge(makeRun(test))).toMatchObject(rebuild);
        expect(yield* test.git("rev-parse", "HEAD")).toBe(baseSha);

        yield* test.git("merge", "--abort");
        yield* test.git("commit", "--quiet", "--allow-empty", "-m", "unrelated");
        const unrelated = yield* test.git("rev-parse", "HEAD");

        expect(yield* commitMerge(makeRun(test))).toMatchObject(rebuild);
        expect(yield* test.git("rev-parse", "HEAD")).toBe(unrelated);
        expect(test.script.calls).toEqual([]);
      }),
    ),
  );

  it.live("is not fooled by a replace ref that gives a commit the merge's parents", () =>
    withMerge(
      Effect.fnUntraced(function* (test) {
        const { baseSha, upstreamSha } = test.pins;
        const tree = yield* test.git("write-tree");
        const ordinary = yield* test.git("commit-tree", tree, "-p", baseSha, "-m", "ordinary");
        const merge = yield* test.git(
          "commit-tree",
          tree,
          "-p",
          baseSha,
          "-p",
          upstreamSha,
          "-m",
          "merge",
        );
        yield* test.git("merge", "--quit");
        yield* test.git("update-ref", "HEAD", ordinary);
        yield* test.git("replace", ordinary, merge);

        expect(yield* commitMerge(makeRun(test))).toMatchObject({
          stopped: { code: "git", action: "rebuild" },
        });
        expect(test.script.calls).toEqual([]);
      }),
    ),
  );

  it.live("is not fooled by a grafts line that gives a commit the merge's parents", () =>
    withMerge(
      Effect.fnUntraced(function* (test) {
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const { baseSha, upstreamSha } = test.pins;
        const tree = yield* test.git("write-tree");
        const ordinary = yield* test.git("commit-tree", tree, "-p", baseSha, "-m", "ordinary");
        yield* test.git("merge", "--quit");
        yield* test.git("update-ref", "HEAD", ordinary);
        yield* fileSystem.writeFileString(
          path.join(test.folder, ".git", "info", "grafts"),
          `${ordinary} ${baseSha} ${upstreamSha}\n`,
        );

        expect(yield* commitMerge(makeRun(test))).toMatchObject({
          stopped: { code: "git", action: "rebuild" },
        });
        expect(test.script.calls).toEqual([]);
        expect(yield* test.git("rev-parse", "HEAD")).toBe(ordinary);
      }),
    ),
  );

  it.live("offers a retry with the script's own lines when the script fails", () =>
    withMerge(
      Effect.fnUntraced(function* (test) {
        const lines = ["fatal: cannot write the commit"];
        test.script.fail(new ScriptFailed({ code: "git", lines }));

        expect(yield* commitMerge(makeRun(test))).toEqual({
          stopped: { step: "commit", code: "git", lines, action: "retry", hasOutput: true },
        });
        expect(yield* test.readOutput("commit")).toContain(lines[0]);
      }),
    ),
  );
});
