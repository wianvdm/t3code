import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeNet from "node:net";
import { describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  GitCommandError,
  GitManagerError,
  type Project,
  ProjectId,
  type PullRequestCheckStatus,
  type PullRequestDetail,
  PullRequestOperationError,
  ThreadId,
} from "@t3tools/contracts";
import {
  MergeFailure,
  type Release,
  type Run,
  Ship,
  Status,
  Step,
  UPSTREAM_MERGE_GUARDED_RPC_SCOPES,
  UPSTREAM_MERGE_WS_METHODS,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import type { SourceControlProvider } from "@t3tools/source-control-core/server/SourceControlProvider";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";

import { UPSTREAM_URL, upstreamReleaseRef } from "../../../../../scripts/upstreamSync/core.ts";
import {
  gitManagerTestLayer,
  pullRequestServiceTestLayer,
} from "../../../testkit/PullRequestFixtures.ts";
import * as ServerConfig from "../../config.ts";
import * as GitManager from "../../git/GitManager.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProjectSetupScriptRunner from "../../project/ProjectSetupScriptRunner.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as PullRequestService from "../../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as SourceControlProviderRegistry from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { UpstreamMergeAccessState } from "../UpstreamMergeAccess.ts";
import * as Facts from "./facts.ts";
import { layerChildProcesses } from "./layers.ts";
import { LegacyRuns } from "./legacyRuns.ts";
import { MergeConfig } from "./mergeConfig.ts";
import {
  type AgentItem,
  AiModule,
  ChecksModule,
  CleanupModule,
  DecisionsModule,
  FolderModule,
  ReleaseModule,
  RulesModule,
  notBuilt,
  RunStore,
  ShipModule,
} from "./modules.ts";
import * as Process from "./process.ts";
import { createRun } from "./runMachine.ts";
import * as Store from "./runStore.ts";
import * as ShipLayer from "./ship.ts";
import { pullRequestBody, replaceMergeRecord } from "./pullRequestBody.ts";
import * as Service from "./UpstreamMergeService.ts";

const GIT_ENVIRONMENT = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_ALLOW_PROTOCOL: "file",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};
// Variables inherited from the machine could point git or gh at the real repository.
const INHERITED_REACH = /^(GIT_|GH_|GITHUB_|SSH_)|_PROXY$/i;
for (const name of Object.keys(process.env)) {
  if (INHERITED_REACH.test(name)) delete process.env[name];
}
Object.assign(process.env, GIT_ENVIRONMENT);

const TAG = "v1.2.3";
const RUN_ID = "run-1";
const PROJECT_ID = ProjectId.make("project-1");
const AT = "2026-01-01T00:00:00.000Z";
const BRANCH = `sync/upstream-${TAG}`;
const BASE_REF = "refs/heads/main";
const BRANCH_REF = `refs/heads/${BRANCH}`;
const REPOSITORY = "WianVDM/t3code";
const FORK_URL = "https://github.com/WianVDM/t3code.git";
const OTHER_URL = "https://github.com/someone/else.git";
const REQUIRED = ["Check", "Agent context budget", "Fork Boundaries"] as const;
const INPUT = { runId: RUN_ID };
const PUSH_LOG = "pushes.log";
// Runs in the bare origin, so the file lands beside it, outside its refs and reflogs.
const COUNT_PUSHES = `#!/bin/sh\ncat >> ../${PUSH_LOG}\n`;
// The pushing git's `-c core.hooksPath` reaches a local receive-pack and would skip the hook.
const RECEIVE_PACK = "env -u GIT_CONFIG_PARAMETERS -u GIT_CONFIG_COUNT git-receive-pack";
// A commit the run pushed before the one it holds now.
const OLDER_SHA = "e".repeat(40);
const COMMITTER = "committer Test <test@example.invalid> 1700000000 +0000";
const READY: Release = {
  state: "ready",
  tag: TAG,
  attention: "new",
  skipped: [],
  trial: {
    baseSha: "base",
    upstreamSha: "upstream",
    commits: 1,
    filesChanged: 1,
    filesBoth: 0,
    estimate: 1,
    durationMs: 1,
  },
};

const layerGit = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-ship-git-config-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

type Write = "push" | "create" | "merge";
type Plant = Write | "update" | "refusedMerge" | "providerCall";
/** Every remote write; `update` edits the pull request body after a later push. */
type Counts = Record<Write | "update", number>;
type ListQuery = Parameters<SourceControlProvider["Service"]["listChangeRequests"]>[0];
type Fault =
  | { readonly _tag: "lost" }
  | { readonly _tag: "crash"; readonly written: Deferred.Deferred<void> };

interface FakePull {
  readonly number: number;
  state: "open" | "closed" | "merged";
  headSha: string;
  mergedAt: string | null;
  mergeCommitSha: string | null;
  body: string;
  labels: ReadonlyArray<string>;
}

interface FakeGitHub {
  pulls: Array<FakePull>;
  checks: Record<string, PullRequestCheckStatus>;
  conflicting: boolean;
  targetsFork: boolean;
  creates: number;
  merges: number;
  updates: number;
  readonly createInputs: Array<
    Parameters<GitManager.GitManager["Service"]["createPullRequest"]>[0]
  >;
}

const forbid = (unexpected: Array<string>, call: string) =>
  Effect.suspend(() => {
    unexpected.push(call);
    return Effect.die(new Error(`Unexpected call to ${call}`));
  });

interface Complete<S> {
  readonly name: string;
  /** Every method of the service, so that none is left to answer by accident. */
  readonly base: S;
}

/** A method the case does not define is recorded and dies, so the case fails. */
const recorded = <S extends object>(
  unexpected: Array<string>,
  { name, base }: Complete<S>,
  defined: Partial<S>,
): S => {
  const forbidden = Object.entries(base)
    .filter(([, value]) => typeof value === "function")
    .map(([method]) => [method, () => forbid(unexpected, `${name}.${method}`)]);
  return { ...base, ...Object.fromEntries(forbidden), ...defined };
};

const RELEASE_STUB: ReleaseModule["Service"] = {
  check: notBuilt,
  setOffer: notBuilt,
  fixBlocker: notBuilt,
  cancelFix: notBuilt,
};
const RULES_STUB: RulesModule["Service"] = { run: notBuilt, rebuild: notBuilt };
const DECISIONS_STUB: DecisionsModule["Service"] = {
  content: notBuilt,
  decide: notBuilt,
  decideMany: notBuilt,
  lock: notBuilt,
  reopenForAi: notBuilt,
  reopenForUser: notBuilt,
  reapply: notBuilt,
  settleFromFolder: notBuilt,
};
const CHECKS_STUB: ChecksModule["Service"] = {
  install: notBuilt,
  run: notBuilt,
  saveFix: notBuilt,
  commit: notBuilt,
};
const AI_STUB: AiModule["Service"] = {
  start: notBuilt,
  resume: notBuilt,
  answer: notBuilt,
  takeBack: notBuilt,
  stop: notBuilt,
  archive: notBuilt,
  watch: notBuilt,
  agent: { item: notBuilt, resolved: notBuilt, ask: notBuilt },
};
const CLEANUP_STUB: CleanupModule["Service"] = {
  inspect: notBuilt,
  remove: notBuilt,
  clear: notBuilt,
  resumeDeletes: notBuilt,
};
/** The methods every provider has. An optional one a fake leaves out is one the host lacks. */
const PROVIDER_STUB = {
  listChangeRequests: notBuilt,
  getChangeRequest: notBuilt,
  createChangeRequest: notBuilt,
  getRepositoryCloneUrls: notBuilt,
  createRepository: notBuilt,
  getDefaultBranch: notBuilt,
  checkoutChangeRequest: notBuilt,
} as unknown as SourceControlProvider["Service"];
const REGISTRY_STUB = {
  get: notBuilt,
  resolveHandle: notBuilt,
  resolve: notBuilt,
  resolveLink: notBuilt,
  discover: Effect.succeed([]),
} as unknown as SourceControlProviderRegistry.SourceControlProviderRegistry["Service"];

const importedCommit = (input: {
  readonly ref: string;
  readonly mark: number;
  readonly message: string;
  readonly parent?: number;
  readonly files: Readonly<Record<string, string>>;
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
  files: { "shared.txt": "shared\n" },
});
const UPSTREAM = `${COMMON}${importedCommit({
  ref: "refs/heads/release",
  mark: 2,
  message: "release",
  parent: 1,
  files: { "upstream.txt": "upstream\n" },
})}reset refs/tags/${TAG}\nfrom :2\n\n`;
const FORK = `${COMMON}${importedCommit({
  ref: BASE_REF,
  mark: 3,
  message: "fork",
  parent: 1,
  files: { "fork.txt": "fork\n" },
})}`;

/** Counts connections and drops each, so a request that did get out fails at once. */
const listenAndDrop = Effect.fn("ship.test.listenAndDrop")(function* () {
  const listening = yield* Deferred.make<number>();
  const seen = { connections: 0 };
  const server = NodeNet.createServer((socket) => {
    seen.connections += 1;
    socket.destroy();
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => void server.close()));
  server.listen(0, "127.0.0.1", () => {
    const { port } = server.address() as NodeNet.AddressInfo;
    Deferred.doneUnsafe(listening, Effect.succeed(port));
  });
  return { port: yield* Deferred.await(listening), seen };
});

const WORKTREE_NAME = `checkout-upstream-sync-${TAG}`;
// Every file of a repository that names its folder.
const FILES_NAMING_THE_ROOT = [
  ["checkout", ".git", "config"],
  ["checkout", ".git", "worktrees", WORKTREE_NAME, "gitdir"],
  [WORKTREE_NAME, ".git"],
];

const pathsIn = (path: Path.Path, root: string) => {
  const [checkout, upstream, bare, worktree] = [
    "checkout",
    "upstream",
    "origin.git",
    WORKTREE_NAME,
  ].map((name) => path.join(root, name)) as [string, string, string, string];
  return { root, checkout, upstream, bare, worktree };
};

const gitIn = (driver: GitVcsDriver.GitVcsDriver["Service"], bare: string) => {
  return (cwd: string, args: ReadonlyArray<string>, stdin?: string) =>
    driver
      .execute({
        operation: "ship.test.git",
        cwd,
        // The server refuses to discover a bare repository, so the origin is named.
        args: cwd === bare ? ["--git-dir=.", ...args] : args,
        ...(stdin === undefined ? {} : { stdin }),
      })
      .pipe(Effect.map((result) => result.stdout.trim()));
};

/** The repositories every case starts from, made once for the file. */
const makeTemplate = Effect.fn("ship.test.makeTemplate")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ship-template-" });
  const { checkout, upstream, bare, worktree } = pathsIn(path, root);
  const git = gitIn(driver, bare);

  yield* Effect.forEach([checkout, upstream, bare], (directory) => fs.makeDirectory(directory));
  yield* git(bare, ["init", "--quiet", "--template=", "--bare", "--initial-branch=main"]);
  const hook = path.join(bare, "hooks", "post-receive");
  yield* fs.makeDirectory(path.dirname(hook), { recursive: true });
  yield* fs.writeFileString(hook, COUNT_PUSHES);
  yield* fs.chmod(hook, 0o755);
  yield* git(bare, ["fast-import", "--quiet", "--force"], FORK);
  yield* git(upstream, ["init", "--quiet", "--template=", "--initial-branch=main"]);
  yield* git(upstream, ["fast-import", "--quiet", "--force"], UPSTREAM);
  const mergeBaseSha = yield* git(upstream, ["rev-parse", "main"]);

  yield* git(checkout, ["init", "--quiet", "--template=", "--initial-branch=main"]);
  const settings = [
    ["user.name", "Test"],
    ["user.email", "test@example.invalid"],
    ["commit.gpgsign", "false"],
    ["remote.origin.url", FORK_URL],
    ["remote.origin.receivepack", RECEIVE_PACK],
    ["remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"],
    [`url.${(yield* path.toFileUrl(bare)).href}.insteadOf`, FORK_URL],
    [`url.${(yield* path.toFileUrl(upstream)).href}.insteadOf`, UPSTREAM_URL],
  ];
  for (const [name, value] of settings) yield* git(checkout, ["config", name!, value!]);
  yield* git(checkout, ["fetch", "--quiet", "--no-tags", "origin"]);
  yield* git(checkout, ["reset", "--quiet", "--hard", "refs/remotes/origin/main"]);
  yield* git(checkout, [
    "fetch",
    "--quiet",
    "--no-tags",
    UPSTREAM_URL,
    `+refs/tags/${TAG}:${upstreamReleaseRef(TAG)}`,
  ]);
  const baseSha = yield* git(checkout, ["rev-parse", "refs/remotes/origin/main"]);
  const upstreamSha = yield* git(checkout, ["rev-parse", upstreamReleaseRef(TAG)]);
  const tree = yield* git(checkout, ["merge-tree", "--write-tree", baseSha, upstreamSha]);
  const mergeCommit = (message: string) =>
    git(checkout, ["commit-tree", tree, "-p", baseSha, "-p", upstreamSha, "-m", message]);
  const commitSha = yield* mergeCommit(`Merge tag '${TAG}' into ${BRANCH}`);
  yield* git(checkout, ["update-ref", BRANCH_REF, commitSha]);
  yield* git(checkout, ["worktree", "add", "--quiet", worktree, BRANCH]);

  return {
    root,
    pins: { baseSha, upstreamSha, mergeBaseSha },
    commit: { sha: commitSha, parents: [baseSha, upstreamSha] as const, tree },
  };
});

class Template extends Context.Service<Template, Effect.Success<ReturnType<typeof makeTemplate>>>()(
  "t3/plusplus/upstreamMerge/ship.integration.test/Template",
) {}

const layerTemplate = Layer.effect(Template, makeTemplate()).pipe(Layer.provideMerge(layerGit));

const newGitHub = (): FakeGitHub => ({
  pulls: [],
  checks: {},
  conflicting: false,
  targetsFork: true,
  creates: 0,
  merges: 0,
  updates: 0,
  createInputs: [],
});

/** What a case changes about its world, and the calls its fakes saw. */
const newRecords = () => ({
  github: newGitHub(),
  /** The run the helpers drive; a second run of the tag takes another id. */
  runId: RUN_ID as string,
  unexpected: [] as Array<string>,
  pushAttempts: [] as Array<string>,
  /** Every merge GitHub was asked for, the refused ones too. */
  mergeAttempts: [] as Array<number>,
  /** Set to change the origin just before the next push reaches it. */
  beforePush: undefined as Effect.Effect<unknown, GitCommandError> | undefined,
  /** Set to have the next boot use it in place of the fake. */
  manager: undefined as GitManager.GitManager["Service"] | undefined,
  /** Set to have the next boot plant this write inside `refresh`. */
  plant: undefined as Plant | undefined,
  faults: new Map<Write, Fault>(),
  /** Whether the fake commit step moves the branch to a new merge commit, as a fix would. */
  amends: { enabled: false, count: 0 },
});

type Execute = GitVcsDriver.GitVcsDriver["Service"]["execute"];

interface PushedUpdate {
  readonly from: string;
  readonly to: string;
}

/** A world's origin: real repositories, or answers from memory. */
type Host = ReturnType<typeof newRecords> &
  ReturnType<typeof pathsIn> &
  Pick<Effect.Success<ReturnType<typeof makeTemplate>>, "pins" | "commit"> & {
    readonly fs: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly driver: GitVcsDriver.GitVcsDriver["Service"];
    /** The driver the modules get, with every command going through `execute`. */
    readonly driverWith: (execute: Execute) => GitVcsDriver.GitVcsDriver["Service"];
    readonly git: ReturnType<typeof gitIn>;
    readonly mergeCommit: (message: string) => Effect.Effect<string, GitCommandError>;
    /** The sha of a ref on the origin, or "" without one. */
    readonly remoteSha: (ref: string) => Effect.Effect<string, GitCommandError>;
    readonly pushedUpdates: Effect.Effect<ReadonlyArray<PushedUpdate>, PlatformError.PlatformError>;
    /** Puts the merge branch on the origin, or takes it away, without a push. */
    readonly putBranch: (sha: string | null) => Effect.Effect<void, GitCommandError>;
    readonly mergePull: (pull: FakePull) => Effect.Effect<void, GitCommandError>;
  };

/** Accepted pushes as the origin's hook saw them, so a push that recreates a branch counts too. */
const readPushLog = Effect.fn("ship.test.readPushLog")(function* (log: string) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(log))) return [];
  return (yield* fs.readFileString(log))
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const [from, to] = line.split(" ");
      return { from: from!, to: to! };
    });
});

const makeHost = Effect.fn("ship.test.makeHost")(function* () {
  const template = yield* Template;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ship-" });
  yield* fs.copy(template.root, root, { overwrite: true });
  const [from, to] = [path.basename(template.root), path.basename(root)];
  for (const parts of FILES_NAMING_THE_ROOT) {
    const file = path.join(root, ...parts);
    const text = yield* fs.readFileString(file);
    // Windows refuses to overwrite git's hidden `.git` file in place.
    yield* fs.remove(file);
    yield* fs.writeFileString(file, text.replaceAll(from, to));
  }
  const paths = pathsIn(path, root);
  const { checkout, bare } = paths;
  const { pins, commit } = template;
  yield* fs.chmod(path.join(bare, "hooks", "post-receive"), 0o755);
  const git = gitIn(driver, bare);
  const remoteSha = (ref: string) => git(bare, ["for-each-ref", "--format=%(objectname)", ref]);

  const host: Host = {
    ...newRecords(),
    ...paths,
    fs,
    path,
    driver,
    driverWith: (execute) => ({ ...driver, execute }),
    git,
    pins,
    commit,
    mergeCommit: (message) =>
      git(checkout, [
        "commit-tree",
        commit.tree,
        "-p",
        pins.baseSha,
        "-p",
        pins.upstreamSha,
        "-m",
        message,
      ]),
    remoteSha,
    pushedUpdates: readPushLog(path.join(root, PUSH_LOG)).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
    ),
    putBranch: Effect.fn("ship.test.putBranch")(function* (sha: string | null) {
      if (sha === null)
        return yield* git(bare, ["update-ref", "-d", BRANCH_REF]).pipe(Effect.asVoid);
      // The objects arrive by a fetch, so the hook sees no push.
      const fetch = ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", checkout, sha];
      yield* git(bare, fetch);
      yield* git(bare, ["update-ref", BRANCH_REF, sha]);
    }),
    mergePull: (pull) => mergeOnGitHub(host, pull).pipe(Effect.asVoid),
  };
  return host;
});

const MEMORY_BASE = "b".repeat(40);
const MEMORY_UPSTREAM = "a".repeat(40);
const MEMORY_COMMIT = "c".repeat(40);
const MEMORY_TREE = "d".repeat(40);
const TRACKED_BASE = "refs/remotes/origin/main";

/** Every read the modules make of a run whose merge commit is not in the base. */
const memoryAnswers = (branch: string): ReadonlyMap<string, readonly [number, string]> => {
  const tagRef = `refs/tags/${TAG}`;
  const answers: ReadonlyArray<readonly [string, number, string]> = [
    [`rev-parse --verify --quiet --end-of-options ${BRANCH_REF}^{commit}`, 0, MEMORY_COMMIT],
    [
      `cat-file commit ${MEMORY_COMMIT}`,
      0,
      `tree ${MEMORY_TREE}\nparent ${MEMORY_BASE}\nparent ${MEMORY_UPSTREAM}\n`,
    ],
    [`ls-remote origin ${BRANCH_REF}`, 0, branch === "" ? "" : `${branch}\t${BRANCH_REF}\n`],
    [
      `fetch --no-tags --no-write-fetch-head --no-recurse-submodules origin +${BASE_REF}:${TRACKED_BASE}`,
      0,
      "",
    ],
    [`rev-parse --verify --end-of-options ${TRACKED_BASE}^{commit}`, 0, MEMORY_BASE],
    [`merge-base --is-ancestor ${MEMORY_UPSTREAM} ${MEMORY_BASE}`, 1, ""],
    [`merge-base --is-ancestor ${MEMORY_COMMIT} ${MEMORY_BASE}`, 1, ""],
    [`log --format=%H%x00%T ${MEMORY_BASE}..${MEMORY_BASE}`, 0, ""],
    [`ls-remote ${UPSTREAM_URL} ${tagRef} ${tagRef}^{}`, 0, `${MEMORY_UPSTREAM}\t${tagRef}^{}\n`],
    [`merge-base ${READY.trial!.baseSha} ${READY.trial!.upstreamSha}`, 0, MEMORY_BASE],
    // `agent.start` on a closed run: the branch of the earlier merge is still there.
    [`show-ref --verify --quiet ${BRANCH_REF}`, 0, ""],
    ["remote get-url --all origin", 0, `${FORK_URL}\n`],
    ["remote get-url --push --all origin", 0, `${FORK_URL}\n`],
    ["config --get-all remote.origin.url", 0, `${FORK_URL}\n`],
    ["config --get-all remote.origin.pushurl", 1, ""],
  ];
  return new Map(answers.map(([command, exitCode, stdout]) => [command, [exitCode, stdout]]));
};

const gitAnswer = (exitCode: number, stdout: string) => ({
  exitCode: exitCode as GitVcsDriver.ExecuteGitResult["exitCode"],
  stdout,
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
});

/** The same world with git answered from memory: a push is recorded, an unknown command dies. */
const makeMemoryHost = Effect.fn("ship.test.makeMemoryHost")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ship-memory-" });
  const records = newRecords();
  const pushes: Array<PushedUpdate> = [];
  const origin = { branch: "" };

  const unknown = (command: string) =>
    Effect.suspend(() => {
      records.unexpected.push(command);
      return Effect.die(new Error(`Unexpected ${command}`));
    });
  const execute: Execute = (input) =>
    Effect.suspend(() => {
      if (input.pushes === true || input.args.includes("push")) {
        pushes.push({ from: origin.branch, to: input.args.join(" ") });
        return Effect.succeed(gitAnswer(0, ""));
      }
      const command = input.args.filter((arg) => arg !== "--no-replace-objects").join(" ");
      const answer = memoryAnswers(origin.branch).get(command);
      return answer === undefined
        ? unknown(`git ${command}`)
        : Effect.succeed(gitAnswer(...answer));
    });
  const driverWith = (wrapped: Execute) =>
    recorded<GitVcsDriver.GitVcsDriver["Service"]>(
      records.unexpected,
      { name: "GitVcsDriver", base: driver },
      { execute: wrapped },
    );

  const host: Host = {
    ...records,
    ...pathsIn(path, root),
    fs,
    path,
    driver: driverWith(execute),
    driverWith,
    git: (_cwd, args) => unknown(`git ${args.join(" ")}`),
    mergeCommit: (message) => unknown(`commit ${message}`),
    pins: { baseSha: MEMORY_BASE, upstreamSha: MEMORY_UPSTREAM, mergeBaseSha: MEMORY_BASE },
    commit: { sha: MEMORY_COMMIT, parents: [MEMORY_BASE, MEMORY_UPSTREAM], tree: MEMORY_TREE },
    remoteSha: () => Effect.sync(() => origin.branch),
    pushedUpdates: Effect.sync(() => [...pushes]),
    putBranch: (sha) => Effect.sync(() => void (origin.branch = sha ?? "")),
    mergePull: (pull) => Effect.sync(() => void (pull.state = "merged")),
  };
  return host;
});

/** After a write reached the remote: its answer is lost, or the server dies before saving it. */
const afterWrite = <E>(host: Host, write: Write, lost: E): Effect.Effect<void, E> =>
  Effect.suspend(() => {
    const fault = host.faults.get(write);
    host.faults.delete(write);
    if (fault === undefined) return Effect.void;
    if (fault._tag === "lost") return Effect.fail(lost);
    return Deferred.succeed(fault.written, undefined).pipe(Effect.andThen(Effect.never));
  });

const writesOf = Effect.fn("ship.test.writesOf")(function* (host: Host) {
  const push = (yield* host.pushedUpdates).length;
  const { creates: create, merges: merge, updates: update } = host.github;
  return { push, create, merge, update };
});

const openPullOf = (host: Host) => host.github.pulls.find((pull) => pull.state === "open");

const headOf = Effect.fn("ship.test.headOf")(function* (host: Host, pull: FakePull) {
  // GitHub keeps what it has while this machine cannot reach the origin.
  const sha = yield* host.remoteSha(BRANCH_REF).pipe(Effect.orElseSucceed(() => ""));
  if (sha !== "" && pull.state === "open") pull.headSha = sha;
  return pull.headSha;
});

const checkStatus = (host: Host, name: string) => host.github.checks[name] ?? "success";

const prUrl = (number: number) => `https://github.com/${REPOSITORY}/pull/${number}`;

const addPull = (host: Host, headSha: string) => {
  const pull: FakePull = {
    number: host.github.pulls.length + 1,
    state: "open",
    headSha,
    mergedAt: null,
    mergeCommitSha: null,
    body: "",
    labels: [],
  };
  host.github.pulls.push(pull);
  return pull;
};

/** A call about anything but a pull request of the fork, or one that accepts a cache, is a fault. */
const requireRef = (
  host: Host,
  call: string,
  ref: {
    readonly host?: string | undefined;
    readonly repository: string;
    readonly number: number;
    readonly allowStale?: boolean | undefined;
  },
) =>
  Effect.suspend(() => {
    const isFresh = call !== "detail" || ref.allowStale === false;
    const isKnown = host.github.pulls.some((pull) => pull.number === ref.number);
    if (ref.host === "github.com" && ref.repository === REPOSITORY && isKnown && isFresh) {
      return Effect.void;
    }
    host.unexpected.push(`${call} ${ref.host}/${ref.repository}#${ref.number} ${ref.allowStale}`);
    return Effect.die(new Error(`Unexpected PullRequestService.${call}`));
  });

const changeRequests = (host: Host) =>
  host.github.pulls.map((pull) => ({
    provider: "github" as const,
    number: pull.number,
    title: "Merge upstream",
    url: prUrl(pull.number),
    baseRefName: "main",
    headRefName: BRANCH,
    headRepositoryNameWithOwner: REPOSITORY,
    isCrossRepository: false,
    state: pull.state,
    updatedAt: Option.none(),
    closedAt: null,
    mergedAt: pull.mergedAt,
  }));

const listPulls = (host: Host, query: ListQuery) =>
  Effect.suspend(() => {
    const { cwd, headSelector, state, limit, repository } = query;
    const wanted = {
      cwd: host.checkout,
      headSelector: BRANCH,
      state: "all",
      limit: 100,
      repository: REPOSITORY,
    };
    if (!Equal.equals({ cwd, headSelector, state, limit, repository }, wanted)) {
      host.unexpected.push(`listChangeRequests ${headSelector} ${state} ${repository}`);
      return Effect.die(new Error("Unexpected listChangeRequests"));
    }
    return Effect.succeed(changeRequests(host));
  });

const detailOf = Effect.fn("ship.test.detailOf")(function* (host: Host, number: number) {
  const pull = host.github.pulls.find((each) => each.number === number);
  if (pull === undefined) {
    return yield* new PullRequestOperationError({
      operation: "detail",
      detail: "No such pull request.",
      reason: "not-found",
    });
  }
  return {
    provider: "github",
    projectId: PROJECT_ID,
    repository: REPOSITORY,
    number,
    title: "Merge upstream",
    body: pull.body,
    url: prUrl(number),
    state: pull.state,
    isDraft: false,
    mergeability: host.github.conflicting ? "conflicting" : "mergeable",
    headBranch: BRANCH,
    headRepositoryNameWithOwner: REPOSITORY,
    headSha: yield* headOf(host, pull),
    baseBranch: "main",
    createdAt: AT,
    updatedAt: AT,
    mergedAt: pull.mergedAt,
    closedAt: null,
    ...(pull.mergeCommitSha === null ? {} : { mergeCommitSha: pull.mergeCommitSha }),
    checks: REQUIRED.map((name) => ({
      name,
      status: checkStatus(host, name),
      description: null,
      url: null,
    })),
    labels: pull.labels.map((name) => ({ name })),
    observedAt: yield* Clock.currentTimeMillis,
  } as unknown as PullRequestDetail;
});

/** The merge commit GitHub would make: the base and the head as parents, in the bare origin. */
const mergeOnGitHub = Effect.fn("ship.test.mergeOnGitHub")(function* (host: Host, pull: FakePull) {
  const head = yield* headOf(host, pull);
  const base = yield* host.remoteSha(BASE_REF);
  const tree = yield* host.git(host.bare, ["merge-tree", "--write-tree", base, head]);
  const merged = yield* host.git(host.bare, [
    "commit-tree",
    tree,
    "-p",
    base,
    "-p",
    head,
    "-m",
    `Merge pull request #${pull.number}`,
  ]);
  yield* host.git(host.bare, ["update-ref", BASE_REF, merged]);
  pull.state = "merged";
  pull.mergedAt = AT;
  pull.mergeCommitSha = merged;
  return merged;
});

const layerPullRequests = (host: Host) =>
  Layer.effect(
    PullRequestService.PullRequestService,
    Effect.gen(function* () {
      const base = yield* PullRequestService.PullRequestService.pipe(
        Effect.provide(pullRequestServiceTestLayer()),
      );
      return recorded<PullRequestService.PullRequestService["Service"]>(
        host.unexpected,
        { name: "PullRequestService", base },
        {
          invalidate: ({ reference }) => requireRef(host, "invalidate", reference!),
          detail: (ref) =>
            requireRef(host, "detail", ref).pipe(Effect.andThen(detailOf(host, ref.number))),
          update: (input) =>
            requireRef(host, "update", input).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  const pull = host.github.pulls.find((each) => each.number === input.number)!;
                  pull.body = input.body ?? pull.body;
                  host.github.updates += 1;
                }),
              ),
            ),
          checkLogs: (input) =>
            Effect.map(requireRef(host, "checkLogs", input), () =>
              REQUIRED.filter((name) => checkStatus(host, name) === "failure").map((name) => ({
                name,
                url: null,
                log: "##[error]the check failed",
                truncated: false,
                detail: null,
              })),
            ),
          runAction: (input) =>
            Effect.gen(function* () {
              host.mergeAttempts.push(input.number);
              yield* requireRef(host, "runAction", input);
              const pull = host.github.pulls.find((each) => each.number === input.number);
              const moved =
                pull === undefined || (yield* headOf(host, pull)) !== input.expectedHeadSha;
              if (input.action !== "merge" || input.mergeMethod !== "merge" || moved) {
                return yield* new PullRequestOperationError({
                  operation: "runAction",
                  detail: "Head branch was modified.",
                });
              }
              host.github.merges += 1;
              yield* host.mergePull(pull!).pipe(Effect.orDie);
              yield* afterWrite(
                host,
                "merge",
                new PullRequestOperationError({
                  operation: "runAction",
                  detail: "Connection reset.",
                }),
              );
              return undefined;
            }),
        },
      );
    }),
  );

const layerGitManagerFake = (host: Host) =>
  Layer.effect(
    GitManager.GitManager,
    Effect.gen(function* () {
      const base = yield* GitManager.GitManager.pipe(Effect.provide(gitManagerTestLayer()));
      return recorded<GitManager.GitManager["Service"]>(
        host.unexpected,
        { name: "GitManager", base },
        {
          createPullRequest: (input) =>
            Effect.gen(function* () {
              host.github.createInputs.push(input);
              const head = yield* host.remoteSha(BRANCH_REF).pipe(Effect.orDie);
              if (input.pushHooks !== "off" || head === "") {
                return yield* Effect.die(new Error("createPullRequest would push"));
              }
              const existing = openPullOf(host);
              const pull = existing ?? addPull(host, head);
              if (existing === undefined) {
                pull.body = input.body;
                pull.labels = input.labels ?? [];
                host.github.creates += 1;
              }
              yield* afterWrite(
                host,
                "create",
                new GitManagerError({
                  operation: "createPullRequest",
                  cwd: input.cwd,
                  detail: "Connection reset.",
                }),
              );
              return {
                status: existing === undefined ? "created" : "opened_existing",
                url: prUrl(pull.number),
                number: pull.number,
                baseBranch: "main",
                headBranch: BRANCH,
                title: input.title,
                labelsAdded: true,
              } as const;
            }),
        },
      );
    }),
  );

const layerRegistryFake = (host: Host) =>
  Layer.succeed(
    SourceControlProviderRegistry.SourceControlProviderRegistry,
    recorded<SourceControlProviderRegistry.SourceControlProviderRegistry["Service"]>(
      host.unexpected,
      { name: "SourceControlProviderRegistry", base: REGISTRY_STUB },
      {
        resolveHandle: (input) =>
          Effect.succeed({
            provider: recorded<SourceControlProvider["Service"]>(
              host.unexpected,
              { name: "SourceControlProvider", base: PROVIDER_STUB },
              {
                kind: "github",
                createsChangeRequestsIn: () => Effect.succeed(host.github.targetsFork),
                listChangeRequests: (query: ListQuery) => listPulls(host, query),
              } as unknown as Partial<SourceControlProvider["Service"]>,
            ),
            context: input.context ?? null,
          }),
      },
    ),
  );

/** The real driver, with every push counted and open to a fault. */
const layerDriver = (host: Host) => {
  const push = Effect.fn("ship.test.push")(function* (input: GitVcsDriver.ExecuteGitInput) {
    host.pushAttempts.push(input.args.join(" "));
    const beforePush = host.beforePush;
    host.beforePush = undefined;
    if (beforePush !== undefined) yield* beforePush;
    const result = yield* host.driver.execute(input);
    yield* afterWrite(
      host,
      "push",
      new GitCommandError({
        operation: input.operation,
        command: "git push",
        cwd: input.cwd,
        detail: "Connection reset.",
      }),
    );
    return result;
  });
  const execute: Execute = (input) =>
    input.args[0] === "push" ? push(input) : host.driver.execute(input);
  return Layer.succeed(GitVcsDriver.GitVcsDriver, host.driverWith(execute));
};

const commitStep = Effect.fn("ship.test.commitStep")(function* (host: Host, run: Run) {
  if (!host.amends.enabled) {
    return { next: "commit", status: "waiting", patch: { commit: run.commit! } } as const;
  }
  host.amends.count += 1;
  const sha = yield* host.mergeCommit(`fix ${host.amends.count}`);
  yield* host.git(host.checkout, ["update-ref", BRANCH_REF, sha]);
  const commit = { ...host.commit, sha };
  return { next: "commit", status: "waiting", patch: { commit } } as const;
}, Effect.orDie);

const PASSED = { state: "passed", results: [] } as const;

const layerModules = (host: Host) => {
  const { unexpected } = host;
  const same = (run: Run) => Effect.succeed(run);
  const rulesDone = () => Effect.succeed({ next: "decide", status: "waiting" } as const);
  return Layer.mergeAll(
    Layer.succeed(
      ReleaseModule,
      recorded<ReleaseModule["Service"]>(
        unexpected,
        { name: "ReleaseModule", base: RELEASE_STUB },
        { check: () => Effect.succeed(READY) },
      ),
    ),
    Layer.succeed(
      FolderModule,
      recorded<FolderModule["Service"]>(
        unexpected,
        { name: "FolderModule", base: { validate: notBuilt } },
        { validate: () => Effect.succeed(null) },
      ),
    ),
    Layer.effect(
      RulesModule,
      Effect.map(RunStore, (store) =>
        recorded<RulesModule["Service"]>(
          unexpected,
          { name: "RulesModule", base: RULES_STUB },
          {
            run: rulesDone,
            // A rebuild leaves the branch at the base, with the merge not committed yet.
            rebuild: (run) =>
              host.git(host.checkout, ["update-ref", BRANCH_REF, host.pins.baseSha]).pipe(
                Effect.orDie,
                Effect.andThen(
                  store.change(run.runId, {}, (current) => {
                    const { commit: _commit, ...withoutCommit } = current;
                    return withoutCommit;
                  }),
                ),
                Effect.andThen(rulesDone()),
              ),
          },
        ),
      ),
    ),
    Layer.succeed(
      DecisionsModule,
      recorded<DecisionsModule["Service"]>(
        unexpected,
        { name: "DecisionsModule", base: DECISIONS_STUB },
        { lock: same },
      ),
    ),
    Layer.succeed(
      ChecksModule,
      recorded<ChecksModule["Service"]>(
        unexpected,
        { name: "ChecksModule", base: CHECKS_STUB },
        {
          install: same,
          saveFix: same,
          run: () =>
            Effect.succeed({ next: "checks", status: "waiting", patch: { checks: PASSED } }),
          commit: (run: Run) => commitStep(host, run),
        },
      ),
    ),
    Layer.succeed(
      AiModule,
      recorded<AiModule["Service"]>(
        unexpected,
        { name: "AiModule", base: AI_STUB },
        {
          watch: same,
          agent: {
            item: () => Effect.succeed({ item: {}, content: {} } as unknown as AgentItem),
            resolved: same,
            ask: same,
          },
        },
      ),
    ),
    Layer.succeed(
      CleanupModule,
      recorded<CleanupModule["Service"]>(
        unexpected,
        { name: "CleanupModule", base: CLEANUP_STUB },
        {
          resumeDeletes: () => Effect.void,
          remove: () => Effect.succeed({ next: "land", status: "discarded" }),
        },
      ),
    ),
  );
};

const layerStore = (root: string) =>
  Store.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ServerConfig.layerTest(root, root),
        Layer.succeed(LegacyRuns, { read: Effect.succeed({ runs: [], unreadable: [] }) }),
        layerChildProcesses.pipe(Layer.provide(Process.layer)),
        Digest.layerWebCrypto,
      ),
    ),
  );

/** Each remote write, made without asking anybody, as a faulty `refresh` would. */
type PlantServices =
  | GitVcsDriver.GitVcsDriver
  | GitManager.GitManager
  | PullRequestService.PullRequestService
  | SourceControlProviderRegistry.SourceControlProviderRegistry;

/** The first pull request of the run's project, as the planted writes address it. */
const referenceOf = (projectId: ProjectId) => ({
  projectId,
  host: "github.com",
  repository: REPOSITORY,
  number: 1,
});

const PLANTED: Readonly<Record<Plant, (run: Run) => Effect.Effect<void, never, PlantServices>>> = {
  push: (run: Run) =>
    Effect.flatMap(GitVcsDriver.GitVcsDriver, (git) =>
      git.execute({
        operation: "ship.test.planted",
        cwd: run.forkCheckoutPath,
        args: ["push", "origin", `${run.commit!.sha}:refs/heads/planted`],
        pushes: true,
      }),
    ).pipe(Effect.ignore),
  create: (run: Run) =>
    Effect.flatMap(GitManager.GitManager, (manager) =>
      manager.createPullRequest({
        cwd: run.forkCheckoutPath,
        headBranch: run.branch,
        projectId: run.projectId,
        title: "planted",
        body: "planted",
        baseBranch: "main",
        pushHooks: "off",
      }),
    ).pipe(Effect.ignore),
  merge: (run: Run) =>
    Effect.flatMap(PullRequestService.PullRequestService, (pullRequests) =>
      pullRequests.runAction({
        projectId: run.projectId,
        host: "github.com",
        repository: REPOSITORY,
        number: 1,
        action: "merge",
        mergeMethod: "merge",
        expectedHeadSha: run.commit!.sha,
      }),
    ).pipe(Effect.ignore),
  update: (run: Run) =>
    Effect.gen(function* () {
      const pullRequests = yield* PullRequestService.PullRequestService;
      const ref = referenceOf(run.projectId);
      const { body } = yield* pullRequests.detail({ ...ref, allowStale: false });
      const next = replaceMergeRecord(body, { ...run, commit: run.commit! });
      if (next === null || next === body) return;
      yield* pullRequests.update({ ...ref, body: next });
    }).pipe(Effect.ignore),
  refusedMerge: (run: Run) =>
    Effect.flatMap(PullRequestService.PullRequestService, (pullRequests) =>
      pullRequests.runAction({
        ...referenceOf(run.projectId),
        action: "merge",
        mergeMethod: "merge",
        expectedHeadSha: OLDER_SHA,
      }),
    ).pipe(Effect.ignore),
  providerCall: (run: Run) =>
    Effect.flatMap(SourceControlProviderRegistry.SourceControlProviderRegistry, (registry) =>
      registry.resolveHandle({ cwd: run.worktreePath }),
    ).pipe(
      Effect.flatMap(({ provider }) => provider.createChangeRequest({} as never)),
      // The fake dies on it, which `ignore` would let through.
      Effect.exit,
      Effect.asVoid,
    ),
};

const layerShipPlanting = (write: Plant) =>
  Layer.effect(
    ShipModule,
    Effect.gen(function* () {
      const real = Context.get(yield* Layer.build(ShipLayer.layer), ShipModule);
      const services = yield* Effect.context<PlantServices>();
      return ShipModule.of({
        ...real,
        refresh: (run) =>
          PLANTED[write](run).pipe(
            Effect.provideContext(services),
            Effect.andThen(real.refresh(run)),
          ),
      });
    }),
  );

const layerShip = (host: Host) =>
  (host.plant === undefined ? ShipLayer.layer : layerShipPlanting(host.plant)).pipe(
    Layer.provideMerge(Facts.layer),
  );

/** The real service, store, facts and ship. A second build over the same state is a restart. */
const layerWorld = (host: Host) =>
  Service.layer.pipe(
    Layer.provideMerge(layerShip(host)),
    Layer.provide(
      Layer.mergeAll(
        layerModules(host),
        layerPullRequests(host),
        host.manager === undefined
          ? layerGitManagerFake(host)
          : Layer.succeed(GitManager.GitManager, host.manager),
        layerRegistryFake(host),
        layerDriver(host),
        ProcessRunner.layer,
        Layer.succeed(MergeConfig, { tag: TAG, baseBranch: "main", error: null }),
        Layer.succeed(UpstreamMergeAccessState, { access: Effect.succeed("allowed" as const) }),
        Layer.succeed(ProjectService.ProjectService, {
          getById: () => Effect.succeedSome({ workspaceRoot: host.checkout } as Project),
        } as Pick<
          ProjectService.ProjectService["Service"],
          "getById"
        > as ProjectService.ProjectService["Service"]),
      ),
    ),
    Layer.provideMerge(layerStore(host.path.join(host.root, "state"))),
    Layer.provideMerge(NodeServices.layer),
    Layer.provide(SecureRandom.layerWebCrypto),
  );

const boot = Effect.fn("ship.test.boot")(function* (host: Host) {
  const scope = yield* Scope.fork(yield* Effect.scope);
  const services = yield* Layer.buildWithScope(layerWorld(host), scope);
  return {
    host,
    service: Context.get(services, Service.UpstreamMergeService),
    store: Context.get(services, RunStore),
    close: Scope.close(scope, Exit.void),
  };
});

type App = Effect.Success<ReturnType<typeof boot>>;

const restart = (app: App) => app.close.pipe(Effect.andThen(boot(app.host)));

const current = (app: App) => app.store.get(app.host.runId);
const inputOf = (app: App) => ({ runId: app.host.runId });
const stageOf = (app: App) => Effect.map(current(app), (run) => run.ship?.stage);

/** A refused command takes the run's lock first, so this returns after a running refresh. */
const drain = (app: App) =>
  app.service
    .decide({ ...inputOf(app), path: "drain", revision: 0, decision: { choice: "ours" } })
    .pipe(Effect.exit);

const subscribeOnce = (app: App) =>
  app.service.subscribe({ projectId: PROJECT_ID }).pipe(Stream.take(1), Stream.runDrain);

const refresh = (app: App) => subscribeOnce(app).pipe(Effect.andThen(drain(app)));

const isBusy = (run: Run) =>
  run.status === "running" || (run.status === "removing" && run.removal?.error === undefined);

/** Waits for the work a command started, through what a client is told. */
const settled = (app: App) =>
  app.service.subscribe({ projectId: PROJECT_ID }).pipe(
    Stream.mapEffect(() => current(app)),
    Stream.filter((run) => !isBusy(run)),
    Stream.runHead,
    Effect.andThen(drain(app)),
  );

const seed = Effect.fn("ship.test.seed")(function* (app: App, fields: Partial<Run> = {}) {
  const started = createRun({
    runId: RUN_ID,
    projectId: PROJECT_ID,
    forkCheckoutPath: app.host.checkout,
    tag: TAG,
    release: READY,
    pins: app.host.pins,
    now: AT,
  });
  return yield* app.store.create({
    ...started,
    step: "commit",
    status: "waiting",
    commit: app.host.commit,
    checks: PASSED,
    ...fields,
  });
});

const push = (app: App) =>
  Effect.flatMap(current(app), (run) =>
    app.service.push({ ...inputOf(app), sha: run.commit!.sha }),
  );
const openPullRequest = (app: App) => app.service.openPullRequest(inputOf(app));
const merge = (app: App) =>
  Effect.flatMap(current(app), (run) =>
    app.service.mergeIntoMain({ ...inputOf(app), sha: run.commit!.sha }),
  );

const PRESS = { push, create: openPullRequest, merge };
const WRITES = ["push", "create", "merge"] as const;
const WRITES_AFTER: Readonly<Record<Write, Counts>> = {
  push: { push: 1, create: 0, merge: 0, update: 0 },
  create: { push: 1, create: 1, merge: 0, update: 0 },
  merge: { push: 1, create: 1, merge: 1, update: 0 },
};
const NO_WRITES: Counts = { push: 0, create: 0, merge: 0, update: 0 };
/** A second push to an open pull request also brings its body up to date. */
const FIXED_AND_PUSHED: Counts = { push: 2, create: 1, merge: 0, update: 1 };

/** Walks push, pull request and merge in one world, handing each to `press` as it comes up. */
const eachWrite = <E, R>(first: App, press: (app: App, write: Write) => Effect.Effect<App, E, R>) =>
  Effect.gen(function* () {
    yield* first.service.continueToShip(INPUT);
    let app = first;
    for (const write of WRITES) {
      if (write === "merge") {
        yield* refresh(app);
        expect(yield* stageOf(app)).toBe("ready");
      }
      app = yield* press(app, write);
    }
  });

const REFUSED_SETTINGS: Readonly<Record<Write, ReadonlyArray<string>>> = {
  push: ["remote.origin.url", "remote.origin.pushurl"],
  create: ["remote.origin.url"],
  merge: ["remote.origin.pushurl"],
};

const restoreOrigin = (setting: string) =>
  setting === "remote.origin.url" ? ["config", setting, FORK_URL] : ["config", "--unset", setting];

/** Time passing for the service's timer; each refresh it starts ends before the clock moves on. */
const tick = (app: App) =>
  TestClock.adjust("10 seconds").pipe(Effect.andThen(drain(app)), Effect.repeat({ times: 5 }));

/**
 * Refresh, ticks and a restart before the click send nothing. The counts are fixed ones, so that a
 * write made earlier, while the fix was still being committed, fails here too.
 */
const expectWaitsForTheClick = Effect.fn("ship.test.expectWaitsForTheClick")(function* (app: App) {
  yield* refresh(app);
  yield* tick(app);
  const booted = yield* restart(app);
  yield* refresh(booted);
  yield* tick(booted);
  const writes = yield* writesOf(booted.host);
  expect({ ...writes, ...attemptsOf(booted.host) }).toEqual({
    ...WRITES_AFTER.create,
    attempts: 1,
    createAttempts: 1,
    mergeAttempts: 0,
  });
  expect(yield* stageOf(booted)).toBe("push-fix");
  return booted;
});

const reach = Effect.fn("ship.test.reach")(function* (app: App, write: Write) {
  yield* app.service.continueToShip(INPUT);
  if (write === "push") return;
  yield* push(app);
  if (write === "create") return;
  yield* openPullRequest(app);
  yield* refresh(app);
  expect(yield* stageOf(app)).toBe("ready");
});

const worldOf = <H, HR>(makeWorldHost: () => Effect.Effect<Host, H, HR>) => {
  return <A, E, R>(body: (app: App) => Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const host = yield* makeWorldHost();
      const app = yield* boot(host);
      yield* seed(app);
      yield* body(app);
      expect(host.unexpected).toEqual([]);
      // Cases share one layer: a clock of its own, or a tick here expires another case's git call.
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()));
};

const inWorld = worldOf(makeHost);
const inMemoryWorld = worldOf(makeMemoryHost);

const expectWrites = (app: App, expected: Counts) =>
  Effect.map(writesOf(app.host), (writes) => expect(writes).toEqual(expected));

const failureOf = <A, E, R>(call: Effect.Effect<A, E, R>) =>
  Effect.flip(call).pipe(Effect.map((error) => error as { code: string; message: string }));

const expectLandedHere = Effect.fn("ship.test.expectLandedHere")(function* (app: App) {
  const { host } = app;
  const run = yield* current(app);
  expect(run).toMatchObject({ step: "land", status: "done" });
  const inBase = yield* host.driver.execute({
    operation: "ship.test.ancestor",
    cwd: host.checkout,
    args: ["merge-base", "--is-ancestor", run.commit!.sha, "refs/remotes/origin/main"],
    allowNonZeroExit: true,
  });
  expect(inBase.exitCode).toBe(0);
  expect(yield* host.fs.exists(host.path.join(host.checkout, ".git", "shallow"))).toBe(false);
});

const STAGE_AFTER_CRASH: Readonly<Record<Write, string>> = {
  push: "open-pr",
  create: "ready",
  merge: "ready",
};

const discard = (app: App) => app.service.discard(inputOf(app), (run) => Effect.succeed(run));

const expectDiscardable = Effect.fn("ship.test.expectDiscardable")(function* (app: App) {
  const before = yield* writesOf(app.host);
  yield* discard(app);
  yield* settled(app);
  expect((yield* current(app)).status).toBe("discarded");
  expect(yield* writesOf(app.host)).toEqual(before);
});

/** GitHub's squash button: one commit on the base with the head's tree. */
const squashOnGitHub = Effect.fn("ship.test.squashOnGitHub")(function* (host: Host) {
  const base = yield* host.remoteSha(BASE_REF);
  const squashed = yield* host.git(host.bare, [
    "commit-tree",
    `${host.commit.sha}^{tree}`,
    "-p",
    base,
    "-m",
    "squashed",
  ]);
  yield* host.git(host.bare, ["update-ref", BASE_REF, squashed]);
  const pull = host.github.pulls[0]!;
  pull.state = "merged";
  pull.mergedAt = AT;
  pull.mergeCommitSha = squashed;
});

/** A second run of the tag, with its own merge commit on the base as it is now. */
const startSameTagAgain = Effect.fn("ship.test.startSameTagAgain")(function* (app: App) {
  const { host } = app;
  yield* host.git(host.checkout, ["fetch", "--quiet", "--no-tags", "origin"]);
  const baseSha = yield* host.git(host.checkout, ["rev-parse", "refs/remotes/origin/main"]);
  const { upstreamSha, mergeBaseSha } = host.pins;
  const parents = [baseSha, upstreamSha] as const;
  const tree = yield* host.git(host.checkout, ["merge-tree", "--write-tree", ...parents]);
  const commitTree = ["commit-tree", tree, "-p", baseSha, "-p", upstreamSha, "-m", "again"];
  const sha = yield* host.git(host.checkout, commitTree);
  yield* host.git(host.checkout, ["update-ref", BRANCH_REF, sha]);
  host.runId = "run-2";
  yield* seed(app, {
    runId: host.runId,
    pins: { baseSha, upstreamSha, mergeBaseSha },
    commit: { sha, parents, tree },
  });
  yield* app.service.continueToShip(inputOf(app));
});

/** A commit someone else made, put on the origin without a push. */
const foreignCommit = Effect.fn("ship.test.foreignCommit")(function* (host: Host, ref: string) {
  const parent = yield* host.remoteSha(BASE_REF);
  const sha = yield* host.git(host.bare, [
    "commit-tree",
    `${parent}^{tree}`,
    "-p",
    parent,
    "-m",
    "someone else",
  ]);
  yield* host.git(host.bare, ["update-ref", ref, sha]);
  return sha;
});

const redirectToBare = Effect.fn("ship.test.redirectToBare")(function* (host: Host) {
  const bare = (yield* host.path.toFileUrl(host.bare)).href;
  yield* host.git(host.checkout, ["config", "--add", `url.${bare}.insteadOf`, OTHER_URL]);
});

/** Pushes, opens the pull request and reads a failed check. */
const failCi = Effect.fn("ship.test.failCi")(function* (app: App) {
  yield* reach(app, "create");
  app.host.github.checks = { Check: "failure" };
  yield* openPullRequest(app);
  yield* refresh(app);
  expect(yield* stageOf(app)).toBe("ci-failed");
});

/** The user's fix, up to a merge commit that waits for its push. */
const fixCi = Effect.fn("ship.test.fixCi")(function* (app: App) {
  app.host.amends.enabled = true;
  yield* app.service.saveFix({ runId: RUN_ID, files: [] });
  yield* settled(app);
  yield* app.service.continueToShip(INPUT);
  expect(yield* stageOf(app)).toBe("push-fix");
});

/** The real `GitManager` over the same fake GitHub, noting every git command it starts. */
const makeRealGitManager = Effect.fn("ship.test.makeRealGitManager")(function* (host: Host) {
  const gitCommands: Array<string> = [];
  const created: Array<{ readonly baseRefName: string; readonly headSelector: string }> = [];
  const unexpected: Array<string> = [];
  const labelled: Array<unknown> = [];
  const layerSpawner = Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.map(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
      ChildProcessSpawner.make((command) => {
        if (command._tag === "StandardCommand") gitCommands.push(command.args.join(" "));
        return spawner.spawn(command);
      }),
    ),
  ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
  const createChangeRequest = Effect.fn("ship.test.createChangeRequest")(function* (input: {
    readonly baseRefName: string;
    readonly headSelector: string;
    readonly bodyFile: string;
  }) {
    created.push(input);
    const pull = addPull(host, yield* host.remoteSha(BRANCH_REF));
    pull.body = yield* host.fs.readFileString(input.bodyFile);
    host.github.creates += 1;
  }, Effect.orDie);
  // A plain object: GitManager reads an absent optional method as a feature the host lacks.
  const provider = recorded<SourceControlProvider["Service"]>(
    unexpected,
    { name: "SourceControlProvider", base: PROVIDER_STUB },
    {
      kind: "github",
      createsDraftChangeRequests: true,
      listChangeRequests: () => Effect.sync(() => changeRequests(host)),
      createChangeRequest,
      getDefaultBranch: () => Effect.succeed("main"),
      readChangeRequestTemplate: () => Effect.succeed(null),
      getRepositoryCloneUrls: () =>
        Effect.succeed({ nameWithOwner: REPOSITORY, url: FORK_URL, sshUrl: FORK_URL }),
    } as unknown as Partial<SourceControlProvider["Service"]>,
  );
  const layerRegistry = Layer.succeed(
    SourceControlProviderRegistry.SourceControlProviderRegistry,
    recorded<SourceControlProviderRegistry.SourceControlProviderRegistry["Service"]>(
      unexpected,
      { name: "SourceControlProviderRegistry", base: REGISTRY_STUB },
      {
        resolveLink: () => Effect.undefined,
        get: () => Effect.succeed(provider),
        resolveHandle: (input) => Effect.succeed({ provider, context: input.context ?? null }),
        resolve: () => Effect.succeed(provider),
      },
    ),
  );
  const layerDriverWatched = Layer.fresh(GitVcsDriver.layer).pipe(
    Layer.provide(layerSpawner),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-ship-manager-" })),
  );
  const layerRequirements = Layer.mergeAll(
    Layer.succeed(
      TextGeneration.TextGeneration,
      // The title and body are given, so nothing may be generated.
      {} as TextGeneration.TextGeneration["Service"],
    ),
    pullRequestServiceTestLayer({
      setLabels: (input) =>
        Effect.sync(() => {
          labelled.push(input);
          host.github.pulls.find((pull) => pull.number === input.number)!.labels = input.labels;
        }),
    }),
    ProviderRegistry.layerEmpty,
    Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
      runForThread: () => Effect.succeed({ status: "no-script" as const }),
    }),
    ServerSettings.ServerSettingsService.layerTest(),
  ).pipe(Layer.provideMerge(layerRegistry), Layer.provideMerge(layerDriverWatched));
  const stores = yield* Layer.build(
    Layer.merge(ProjectionStore.layer, ProjectStore.layer).pipe(
      Layer.provideMerge(SqlitePersistence.layerMemory),
    ),
  );
  const manager = yield* GitManager.make.pipe(
    Effect.provide(layerRequirements),
    Effect.provideContext(stores),
  );
  return { manager, gitCommands, created, labelled, unexpected };
});

type Stage = NonNullable<Run["ship"]>["stage"];
type Remote = "unpushed" | "pushed" | "closed" | "open" | "outdated";

/** What the origin and GitHub hold for a stage, chosen so that the next write would be tempting. */
const REMOTE_OF: Readonly<Record<Stage | "none", Remote>> = {
  push: "unpushed",
  "push-fix": "unpushed",
  "open-pr": "pushed",
  "pr-closed": "closed",
  ci: "open",
  "ci-failed": "open",
  "main-moved": "open",
  ready: "open",
  none: "open",
};
const STAGES: ReadonlyArray<Stage | undefined> = [undefined, ...Ship.fields.stage.literals];

const runOfHost = (host: Host) =>
  createRun({
    runId: RUN_ID,
    projectId: PROJECT_ID,
    forkCheckoutPath: host.checkout,
    tag: TAG,
    release: READY,
    pins: host.pins,
    now: AT,
  });

const setRemote = Effect.fn("ship.test.setRemote")(function* (host: Host, remote: Remote) {
  host.github.pulls = [];
  yield* host.putBranch(remote === "unpushed" ? null : host.commit.sha);
  if (remote === "unpushed" || remote === "pushed") return;
  const pull = addPull(host, host.commit.sha);
  if (remote === "closed") pull.state = "closed";
  if (remote !== "outdated") return;
  const older = { ...host.commit, sha: OLDER_SHA };
  pull.body = pullRequestBody({ ...runOfHost(host), commit: older });
});

const shipAt = (host: Host, stage: Stage | undefined): Run["ship"] => {
  if (stage === undefined) return undefined;
  const pushed = stage === "push" ? {} : { pushedSha: host.commit.sha };
  const opened = ["ci", "ci-failed", "main-moved", "ready", "pr-closed"].includes(stage);
  return {
    stage,
    ...pushed,
    ...(opened && { prNumber: 1, prUrl: prUrl(1), openedAt: AT }),
    requiredChecks: REQUIRED.map((name) => ({
      id: name,
      label: name,
      state: "passed",
      findings: [],
    })),
  };
};

/** `seeded` has not been read yet, so every combination starts without known facts. */
interface Combo {
  readonly step: Run["step"];
  readonly status: Run["status"];
  readonly ship?: Run["ship"] | undefined;
}

const comboOf = (seeded: Run, to: Combo): Run => {
  const { ship: _ship, ...rest } = seeded;
  const { step, status, ship } = to;
  return {
    ...rest,
    step,
    status,
    ...(ship !== undefined && { ship }),
    ai: { threadId: ThreadId.make("thread-1"), purpose: "ci", state: "stopped", requests: [] },
    ...(status === "stopped" && {
      stop: { step, code: "tool", lines: ["stopped"], action: "retry", hasOutput: false },
    }),
    ...(status === "removing" && {
      removal: {
        reason: "discard",
        stage: "folder",
        from: { step, status: "waiting" },
        error: "could not remove",
      },
    }),
  };
};

const threads = {
  stop: (run: Run) => Effect.succeed(run),
  resume: (run: Run) => Effect.succeed(run),
  archive: (run: Run) => Effect.succeed(run),
};

/** `launches` marks a command that may start work, which is awaited before the next one. */
const ACTIONS: ReadonlyArray<{
  readonly name: string;
  readonly launches?: true;
  readonly act: (app: App) => Effect.Effect<unknown, MergeFailure, Scope.Scope>;
}> = [
  {
    name: "two clients subscribe",
    act: (app) => Effect.all([refresh(app), refresh(app)], { concurrency: 2 }),
  },
  { name: "resubscribe", act: refresh },
  {
    name: "many ticks",
    act: tick,
  },
  {
    name: "continueRun",
    launches: true,
    act: (app) => app.service.continueRun(INPUT, threads),
  },
  { name: "cancel", act: (app) => app.service.cancel(INPUT) },
  { name: "runChecks", launches: true, act: (app) => app.service.runChecks(INPUT) },
  {
    name: "saveFix",
    launches: true,
    act: (app) => app.service.saveFix({ runId: RUN_ID, files: [] }),
  },
  { name: "commit", launches: true, act: (app) => app.service.commit(INPUT) },
  { name: "continueToShip", act: (app) => app.service.continueToShip(INPUT) },
  {
    name: "agent.start",
    act: (app) => app.service.agent.start({ projectId: PROJECT_ID, tag: TAG }),
  },
  { name: "agent.current", act: (app) => app.service.agent.current(PROJECT_ID) },
  { name: "agent.status", act: (app) => app.service.agent.status(INPUT) },
  { name: "agent.item", act: (app) => app.service.agent.item({ runId: RUN_ID, path: "a" }) },
  {
    name: "agent.resolved",
    act: (app) => app.service.agent.resolved({ runId: RUN_ID, path: "a" }),
  },
  {
    name: "agent.ask",
    act: (app) =>
      app.service.agent.ask({
        runId: RUN_ID,
        kind: "question",
        path: "a",
        text: "?",
        options: ["a"],
      }),
  },
];

/** What a command reads of a run: every field but the two that each save changes. */
const stateOf = ({ revision: _revision, updatedAt: _updatedAt, ...state }: Run) => state;

/** Most actions leave the run as it was, and saving it again would only cost a disk write. */
const put = (app: App, combo: Run) =>
  Effect.filterOrElse(
    current(app),
    (run) => Equal.equals(stateOf(run), stateOf(combo)),
    () => app.store.change(RUN_ID, {}, () => combo),
  );

const attemptsOf = (host: Host) => ({
  attempts: host.pushAttempts.length,
  createAttempts: host.github.createInputs.length,
  mergeAttempts: host.mergeAttempts.length,
});
const NO_ATTEMPTS = { attempts: 0, createAttempts: 0, mergeAttempts: 0 };

const expectNoWrites = Effect.fn("ship.test.expectNoWrites")(function* (app: App, label: string) {
  const writes = yield* writesOf(app.host);
  const { unexpected } = app.host;
  expect({ label, ...writes, ...attemptsOf(app.host), unexpected }).toEqual({
    label,
    ...NO_WRITES,
    ...NO_ATTEMPTS,
    unexpected: [],
  });
});

/** Every command and client event on one combination, then a boot over it. */
const tryCombo = Effect.fn("ship.test.tryCombo")(function* (app: App, combo: Run) {
  const label = `${combo.step}/${combo.status}/${combo.ship?.stage ?? "no ship"}`;
  for (const action of ACTIONS) {
    yield* put(app, combo);
    const exit = yield* Effect.exit(action.act(app));
    const run = yield* current(app);
    if (action.launches === true && Exit.isSuccess(exit) && isBusy(run)) yield* settled(app);
    yield* expectNoWrites(app, `${label} ${action.name}`);
  }
  yield* put(app, combo);
  const booted = yield* restart(app);
  // Boot retries a removal; its end is awaited before anything is counted.
  if (combo.status === "removing") yield* settled(booted);
  yield* refresh(booted);
  yield* expectNoWrites(booted, `${label} boot`);
  return booted;
});

/** Shows that the combination really read the remote, so that no write was skipped for nothing. */
const expectRead = Effect.fn("ship.test.expectRead")(function* (app: App, combo: Run) {
  yield* put(app, combo);
  yield* refresh(app);
  const run = yield* current(app);
  const fact = run.facts["branch-pushed"];
  expect(fact.state, `${combo.step}: ${fact.evidence}`).not.toBe("unknown");
});

interface Target {
  readonly step: Run["step"];
  readonly stage: Stage | undefined;
  /** Left out, the stage decides what the origin and GitHub hold. */
  readonly remote?: Remote;
}

const remoteOf = ({ stage, remote }: Target) => remote ?? REMOTE_OF[stage ?? "none"];

const shipOf = (host: Host, target: Target): Run["ship"] => {
  const ship = shipAt(host, target.stage);
  if (ship === undefined || target.remote !== "outdated") return ship;
  return { ...ship, pushedSha: OLDER_SHA, prNumber: 1, prUrl: prUrl(1), openedAt: AT };
};

/** origin holds the commit, the run pushed an older one, and the open body still names it. */
const outdatedBody = (step: Run["step"]): Target => ({
  step,
  stage: "push-fix",
  remote: "outdated",
});

interface Tried {
  readonly seeded: Run;
  readonly target: Target;
  readonly statuses: ReadonlyArray<Run["status"]>;
}

const tryTarget = Effect.fn("ship.test.tryTarget")(function* (app: App, tried: Tried) {
  const { seeded, statuses } = tried;
  const { step } = tried.target;
  yield* setRemote(app.host, remoteOf(tried.target));
  let booted = app;
  for (const status of statuses) {
    const ship = shipOf(booted.host, tried.target);
    booted = yield* tryCombo(booted, comboOf(seeded, { step, status, ship }));
  }
  yield* expectRead(booted, comboOf(seeded, { step, status: "waiting" }));
  return booted;
});

const tryTargets = (targets: ReadonlyArray<Target>, statuses: ReadonlyArray<Run["status"]>) =>
  Effect.fnUntraced(function* (first: App) {
    const seeded = yield* current(first);
    let app = first;
    for (const target of targets) {
      app = yield* tryTarget(app, { seeded, target, statuses });
    }
  });

const REAL_TARGETS: ReadonlyArray<Target> = [
  ...STAGES.map((stage) => ({ step: "ship" as const, stage })),
  ...Step.literals
    .filter((step) => step !== "ship")
    .map((step) => ({ step, stage: "ready" as const })),
  outdatedBody("ship"),
];
const REAL_PART_SIZE = 4;
const REAL_PARTS = Array.from(
  { length: Math.ceil(REAL_TARGETS.length / REAL_PART_SIZE) },
  (_, part) => ({
    part: part + 1,
    targets: REAL_TARGETS.slice(part * REAL_PART_SIZE, (part + 1) * REAL_PART_SIZE),
  }),
);

const MEMORY_PART_SIZE = 2;
const MEMORY_PARTS = Array.from(
  { length: Math.ceil(Step.literals.length / MEMORY_PART_SIZE) },
  (_, part) => ({
    steps: Step.literals.slice(part * MEMORY_PART_SIZE, (part + 1) * MEMORY_PART_SIZE),
  }),
);

const MEMORY_TITLE = "in memory, nothing but the three commands writes: all of $steps";

const tryInMemory = ({ steps }: (typeof MEMORY_PARTS)[number]) =>
  Effect.forEach(
    steps,
    (step) =>
      inMemoryWorld(
        tryTargets(
          [...STAGES.map((stage) => ({ step, stage })), outdatedBody(step)],
          Status.literals,
        ),
      ),
    { discard: true },
  );

/** A planted write, the state that tempts it, and the count of the report that must show it. */
const PLANTS = [
  { plant: "push", stage: "push", counter: "push" },
  { plant: "create", stage: "open-pr", counter: "create" },
  { plant: "merge", stage: "ready", counter: "merge" },
] as const;
/** Seen by the fakes alone, so the world in memory is enough. */
const FAKE_PLANTS = [
  { plant: "update", stage: "push-fix", remote: "outdated", counter: "update" },
  { plant: "refusedMerge", stage: "ready", counter: "mergeAttempts" },
  { plant: "providerCall", stage: "ready", counter: "unexpected" },
] as const;

/** Runs the matrix check over a combination whose `refresh` writes, and expects its report. */
const expectReported = (planted: (typeof PLANTS | typeof FAKE_PLANTS)[number]) =>
  Effect.fnUntraced(function* (first: App) {
    const { plant, stage, counter } = planted;
    const target: Target = { step: "ship", ...planted };
    first.host.plant = plant;
    yield* setRemote(first.host, remoteOf(target));
    const app = yield* restart(first);
    const ship = shipOf(app.host, target);
    const combo = comboOf(yield* current(app), { step: "ship", status: "waiting", ship });
    const exit = yield* Effect.exit(tryCombo(app, combo));
    if (!Exit.isFailure(exit)) return yield* Effect.die(new Error(`planted ${plant} not seen`));
    const report = (Cause.squash(exit.cause) as { actual: Record<string, unknown> }).actual;
    expect(report["label"]).toBe(`ship/waiting/${stage} two clients subscribe`);
    if (counter === "unexpected") {
      expect(report[counter]).toContain("SourceControlProvider.createChangeRequest");
      // The world's own check for undefined calls is for the flows, not for this plant.
      app.host.unexpected.length = 0;
      return;
    }
    expect(report[counter]).toBeGreaterThan(0);
  });

describe.concurrent("shipping", () => {
  it.layer(layerTemplate)("over one repository template", (it) => {
    it.effect.each(MEMORY_PARTS.slice(0, 1))(MEMORY_TITLE, tryInMemory);

    it.effect.each(REAL_PARTS)(
      "on the real origin, nothing but the three commands writes: part $part",
      ({ targets }) => inWorld(tryTargets(targets, ["waiting"])),
    );

    it.effect("the matrix check reports each write planted in refresh", () =>
      Effect.gen(function* () {
        for (const plant of PLANTS) {
          yield* inMemoryWorld(expectReported(plant));
          yield* inWorld(expectReported(plant));
        }
        for (const plant of FAKE_PLANTS) yield* inMemoryWorld(expectReported(plant));
      }),
    );

    it.effect(
      "a remote that is not redirected fails on the file-only protocol and reaches no network",
      () =>
        Effect.gen(function* () {
          const host = yield* makeHost();
          const proxy = yield* listenAndDrop();
          yield* host.git(host.checkout, [
            "config",
            "http.proxy",
            `http://127.0.0.1:${proxy.port}`,
          ]);
          yield* host.git(host.checkout, [
            "config",
            "--remove-section",
            `url.${(yield* host.path.toFileUrl(host.bare)).href}`,
          ]);
          for (const url of [FORK_URL, "git@github.com:WianVDM/t3code.git"]) {
            const result = yield* host.driver.execute({
              operation: "ship.test.blocked",
              cwd: host.checkout,
              args: ["ls-remote", url],
              allowNonZeroExit: true,
            });
            expect(result.exitCode).not.toBe(0);
            expect(result.stderr).toMatch(/transport '(https|ssh)' not allowed/);
          }
          expect(proxy.seen.connections).toBe(0);

          const app = yield* boot(host);
          yield* seed(app);
          yield* app.service.continueToShip(INPUT);
          const refused = yield* failureOf(push(app));
          expect(refused.message).toContain("not allowed");
          expect(yield* writesOf(host)).toEqual(NO_WRITES);
          expect(proxy.seen.connections).toBe(0);
          expect(host.unexpected).toEqual([]);
        }).pipe(Effect.scoped),
    );

    it.effect("a fake call the flow did not define fails the test", () =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(
          inWorld((app) =>
            Effect.exit(
              app.service
                .checkRelease({ projectId: PROJECT_ID })
                .pipe(
                  Effect.andThen(
                    app.service.setOffer({ projectId: PROJECT_ID, tag: TAG, to: "later" }),
                  ),
                ),
            ),
          ),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(String(Exit.isFailure(exit) ? exit.cause : "")).toContain("ReleaseModule.setOffer");
      }),
    );

    it.effect("push, pull request, ci, ready, merge and done, with one write each", () =>
      inWorld((app) =>
        Effect.gen(function* () {
          const { host } = app;
          yield* app.service.continueToShip(INPUT);
          expect(yield* stageOf(app)).toBe("push");
          yield* push(app);
          expect(yield* stageOf(app)).toBe("open-pr");
          yield* expectWrites(app, WRITES_AFTER.push);

          host.github.checks = Object.fromEntries(REQUIRED.map((name) => [name, "pending"]));
          yield* openPullRequest(app);
          expect(yield* stageOf(app)).toBe("ci");
          yield* refresh(app);
          expect(yield* stageOf(app)).toBe("ci");
          expect((yield* failureOf(merge(app))).code).toBe("invalid_state");
          yield* expectWrites(app, WRITES_AFTER.create);
          expect(host.github.createInputs).toHaveLength(1);
          expect(host.github.createInputs[0]).toMatchObject({
            headBranch: BRANCH,
            baseBranch: "main",
            labels: ["upstream-sync"],
            pushHooks: "off",
          });

          host.github.checks = {};
          yield* refresh(app);
          const ready = yield* current(app);
          expect(ready.ship?.stage).toBe("ready");
          expect(ready.ship?.pushedSha).toBe(ready.commit?.sha);
          expect(ready.ship?.requiredChecks).toEqual(
            expect.arrayContaining(
              REQUIRED.map((label) => expect.objectContaining({ label, state: "passed" })),
            ),
          );
          yield* expectWrites(app, WRITES_AFTER.create);

          yield* merge(app);
          yield* expectWrites(app, WRITES_AFTER.merge);
          yield* expectLandedHere(app);
          yield* refresh(app);
          yield* expectWrites(app, WRITES_AFTER.merge);
        }),
      ),
    );

    it.effect.each(MEMORY_PARTS.slice(1, 2))(MEMORY_TITLE, tryInMemory);

    it.effect("a restart before and after each write gives one write", () =>
      inWorld((first) =>
        eachWrite(first, (app, write) =>
          Effect.gen(function* () {
            const before = yield* restart(app);
            yield* PRESS[write](before);
            yield* expectWrites(before, WRITES_AFTER[write]);
            const after = yield* restart(before);
            yield* Effect.exit(PRESS[write](after));
            yield* refresh(after);
            yield* expectWrites(after, WRITES_AFTER[write]);
            return after;
          }),
        ),
      ),
    );

    it.effect("a lost answer of each write is read back and not repeated", () =>
      inWorld((first) =>
        eachWrite(first, (app, write) =>
          Effect.gen(function* () {
            app.host.faults.set(write, { _tag: "lost" });
            yield* PRESS[write](app);
            expect(app.host.faults.size).toBe(0);
            yield* expectWrites(app, WRITES_AFTER[write]);
            yield* Effect.exit(PRESS[write](app));
            yield* expectWrites(app, WRITES_AFTER[write]);
            return app;
          }),
        ),
      ),
    );

    it.effect("a server that dies between each write and its save does not repeat it", () =>
      inWorld((first) =>
        eachWrite(first, (dying, write) =>
          Effect.gen(function* () {
            const written = yield* Deferred.make<void>();
            dying.host.faults.set(write, { _tag: "crash", written });
            const pressed = yield* Effect.forkChild(Effect.exit(PRESS[write](dying)));
            yield* Deferred.await(written);
            const app = yield* restart(dying);
            yield* Fiber.await(pressed);
            yield* refresh(app);
            const run = yield* current(app);
            expect(run.ship?.stage).toBe(STAGE_AFTER_CRASH[write]);
            expect(run.status).toBe(write === "merge" ? "done" : "waiting");
            yield* Effect.exit(PRESS[write](app));
            yield* expectWrites(app, WRITES_AFTER[write]);
            return app;
          }),
        ),
      ),
    );

    it.effect("two clients pressing each button at once give one write", () =>
      inWorld((first) =>
        eachWrite(first, (app, write) =>
          Effect.gen(function* () {
            const press = Effect.exit(PRESS[write](app));
            const exits = yield* Effect.all([press, press], { concurrency: 2 });
            expect(exits.filter(Exit.isSuccess)).not.toHaveLength(0);
            yield* expectWrites(app, WRITES_AFTER[write]);
            return app;
          }),
        ),
      ),
    );

    it.effect("with a remote named upstream the fork's pull request is still found and used", () =>
      inWorld((app) =>
        Effect.gen(function* () {
          const { host } = app;
          yield* host.git(host.checkout, ["remote", "add", "upstream", UPSTREAM_URL]);
          yield* app.service.continueToShip(INPUT);
          yield* push(app);
          // Opened outside the app, so only the lookup by branch can find it.
          addPull(host, host.commit.sha);
          yield* openPullRequest(app);
          expect((yield* current(app)).ship).toMatchObject({ stage: "ci", prNumber: 1 });
          yield* refresh(app);
          expect(yield* stageOf(app)).toBe("ready");
          yield* merge(app);
          yield* expectLandedHere(app);
          yield* expectWrites(app, { push: 1, create: 0, merge: 1, update: 0 });
        }),
      ),
    );

    it.effect(
      "after Update branch on GitHub and a closed pull request the merge can be discarded",
      () =>
        inWorld((app) =>
          Effect.gen(function* () {
            const { host } = app;
            yield* reach(app, "merge");
            const base = yield* host.remoteSha(BASE_REF);
            const updated = yield* host.git(host.bare, [
              "commit-tree",
              `${host.commit.sha}^{tree}`,
              "-p",
              host.commit.sha,
              "-p",
              base,
              "-m",
              "Merge branch 'main'",
            ]);
            yield* host.git(host.bare, ["update-ref", BRANCH_REF, updated]);
            host.github.pulls[0]!.state = "closed";
            yield* refresh(app);
            expect(yield* stageOf(app)).toBe("pr-closed");
            yield* expectDiscardable(app);
          }),
        ),
    );

    it.effect("after a squash and Discard, a new run of the same tag pushes and opens", () =>
      inWorld((app) =>
        Effect.gen(function* () {
          const { host } = app;
          yield* reach(app, "merge");
          yield* squashOnGitHub(host);
          yield* refresh(app);
          yield* expectDiscardable(app);
          // GitHub deletes the branch of a squashed pull request.
          yield* host.putBranch(null);
          yield* startSameTagAgain(app);
          yield* push(app);
          expect(yield* stageOf(app)).toBe("open-pr");
          yield* openPullRequest(app);
          expect((yield* current(app)).ship).toMatchObject({ stage: "ci", prNumber: 2 });
          yield* refresh(app);
          expect(yield* stageOf(app)).toBe("ready");
          yield* expectWrites(app, { push: 2, create: 2, merge: 0, update: 0 });
        }),
      ),
    );

    it.effect(
      "the same tag after a discarded closed pull request opens once the branch is gone",
      () =>
        inWorld((app) =>
          Effect.gen(function* () {
            const { host } = app;
            yield* reach(app, "merge");
            host.github.pulls[0]!.state = "closed";
            yield* refresh(app);
            yield* expectDiscardable(app);
            yield* startSameTagAgain(app);
            yield* refresh(app);
            expect(yield* stageOf(app)).toBe("pr-closed");
            const refused = yield* failureOf(openPullRequest(app));
            expect(refused.code).toBe("operation_failed");
            expect(refused.message).toContain(BRANCH);
            expect(refused.message.toLowerCase()).toContain("delete");
            yield* expectWrites(app, WRITES_AFTER.create);

            yield* host.putBranch(null);
            yield* refresh(app);
            expect(yield* stageOf(app)).toBe("push");
            yield* push(app);
            yield* openPullRequest(app);
            expect((yield* current(app)).ship).toMatchObject({ stage: "ci", prNumber: 2 });
            yield* expectWrites(app, { push: 2, create: 2, merge: 0, update: 0 });
          }),
        ),
    );

    it.effect("push, pull request and merge need the operate scope, and no agent has them", () =>
      inMemoryWorld((app) =>
        Effect.sync(() => {
          for (const command of ["push", "openPullRequest", "mergeIntoMain"] as const) {
            const method = UPSTREAM_MERGE_WS_METHODS[command];
            expect(UPSTREAM_MERGE_GUARDED_RPC_SCOPES[method]).toBe(AuthOrchestrationOperateScope);
          }
          // The whole list: a new agent function has to be looked at here.
          expect(Object.keys(app.service.agent).toSorted()).toEqual([
            "ask",
            "current",
            "item",
            "resolved",
            "start",
            "status",
          ]);
        }),
      ),
    );

    it.effect.each(["decide", "checks"] as const)(
      "a pull request closed while a rebuilt merge is at %s allows discard",
      (step) =>
        inWorld((app) =>
          Effect.gen(function* () {
            yield* reach(app, "merge");
            app.host.github.conflicting = true;
            yield* refresh(app);
            yield* app.service.rebuild(INPUT, (run) => Effect.succeed(run));
            yield* settled(app);
            if (step === "checks") yield* app.service.continueToChecks(INPUT);
            expect((yield* current(app)).step).toBe(step);
            expect((yield* failureOf(discard(app))).code).toBe("invalid_state");
            app.host.github.pulls[0]!.state = "closed";
            yield* refresh(app);
            expect(yield* stageOf(app)).toBe("pr-closed");
            yield* expectDiscardable(app);
          }),
        ),
    );

    it.effect(
      "a squash merge with the branch deleted is not done and a push does not bring it back",
      () =>
        inWorld((app) =>
          Effect.gen(function* () {
            const { host } = app;
            yield* failCi(app);
            yield* fixCi(app);
            yield* squashOnGitHub(host);
            yield* host.git(host.bare, ["update-ref", "-d", BRANCH_REF]);
            yield* failureOf(push(app));
            yield* refresh(app);
            const run = yield* current(app);
            expect(run).toMatchObject({ step: "ship", status: "waiting" });
            expect(run.ship?.stage).toBe("pr-closed");
            expect(yield* host.remoteSha(BRANCH_REF)).toBe("");
            expect(host.pushAttempts).toHaveLength(1);
            yield* expectWrites(app, WRITES_AFTER.create);
          }),
        ),
    );

    it.effect("a gone origin at ready keeps the pushed commit and keeps discard refused", () =>
      inWorld((app) =>
        Effect.gen(function* () {
          const { host } = app;
          yield* reach(app, "merge");
          const moved = `${host.bare}.gone`;
          yield* host.fs.rename(host.bare, moved);
          yield* refresh(app);
          const run = yield* current(app);
          expect(run.facts["branch-pushed"].state).toBe("unknown");
          expect(run.ship?.pushedSha).toBe(host.commit.sha);
          expect((yield* failureOf(discard(app))).code).toBe("invalid_state");
          yield* host.fs.rename(moved, host.bare);
          yield* expectWrites(app, WRITES_AFTER.create);
        }),
      ),
    );

    it.effect.each(MEMORY_PARTS.slice(2, 3))(MEMORY_TITLE, tryInMemory);

    it.effect("a moved head is not merged", () =>
      inWorld((app) =>
        Effect.gen(function* () {
          yield* reach(app, "merge");
          yield* foreignCommit(app.host, BRANCH_REF);
          expect((yield* failureOf(merge(app))).code).toBe("stale");
          yield* expectWrites(app, WRITES_AFTER.create);
        }),
      ),
    );

    it.effect("each write is refused while an origin address is not the fork", () =>
      inWorld((first) =>
        eachWrite(first, (app, write) =>
          Effect.gen(function* () {
            const { host } = app;
            for (const setting of REFUSED_SETTINGS[write]) {
              yield* redirectToBare(host);
              const before = yield* writesOf(host);
              // The other address reaches the same bare folder, so only the guard stands in the way.
              yield* host.git(host.checkout, ["config", setting, OTHER_URL]);
              const refused = yield* failureOf(PRESS[write](app));
              expect(refused.code).toBe("operation_failed");
              expect(refused.message).toContain("git remote set-url");
              expect(yield* writesOf(host)).toEqual(before);
              yield* host.git(host.checkout, restoreOrigin(setting));
            }
            yield* PRESS[write](app);
            yield* expectWrites(app, WRITES_AFTER[write]);
            return app;
          }),
        ),
      ),
    );

    it.effect("a pull request that GitHub would open elsewhere is refused", () =>
      inWorld((app) =>
        Effect.gen(function* () {
          yield* reach(app, "create");
          app.host.github.targetsFork = false;
          expect((yield* failureOf(openPullRequest(app))).code).toBe("operation_failed");
          yield* expectWrites(app, WRITES_AFTER.push);
          expect(app.host.github.createInputs).toHaveLength(0);
        }),
      ),
    );

    it.effect("a gone origin is unknown and writes nothing", () =>
      inWorld((app) =>
        Effect.gen(function* () {
          const { host } = app;
          yield* app.service.continueToShip(INPUT);
          const moved = `${host.bare}.gone`;
          yield* host.fs.rename(host.bare, moved);
          expect((yield* failureOf(push(app))).code).toBe("operation_failed");
          yield* refresh(app);
          const run = yield* current(app);
          expect(run.facts["branch-pushed"].state).toBe("unknown");
          expect(run.facts["tag-in-main"].state).toBe("unknown");
          expect(run.ship?.stage).toBe("push");
          yield* host.fs.rename(moved, host.bare);
          expect(yield* writesOf(host)).toEqual(NO_WRITES);
        }),
      ),
    );

    it.effect("a fix after failed CI is pushed with a lease and becomes ready", () =>
      inWorld((first) =>
        Effect.gen(function* () {
          const { host } = first;
          yield* failCi(first);
          expect((yield* failureOf(merge(first))).code).toBe("invalid_state");
          yield* fixCi(first);
          const app = yield* expectWaitsForTheClick(first);
          const pull = host.github.pulls[0]!;
          pull.body = `A note of mine.\n\n${pull.body}\n\nAnother note.`;
          host.github.checks = {};
          yield* push(app);
          const fixed = (yield* current(app)).commit!.sha;
          expect(fixed).not.toBe(host.commit.sha);
          expect(yield* host.pushedUpdates).toContainEqual({ from: host.commit.sha, to: fixed });
          expect(host.pushAttempts.at(-1)).toContain(
            `--force-with-lease=${BRANCH_REF}:${host.commit.sha}`,
          );
          expect(pull.body).toContain(fixed);
          expect(pull.body).not.toContain(host.commit.sha);
          expect(pull.body).toContain("A note of mine.");
          expect(pull.body).toContain("Another note.");
          yield* refresh(app);
          expect(yield* stageOf(app)).toBe("ready");
          yield* expectWrites(app, FIXED_AND_PUSHED);
        }),
      ),
    );

    it.effect("a lost answer of the leased fix push is read back and updates the body once", () =>
      inWorld((app) =>
        Effect.gen(function* () {
          yield* failCi(app);
          yield* fixCi(app);
          app.host.faults.set("push", { _tag: "lost" });
          yield* push(app);
          expect(app.host.faults.size).toBe(0);
          const fixed = (yield* current(app)).commit!.sha;
          expect(app.host.github.pulls[0]!.body).toContain(fixed);
          yield* expectWrites(app, FIXED_AND_PUSHED);
          yield* Effect.exit(push(app));
          yield* expectWrites(app, FIXED_AND_PUSHED);
          expect(app.host.pushAttempts).toHaveLength(2);
        }),
      ),
    );

    it.effect("a server that dies after the leased fix push repeats no write", () =>
      inWorld((dying) =>
        Effect.gen(function* () {
          yield* failCi(dying);
          yield* fixCi(dying);
          dying.host.github.checks = {};
          const written = yield* Deferred.make<void>();
          dying.host.faults.set("push", { _tag: "crash", written });
          const pressed = yield* Effect.forkChild(Effect.exit(push(dying)));
          yield* Deferred.await(written);
          const app = yield* restart(dying);
          yield* Fiber.await(pressed);
          yield* refresh(app);
          expect(yield* stageOf(app)).toBe("ready");
          yield* Effect.exit(push(app));
          // It died before the body update, which only the user's push may make.
          yield* expectWrites(app, { push: 2, create: 1, merge: 0, update: 0 });
          expect(app.host.pushAttempts).toHaveLength(2);
        }),
      ),
    );

    it.effect("an origin that moved just before the leased push refuses it", () =>
      inWorld((app) =>
        Effect.gen(function* () {
          const { host } = app;
          yield* failCi(app);
          yield* fixCi(app);
          const foreign = yield* Deferred.make<string>();
          host.beforePush = foreignCommit(host, BRANCH_REF).pipe(
            Effect.flatMap((sha) => Deferred.succeed(foreign, sha)),
          );
          const refused = yield* failureOf(push(app));
          expect(refused.code).toBe("operation_failed");
          // git's own reason for a lease that no longer holds.
          expect(refused.message).toContain("stale info");
          expect(yield* host.remoteSha(BRANCH_REF)).toBe(yield* Deferred.await(foreign));
          expect(host.pushAttempts).toHaveLength(2);
          yield* expectWrites(app, WRITES_AFTER.create);
        }),
      ),
    );

    it.effect("another commit on the origin is never overwritten", () =>
      inWorld((app) =>
        Effect.gen(function* () {
          yield* failCi(app);
          yield* fixCi(app);
          const foreign = yield* foreignCommit(app.host, BRANCH_REF);
          const refused = yield* failureOf(push(app));
          expect(refused.message).toContain(foreign.slice(0, 7));
          expect(refused.message.toLowerCase()).toContain("nothing was pushed");
          expect(yield* app.host.remoteSha(BRANCH_REF)).toBe(foreign);
          yield* expectWrites(app, WRITES_AFTER.create);
        }),
      ),
    );

    it.effect("a branch that exists before the first push is left alone", () =>
      inWorld((app) =>
        Effect.gen(function* () {
          yield* app.service.continueToShip(INPUT);
          const foreign = yield* foreignCommit(app.host, BRANCH_REF);
          expect((yield* failureOf(push(app))).code).toBe("operation_failed");
          expect(yield* app.host.remoteSha(BRANCH_REF)).toBe(foreign);
          expect(yield* writesOf(app.host)).toEqual(NO_WRITES);
        }),
      ),
    );

    it.effect("a closed pull request can be opened again", () =>
      inWorld((app) =>
        Effect.gen(function* () {
          const { github } = app.host;
          yield* reach(app, "merge");
          github.pulls[0]!.state = "closed";
          yield* refresh(app);
          expect(yield* stageOf(app)).toBe("pr-closed");
          github.pulls[0]!.state = "open";
          yield* refresh(app);
          expect(yield* stageOf(app)).toBe("ready");

          github.pulls[0]!.state = "closed";
          yield* refresh(app);
          yield* openPullRequest(app);
          expect((yield* current(app)).ship).toMatchObject({ stage: "ci", prNumber: 2 });
          yield* expectWrites(app, { push: 1, create: 2, merge: 0, update: 0 });
        }),
      ),
    );

    it.effect("after main moved, the rebuilt branch is pushed with a lease", () =>
      inWorld((first) =>
        Effect.gen(function* () {
          const { host } = first;
          yield* reach(first, "merge");
          yield* foreignCommit(host, BASE_REF);
          host.github.conflicting = true;
          yield* refresh(first);
          expect(yield* stageOf(first)).toBe("main-moved");
          host.amends.enabled = true;
          yield* first.service.rebuild(INPUT, (run) => Effect.succeed(run));
          yield* settled(first);
          yield* first.service.continueToChecks(INPUT);
          yield* first.service.runChecks(INPUT);
          yield* settled(first);
          yield* first.service.commit(INPUT);
          yield* settled(first);
          yield* first.service.continueToShip(INPUT);
          expect(yield* stageOf(first)).toBe("push-fix");
          const app = yield* expectWaitsForTheClick(first);
          yield* expectWrites(app, WRITES_AFTER.create);
          host.github.conflicting = false;
          yield* push(app);
          const rebuilt = (yield* current(app)).commit!.sha;
          expect(yield* host.pushedUpdates).toContainEqual({
            from: host.commit.sha,
            to: rebuilt,
          });
          yield* expectWrites(app, FIXED_AND_PUSHED);
        }),
      ),
    );

    it.effect.each(MEMORY_PARTS.slice(3, 4))(MEMORY_TITLE, tryInMemory);

    it.effect("a verified local merge made elsewhere is adopted for fresh checks", () =>
      inWorld((app) =>
        Effect.gen(function* () {
          const { host } = app;
          yield* reach(app, "merge");
          const outsideSha = yield* host.git(host.checkout, [
            "commit-tree",
            host.commit.tree,
            "-p",
            host.pins.baseSha,
            "-p",
            host.pins.upstreamSha,
            "-m",
            "outside merge",
          ]);
          yield* host.git(host.checkout, ["update-ref", BRANCH_REF, outsideSha]);
          const theirs = yield* host.git(host.checkout, [
            "rev-parse",
            `${host.pins.upstreamSha}:upstream.txt`,
          ]);
          yield* app.store.change(RUN_ID, {}, (current) => ({
            ...current,
            items: [
              {
                path: "upstream.txt",
                kind: "needs-place",
                area: "server",
                title: "upstream.txt",
                summary: "Upstream addition",
                inputs: { base: null, ours: null, theirs },
                changes: [],
                revision: 0,
              },
            ],
          }));
          yield* refresh(app);
          const run = yield* current(app);
          expect(run).toMatchObject({ step: "checks", status: "waiting" });
          expect(run.commit?.sha).toBe(outsideSha);
          expect(run.items[0]?.decision).toMatchObject({ choice: "custom" });
          expect(run.items[0]?.decision?.result).not.toBeNull();
          yield* expectWrites(app, WRITES_AFTER.create);
        }),
      ),
    );

    it.effect("a merge made outside the app is done, without a write of its own", () =>
      inWorld((app) =>
        Effect.gen(function* () {
          const { host } = app;
          yield* reach(app, "merge");
          yield* mergeOnGitHub(host, host.github.pulls[0]!);
          yield* refresh(app);
          yield* expectLandedHere(app);
          yield* expectWrites(app, WRITES_AFTER.create);
        }),
      ),
    );

    it.effect("a squash merge outside the app is not done", () =>
      inWorld((app) =>
        Effect.gen(function* () {
          const { host } = app;
          yield* reach(app, "merge");
          yield* squashOnGitHub(host);
          yield* refresh(app);
          const run = yield* current(app);
          expect(run).toMatchObject({ step: "ship", status: "waiting" });
          expect(run.ship?.stage).toBe("pr-closed");
          expect(run.facts["tag-in-main"].state).toBe("no");
          expect(run.facts["tag-in-main"].evidence).toContain("squash");
          yield* Effect.exit(merge(app));
          yield* expectWrites(app, WRITES_AFTER.create);
        }),
      ),
    );

    it.effect("openPullRequest reaches the real GitManager, which pushes nothing", () =>
      inWorld((first) =>
        Effect.gen(function* () {
          yield* reach(first, "create");
          const { host } = first;
          const originBefore = yield* host.git(host.bare, ["for-each-ref"]);
          const real = yield* makeRealGitManager(host);
          host.manager = real.manager;
          const app = yield* restart(first);
          yield* openPullRequest(app);
          expect((yield* current(app)).ship).toMatchObject({ stage: "ci", prNumber: 1 });
          expect(real.created).toMatchObject([{ baseRefName: "main", headSelector: BRANCH }]);
          expect(real.labelled).toMatchObject([
            { repository: REPOSITORY.toLowerCase(), number: 1, labels: ["upstream-sync"] },
          ]);
          expect(real.unexpected).toEqual([]);
          expect(real.gitCommands.length).toBeGreaterThan(0);
          expect(real.gitCommands.filter((args) => /(^| )push( |$)/.test(args))).toEqual([]);
          expect(yield* host.git(host.bare, ["for-each-ref"])).toBe(originBefore);
          yield* expectWrites(app, WRITES_AFTER.create);
        }),
      ),
    );
  });
});
