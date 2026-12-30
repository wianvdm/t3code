import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { GitCommandError, ProjectId } from "@t3tools/contracts";
import { FORK_HOST, FORK_REPOSITORY } from "@t3tools/plusplus/forkRepository";
import {
  type Item,
  MergeFailure,
  type Pins,
  type Run,
  type Stop,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import type { ScriptEvent } from "@t3tools/contracts/plusplus/upstreamMergeScript";
import { activityText, isImportantActivity } from "@t3tools/plusplus/upstreamMergeActivity";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { layerChildProcesses } from "./layers.ts";
import * as LegacyRuns from "./legacyRuns.ts";
import { MergeConfig } from "./mergeConfig.ts";
import {
  CleanupModule,
  DecisionsModule,
  FolderModule,
  notBuilt,
  RulesModule,
  RunStore,
  Script,
  ScriptFailed,
} from "./modules.ts";
import * as Process from "./process.ts";
import * as Rules from "./rules.ts";
import * as Store from "./runStore.ts";

const TAG = "v1.2.3";
const RUN_ID = "run-1";
const AT = "2026-01-01T00:00:00.000Z";
/** The saved format by which a run knows its own folder and branch. */
const MERGE_MARK = `upstream-merge run ${RUN_ID}`;
const FATAL_LINE = "fatal: refusing to merge unrelated histories";
const FORK_URL = `https://${FORK_HOST}/${FORK_REPOSITORY}.git`;
const OTHER_URL = "https://github.com/somebody/else.git";

const item = (path: string, overrides: Partial<Item> = {}): Item => ({
  path,
  kind: "both-changed",
  area: "server",
  title: `Title ${path}`,
  summary: `Summary ${path}`,
  inputs: { base: "new-base", ours: "new-ours", theirs: "new-theirs" },
  changes: [],
  revision: 0,
  ...overrides,
});

const DECIDED = item("decided.ts", {
  title: "Old title",
  inputs: { base: "old-base", ours: "old-ours", theirs: "old-theirs" },
  changes: [{ id: "1", label: "Change", line: 1, choice: "ours", locked: true }],
  decision: { by: "you", choice: "custom", result: "result-blob", at: AT },
  assigned: "you",
  draft: "draft-blob",
  picks: "picks-blob",
  locked: true,
  revision: 4,
});
const KEPT = { ...DECIDED, title: "Title decided.ts" };
const FOUND = [item("decided.ts"), item("new.ts")];

const UNDECIDED = item("open.ts", {
  inputs: { base: "old-base", ours: "old-ours", theirs: "old-theirs" },
  changes: [
    { id: "1", label: "Picked", line: 1, choice: "upstream" },
    { id: "2", label: "Not picked", line: 9 },
  ],
  draft: "draft-blob",
  revision: 2,
});

const CHECK = {
  id: "workflow",
  label: "Upstream workflows",
  state: "failed",
  findings: [{ message: "A new workflow" }],
} as const;

const UNUSABLE: Stop = {
  step: "rules",
  code: "folder",
  lines: ["The folder is gone."],
  action: "rebuild",
  hasOutput: false,
};

const DECIDE_NEXT = { next: "decide", status: "waiting" };

const foreignStop = (name: string): { readonly stopped: Stop } => ({
  stopped: {
    step: "rules",
    code: "folder",
    lines: [`The ${name} was not made by this merge. Move or rename it, then rebuild the merge.`],
    action: "rebuild",
    hasOutput: false,
  },
});

type GitInput = GitVcsDriver.ExecuteGitInput;
type GitRun = Effect.Effect<GitVcsDriver.ExecuteGitResult, GitCommandError>;

const successfulGit = (stdout: string): GitRun =>
  Effect.succeed({
    exitCode: 0 as GitVcsDriver.ExecuteGitResult["exitCode"],
    stdout,
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
  });
const REFUSED_FETCH: GitRun = Effect.succeed({
  exitCode: 128 as GitVcsDriver.ExecuteGitResult["exitCode"],
  stdout: "",
  stderr: "fatal: unable to access 'https://user:secret-token@example.com/fork.git/'\n",
  stdoutTruncated: false,
  stderrTruncated: false,
});
const REFUSED_LINES = [
  "fatal: unable to access 'https://example.com/fork.git/'",
  "Could not get the newest main.",
];

type ScriptRun = Effect.Effect<{ readonly files?: number }, ScriptFailed>;

interface Behaviour {
  readonly events?: ReadonlyArray<ScriptEvent>;
  /** Runs after the events. */
  readonly script?: ScriptRun;
  readonly folderStop?: Stop;
  readonly removeStop?: Stop;
  /** Takes the place of a git command of the module; undefined lets it run. */
  readonly git?: (input: GitInput) => GitRun | undefined;
  readonly reapply?: (run: Run) => Effect.Effect<Run, MergeFailure>;
}

const FOREIGN_NAMES = [
  "branch",
  "folder",
  "worktree on its branch",
  "branch under its own folder",
  "branch without a reflog under its own folder",
] as const;
type ForeignName = (typeof FOREIGN_NAMES)[number];

interface Fixture {
  readonly behave: (behaviour: Behaviour) => void;
  /** Cleanup, script and reapply calls, in order. */
  readonly calls: ReadonlyArray<string>;
  readonly scriptArguments: ReadonlyArray<ReadonlyArray<string>>;
  /** The saved progress label at the moment each module was called. */
  readonly labels: ReadonlyArray<string>;
  readonly pins: Pins;
  readonly origin: string;
  readonly fork: string;
  readonly folder: string;
  readonly gitIn: (cwd: string, ...args: ReadonlyArray<string>) => Effect.Effect<string>;
  readonly create: (overrides?: Partial<Run>) => Effect.Effect<Run, MergeFailure>;
  /** Makes the branch at the base, as the module does before it makes the folder. */
  readonly markBranch: (branch: string) => Effect.Effect<string>;
  /** Takes the name as something else would, and returns how the stop calls it. */
  readonly makeForeign: (kind: ForeignName) => Effect.Effect<string>;
}

const layerGit = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-merge-rules-git-" })),
  Layer.provideMerge(VcsProcess.layer),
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

/** A fork cloned from `origin`, whose main and release share one older commit. */
const makeRepositories = Effect.fnUntraced(function* (root: string, gitIn: Fixture["gitIn"]) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const origin = path.join(root, "origin");
  const fork = path.join(root, "fork");
  yield* fileSystem.makeDirectory(origin);
  yield* gitIn(origin, "init", "--quiet", "--initial-branch=main");
  yield* fileSystem.writeFileString(
    path.join(origin, ".git", "config"),
    "[user]\n\temail = test@test.com\n\tname = Test\n[commit]\n\tgpgsign = false\n",
    { flag: "a" },
  );
  yield* fileSystem.writeFileString(path.join(origin, "file.txt"), "text\n");
  yield* gitIn(origin, "add", "file.txt");
  yield* gitIn(origin, "commit", "--quiet", "-m", "shared");
  const upstreamSha = yield* gitIn(origin, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", TAG);
  yield* gitIn(origin, "update-ref", "refs/heads/release", upstreamSha);
  yield* gitIn(origin, "commit", "--quiet", "--allow-empty", "-m", "fork change");
  const history = yield* gitIn(origin, "rev-parse", "HEAD", "HEAD~1");
  const [baseSha = "", mergeBaseSha = ""] = history.split(/\r?\n/);
  yield* gitIn(root, "clone", "--quiet", origin, fork);
  yield* gitIn(fork, "remote", "set-url", "origin", FORK_URL);
  yield* gitIn(fork, "config", `url.${origin}.insteadOf`, FORK_URL);
  return { origin, fork, pins: { baseSha, upstreamSha, mergeBaseSha } };
});

const withRules = <A, E, R>(
  body: (
    fixture: Fixture & {
      readonly rules: RulesModule["Service"];
      readonly store: RunStore["Service"];
      readonly state: Store.MergeState["Service"];
    },
  ) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-merge-rules-" });
    const gitIn: Fixture["gitIn"] = (cwd, ...args) =>
      git.execute({ operation: "rules.test", cwd, args }).pipe(
        Effect.map(({ stdout }) => stdout.trim()),
        Effect.orDie,
      );
    const { origin, fork, pins } = yield* makeRepositories(root, gitIn);
    const folder = `${fork}-upstream-sync-${TAG}`;
    const branch = `sync/upstream-${TAG}`;

    const markBranch: Fixture["markBranch"] = (name) => {
      const mark = ["--create-reflog", "-m", MERGE_MARK, `refs/heads/${name}`, pins.baseSha];
      return gitIn(fork, "update-ref", ...mark);
    };

    let behaviour: Behaviour = {};
    const calls: string[] = [];
    const scriptArguments: ReadonlyArray<string>[] = [];
    const labels: string[] = [];

    const layerFakes = Layer.unwrap(
      Effect.gen(function* () {
        const store = yield* RunStore;
        const record = Effect.fnUntraced(function* (call: string) {
          calls.push(call);
          const { progress } = yield* store.get(RUN_ID).pipe(Effect.orDie);
          labels.push(progress?.label ?? "none");
        });
        return Layer.mergeAll(
          Layer.succeed(Script, {
            run: (command, args, { onEvent }) =>
              Effect.gen(function* () {
                yield* record(command);
                scriptArguments.push(args);
                yield* Effect.forEach(behaviour.events ?? [], onEvent, { discard: true });
                return yield* behaviour.script ?? Effect.succeed({ files: 7 });
              }),
          }),
          Layer.succeed(FolderModule, {
            validate: () => Effect.as(record("validate"), behaviour.folderStop ?? null),
          }),
          Layer.succeed(CleanupModule, {
            inspect: notBuilt,
            clear: notBuilt,
            resumeDeletes: notBuilt,
            // Like the real removal it can start over when the folder is already gone.
            remove: (_run, reason) =>
              Effect.gen(function* () {
                yield* record(`remove ${reason}`);
                if (behaviour.removeStop !== undefined) {
                  return { stopped: behaviour.removeStop } as const;
                }
                if (yield* fileSystem.exists(folder)) {
                  yield* gitIn(fork, "worktree", "remove", "--force", "--force", folder);
                  yield* gitIn(fork, "branch", "-D", branch);
                }
                yield* gitIn(fork, "update-ref", "-d", `refs/upstream-sync/${TAG}`);
                return { next: "rules", status: "removing" } as const;
              }).pipe(Effect.orDie),
          }),
          Layer.succeed(DecisionsModule, {
            content: notBuilt,
            decide: notBuilt,
            decideMany: notBuilt,
            lock: notBuilt,
            reopenForAi: notBuilt,
            reopenForUser: notBuilt,
            settleFromFolder: notBuilt,
            reapply: (run) =>
              Effect.andThen(record("reapply"), (behaviour.reapply ?? Effect.succeed)(run)),
          }),
        );
      }),
    );
    const layerRules = Rules.layer.pipe(
      Layer.provideMerge(layerFakes),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(MergeConfig, { tag: null, baseBranch: "main", error: null }),
          Layer.succeed(GitVcsDriver.GitVcsDriver, {
            ...git,
            execute: (input) => behaviour.git?.(input) ?? git.execute(input),
          }),
          Process.layer,
        ),
      ),
      Layer.provideMerge(layerStore(root)),
    );

    return yield* Effect.gen(function* () {
      const store = yield* RunStore;
      const fact = { state: "unknown" } as const;
      return yield* body({
        rules: yield* RulesModule,
        store,
        state: yield* Store.MergeState,
        behave: (next) => {
          behaviour = next;
        },
        calls,
        scriptArguments,
        labels,
        pins,
        origin,
        fork,
        folder,
        gitIn,
        makeForeign: Effect.fnUntraced(function* (kind) {
          if (kind === "branch") {
            yield* gitIn(fork, "branch", branch);
            return `branch ${branch}`;
          }
          if (kind.endsWith("under its own folder")) {
            const ref = `refs/heads/${branch}`;
            const lock = ["--lock", "--reason", MERGE_MARK];
            yield* markBranch(branch);
            yield* gitIn(fork, "worktree", "add", "--quiet", ...lock, folder, branch);
            yield* gitIn(fork, "update-ref", "-d", ref);
            const update =
              kind === "branch under its own folder"
                ? ["update-ref", "--create-reflog", "-m", "upstream-merge run another-run"]
                : ["-c", "core.logAllRefUpdates=false", "update-ref"];
            yield* gitIn(fork, ...update, ref, pins.baseSha);
            return `branch ${branch}`;
          }
          if (kind === "folder") yield* fileSystem.makeDirectory(folder).pipe(Effect.orDie);
          if (kind === "worktree on its branch") {
            yield* markBranch(branch);
            yield* gitIn(fork, "worktree", "add", "--quiet", folder, branch);
          }
          return `folder ${folder}`;
        }),
        markBranch,
        create: (overrides) =>
          store.create({
            version: 2,
            revision: 1,
            runId: RUN_ID,
            projectId: ProjectId.make("project-1"),
            tag: TAG,
            forkCheckoutPath: fork,
            worktreePath: folder,
            branch,
            pins,
            step: "rules",
            status: "running",
            startedAt: AT,
            stepStartedAt: AT,
            updatedAt: AT,
            items: [],
            checks: { state: "not-run", results: [] },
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
          }),
      });
    }).pipe(Effect.provide(layerRules));
  }).pipe(Effect.scoped, Effect.provide(layerGit));

const found = (items: ReadonlyArray<Item>): ReadonlyArray<ScriptEvent> =>
  items.map((entry) => ({ _tag: "item", item: entry }));

const argumentsFor = (folder: string, pins: Pins) => [
  "--cwd",
  folder,
  "--tag",
  TAG,
  "--base-sha",
  pins.baseSha,
  "--upstream-sha",
  pins.upstreamSha,
  "--merge-base-sha",
  pins.mergeBaseSha,
];

/** What the service saves before it calls `rebuild`: the step stays the one that had stopped. */
const REBUILDING: Partial<Run> = {
  step: "ship",
  status: "removing",
  removal: { reason: "rebuild", stage: "stop-work", from: { step: "ship", status: "stopped" } },
  items: [DECIDED, item("closed.ts")],
};
const MAIN_MOVED: Partial<Run> = {
  ...REBUILDING,
  removal: { reason: "rebuild", stage: "stop-work", from: { step: "ship", status: "waiting" } },
};

describe("run", () => {
  it.live("saves progress first, passes the pins on and returns what the rules found", () =>
    withRules(
      Effect.fnUntraced(function* (test) {
        const started = yield* test.create();
        const seen: Array<string | undefined> = [];
        const given: Run[] = [];
        test.behave({
          reapply: (run) => {
            given.push(run);
            return Effect.succeed(run);
          },
          events: [
            { _tag: "progress", label: "Applying the rules", done: 1, total: 2 },
            { _tag: "progress", label: "Applying the rules", done: 2, total: 2 },
            ...found(FOUND),
            { _tag: "noted", count: 3 },
            { _tag: "check", check: CHECK },
          ],
          script: Effect.gen(function* () {
            const { progress } = yield* test.store.get(RUN_ID).pipe(Effect.orDie);
            seen.push(progress?.label);
            return { files: 7 };
          }),
        });

        const outcome = yield* test.rules.run(started);

        // Without a patch: it would undo what reapply saved.
        expect(outcome).toEqual(DECIDE_NEXT);
        const rulesResult = {
          items: FOUND,
          files: 7,
          noted: 3,
          checks: { state: "not-run", results: [CHECK] },
        };
        expect(yield* test.store.get(RUN_ID)).toMatchObject(rulesResult);
        expect(given).toHaveLength(1);
        expect(given[0]).toMatchObject(rulesResult);
        expect(test.scriptArguments).toEqual([argumentsFor(test.folder, test.pins)]);
        expect(test.labels).toEqual(["Preparing the merge folder", "Reading the changes"]);
        expect(seen).toEqual(["Applying the rules"]);
        expect(yield* test.gitIn(test.folder, "rev-parse", "HEAD")).toBe(test.pins.baseSha);

        // Cut off after the folder was made: it is this merge's own, so it is checked and used.
        yield* test.rules.run(yield* test.store.get(RUN_ID));
        expect(test.calls).toEqual(["prepare", "reapply", "validate", "prepare", "reapply"]);
        expect(test.labels[2]).toBe("Preparing the merge folder");
      }),
    ),
  );

  it.live.each([
    { name: "fails", reapply: notBuilt, logged: "not built yet" },
    { name: "dies", reapply: () => Effect.die("broken"), logged: "Could not read the changes." },
  ])("keeps the rules result when reading the changes $name", ({ reapply, logged }) =>
    withRules(
      Effect.fnUntraced(function* (test) {
        const started = yield* test.create();
        test.behave({ events: [...found(FOUND), { _tag: "check", check: CHECK }], reapply });

        expect(yield* test.rules.run(started)).toEqual(DECIDE_NEXT);

        const saved = yield* test.store.get(RUN_ID);
        expect(saved.items).toEqual(FOUND);
        expect(saved.checks.results).toEqual([CHECK]);
        expect((yield* test.state.readOutput(RUN_ID, "rules")).text).toContain(logged);
        expect(saved.activity.map(({ text }) => [isImportantActivity(text), text])).toEqual([
          ["always", activityText.changesUnread()],
        ]);
      }),
    ),
  );

  it.live("goes on when the rules result cannot be recorded, and says why", () =>
    withRules(
      Effect.fnUntraced(function* (test) {
        const started = yield* test.create();
        test.behave({
          events: found(FOUND),
          git: (input) =>
            input.args.includes("write-tree")
              ? Effect.fail(
                  new GitCommandError({
                    operation: "rules.test",
                    command: "git write-tree",
                    cwd: input.cwd,
                    detail: "injected snapshot failure",
                  }),
                )
              : undefined,
        });

        expect(yield* test.rules.run(started)).toEqual(DECIDE_NEXT);
        expect(test.calls).toEqual(["prepare", "reapply"]);
        expect((yield* test.state.readOutput(RUN_ID, "rules")).text).toContain(
          "injected snapshot failure",
        );
      }),
    ),
  );

  it.live.each(FOREIGN_NAMES)(
    "never adopts a foreign %s, also after a restart before the names were looked at",
    (kind) =>
      withRules(
        Effect.fnUntraced(function* (test) {
          // Saved again by the restart and the continue, with nothing made yet.
          const continued = yield* test.create({ revision: 4 });
          const name = yield* test.makeForeign(kind);

          const outcome = yield* test.rules.run(continued);

          expect(test.calls).toEqual([]);
          expect(outcome).toEqual(foreignStop(name));
        }),
      ),
  );

  it.live("goes on after a cut-off between its branch and its folder", () =>
    withRules(
      Effect.fnUntraced(function* (test) {
        const { branch } = yield* test.create();
        yield* test.markBranch(branch);
        test.behave({ events: found(FOUND) });

        const outcome = yield* test.rules.run(yield* test.store.get(RUN_ID));

        expect(outcome).toMatchObject(DECIDE_NEXT);
        expect(yield* test.gitIn(test.folder, "rev-parse", "HEAD")).toBe(test.pins.baseSha);
      }),
    ),
  );

  it.live("offers a retry only when the folder can go on, and keeps git's lines", () =>
    withRules(
      Effect.fnUntraced(function* (test) {
        yield* test.create();
        const stopOf = Effect.fnUntraced(function* (code: Stop["code"], folderStop?: Stop) {
          test.behave({
            script: Effect.fail(new ScriptFailed({ code, lines: [FATAL_LINE] })),
            ...(folderStop === undefined ? {} : { folderStop }),
          });
          const outcome = yield* test.rules.run(yield* test.store.get(RUN_ID));
          return "stopped" in outcome ? outcome.stopped : null;
        });
        const stop = { step: "rules", lines: [FATAL_LINE], hasOutput: true };

        expect(yield* stopOf("git")).toEqual({ ...stop, code: "git", action: "rebuild" });
        expect(yield* stopOf("tool")).toEqual({ ...stop, code: "tool", action: "retry" });
        expect((yield* test.state.readOutput(RUN_ID, "rules")).text).toContain(FATAL_LINE);

        const fileSystem = yield* FileSystem.FileSystem;
        const gitDir = yield* test.gitIn(test.folder, "rev-parse", "--absolute-git-dir");
        yield* fileSystem.writeFileString(`${gitDir}/MERGE_HEAD`, `${test.pins.upstreamSha}\n`);
        expect(yield* stopOf("git")).toEqual({ ...stop, code: "git", action: "retry" });

        // An unusable folder never reaches the script.
        const before = test.scriptArguments.length;
        expect(yield* stopOf("tool", UNUSABLE)).toEqual(UNUSABLE);
        expect(test.scriptArguments).toHaveLength(before);
      }),
    ),
  );

  it.live("offers a rebuild when the script left an unusable folder", () =>
    withRules(
      Effect.fnUntraced(function* (test) {
        const started = yield* test.create();
        test.behave({
          script: Effect.fail(new ScriptFailed({ code: "tool", lines: ["error: broken"] })),
          folderStop: UNUSABLE,
        });
        // The folder does not exist yet, so only the check after the failure sees the stop.
        expect(yield* test.rules.run(started)).toEqual({
          stopped: {
            step: "rules",
            code: "tool",
            lines: ["error: broken"],
            action: "rebuild",
            hasOutput: true,
          },
        });
      }),
    ),
  );
});

describe("rebuild", () => {
  it.live("removes, repeats the rules on the same pins and puts the choices back", () =>
    withRules(
      Effect.fnUntraced(function* (test) {
        const removing = yield* test.create(REBUILDING);
        const reapplied = { ...KEPT, title: "Saved by reapply" };
        const given: Run[] = [];
        test.behave({
          events: found(FOUND),
          reapply: (run) => {
            given.push(run);
            return test.store.change(run.runId, { status: ["removing"] }, (current) => ({
              ...current,
              items: [reapplied, item("new.ts")],
            }));
          },
        });

        // Without a patch: it would undo what reapply saved.
        expect(yield* test.rules.rebuild(removing)).toEqual(DECIDE_NEXT);

        expect(test.calls).toEqual(["remove rebuild", "prepare", "reapply"]);
        expect(test.labels[0]).toBe("Removing the old merge folder");
        expect(test.scriptArguments).toEqual([argumentsFor(test.folder, test.pins)]);
        expect(given[0]).toMatchObject({ pins: test.pins, files: 7, status: "removing" });
        // The choice comes with the inputs it was made on, the closed file is gone.
        expect(given[0]?.items).toEqual([KEPT, item("new.ts")]);
        const saved = yield* test.store.get(RUN_ID);
        expect(saved.items).toEqual([reapplied, item("new.ts")]);
      }),
    ),
  );

  it.live("takes new pins when main moved, and never a moved tag", () =>
    withRules(
      Effect.fnUntraced(function* (test) {
        const removing = yield* test.create(REBUILDING);
        yield* test.gitIn(test.origin, "commit", "--quiet", "--allow-empty", "-m", "moved");
        yield* test.gitIn(test.origin, "tag", TAG, "main");
        const fileSystem = yield* FileSystem.FileSystem;
        const fetchHead = `${test.fork}/.git/FETCH_HEAD`;
        yield* fileSystem.writeFileString(fetchHead, "from the user");
        const pins = {
          ...test.pins,
          baseSha: yield* test.gitIn(test.origin, "rev-parse", "main"),
        };
        test.behave({ events: found(FOUND) });

        expect(yield* test.rules.rebuild(removing)).toEqual(DECIDE_NEXT);

        expect(test.scriptArguments).toEqual([argumentsFor(test.folder, pins)]);
        expect(yield* test.gitIn(test.folder, "rev-parse", "HEAD")).toBe(pins.baseSha);
        const saved = yield* test.store.get(RUN_ID);
        expect(saved.pins).toEqual(pins);
        expect(saved.items).toEqual([KEPT, item("new.ts")]);
        expect(yield* test.gitIn(test.fork, "tag", "--list")).toBe("");
        expect(yield* fileSystem.readFileString(fetchHead)).toBe("from the user");
      }),
    ),
  );

  it.live("keeps its base when origin refuses after a stop, and hides the token", () =>
    withRules(
      Effect.fnUntraced(function* (test) {
        const removing = yield* test.create(REBUILDING);
        const environments: Array<GitInput["env"]> = [];
        test.behave({
          events: found(FOUND),
          git: (input) => {
            if (input.args[0] !== "fetch") return undefined;
            environments.push(input.env);
            return REFUSED_FETCH;
          },
        });

        expect(yield* test.rules.rebuild(removing)).toEqual(DECIDE_NEXT);

        const { text } = yield* test.state.readOutput(RUN_ID, "rules");
        expect(text).not.toContain("secret-token");
        expect(text).toContain([...REFUSED_LINES, "The merge keeps its base."].join("\n"));
        expect(environments).toMatchObject([
          { GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" },
        ]);
        expect((yield* test.store.get(RUN_ID)).pins).toEqual(test.pins);
      }),
    ),
  );

  it.live(
    "keeps the finished folder while main moved and origin refuses, however often asked",
    () =>
      withRules(
        Effect.fnUntraced(function* (test) {
          const removing = yield* test.create(MAIN_MOVED);
          const { upstreamSha } = test.pins;
          yield* test.markBranch(removing.branch);
          const lock = ["--lock", "--reason", MERGE_MARK];
          yield* test.gitIn(
            test.fork,
            "worktree",
            "add",
            "-q",
            ...lock,
            test.folder,
            removing.branch,
          );
          const identity = ["-c", "user.name=Test", "-c", "user.email=test@test.com"];
          yield* test.gitIn(test.folder, ...identity, "merge", "-q", "-m", "merge", upstreamSha);
          const finished = yield* test.gitIn(test.folder, "rev-parse", "HEAD");
          test.behave({
            events: found(FOUND),
            git: ({ args }) => (args[0] === "fetch" ? REFUSED_FETCH : undefined),
          });
          const stopped = {
            stopped: {
              step: "rules",
              code: "git",
              lines: REFUSED_LINES,
              action: "rebuild",
              hasOutput: true,
            },
          };

          expect(yield* test.rules.rebuild(removing)).toEqual(stopped);
          // Asked again after that stop, which is all the run then knows about where it came from.
          const again = yield* test.store.change(RUN_ID, {}, (current) => ({
            ...current,
            step: "rules",
            removal: {
              reason: "rebuild",
              stage: "stop-work",
              from: { step: "rules", status: "stopped" },
            },
          }));
          expect(yield* test.rules.rebuild(again)).toEqual(stopped);

          expect(test.calls).toEqual([]);
          expect(yield* test.gitIn(test.folder, "rev-parse", "HEAD")).toBe(finished);
          const saved = yield* test.store.get(RUN_ID);
          expect(saved.items).toEqual(removing.items);
          expect(saved.pins).toEqual(test.pins);

          test.behave({ events: found(FOUND) });
          expect(yield* test.rules.rebuild(saved)).toEqual(DECIDE_NEXT);
          expect((yield* test.store.get(RUN_ID)).items).toEqual([KEPT, item("new.ts")]);
        }),
      ),
  );

  it.live.each(FOREIGN_NAMES)("hands a foreign %s to the removal, and keeps the choices", (kind) =>
    withRules(
      Effect.fnUntraced(function* (test) {
        const removing = yield* test.create(REBUILDING);
        const name = yield* test.makeForeign(kind);
        test.behave({ removeStop: foreignStop(name).stopped });

        const outcome = yield* test.rules.rebuild(removing);

        expect(test.calls).toEqual(["remove rebuild"]);
        expect(outcome).toEqual(foreignStop(name));
        expect((yield* test.store.get(RUN_ID)).items).toEqual(removing.items);
      }),
    ),
  );

  it.live("removes nothing when the new main shares no history with the release", () =>
    withRules(
      Effect.fnUntraced(function* (test) {
        const removing = yield* test.create(REBUILDING);
        const unrelated = yield* test.gitIn(test.origin, "commit-tree", "main^{tree}", "-m", "new");
        yield* test.gitIn(test.origin, "update-ref", "refs/heads/main", unrelated);

        expect(yield* test.rules.rebuild(removing)).toMatchObject({
          stopped: { step: "rules", code: "git", action: "rebuild" },
        });
        expect(test.calls).toEqual([]);
      }),
    ),
  );

  it.effect("takes a fetch that never ends for a refused one", () =>
    withRules(
      Effect.fnUntraced(function* (test) {
        const removing = yield* test.create(REBUILDING);
        const started = yield* Deferred.make<void>();
        const hanging = Effect.andThen(Deferred.succeed(started, undefined), Effect.never);
        test.behave({
          events: found(FOUND),
          git: ({ args }) => (args[0] === "fetch" ? hanging : undefined),
        });
        const fiber = yield* Effect.forkChild(test.rules.rebuild(removing));
        yield* Deferred.await(started);
        yield* TestClock.adjust(Duration.minutes(5));

        expect(yield* Fiber.join(fiber)).toEqual(DECIDE_NEXT);
        expect(test.scriptArguments).toEqual([argumentsFor(test.folder, test.pins)]);
      }),
    ),
  );

  it.effect("stops with a timeout when comparing the histories never ends", () =>
    withRules(
      Effect.fnUntraced(function* (test) {
        const removing = yield* test.create(REBUILDING);
        yield* test.gitIn(test.origin, "commit", "--quiet", "--allow-empty", "-m", "moved");
        const started = yield* Deferred.make<void>();
        // The driver ends a command after 30 seconds unless it is told otherwise.
        const hanging = ({ operation, cwd, timeoutMs = 30_000 }: GitInput): GitRun =>
          Effect.andThen(Deferred.succeed(started, undefined), Effect.never).pipe(
            Effect.timeoutOrElse({
              duration: timeoutMs ?? Duration.infinity,
              orElse: () =>
                Effect.fail(
                  new GitCommandError({ operation, command: "git", cwd, detail: "Timed out." }),
                ),
            }),
          );
        test.behave({
          git: (input) => (input.args[0] === "merge-base" ? hanging(input) : undefined),
        });
        const fiber = yield* Effect.forkChild(test.rules.rebuild(removing));
        yield* Deferred.await(started);
        yield* TestClock.adjust(Duration.minutes(2));

        expect(yield* Fiber.join(fiber)).toMatchObject({
          stopped: { step: "rules", code: "timeout", action: "rebuild" },
        });
        expect(test.calls).toEqual([]);
      }),
    ),
  );

  it.live("ends as done and leaves the folder for close when main holds the release", () =>
    withRules(
      Effect.fnUntraced(function* (test) {
        const removing = yield* test.create(REBUILDING);
        yield* test.gitIn(
          test.fork,
          "worktree",
          "add",
          "-b",
          `sync/upstream-${TAG}`,
          test.folder,
          test.pins.baseSha,
        );
        const merged = yield* test.gitIn(
          test.origin,
          "commit-tree",
          "main^{tree}",
          "-p",
          "main",
          "-p",
          test.pins.upstreamSha,
          "-m",
          "m",
        );
        yield* test.gitIn(test.origin, "update-ref", "refs/heads/main", merged);

        expect(yield* test.rules.rebuild(removing)).toEqual({
          next: "land",
          status: "done",
          patch: { outside: true },
        });
        expect(test.calls).toEqual([]);
        const fileSystem = yield* FileSystem.FileSystem;
        expect(yield* fileSystem.exists(test.folder)).toBe(true);
        expect(yield* test.gitIn(test.folder, "rev-parse", "HEAD")).toBe(test.pins.baseSha);
      }),
    ),
  );

  it.live("refuses a foreign origin before a main-moved rebuild can complete outside", () =>
    withRules(
      Effect.fnUntraced(function* (test) {
        const removing = yield* test.create(MAIN_MOVED);
        yield* test.gitIn(
          test.fork,
          "worktree",
          "add",
          "-b",
          `sync/upstream-${TAG}`,
          test.folder,
          test.pins.baseSha,
        );
        const merged = yield* test.gitIn(
          test.origin,
          "commit-tree",
          "main^{tree}",
          "-p",
          "main",
          "-p",
          test.pins.upstreamSha,
          "-m",
          "m",
        );
        yield* test.gitIn(test.origin, "update-ref", "refs/heads/main", merged);
        yield* test.gitIn(test.fork, "remote", "set-url", "origin", OTHER_URL);
        yield* test.gitIn(test.fork, "config", `url.${test.origin}.insteadOf`, OTHER_URL);
        const folderHead = yield* test.gitIn(test.folder, "rev-parse", "HEAD");
        const branchHead = yield* test.gitIn(test.fork, "rev-parse", removing.branch);
        let fetches = 0;
        test.behave({
          events: found(FOUND),
          git: ({ args }) => {
            if (args[0] === "fetch") fetches++;
            return undefined;
          },
        });

        const message = `remote.origin.url points to ${OTHER_URL}, not ${FORK_REPOSITORY}. Fix it with git remote set-url origin ${FORK_URL}.`;
        expect(yield* test.rules.rebuild(removing)).toEqual({
          stopped: {
            step: "rules",
            code: "tool",
            lines: [message],
            action: "rebuild",
            hasOutput: true,
          },
        });
        expect(fetches).toBe(0);
        expect(test.calls).toEqual([]);
        expect((yield* test.store.get(RUN_ID)).pins).toEqual(test.pins);
        expect(yield* test.gitIn(test.folder, "rev-parse", "HEAD")).toBe(folderHead);
        expect(yield* test.gitIn(test.fork, "rev-parse", removing.branch)).toBe(branchHead);
      }),
    ),
  );

  it.live("rebuild refuses when origin resolves to another repository", () =>
    withRules(
      Effect.fnUntraced(function* (test) {
        const removing = yield* test.create(REBUILDING);
        let fetches = 0;
        test.behave({
          events: found(FOUND),
          git: ({ args }) => {
            if (args[0] === "remote" && args[1] === "get-url") {
              return successfulGit(`${OTHER_URL}\n`);
            }
            if (args[0] === "fetch") fetches++;
            return undefined;
          },
        });

        const outcome = yield* test.rules.rebuild(removing);
        expect(outcome).toMatchObject({
          stopped: { step: "rules", code: "tool", action: "rebuild" },
        });
        if (!("stopped" in outcome)) return yield* Effect.die("Rebuild used another origin.");
        expect(outcome.stopped.lines.join("\n")).toContain(OTHER_URL);
        expect(fetches).toBe(0);
        expect(test.calls).toEqual([]);
        expect((yield* test.store.get(RUN_ID)).pins).toEqual(test.pins);
      }),
    ),
  );

  it.live("keeps every choice when it is cut off, main moves and it starts over offline", () =>
    withRules(
      Effect.fnUntraced(function* (test) {
        const items = [DECIDED, UNDECIDED, item("closed.ts")];
        yield* test.create({ ...REBUILDING, items });
        const events = found([...FOUND, item("open.ts")]);

        const cutOffAt = Effect.fnUntraced(function* (
          behaviour: (reached: Effect.Effect<never>) => Behaviour,
        ) {
          const reached = yield* Deferred.make<void>();
          test.behave(
            behaviour(Effect.andThen(Deferred.succeed(reached, undefined), Effect.never)),
          );
          const current = yield* test.store.get(RUN_ID);
          const fiber = yield* Effect.forkChild(test.rules.rebuild(current));
          yield* Deferred.await(reached);
          yield* Fiber.interrupt(fiber);
        });
        // The folder was made again, the items were not saved yet.
        yield* cutOffAt((reached) => ({ events, script: reached }));
        expect((yield* test.store.get(RUN_ID)).items).toEqual(items);

        yield* test.gitIn(test.origin, "commit", "--quiet", "--allow-empty", "-m", "moved");
        const pins = {
          ...test.pins,
          baseSha: yield* test.gitIn(test.origin, "rev-parse", "main"),
        };
        // The new items and pins were saved, the choices not put back yet.
        yield* cutOffAt((reached) => ({ events, reapply: () => reached }));

        yield* test.gitIn(test.fork, "config", "--unset-all", `url.${test.origin}.insteadOf`);
        yield* test.gitIn(test.fork, "config", `url.${test.origin}-gone.insteadOf`, FORK_URL);
        test.behave({ events });
        const again = yield* test.store.get(RUN_ID);
        expect(yield* test.rules.rebuild(again)).toEqual(DECIDE_NEXT);
        const saved = yield* test.store.get(RUN_ID);
        expect(saved.items).toEqual([KEPT, item("new.ts"), UNDECIDED]);
        expect(saved.pins).toEqual(pins);
        expect(test.scriptArguments.at(-1)).toEqual(argumentsFor(test.folder, pins));
      }),
    ),
  );

  it.live("stops with the reason when the choices cannot be put back", () =>
    withRules(
      Effect.fnUntraced(function* (test) {
        const removing = yield* test.create(REBUILDING);
        test.behave({ events: found(FOUND), reapply: notBuilt });

        expect(yield* test.rules.rebuild(removing)).toEqual({
          stopped: {
            step: "rules",
            code: "tool",
            lines: ["not built yet"],
            action: "rebuild",
            hasOutput: true,
          },
        });
        expect((yield* test.store.get(RUN_ID)).items).toEqual([KEPT, item("new.ts")]);
      }),
    ),
  );

  it.effect("ends a script that never finishes and stops with a timeout", () =>
    withRules(
      Effect.fnUntraced(function* (test) {
        const removing = yield* test.create(REBUILDING);
        const started = yield* Deferred.make<void>();
        const ended = yield* Deferred.make<void>();
        test.behave({
          script: Effect.andThen(Deferred.succeed(started, undefined), Effect.never).pipe(
            Effect.onInterrupt(() => Deferred.succeed(ended, undefined)),
          ),
        });
        const fiber = yield* Effect.forkChild(test.rules.rebuild(removing));
        yield* Deferred.await(started);
        yield* TestClock.adjust(Duration.minutes(30));

        expect(yield* Fiber.join(fiber)).toMatchObject({
          stopped: { step: "rules", code: "timeout", action: "rebuild" },
        });
        yield* Deferred.await(ended);
      }),
    ),
  );
});
