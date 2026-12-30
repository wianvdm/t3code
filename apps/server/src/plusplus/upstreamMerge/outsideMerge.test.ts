import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import type {
  AiWork,
  ChangeDecision,
  Item,
  ItemDecision,
  MergeCommit,
  Run,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import { LEAVE_TO_ME, ReopenAnswer } from "@t3tools/contracts/plusplus/upstreamMerge";
import { isImportantActivity } from "@t3tools/plusplus/upstreamMergeActivity";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { LOCKFILE_PATH } from "../../../../../scripts/upstreamSync/core.ts";
import { parseTreeBlobs } from "../../../../../scripts/upstreamSync/parsers.ts";
import * as ServerConfig from "../../config.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { ProjectionStoreV2 } from "../facade.ts";
import { ProcessRunner } from "../facade.server.ts";
import { applyAnswers, watch } from "./aiWatch.ts";
import * as Checks from "./checks.ts";
import * as Decisions from "./decisions.ts";
import type { Observation, Reading } from "./facts.ts";
import { loadItem, savePicks } from "./itemContent.ts";
import { layerChildProcesses } from "./layers.ts";
import * as LegacyRuns from "./legacyRuns.ts";
import { changesOf } from "./mergeResult.ts";
import { ChecksModule, DecisionsModule, RunStore, Script } from "./modules.ts";
import {
  adopt,
  adoptable,
  adoptAccepted,
  headChangesStop,
  landedPatch,
  lockedStopSha,
  outsideNotes,
} from "./outsideMerge.ts";
import * as Process from "./process.ts";
import { pullRequestBody } from "./pullRequestBody.ts";
import { checkRunCommand, createRun } from "./runMachine.ts";
import * as Store from "./runStore.ts";

const TAG = "v1.2.3";
const RUN_ID = "run-1";
const AT = "2026-01-01T00:00:00.000Z";
const NOW = "2026-02-03T04:05:06.000Z";
const BASE = "base-sha";
const UPSTREAM = "upstream-sha";
const BINARY = new Uint8Array([0, 255, 1, 65, 10, 128]);
const MANIFEST = "packages/area/package.json";
const OUTSIDE_MANIFEST = '{"name":"@demo/area","version":"outside"}\n';
const REBUILT_LOCKFILE = "lockfileVersion: '9.0'\nsettings: rebuilt\n";
const UPSTREAM_BINARY = new Uint8Array([0, 85, 2]);

const inheritedEnvironment = HostProcess.Environment.defaultValue();
const layerGit = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-outside-merge-git-" })),
  Layer.provide(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(
    Layer.succeed(HostProcess.Environment, {
      ...inheritedEnvironment,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_ALLOW_PROTOCOL: "file",
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    }),
  ),
);

const layerStore = (root: string) =>
  Store.layer.pipe(
    Layer.provide(LegacyRuns.layer),
    Layer.provide(
      Layer.mergeAll(
        ServerConfig.layerTest(root, root),
        Digest.layerWebCrypto,
        layerChildProcesses.pipe(Layer.provide(Process.layer)),
      ),
    ),
  );

const layerRebuildScript = Layer.effect(
  Script,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.GitVcsDriver;
    return Script.of({
      run: (command, args, { onEvent }) => {
        const cwd = args[1];
        if (cwd === undefined) return Effect.die("The script has no working folder");
        if (command === "finish") {
          const read = (ref: string) =>
            driver
              .execute({ operation: "outsideMerge.test.finish", cwd, args: ["rev-parse", ref] })
              .pipe(
                Effect.map(({ stdout }) => stdout.trim()),
                Effect.orDie,
              );
          return Effect.all([
            read("HEAD"),
            read("HEAD^{tree}"),
            read("HEAD^1"),
            read("HEAD^2"),
          ]).pipe(
            Effect.flatMap(([sha, tree, base, upstream]) =>
              onEvent({ _tag: "committed", sha, tree, parents: [base, upstream] }),
            ),
            Effect.as({}),
          );
        }
        if (command !== "rebuild") return Effect.die(`Unexpected script command: ${command}`);
        return fs.writeFileString(path.join(cwd, LOCKFILE_PATH), REBUILT_LOCKFILE).pipe(
          Effect.andThen(
            driver.execute({
              operation: "outsideMerge.test.rebuild",
              cwd,
              args: ["add", "--", LOCKFILE_PATH],
            }),
          ),
          Effect.orDie,
          Effect.as({}),
        );
      },
    });
  }),
);

const layerDecisions = (root: string) =>
  Decisions.layer.pipe(
    Layer.provideMerge(layerStore(root)),
    Layer.provide(layerRebuildScript),
    Layer.provideMerge(ProcessRunner.layer),
  );

const runOf = (overrides: Partial<Run> = {}): Run => ({
  ...createRun({
    runId: RUN_ID,
    projectId: ProjectId.make("project-1"),
    forkCheckoutPath: "/fork",
    tag: TAG,
    release: { state: "ready", attention: "new", skipped: [] },
    pins: { baseSha: BASE, upstreamSha: UPSTREAM, mergeBaseSha: "merge-base-sha" },
    now: AT,
  }),
  step: "commit",
  status: "waiting",
  ...overrides,
});

const itemOf = (path: string, overrides: Partial<Item> = {}): Item => ({
  path,
  kind: "both-changed",
  area: "server",
  title: path,
  summary: `Outside content for ${path}`,
  inputs: { base: null, ours: null, theirs: null },
  changes: [],
  revision: 0,
  ...overrides,
});

const aiOf = (state: AiWork["state"], requests: AiWork["requests"] = []): AiWork => ({
  threadId: ThreadId.make("thread-1"),
  purpose: "items",
  state,
  requests,
});

const known = <A>(value: A): Reading<A> => ({ known: true, value });
const unknown = <A>(reason: string): Reading<A> => ({ known: false, reason });

const observationOf = (overrides: Partial<Observation> = {}): Observation => ({
  localCommit: known(null),
  remoteSha: known(null),
  baseSha: known(BASE),
  upstreamInBase: known(false),
  commitInBase: known(false),
  landedWithoutMerge: known(false),
  pullRequest: known(null),
  checks: known(null),
  upstreamTagSha: null,
  ...overrides,
});

const commitOf = (sha = "outside-sha"): MergeCommit => ({
  sha,
  parents: [BASE, UPSTREAM],
  tree: "outside-tree",
});

const makeRepository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-outside-merge-" });
  const fork = path.join(root, "fork");
  const origin = path.join(root, "origin.git");
  const git = (cwd: string, args: ReadonlyArray<string>) =>
    driver.execute({ operation: "outsideMerge.test", cwd, args }).pipe(
      Effect.map(({ stdout }) => stdout.trim()),
      Effect.orDie,
    );
  const write = (name: string, contents: string | Uint8Array) =>
    typeof contents === "string"
      ? fs.writeFileString(path.join(fork, name), contents).pipe(Effect.orDie)
      : fs.writeFile(path.join(fork, name), contents).pipe(Effect.orDie);

  yield* git(root, ["init", "--bare", "--quiet", origin]);
  yield* git(root, ["init", "--quiet", "--initial-branch=main", fork]);
  yield* git(fork, ["config", "user.name", "Test"]);
  yield* git(fork, ["config", "user.email", "test@example.invalid"]);
  yield* git(fork, ["config", "commit.gpgsign", "false"]);
  yield* fs.makeDirectory(path.join(fork, "packages", "area"), { recursive: true });
  yield* write(".gitattributes", "binary.dat text eol=crlf ident\n");
  yield* write("changed.txt", "first base\nsecond base\n");
  yield* write("deleted.txt", "delete me\n");
  yield* write("same.txt", "same\n");
  yield* write("binary.dat", new Uint8Array([0, 65]));
  yield* write(MANIFEST, '{"name":"@demo/area","version":"base"}\n');
  yield* write(LOCKFILE_PATH, "base lock\n");
  yield* git(fork, ["add", "."]);
  yield* git(fork, ["commit", "--quiet", "-m", "common"]);
  const mergeBaseSha = yield* git(fork, ["rev-parse", "HEAD"]);

  yield* git(fork, ["checkout", "--quiet", "-b", "release"]);
  yield* write("upstream.txt", "upstream\n");
  yield* write("changed.txt", "first upstream\nsecond upstream\n");
  yield* write("deleted.txt", "upstream delete\n");
  yield* write("binary.dat", UPSTREAM_BINARY);
  yield* git(fork, ["add", "."]);
  yield* git(fork, ["commit", "--quiet", "-m", TAG]);
  const upstreamSha = yield* git(fork, ["rev-parse", "HEAD"]);

  yield* git(fork, ["checkout", "--quiet", "main"]);
  yield* write("changed.txt", "first fork\nsecond base\n");
  yield* write("binary.dat", BINARY);
  yield* git(fork, ["add", "."]);
  yield* git(fork, ["commit", "--quiet", "-m", "fork"]);
  const baseSha = yield* git(fork, ["rev-parse", "HEAD"]);
  const branch = `sync/upstream-${TAG}`;
  yield* git(fork, ["checkout", "--quiet", "-b", branch]);
  const merged = yield* driver.execute({
    operation: "outsideMerge.test.merge",
    cwd: fork,
    args: ["merge", "--quiet", "--no-ff", "--no-commit", "release"],
    allowNonZeroExit: true,
  });
  expect(merged.exitCode).toBe(1);
  yield* write("changed.txt", "first fork\nsecond upstream\n");
  yield* write("binary.dat", BINARY);
  yield* write(MANIFEST, OUTSIDE_MANIFEST);
  yield* fs.remove(path.join(fork, "deleted.txt")).pipe(Effect.orDie);
  yield* fs.remove(path.join(fork, LOCKFILE_PATH)).pipe(Effect.orDie);
  yield* git(fork, ["add", "-A"]);
  yield* git(fork, ["commit", "--quiet", "-m", "outside merge"]);
  const sha = yield* git(fork, ["rev-parse", "HEAD"]);
  const tree = yield* git(fork, ["rev-parse", "HEAD^{tree}"]);
  const parents = yield* git(fork, ["rev-list", "--parents", "-n", "1", "HEAD"]);
  expect(parents).toBe(`${sha} ${baseSha} ${upstreamSha}`);
  expect(yield* fs.exists(path.join(fork, ".git", "MERGE_HEAD"))).toBe(false);
  yield* git(fork, ["remote", "add", "origin", origin]);
  yield* git(fork, ["push", "--quiet", "origin", "main"]);
  const [mergeBaseTree, baseTree, upstreamTree] = yield* Effect.all(
    [
      git(fork, ["ls-tree", "-r", "-z", mergeBaseSha]).pipe(Effect.map(parseTreeBlobs)),
      git(fork, ["ls-tree", "-r", "-z", baseSha]).pipe(Effect.map(parseTreeBlobs)),
      git(fork, ["ls-tree", "-r", "-z", upstreamSha]).pipe(Effect.map(parseTreeBlobs)),
    ],
    { concurrency: 3 },
  );
  const paths = [
    "changed.txt",
    "deleted.txt",
    "same.txt",
    "binary.dat",
    "upstream.txt",
    MANIFEST,
    LOCKFILE_PATH,
  ];
  const inputs = new Map(
    paths.map((file) => [
      file,
      {
        base: mergeBaseTree.get(file) ?? null,
        ours: baseTree.get(file) ?? null,
        theirs: upstreamTree.get(file) ?? null,
      },
    ]),
  );

  return {
    fork,
    root,
    git,
    inputs,
    pins: { baseSha, upstreamSha, mergeBaseSha },
    commit: { sha, parents: [baseSha, upstreamSha], tree } as const,
  };
});

type Repository = Effect.Success<typeof makeRepository>;

const realItem = (repository: Repository, path: string, overrides: Partial<Item> = {}): Item =>
  itemOf(path, {
    inputs: repository.inputs.get(path) ?? { base: null, ours: null, theirs: null },
    ...overrides,
  });

const withWorld = <A, E, R>(
  body: (world: {
    readonly repository: Repository;
    readonly run: Run;
    readonly sameDecision: ItemDecision;
    readonly decisions: DecisionsModule["Service"];
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const repository = yield* makeRepository;
      const stateRoot = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
        prefix: "t3-outside-merge-state-",
      });
      return yield* Effect.gen(function* () {
        const store = yield* RunStore;
        const oldResult = yield* store.putBlob(RUN_ID, new TextEncoder().encode("old\n"));
        const sameResult = yield* store.putBlob(RUN_ID, new TextEncoder().encode("same\n"));
        const sameDecision: ItemDecision = {
          by: "ai",
          choice: "custom",
          result: sameResult,
          at: AT,
          skipped: { whole: false, labels: ["kept"] },
        };
        const oldDecision: ItemDecision = {
          by: "you",
          choice: "ours",
          result: oldResult,
          at: AT,
          skipped: { whole: true, labels: ["discard me"] },
        };
        const localCheck = { id: "local", label: "Local", state: "passed", findings: [] } as const;
        const run = runOf({
          forkCheckoutPath: repository.fork,
          worktreePath: repository.fork,
          pins: repository.pins,
          commit: commitOf("previous-sha"),
          items: [
            realItem(repository, "changed.txt", {
              decision: oldDecision,
              draft: oldResult,
              assigned: "ai",
              revision: 2,
            }),
            realItem(repository, "deleted.txt", {
              decision: oldDecision,
              assigned: "you",
              revision: 3,
            }),
            realItem(repository, "binary.dat", { decision: oldDecision, assigned: "ai" }),
            realItem(repository, "same.txt", {
              decision: sameDecision,
              locked: true,
              revision: 4,
            }),
          ],
          ai: aiOf("stopped", [
            {
              id: "answered",
              kind: "question",
              path: "changed.txt",
              text: "Answered",
              options: [],
              askedAt: AT,
              answer: { value: "keep", at: AT },
            },
            {
              id: "open",
              kind: "question",
              path: "binary.dat",
              text: "Open",
              options: [],
              askedAt: AT,
            },
          ]),
          checks: { state: "passed", results: [localCheck] },
          ship: {
            stage: "ready",
            pushedSha: "previous-sha",
            prNumber: 7,
            requiredChecks: [localCheck],
          },
          stop: {
            step: "commit",
            code: "git",
            lines: ["old"],
            action: "retry",
            hasOutput: false,
          },
          progress: { label: "old" },
        });
        yield* store.create(run);
        const decisions = yield* DecisionsModule;
        return yield* body({ repository, run, sameDecision, decisions });
      }).pipe(Effect.provide(layerDecisions(stateRoot)));
    }),
  ).pipe(Effect.provide(layerGit));

const chosenChanges = (): Item["changes"] => [
  { id: "change-1", label: "Chosen line", line: 1, choice: "ours", locked: true },
];

const prepareDecisionRun = Effect.fn("outsideMerge.test.prepareDecisionRun")(function* (
  repository: Repository,
  run: Run,
  rebuild: boolean,
) {
  const store = yield* RunStore;
  const oldResult = yield* store.putBlob(RUN_ID, new TextEncoder().encode("old decision\n"));
  const oldDecision: ItemDecision = {
    by: "you",
    choice: "ours",
    result: oldResult,
    at: AT,
  };
  const lockfileDecision: ItemDecision = {
    by: "you",
    choice: rebuild ? "rebuild" : "custom",
    result: null,
    at: AT,
  };
  return yield* store.change(run.runId, {}, (current) => ({
    ...current,
    items: [
      realItem(repository, LOCKFILE_PATH, {
        kind: "generated",
        canRebuild: true,
        decision: lockfileDecision,
        picks: oldResult,
        changes: chosenChanges(),
      }),
      realItem(repository, MANIFEST, {
        decision: oldDecision,
        picks: oldResult,
        changes: chosenChanges(),
      }),
      realItem(repository, "deleted.txt", {
        kind: "upstream-deleted",
        decision: oldDecision,
      }),
      realItem(repository, "same.txt", { picks: oldResult, changes: chosenChanges() }),
      realItem(repository, "changed.txt", {
        decision: oldDecision,
        picks: oldResult,
        changes: chosenChanges(),
      }),
    ],
  }));
});

const folderSnapshot = Effect.fn("outsideMerge.test.folderSnapshot")(function* (
  repository: Repository,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const listed = yield* repository.git(repository.fork, ["ls-files", "-z"]);
  const paths = listed.split("\0").filter((file) => file !== "");
  const files = yield* Effect.forEach(paths, (file) =>
    fs.readFile(path.join(repository.fork, file)).pipe(
      Effect.map((bytes) => [file, [...bytes]] as const),
      Effect.orDie,
    ),
  );
  return {
    head: yield* repository.git(repository.fork, ["rev-parse", "HEAD"]),
    tree: yield* repository.git(repository.fork, ["write-tree"]),
    status: yield* repository.git(repository.fork, [
      "status",
      "--porcelain",
      "-z",
      "--untracked-files=all",
    ]),
    files,
  };
});

/** What `changed.txt` holds in the commit. */
const COMMITTED = "first fork\nsecond upstream\n";

interface Blobs {
  readonly old: string;
  readonly committed: string;
}

interface UserWork {
  readonly name: string;
  readonly counts: boolean;
  readonly path?: string;
  /** Locks every change of the file with this pick. */
  readonly part?: Pick<ChangeDecision, "choice" | "text">;
  /** Leaves that pick open, as while the user still decides. */
  readonly unlocked?: true;
  readonly requests?: AiWork["requests"];
  /** Where the run stands when the take-over looks; `ai` without it. */
  readonly idleStep?: "decide";
  readonly thread?: "none";
  readonly holds: (blobs: Blobs) => Partial<Item>;
}

const decidedBy = (by: "you" | "ai", result: string | null): ItemDecision => ({
  by,
  choice: "custom",
  result,
  at: AT,
});

const AFTER = "2026-01-02T00:00:00.000Z";
const BEFORE = "2025-12-31T00:00:00.000Z";

const answeredRequest = (
  kind: "question" | "reopen",
  value: string,
  at = AFTER,
): AiWork["requests"] => [
  {
    id: "request-1",
    kind,
    path: "changed.txt",
    text: "Who decides?",
    options: [],
    askedAt: BEFORE,
    answer: { value, at },
  },
];

const USER_WORK: ReadonlyArray<UserWork> = [
  {
    name: "a whole locked file",
    counts: true,
    holds: ({ old }) => ({ decision: decidedBy("you", old), locked: true }),
  },
  {
    name: "a locked file with its content",
    counts: false,
    holds: ({ committed }) => ({ decision: decidedBy("you", committed), locked: true }),
  },
  {
    name: "a decided file that is not locked",
    counts: true,
    holds: ({ old }) => ({ decision: decidedBy("you", old) }),
  },
  {
    name: "a locked part of an undecided file",
    counts: true,
    part: { choice: "ours" },
    holds: () => ({ assigned: "ai" }),
  },
  {
    name: "a locked part the commit keeps",
    counts: false,
    part: { choice: "custom", text: COMMITTED },
    holds: () => ({ assigned: "ai" }),
  },
  {
    name: "a locked part of a file AI decided",
    counts: true,
    part: { choice: "ours" },
    holds: ({ old }) => ({ decision: decidedBy("ai", old) }),
  },
  {
    name: "content the run already holds, whatever its parts",
    counts: false,
    part: { choice: "ours" },
    holds: ({ committed }) => ({ decision: decidedBy("ai", committed) }),
  },
  {
    name: "a file AI decided",
    counts: false,
    holds: ({ old }) => ({ decision: decidedBy("ai", old), locked: true }),
  },
  {
    name: "a kept file with a draft",
    counts: true,
    holds: ({ old }) => ({ assigned: "you", draft: old }),
  },
  {
    name: "a kept file that holds its draft",
    counts: false,
    holds: ({ committed }) => ({ assigned: "you", draft: committed }),
  },
  { name: "a kept file without a draft", counts: true, holds: () => ({ assigned: "you" }) },
  {
    name: "a text the user began in a file nobody holds",
    counts: true,
    holds: ({ old }) => ({ draft: old }),
  },
  {
    name: "a choice the user has not locked",
    counts: true,
    part: { choice: "ours" },
    unlocked: true,
    holds: () => ({ assigned: "ai" }),
  },
  {
    name: "an open file nobody holds, after the rest was taken back",
    counts: true,
    idleStep: "decide",
    holds: () => ({}),
  },
  {
    name: "a saved answer that leaves an AI file to the user",
    counts: true,
    requests: answeredRequest("question", "leave-to-me"),
    holds: ({ committed }) => ({ decision: decidedBy("ai", committed) }),
  },
  {
    name: "a saved reopen that gives the file to the user",
    counts: true,
    requests: answeredRequest("reopen", "me"),
    holds: ({ committed }) => ({ decision: decidedBy("you", committed), locked: true }),
  },
  {
    name: "a saved reopen for AI",
    counts: false,
    requests: answeredRequest("reopen", "ai"),
    holds: ({ committed }) => ({ decision: decidedBy("you", committed), locked: true }),
  },
  {
    name: "a reopen older than the decision",
    counts: false,
    requests: answeredRequest("reopen", "me", BEFORE),
    holds: ({ committed }) => ({ decision: decidedBy("you", committed), locked: true }),
  },
  {
    name: "an old leave-to-me on a file the user decided",
    counts: false,
    requests: answeredRequest("question", "leave-to-me"),
    holds: ({ committed }) => ({ decision: decidedBy("you", committed), locked: true }),
  },
  {
    name: "a deleted file the user holds without a draft",
    counts: true,
    path: "deleted.txt",
    holds: () => ({ assigned: "you" }),
  },
  {
    name: "a deleted file the user decided with content",
    counts: true,
    path: "deleted.txt",
    holds: ({ old }) => ({ decision: decidedBy("you", old), locked: true }),
  },
  {
    name: "a deleted file the user had removed",
    counts: false,
    path: "deleted.txt",
    holds: () => ({ decision: decidedBy("you", null), locked: true }),
  },
  {
    name: "a locked file in a run without a thread",
    counts: false,
    thread: "none",
    holds: ({ old }) => ({ decision: decidedBy("you", old), locked: true }),
  },
];

const idleThread = {
  status: "idle",
  activeRunId: null,
  activityRunStatus: null,
  pendingBackgroundTasks: [],
  runningSubagentCount: 0,
  latestRunCompletedAt: null,
  deletedAt: null,
};

const itemFor = Effect.fn("outsideMerge.test.itemFor")(function* (
  repository: Repository,
  run: Run,
  work: UserWork,
) {
  const store = yield* RunStore;
  const blob = (text: string) => store.putBlob(RUN_ID, new TextEncoder().encode(text));
  const blobs = { old: yield* blob("old\n"), committed: yield* blob(COMMITTED) };
  const item = realItem(repository, work.path ?? "changed.txt", work.holds(blobs));
  if (work.part === undefined) return item;
  const loaded = yield* loadItem(run, item);
  if (loaded.kind !== "text") return yield* Effect.die("the file is not text");
  const changes = changesOf(loaded.segments);
  const picks = yield* savePicks(
    RUN_ID,
    new Map(changes.map(({ id }) => [id, { id, ...work.part! }])),
  );
  return {
    ...item,
    picks: picks!,
    changes: changes.map(({ id, label, line }) => ({
      id,
      label,
      line,
      choice: work.part!.choice,
      ...(work.unlocked === true ? {} : { locked: true as const }),
    })),
  };
});

const layerChecks = Checks.layer.pipe(
  Layer.provide(layerRebuildScript),
  Layer.provide(Process.layer),
);

describe("a commit that changes what the user decided or kept", () => {
  it.live.each(USER_WORK)("takes over, watches and commits alike: $name", (work) =>
    withWorld(({ repository, run }) =>
      Effect.gen(function* () {
        const store = yield* RunStore;
        const { commit: _commit, ship: _ship, stop: _stop, ai: _ai, ...bare } = run;
        const item = yield* itemFor(repository, run, work);
        const save = (fields: Partial<Run>, state: AiWork["state"]) =>
          store.change(RUN_ID, {}, () => ({
            ...bare,
            ...(work.thread === "none" ? {} : { ai: aiOf(state, work.requests ?? []) }),
            items: [item],
            ...fields,
          }));
        const header = `The commit ${repository.commit.sha} changes files you decided or kept:`;
        const takesOver = !work.counts;

        const idle = yield* save(
          work.idleStep === undefined
            ? { step: "ai", status: "stopped" }
            : { step: work.idleStep, status: "waiting" },
          "stopped",
        );
        const taken = yield* adopt(idle, repository.commit);
        expect(taken.step).toBe(takesOver ? "checks" : "ai");
        expect(taken.stop?.lines[0]).toBe(takesOver ? undefined : header);
        if (work.counts) {
          const path = work.path ?? "changed.txt";
          const lines = taken.stop!.lines;
          expect(lines).toContain(path);
          expect(lines).toContain("Or discard the merge if you do not need the commit.");
          expect(lines.join("\n")).toContain(
            `reset --keep ${repository.pins.baseSha}\`, then rebuild the merge.`,
          );
          const replaced = `Accepting also replaces text you started in: ${path}`;
          expect(lines.includes(replaced)).toBe(item.draft !== undefined);
          // The draft stays readable until the click.
          expect(taken.items[0]?.draft).toBe(item.draft);
          const accepted = yield* adoptAccepted(taken, repository.commit);
          expect(accepted).toMatchObject({ step: "checks", status: "waiting" });
          const amend = ["commit", "--quiet", "--amend", "-m", "reworded"];
          yield* repository.git(repository.fork, amend);
          const sha = yield* repository.git(repository.fork, ["rev-parse", "HEAD"]);
          const reworded = yield* adopt(accepted, { ...repository.commit, sha });
          expect(reworded.commit?.sha).toBe(sha);
          const back = ["reset", "--quiet", "--soft", repository.commit.sha];
          yield* repository.git(repository.fork, back);
          // The file is the commit's now, so no answer is left to take it back.
          expect(accepted.ai?.requests).toEqual([]);
        }

        const working = yield* save({ step: "ai", status: "running" }, "working");
        const watched = yield* watch(working, { settledTurns: new Map() }).pipe(
          Effect.provideService(ProjectionStoreV2, {
            getThreadShell: () => Effect.succeed(idleThread),
          } as never),
        );
        expect(watched.stop?.lines[0] === header).toBe(work.counts);
        expect(watched.commit).toBeUndefined();

        const committing = yield* save({ step: "commit", status: "running" }, "finished");
        const outcome = yield* ChecksModule.pipe(
          Effect.flatMap((checks) => checks.commit(committing)),
          Effect.provide(layerChecks),
        );
        const stopped = "stopped" in outcome ? outcome.stopped : undefined;
        expect(stopped?.lines[0]).toBe(takesOver ? undefined : header);
        expect("next" in outcome ? outcome.next : undefined).toBe(takesOver ? "commit" : undefined);
      }),
    ),
  );
});

it.live.each(["me", "ai"] as const)(
  "keeps an accepted file decided when a later commit is pointed back: reopen %s",
  (value) =>
    withWorld(({ repository }) =>
      Effect.gen(function* () {
        const store = yield* RunStore;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const result = yield* store.putBlob(RUN_ID, new TextEncoder().encode(COMMITTED));
        // Saved, and not applied: the app stopped in between.
        const stopped = yield* store.change(RUN_ID, {}, ({ commit: _commit, ...current }) => ({
          ...current,
          step: "ai" as const,
          status: "stopped" as const,
          ai: aiOf("stopped", answeredRequest("reopen", value)),
          items: [
            realItem(repository, "changed.txt", {
              decision: decidedBy("you", result),
              locked: true,
            }),
          ],
        }));
        // Only `me` needs the click; `ai` changes nothing of the user's and is taken over by itself.
        const takeOver = value === "me" ? adoptAccepted : adopt;
        const accepted = yield* takeOver(stopped, repository.commit);
        expect(accepted.commit?.sha).toBe(repository.commit.sha);

        yield* fs.writeFileString(path.join(repository.fork, "changed.txt"), "second\n");
        const amend = ["commit", "--quiet", "--all", "--amend", "-m", "second"];
        yield* repository.git(repository.fork, amend);
        const sha = yield* repository.git(repository.fork, ["rev-parse", "HEAD"]);
        const tree = yield* repository.git(repository.fork, ["rev-parse", "HEAD^{tree}"]);
        const refused = yield* adopt(accepted, { ...repository.commit, sha, tree });
        expect(refused).toMatchObject({ step: "ai", status: "stopped" });
        expect(lockedStopSha(refused.stop)).toBe(sha);
        yield* repository.git(repository.fork, [
          "reset",
          "--quiet",
          "--keep",
          repository.commit.sha,
        ]);

        // What Try again does once the commit is gone.
        const applied = yield* applyAnswers(refused);

        expect(applied.items[0]).toMatchObject({ locked: true, decision: { result } });
      }),
    ),
);

const SAVED_ANSWERS = [
  ...ReopenAnswer.literals.map((value) => ({ kind: "reopen" as const, value })),
  { kind: "question" as const, value: LEAVE_TO_ME },
  { kind: "question" as const, value: "Use the second one" },
];

it.live.each(SAVED_ANSWERS)(
  "leaves no saved $kind answer to act on after a take-over: $value",
  ({ kind, value }) =>
    withWorld(({ repository }) =>
      Effect.gen(function* () {
        const store = yield* RunStore;
        const result = yield* store.putBlob(RUN_ID, new TextEncoder().encode(COMMITTED));
        const stopped = yield* store.change(RUN_ID, {}, ({ commit: _commit, ...current }) => ({
          ...current,
          step: "ai" as const,
          status: "stopped" as const,
          ai: aiOf("stopped", answeredRequest(kind, value)),
          items: [
            realItem(repository, "changed.txt", {
              decision: decidedBy("ai", result),
              locked: true,
            }),
          ],
        }));
        const accepted = yield* adoptAccepted(stopped, repository.commit);

        const applied = yield* applyAnswers(accepted);

        expect(applied.items).toEqual(accepted.items);
        const decidedAt = applied.items[0]!.decision!.at;
        const newer = applied.ai?.requests.filter(
          ({ answer }) => answer !== undefined && answer.at > decidedAt,
        );
        expect(newer).toEqual([]);
      }),
    ),
);

describe("outsideMerge recognition", () => {
  it("lands with and without outside, preserving a merged pull request timestamp", () => {
    const mergedAt = "2026-02-02T00:00:00.000Z";
    const observation = observationOf({
      upstreamInBase: known(true),
      pullRequest: known({
        number: 7,
        url: "https://example.invalid/7",
        state: "merged",
        headSha: "head",
        conflicting: false,
        createdAt: AT,
        mergedAt,
        mergeCommitSha: "merge",
        labels: [],
      }),
    });
    const run = runOf({
      ship: { stage: "ready", requiredChecks: [] },
      stop: {
        step: "commit",
        code: "git",
        lines: [],
        action: "retry",
        hasOutput: false,
      },
      progress: { label: "working" },
    });
    const patch = landedPatch(run, observation);
    expect(patch).not.toBeNull();
    const landed = patch!(run, NOW);
    expect(landed).toMatchObject({
      step: "land",
      status: "done",
      stepStartedAt: NOW,
      outside: true,
      ship: { stage: "ready", mergedAt },
    });
    expect(landed.stop).toBeUndefined();
    expect(landed.progress).toBeUndefined();
    expect(landed.activity.at(-1)?.text).toMatch(/finished|landed/i);

    const insideRun = runOf({
      step: "ship",
      commit: commitOf(),
      ship: { stage: "ready", pushedSha: commitOf().sha, requiredChecks: [] },
    });
    const inside = landedPatch(
      insideRun,
      observationOf({ upstreamInBase: known(true), commitInBase: known(true) }),
    )!(insideRun, NOW);
    expect(inside.outside).toBeUndefined();
    expect(
      landedPatch(
        run,
        observationOf({ upstreamInBase: known(true), commitInBase: unknown("not read") }),
      ),
    ).toBeNull();
  });

  it("never acts on active, removing, terminal or AI-busy runs", () => {
    const observation = observationOf({
      localCommit: known(commitOf()),
      remoteSha: known("remote-merge"),
      upstreamInBase: known(true),
    });
    const cases: ReadonlyArray<Partial<Run>> = [
      { status: "running" },
      { status: "removing" },
      { status: "discarded" },
      { status: "closed" },
      { status: "done" },
      { ai: aiOf("working") },
    ];
    for (const overrides of cases) {
      const run = runOf(overrides);
      expect(adoptable(run, observation)).toBeNull();
      expect(landedPatch(run, observation)).toBeNull();
      expect(outsideNotes(run, observation)).toEqual([]);
    }
  });

  it("adopts only a different local merge outside the land step", () => {
    const run = runOf();
    const observation = observationOf({ localCommit: known(commitOf()) });
    expect(adoptable(run, observation)).toEqual(commitOf());
    expect(adoptable(runOf({ commit: commitOf() }), observation)).toBeNull();
    expect(adoptable(runOf({ step: "land" }), observation)).toBeNull();
    expect(adoptable(run, observationOf({ localCommit: unknown("not read") }))).toBeNull();
  });

  it("takes over a stopped commit step and leaves an interrupted one for Continue", () => {
    const observation = observationOf({ localCommit: known(commitOf()) });
    expect(adoptable(runOf({ step: "commit", status: "stopped" }), observation)).toEqual(
      commitOf(),
    );
    expect(adoptable(runOf({ step: "commit", status: "interrupted" }), observation)).toBeNull();
    expect(adoptable(runOf({ step: "commit", status: "waiting" }), observation)).toEqual(
      commitOf(),
    );
    expect(adoptable(runOf({ step: "checks", status: "stopped" }), observation)).toEqual(
      commitOf(),
    );
  });

  it("lands with an open AI question without adopting behind its back", () => {
    const run = runOf({ ai: aiOf("waiting") });
    const observation = observationOf({
      localCommit: known(commitOf()),
      upstreamInBase: known(true),
    });
    expect(landedPatch(run, observation)).not.toBeNull();
    expect(adoptable(run, observation)).toBeNull();
    expect(outsideNotes(run, observation)).toEqual([]);
    // As after checks that stopped at this commit while AI still had a question out.
    const stopped = runOf({ step: "checks", status: "stopped", ai: aiOf("waiting") });
    expect(adoptable(stopped, observation)).toEqual(commitOf());
  });

  it("explains squash and a foreign remote merge without completing either", () => {
    const run = runOf();
    const squash = observationOf({ landedWithoutMerge: known(true) });
    expect(landedPatch(run, squash)).toBeNull();
    const squashed =
      "Release content landed in the base by squash or rebase; git does not know the release as merged, so this run is not done.";
    expect(outsideNotes(run, squash)).toEqual([squashed]);
    expect(isImportantActivity(squashed)).toBe("step");

    const remote = observationOf({ remoteSha: known("remote-merge") });
    expect(landedPatch(run, remote)).toBeNull();
    expect(adoptable(run, remote)).toBeNull();
    const foreign =
      "Origin has merge commit remote-merge that this folder does not have. This run will not move the local branch to take it over.";
    expect(outsideNotes(run, remote)).toEqual([foreign]);
    expect(isImportantActivity(foreign)).toBe("step");

    const ownPush = runOf({
      ship: { stage: "push-fix", pushedSha: "remote-merge", requiredChecks: [] },
    });
    expect(outsideNotes(ownPush, remote)).toEqual([]);
    expect(outsideNotes(run, observationOf({ remoteSha: known(BASE) }))).toEqual([]);
  });

  it.live("batches 300 paths and keeps every path's own content", () =>
    withWorld(({ repository, run }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const store = yield* RunStore;
        const paths = Array.from(
          { length: 300 },
          (_, index) => `bulk/${index % 2 === 0 ? "space dir" : "[bracket]"}/é-你好-${index}.txt`,
        );
        paths[0] = `deep/${"segment/".repeat(12)}long name [0]-é-你好.txt`;
        yield* Effect.forEach(
          paths,
          (file, index) =>
            Effect.gen(function* () {
              const target = path.join(repository.fork, file);
              yield* fs.makeDirectory(path.dirname(target), { recursive: true });
              yield* fs.writeFileString(target, `content ${index}: ${file}\n`);
            }),
          { concurrency: 8, discard: true },
        );
        yield* repository.git(repository.fork, ["add", "."]);
        yield* repository.git(repository.fork, ["commit", "--quiet", "--amend", "--no-edit"]);
        const commit: MergeCommit = {
          ...repository.commit,
          sha: yield* repository.git(repository.fork, ["rev-parse", "HEAD"]),
          tree: yield* repository.git(repository.fork, ["rev-parse", "HEAD^{tree}"]),
        };
        const withItems = yield* store.change(run.runId, {}, (current) => ({
          ...current,
          items: paths.map((file) => itemOf(file, { title: "Bulk item", assigned: "ai" })),
        }));

        const driver = yield* GitVcsDriver.GitVcsDriver;
        let treeCalls = 0;
        let activeUnpacks = 0;
        let maxActiveUnpacks = 0;
        const counted = GitVcsDriver.GitVcsDriver.of({
          ...driver,
          execute: (input) => {
            if (input.args.includes("ls-tree")) {
              return Effect.sync(() => {
                treeCalls += 1;
              }).pipe(Effect.andThen(driver.execute(input)));
            }
            if (!input.args.includes("unpack-file")) return driver.execute(input);
            return Effect.sync(() => {
              activeUnpacks += 1;
              maxActiveUnpacks = Math.max(maxActiveUnpacks, activeUnpacks);
            }).pipe(
              Effect.andThen(driver.execute(input)),
              Effect.ensuring(
                Effect.sync(() => {
                  activeUnpacks -= 1;
                }),
              ),
            );
          },
        });
        const adopted = yield* adopt(withItems, commit).pipe(
          Effect.provideService(GitVcsDriver.GitVcsDriver, counted),
        );

        expect(treeCalls).toBe(2);
        expect(maxActiveUnpacks).toBe(4);
        expect(adopted.items).toHaveLength(300);
        yield* Effect.forEach(
          adopted.items,
          (item, index) =>
            Effect.gen(function* () {
              const result = item.decision?.result;
              expect(result).not.toBeNull();
              const bytes = yield* store.getBlob(RUN_ID, result!);
              expect(new TextDecoder().decode(bytes)).toBe(`content ${index}: ${item.path}\n`);
            }),
          { concurrency: 8, discard: true },
        );
      }),
    ),
  );
});

describe("outsideMerge adoption", () => {
  it.live("adopts exact committed contents, including invalid UTF-8 with eol=crlf", () =>
    withWorld(({ repository, run, sameDecision }) =>
      Effect.gen(function* () {
        const store = yield* RunStore;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const observation = observationOf({ localCommit: known(repository.commit) });
        expect(adoptable(run, observation)).toEqual(repository.commit);
        const adopted = yield* adoptAccepted(run, repository.commit);

        expect(adopted).toMatchObject({
          commit: { ...repository.commit, byUser: true },
          step: "checks",
          status: "waiting",
          checks: { state: "not-run", results: [] },
          ship: { stage: "push-fix", requiredChecks: [] },
          ai: { state: "finished" },
        });
        expect(adopted.stop).toBeUndefined();
        expect(adopted.progress).toBeUndefined();
        expect(adopted.activity).toHaveLength(1);
        expect(adopted.activity[0]?.text).toContain(repository.commit.sha.slice(0, 7));
        expect(adopted.activity[0]?.text).toMatch(/outside the app/);
        expect(adopted.activity[0]?.text).toMatch(/checks/);
        expect(adopted.ai?.requests.map(({ id }) => id)).toEqual(["answered"]);
        expect(
          checkRunCommand({ name: "runChecks", input: { runId: RUN_ID } }, adopted),
        ).toBeNull();

        const byPath = new Map(adopted.items.map((item) => [item.path, item]));
        for (const item of adopted.items) {
          expect(item.locked).toBe(true);
          expect(item.draft).toBeUndefined();
          expect(item.assigned).toBeUndefined();
        }
        expect(byPath.get("changed.txt")?.decision).toMatchObject({
          by: "ai",
          choice: "custom",
        });
        expect(byPath.get("changed.txt")?.decision?.skipped).toMatchObject({ whole: false });
        expect(byPath.get("changed.txt")?.revision).toBe(3);
        expect(byPath.get("deleted.txt")?.decision).toMatchObject({ by: "you", result: null });
        expect(byPath.get("same.txt")?.decision).toEqual(sameDecision);
        expect(byPath.get("same.txt")?.revision).toBe(4);

        const changedBytes = yield* store.getBlob(
          RUN_ID,
          byPath.get("changed.txt")!.decision!.result!,
        );
        expect(new TextDecoder().decode(changedBytes)).toBe("first fork\nsecond upstream\n");
        const binaryBytes = yield* store.getBlob(
          RUN_ID,
          byPath.get("binary.dat")!.decision!.result!,
        );
        expect([...binaryBytes]).toEqual([...BINARY]);

        expect(yield* repository.git(repository.fork, ["rev-parse", "HEAD"])).toBe(
          repository.commit.sha,
        );
        expect(yield* fs.readFileString(path.join(repository.fork, "changed.txt"))).toBe(
          "first fork\nsecond upstream\n",
        );
        expect(yield* fs.exists(path.join(repository.fork, ".git", "MERGE_HEAD"))).toBe(false);

        const active = { ...run, status: "running" } as const;
        expect(yield* adopt(active, repository.commit)).toBe(active);
      }),
    ),
  );

  it.live("records omitted upstream changes in the pull request body", () =>
    withWorld(({ repository, run }) =>
      Effect.gen(function* () {
        const store = yield* RunStore;
        const withUpstream = yield* store.change(run.runId, {}, (current) => ({
          ...current,
          items: [...current.items, realItem(repository, "upstream.txt")],
        }));
        const adopted = yield* adoptAccepted(withUpstream, repository.commit);
        const body = pullRequestBody({ ...adopted, commit: adopted.commit! });
        expect(body).toContain("`changed.txt`:");
        expect(body).toContain("`deleted.txt`:");
        expect(body).toContain("`binary.dat`: whole file");
        expect(body).not.toContain("`upstream.txt`:");
        expect(
          adopted.items.find((item) => item.path === "upstream.txt")?.decision?.skipped,
        ).toBeUndefined();
      }),
    ),
  );

  it.live("says that the skipped upstream changes could not be read", () =>
    withWorld(({ repository, run }) =>
      Effect.gen(function* () {
        const inputs = { base: null, ours: "f".repeat(40), theirs: null };
        const unreadable = { ...run, items: run.items.map((item) => ({ ...item, inputs })) };
        const adopted = yield* adoptAccepted(unreadable, repository.commit);
        const text =
          "The upstream changes skipped by the outside merge could not be read; the pull request body may not list them.";
        expect(adopted.activity.at(-1)).toEqual({ at: adopted.stepStartedAt, by: "app", text });
        expect(isImportantActivity(text)).toBe("always");
      }),
    ),
  );

  it.live("rules and refused rebuilds keep their saved stop", () =>
    withWorld(({ repository, run }) =>
      Effect.gen(function* () {
        const observation = observationOf({ localCommit: known(repository.commit) });
        const rules: Run = {
          ...run,
          step: "rules",
          status: "stopped",
          stop: {
            step: "rules",
            code: "git",
            lines: ["rules stopped"],
            action: "retry",
            hasOutput: false,
          },
        };
        const rebuild: Run = {
          ...run,
          step: "checks",
          status: "stopped",
          stop: {
            step: "checks",
            code: "git",
            lines: ["rebuild refused"],
            action: "rebuild",
            hasOutput: false,
          },
        };
        expect(adoptable(rules, observation)).toBeNull();
        expect(adoptable(rebuild, observation)).toBeNull();
        expect(yield* adopt(rules, repository.commit)).toBe(rules);
        expect(yield* adopt(rebuild, repository.commit)).toBe(rebuild);
        expect(rules.stop?.action).toBe("retry");
        expect(rebuild.stop?.action).toBe("rebuild");
      }),
    ),
  );

  it.live("a tree at an item path adopts as a deleted file", () =>
    withWorld(({ repository, run }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const store = yield* RunStore;
        yield* fs.makeDirectory(path.join(repository.fork, "directory"));
        yield* fs.writeFileString(
          path.join(repository.fork, "directory", "nested.txt"),
          "nested\n",
        );
        yield* repository.git(repository.fork, ["add", "."]);
        yield* repository.git(repository.fork, ["commit", "--quiet", "--amend", "--no-edit"]);
        const commit: MergeCommit = {
          ...repository.commit,
          sha: yield* repository.git(repository.fork, ["rev-parse", "HEAD"]),
          tree: yield* repository.git(repository.fork, ["rev-parse", "HEAD^{tree}"]),
        };
        const withDirectory = yield* store.change(run.runId, {}, (current) => ({
          ...current,
          items: [...current.items, itemOf("directory")],
        }));
        const adopted = yield* adoptAccepted(withDirectory, commit);
        expect(
          adopted.items.find((item) => item.path === "directory")?.decision?.result,
        ).toBeNull();
      }),
    ),
  );

  it.live("clears saved picks and change selections for replaced decisions", () =>
    withWorld(({ repository, run, decisions }) =>
      Effect.gen(function* () {
        const prepared = yield* prepareDecisionRun(repository, run, false);
        const before = yield* folderSnapshot(repository);
        const adopted = yield* adoptAccepted(prepared, repository.commit);
        expect(yield* folderSnapshot(repository)).toEqual(before);
        yield* decisions.lock(adopted, "all");
        expect(yield* folderSnapshot(repository)).toEqual(before);

        for (const path of [MANIFEST, "same.txt", "changed.txt"]) {
          const item = adopted.items.find((candidate) => candidate.path === path);
          expect(item?.picks).toBeUndefined();
          expect(item?.changes).toEqual([{ id: "change-1", label: "Chosen line", line: 1 }]);
        }
      }),
    ),
  );

  it.live(
    "adopts matching locked content without help and refuses a changed locked file once",
    () =>
      withWorld(({ repository, run }) =>
        Effect.gen(function* () {
          const store = yield* RunStore;
          const result = yield* store.putBlob(RUN_ID, new TextEncoder().encode("same\n"));
          const item = realItem(repository, "same.txt", {
            decision: { by: "you", choice: "custom", result, at: AT },
            locked: true,
          });
          const withAi = yield* store.change(run.runId, {}, (current) => ({
            ...current,
            step: "ai" as const,
            status: "stopped" as const,
            items: [item],
            ai: aiOf("stopped"),
          }));
          expect(yield* adopt(withAi, repository.commit)).toMatchObject({
            commit: repository.commit,
            step: "checks",
            status: "waiting",
            ai: { state: "finished" },
          });
        }),
      ),
  );

  it.live("refuses a changed locked file once, then accepts it on the click", () =>
    withWorld(({ repository, run }) =>
      Effect.gen(function* () {
        const store = yield* RunStore;
        const changed = yield* store.putBlob(RUN_ID, new TextEncoder().encode("different\n"));
        const item = realItem(repository, "same.txt", {
          decision: { by: "you", choice: "custom", result: changed, at: AT },
          locked: true,
        });
        const withDifference = yield* store.change(run.runId, {}, (current) => ({
          ...current,
          step: "ai" as const,
          status: "stopped" as const,
          items: [item],
          ai: aiOf("stopped"),
        }));
        const refused = yield* adopt(withDifference, repository.commit);
        expect(refused).toMatchObject({
          step: "ai",
          status: "stopped",
          stop: { code: "git", action: "retry" },
          ai: { state: "stopped" },
        });
        expect(refused.stop?.lines[0]).toBe(
          `The commit ${repository.commit.sha} changes files you decided or kept:`,
        );
        expect(refused.stop?.lines).toContain("same.txt");
        // This run has a commit of its own, so pointing the branch back keeps the merge.
        expect(refused.stop?.lines.join("\n")).not.toContain("rebuild the merge");
        expect(refused.stop?.lines.join("\n")).toContain("reset --keep previous-sha`.");
        // The branch is pushed, so discard is not a way out.
        expect(refused.stop?.lines.join("\n")).not.toContain("discard the merge");
        expect(yield* adopt(refused, repository.commit)).toBe(refused);
        expect(yield* adoptAccepted(refused, repository.commit)).toMatchObject({
          step: "checks",
          status: "waiting",
          commit: repository.commit,
        });
      }),
    ),
  );

  it.live("locks nothing over a commit the run never saved, so the printed reset works", () =>
    withWorld(({ repository, decisions }) =>
      Effect.gen(function* () {
        const store = yield* RunStore;
        const result = yield* store.putBlob(RUN_ID, new TextEncoder().encode("old\n"));
        const waiting = yield* store.change(RUN_ID, {}, ({ commit: _commit, ...current }) => ({
          ...current,
          step: "ai" as const,
          status: "waiting" as const,
          ai: aiOf("waiting"),
          items: [
            realItem(repository, "changed.txt", {
              decision: { by: "you", choice: "custom", result, at: AT },
            }),
          ],
        }));
        const before = yield* folderSnapshot(repository);

        // What Done does.
        expect(yield* decisions.lock(waiting, ["changed.txt"])).toBe(waiting);

        expect(yield* folderSnapshot(repository)).toEqual(before);
        const stopped = yield* headChangesStop(waiting);
        const reset = `reset --keep ${repository.pins.baseSha}`;
        expect(stopped?.lines.join("\n")).toContain(reset);
        yield* repository.git(repository.fork, reset.split(" "));
        expect(yield* repository.git(repository.fork, ["rev-parse", "HEAD"])).toBe(
          repository.pins.baseSha,
        );
      }),
    ),
  );

  it.live("keeps an outside lockfile deletion through the real decision lock", () =>
    withWorld(({ repository, run, decisions }) =>
      Effect.gen(function* () {
        const prepared = yield* prepareDecisionRun(repository, run, true);
        const before = yield* folderSnapshot(repository);
        const adopted = yield* adoptAccepted(prepared, repository.commit);
        expect(yield* folderSnapshot(repository)).toEqual(before);
        yield* decisions.lock(adopted, "all");
        expect(yield* folderSnapshot(repository)).toEqual(before);

        const lockfile = adopted.items.find((item) => item.path === LOCKFILE_PATH);
        expect(lockfile?.decision).toMatchObject({ choice: "custom", result: null });
      }),
    ),
  );
});
