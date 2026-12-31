import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ProjectId,
  PullRequestOperationError,
  SourceControlProviderError,
  SourceControlProviderKind,
  type ChangeRequest,
  type PullRequestCheck,
  type PullRequestDetail,
} from "@t3tools/contracts";
import { FORK_HOST, FORK_REPOSITORY } from "@t3tools/plusplus/forkRepository";
import { type MergeCommit, type Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { dedupeChecks } from "@t3tools/source-control-core/server/pullRequestChecks";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import { UPSTREAM_URL } from "../../../../../scripts/upstreamSync/core.ts";
import * as ServerConfig from "../../config.ts";
import * as GitManager from "../../git/GitManager.ts";
import * as PullRequestService from "../../pullRequest/PullRequestService.ts";
import * as SourceControlProviderRegistry from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { factsOf, layer, REQUIRED_CHECKS, RepositoryReader, type Observation } from "./facts.ts";
import { MergeConfig } from "./mergeConfig.ts";
import { createRun } from "./runMachine.ts";

const TAG = "v1.2.3";
const AT = "2026-01-01T00:00:00.000Z";
const PROJECT_ID = ProjectId.make("project-1");
const FORK_URL = `https://${FORK_HOST}/${FORK_REPOSITORY}.git`;
const OTHER_URL = "https://github.com/somebody/else.git";
const COMMITTER = "committer Test <test@example.invalid> 1700000000 +0000";
const BRANCH = `sync/upstream-${TAG}`;

const strictFake = <T extends object>(name: string, methods: Partial<T>): T =>
  // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Every unlisted GitHub call must die by contract.
  new Proxy(methods, {
    get(target, property) {
      if (Reflect.has(target, property)) return Reflect.get(target, property);
      if (typeof property === "symbol") return undefined;
      return () => Effect.die(`Unexpected ${name}.${property} call`);
    },
  }) as T;

interface Fakes {
  readonly branchPullRequest?: GitManager.GitManager["Service"]["branchPullRequest"];
  readonly detail?: PullRequestService.PullRequestService["Service"]["detail"];
  readonly checks?: PullRequestService.PullRequestService["Service"]["checks"];
  readonly listChangeRequests?: import("@t3tools/source-control-core/server/SourceControlProvider").SourceControlProvider["Service"]["listChangeRequests"];
  readonly resolveHandle?: SourceControlProviderRegistry.SourceControlProviderRegistry["Service"]["resolveHandle"];
  readonly gitResult?: (args: ReadonlyArray<string>) => GitVcsDriver.ExecuteGitResult | undefined;
  readonly environment?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly onGit?: (args: ReadonlyArray<string>) => void;
}

const layerGit = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-merge-facts-config-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(
    Layer.succeed(HostProcess.Environment, {
      ...HostProcess.Environment.defaultValue(),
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

const importedCommit = (input: {
  readonly ref: string;
  readonly mark: number;
  readonly message: string;
  readonly parent?: number;
  readonly secondParent?: number;
  readonly text: string;
}) =>
  [
    `commit ${input.ref}`,
    `mark :${input.mark}`,
    COMMITTER,
    `data ${input.message.length}`,
    input.message,
    ...(input.parent === undefined ? [] : [`from :${input.parent}`]),
    ...(input.secondParent === undefined ? [] : [`merge :${input.secondParent}`]),
    "M 100644 inline result.txt",
    `data ${input.text.length}`,
    input.text,
    "",
  ].join("\n");

const makeWorld = Effect.fn("facts.test.makeWorld")(function* (
  variant: "merged" | "squash" | "ordinary" | "no-remote-branch" = "ordinary",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-merge-facts-" });
  const [checkout, origin, upstream] = ["checkout", "origin.git", "upstream.git"].map((name) =>
    path.join(root, name),
  ) as [string, string, string];
  yield* fs.makeDirectory(checkout);
  yield* fs.makeDirectory(upstream);
  const git = (cwd: string, args: ReadonlyArray<string>, stdin?: string) =>
    driver
      .execute({
        operation: "facts.test.git",
        cwd,
        args,
        ...(stdin === undefined ? {} : { stdin }),
      })
      .pipe(Effect.map(({ stdout }) => stdout.trim()));

  yield* git(root, ["init", "--bare", "--quiet", origin]);
  yield* git(root, ["init", "--bare", "--quiet", upstream]);
  yield* git(checkout, ["init", "--quiet", "--initial-branch=main"]);
  yield* git(checkout, ["config", "user.name", "Test"]);
  yield* git(checkout, ["config", "user.email", "test@example.invalid"]);
  yield* git(checkout, ["config", "commit.gpgsign", "false"]);
  yield* git(checkout, ["config", "remote.origin.url", FORK_URL]);
  yield* git(checkout, [
    "config",
    `url.${(yield* path.toFileUrl(origin)).href}.insteadOf`,
    FORK_URL,
  ]);
  yield* git(checkout, [
    "config",
    `url.${(yield* path.toFileUrl(upstream)).href}.insteadOf`,
    UPSTREAM_URL,
  ]);

  const stream = [
    importedCommit({ ref: "refs/heads/main", mark: 1, message: "base", text: "base\n" }),
    importedCommit({
      ref: "refs/heads/release",
      mark: 2,
      message: "release",
      parent: 1,
      text: "release\n",
    }),
    importedCommit({
      ref: `refs/heads/${BRANCH}`,
      mark: 3,
      message: "merge",
      parent: 1,
      secondParent: 2,
      text: "merged\n",
    }),
    importedCommit({
      ref: "refs/heads/squashed",
      mark: 4,
      message: "squash",
      parent: 1,
      text: "merged\n",
    }),
    `reset refs/tags/${TAG}`,
    "from :2",
    "",
  ].join("\n");
  yield* git(checkout, ["fast-import", "--quiet", "--force"], stream);
  const [baseSha, upstreamSha, mergeSha, squashSha] = yield* Effect.all([
    git(checkout, ["rev-parse", "main"]),
    git(checkout, ["rev-parse", "release"]),
    git(checkout, ["rev-parse", BRANCH]),
    git(checkout, ["rev-parse", "squashed"]),
  ]);
  const tree = yield* git(checkout, ["show", "-s", "--format=%T", mergeSha]);
  const baseRef = variant === "squash" ? squashSha : variant === "merged" ? mergeSha : baseSha;
  yield* git(checkout, [
    "push",
    "origin",
    `${baseRef}:refs/heads/main`,
    ...(variant === "no-remote-branch" ? [] : [`${mergeSha}:refs/heads/${BRANCH}`]),
  ]);
  yield* git(checkout, [
    "push",
    UPSTREAM_URL,
    `${upstreamSha}:refs/heads/release`,
    `refs/tags/${TAG}:refs/tags/${TAG}`,
  ]);
  yield* git(checkout, ["update-ref", "-d", "refs/remotes/origin/main"]);
  yield* git(checkout, ["update-ref", "-d", `refs/remotes/origin/${BRANCH}`]);

  const commit: MergeCommit = { sha: mergeSha, parents: [baseSha, upstreamSha], tree };
  const run: Run = {
    ...createRun({
      runId: "run-1",
      projectId: PROJECT_ID,
      forkCheckoutPath: checkout,
      tag: TAG,
      release: { state: "none", attention: "new", skipped: [] },
      pins: { baseSha, upstreamSha, mergeBaseSha: baseSha },
      now: AT,
    }),
    worktreePath: checkout,
    step: "ship",
    status: "waiting",
    checks: { state: "passed", results: [] },
    commit,
  };
  return {
    root,
    checkout,
    origin,
    upstream,
    driver,
    fs,
    path,
    git,
    run,
    commit,
    baseSha,
    upstreamSha,
    mergeSha,
    squashSha,
  };
});

type World = Effect.Success<ReturnType<typeof makeWorld>>;

const readerFor = (world: World, fakes: Fakes = {}) =>
  Effect.gen(function* () {
    let invalidatedNumber: number | null = null;
    const branch = fakes.branchPullRequest ?? (() => Effect.succeed(null));
    const manager = strictFake<GitManager.GitManager["Service"]>("GitManager", {
      branchPullRequest: (input, options) =>
        Effect.sync(() => {
          expect(input).toEqual({ cwd: world.checkout, branch: BRANCH });
          expect(options).toEqual({ refresh: true, retryFailure: true });
        }).pipe(Effect.andThen(branch(input, options))),
    });
    const pullRequests = strictFake<PullRequestService.PullRequestService["Service"]>(
      "PullRequestService",
      {
        invalidate: (input) =>
          Effect.sync(() => {
            expect(input.reference?.repository).toBe(FORK_REPOSITORY);
            invalidatedNumber = input.reference?.number ?? null;
          }),
        ...(fakes.detail === undefined
          ? {}
          : {
              detail: (ref) =>
                Effect.sync(() => {
                  expect(ref.repository).toBe(FORK_REPOSITORY);
                  expect(ref.allowStale).toBe(false);
                  expect(invalidatedNumber).toBe(ref.number);
                  invalidatedNumber = null;
                }).pipe(Effect.andThen(fakes.detail!(ref))),
            }),
        ...(fakes.checks === undefined
          ? {}
          : {
              checks: (ref) =>
                Effect.sync(() => {
                  expect(ref.repository).toBe(FORK_REPOSITORY);
                  expect(ref.allowStale).toBe(false);
                }).pipe(Effect.andThen(fakes.checks!(ref))),
            }),
      },
    );
    const providers = strictFake<
      SourceControlProviderRegistry.SourceControlProviderRegistry["Service"]
    >("SourceControlProviderRegistry", {
      resolveHandle: (input) => {
        const resolve = fakes.resolveHandle ?? resolverForList(() => Effect.succeed([]));
        return Effect.sync(() => {
          expect(input.context?.remoteName).toBe("origin");
          expect(input.context?.provider.kind).toBe("github");
        }).pipe(Effect.andThen(resolve(input)));
      },
    });
    const driver = GitVcsDriver.GitVcsDriver.of({
      ...world.driver,
      execute: (input) =>
        Effect.suspend(() => {
          fakes.onGit?.(input.args);
          const result = fakes.gitResult?.(input.args);
          return result === undefined ? world.driver.execute(input) : Effect.succeed(result);
        }),
    });
    const services = yield* Layer.build(
      layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(MergeConfig, { tag: TAG, baseBranch: "main", error: null }),
            Layer.succeed(GitManager.GitManager, manager),
            Layer.succeed(PullRequestService.PullRequestService, pullRequests),
            Layer.succeed(SourceControlProviderRegistry.SourceControlProviderRegistry, providers),
            Layer.succeed(
              HostProcess.Platform,
              fakes.platform ?? HostProcess.Platform.defaultValue(),
            ),
            Layer.succeed(GitVcsDriver.GitVcsDriver, driver),
            Layer.succeed(HostProcess.Environment, {
              ...HostProcess.Environment.defaultValue(),
              ...fakes.environment,
            }),
          ),
        ),
      ),
    );
    return yield* RepositoryReader.pipe(Effect.provide(services));
  });

const detail = (world: World, overrides: Partial<PullRequestDetail> = {}): PullRequestDetail => ({
  provider: SourceControlProviderKind.make("github"),
  capabilities: {
    diff: true,
    comment: true,
    actions: [],
    mergeMethods: [],
    search: false,
    review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
    reviewers: { request: false, listCandidates: false },
  },
  viewerPermissions: {
    actions: [],
    comment: true,
    resolve: false,
    verdicts: [],
    requestReviewers: false,
  },
  projectId: PROJECT_ID,
  projectTitle: "Project",
  workspaceRoot: world.checkout,
  repository: FORK_REPOSITORY,
  number: 7,
  title: "Pull request",
  body: "",
  url: `https://${FORK_HOST}/${FORK_REPOSITORY}/pull/7`,
  author: null,
  state: "open",
  isDraft: false,
  mergeability: "mergeable",
  additions: 0,
  deletions: 0,
  changedFiles: 0,
  headBranch: BRANCH,
  headRepositoryNameWithOwner: FORK_REPOSITORY,
  headSha: world.mergeSha,
  baseBranch: "main",
  createdAt: AT,
  updatedAt: AT,
  mergedAt: null,
  closedAt: null,
  reviewers: [],
  labels: [],
  checks: [],
  mergeCapabilities: { merge: true, squash: true, rebase: true },
  ...overrides,
});

const prRun = (world: World): Run => ({
  ...world.run,
  ship: { stage: "ci", prNumber: 7, requiredChecks: [] },
});

const providerCheck = (name: string, status: PullRequestCheck["status"]): PullRequestCheck => ({
  name,
  status,
  description: null,
  url: `https://${FORK_HOST}/checks/${name}`,
});

const passingChecks = REQUIRED_CHECKS.map((name) => providerCheck(name, "success"));

const changeSummary = (number: number, overrides: Partial<ChangeRequest> = {}): ChangeRequest => ({
  provider: SourceControlProviderKind.make("github"),
  number,
  title: `Pull request ${number}`,
  url: `https://${FORK_HOST}/${FORK_REPOSITORY}/pull/${number}`,
  baseRefName: "main",
  headRefName: BRANCH,
  state: "open",
  updatedAt: Option.none(),
  headRepositoryNameWithOwner: FORK_REPOSITORY,
  ...overrides,
});

const branchSummary = (
  number: number,
  overrides: Partial<GitManager.GitBranchPullRequest> = {},
): GitManager.GitBranchPullRequest => ({
  number,
  title: `Pull request ${number}`,
  url: `https://${FORK_HOST}/${FORK_REPOSITORY}/pull/${number}`,
  baseRef: "main",
  headRef: BRANCH,
  state: "open",
  repositoryKey: FORK_REPOSITORY,
  updatedAt: AT,
  ...overrides,
});

type ListChangeRequests = NonNullable<Fakes["listChangeRequests"]>;

const resolverForList = (list: ListChangeRequests): NonNullable<Fakes["resolveHandle"]> => {
  const provider = strictFake<
    import("@t3tools/source-control-core/server/SourceControlProvider").SourceControlProvider["Service"]
  >("GitHubListProvider", {
    kind: SourceControlProviderKind.make("github"),
    listChangeRequests: (input) =>
      Effect.sync(() => {
        expect(input.cwd).toContain("t3-merge-facts-");
        expect(input.context?.remoteName).toBe("origin");
        expect(input.headSelector).toBe(BRANCH);
        expect(input.state).toBe("all");
        expect(input.limit).toBe(100);
        expect(input.repository).toBe(FORK_REPOSITORY);
      }).pipe(Effect.andThen(list(input))),
  });
  return () => Effect.succeed({ provider, context: null });
};

const gitFailure = (stderr: string): GitVcsDriver.ExecuteGitResult => ({
  exitCode: 128 as GitVcsDriver.ExecuteGitResult["exitCode"],
  stdout: "",
  stderr,
  stdoutTruncated: false,
  stderrTruncated: false,
});

const gitSuccess = (stdout: string): GitVcsDriver.ExecuteGitResult => ({
  ...gitFailure(""),
  exitCode: 0 as GitVcsDriver.ExecuteGitResult["exitCode"],
  stdout,
});

const sourceControlFailure = (detailText: string) =>
  new SourceControlProviderError({
    provider: SourceControlProviderKind.make("github"),
    operation: "listChangeRequests",
    cwd: "test",
    detail: detailText,
  });

const operationError = (detailText: string) =>
  new PullRequestOperationError({ operation: "detail", detail: detailText });

const knownObservation = (run: Run): Observation => ({
  localCommit: { known: true, value: run.commit ?? null },
  remoteSha: { known: true, value: run.commit?.sha ?? null },
  baseSha: { known: true, value: run.pins.baseSha },
  upstreamInBase: { known: true, value: false },
  commitInBase: { known: true, value: false },
  landedWithoutMerge: { known: true, value: false },
  pullRequest: { known: true, value: null },
  checks: { known: true, value: null },
  upstreamTagSha: { known: true, value: run.pins.upstreamSha },
});

it.live("real git reads exact parents and shas, fetches only the base, and detects ancestry", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld("merged");
    const reader = yield* readerFor(world);
    const observed = yield* reader.observe(world.run, "now");

    expect(observed.localCommit).toEqual({ known: true, value: world.commit });
    expect(observed.remoteSha).toEqual({ known: true, value: world.mergeSha });
    expect(observed.baseSha).toEqual({ known: true, value: world.mergeSha });
    expect(observed.upstreamInBase).toEqual({ known: true, value: true });
    expect(observed.commitInBase).toEqual({ known: true, value: true });
    expect(observed.landedWithoutMerge).toEqual({ known: true, value: false });
    expect(observed.upstreamTagSha).toEqual({ known: true, value: world.upstreamSha });
    expect(
      yield* world.git(world.checkout, [
        "for-each-ref",
        "--format=%(refname)",
        "refs/remotes/origin",
      ]),
    ).toBe("refs/remotes/origin/main");
    expect(yield* world.fs.exists(world.path.join(world.checkout, ".git", "shallow"))).toBe(false);
    expect(yield* world.fs.exists(world.path.join(world.checkout, ".git", "FETCH_HEAD"))).toBe(
      false,
    );
  }).pipe(Effect.provide(layerGit), Effect.scoped),
);

it.live("a replace ref cannot put the release into the base", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const { checkout, git, baseSha, upstreamSha } = world;
    const tree = yield* git(checkout, ["show", "-s", "--format=%T", baseSha]);
    const later = yield* git(checkout, ["commit-tree", tree, "-p", baseSha, "-m", "later"]);
    yield* git(checkout, ["push", "origin", `${later}:refs/heads/main`]);
    yield* git(checkout, ["replace", "--graft", later, baseSha, upstreamSha]);
    const reader = yield* readerFor(world);

    const observed = yield* reader.observe(world.run, "now");

    expect(observed.baseSha).toEqual({ known: true, value: later });
    expect(observed.upstreamInBase).toEqual({ known: true, value: false });
  }).pipe(Effect.provide(layerGit), Effect.scoped),
);

it.live("real git detects a squash without calling the release merged", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld("squash");
    const reader = yield* readerFor(world);
    const observed = yield* reader.observe(world.run, "now");
    expect(observed.upstreamInBase).toEqual({ known: true, value: false });
    expect(observed.commitInBase).toEqual({ known: true, value: false });
    expect(observed.landedWithoutMerge).toEqual({ known: true, value: true });
    expect(factsOf(world.run, observed, AT)["tag-in-main"]).toMatchObject({
      state: "no",
      evidence: expect.stringContaining("squash or rebase"),
    });
  }).pipe(Effect.provide(layerGit), Effect.scoped),
);

it.live("a recent observation makes no new git or GitHub call", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld("merged");
    const gitCalls: string[] = [];
    let listCalls = 0;
    const reader = yield* readerFor(world, {
      onGit: (args) => gitCalls.push(args.join(" ")),
      resolveHandle: resolverForList(() =>
        Effect.sync(() => {
          listCalls++;
          return [];
        }),
      ),
    });
    const first = yield* reader.observe(world.run, "now");
    const calls = gitCalls.length;
    expect(yield* reader.observe(world.run, "recent")).toBe(first);
    expect(gitCalls.length).toBe(calls);
    expect(listCalls).toBe(1);
    const second = yield* reader.observe(world.run, "now");
    expect(second.upstreamTagSha).toBeNull();
  }).pipe(Effect.provide(layerGit), Effect.scoped),
);

it("each failed lookup stays unknown with its reason", () => {
  const run = createRun({
    runId: "run-1",
    projectId: PROJECT_ID,
    forkCheckoutPath: "/fork",
    tag: TAG,
    release: { state: "none", attention: "new", skipped: [] },
    pins: { baseSha: "a", upstreamSha: "b", mergeBaseSha: "c" },
    now: AT,
  });
  const cases = [
    ["localCommit", "merge-commit"],
    ["remoteSha", "branch-pushed"],
    ["pullRequest", "pr-open"],
    ["checks", "ci-green"],
    ["upstreamInBase", "tag-in-main"],
    ["landedWithoutMerge", "tag-in-main"],
  ] as const;
  for (const [reading, fact] of cases) {
    const observation = {
      ...knownObservation(run),
      [reading]: { known: false, reason: `no ${reading}` },
    };
    expect(factsOf(run, observation, AT)[fact]).toEqual({
      state: "unknown",
      evidence: `no ${reading}`,
      checkedAt: AT,
    });
  }
});

const outsideRun = (run: Run): Run => ({
  ...run,
  step: "land",
  status: "done",
  outside: true,
});

const folderCommitObservation = (run: Run, commit: MergeCommit): Observation => ({
  ...knownObservation(run),
  localCommit: { known: true, value: commit },
  remoteSha: { known: true, value: commit.sha },
  checks: {
    known: true,
    value: {
      headSha: commit.sha,
      required: REQUIRED_CHECKS.map((name) => ({
        id: name,
        label: name,
        state: "passed",
        findings: [],
      })),
      otherFailed: [],
    },
  },
});

it("an outside landed run compares branch and CI with the folder's merge commit", () => {
  const run = outsideRun(
    createRun({
      runId: "run-1",
      projectId: PROJECT_ID,
      forkCheckoutPath: "/fork",
      tag: TAG,
      release: { state: "none", attention: "new", skipped: [] },
      pins: { baseSha: "base", upstreamSha: "upstream", mergeBaseSha: "base" },
      now: AT,
    }),
  );
  const commit: MergeCommit = {
    sha: "merge",
    parents: [run.pins.baseSha, run.pins.upstreamSha],
    tree: "tree",
  };
  const observation = folderCommitObservation(run, commit);
  const greenChecks = observation.checks.known ? observation.checks.value : null;
  if (greenChecks === null) throw new Error("Expected green checks.");
  const facts = factsOf(run, observation, AT);
  expect(facts["branch-pushed"]).toMatchObject({ state: "yes", evidence: commit.sha });
  expect(facts["ci-green"]).toMatchObject({ state: "yes", evidence: commit.sha });

  const moved = factsOf(
    run,
    {
      ...observation,
      remoteSha: { known: true, value: "other" },
      checks: { known: true, value: { ...greenChecks, headSha: "other" } },
    },
    AT,
  );
  expect(moved["branch-pushed"].state).toBe("no");
  expect(moved["ci-green"].state).toBe("no");
});

it("a foreign folder commit does not push or green-light a running merge", () => {
  const run = createRun({
    runId: "run-1",
    projectId: PROJECT_ID,
    forkCheckoutPath: "/fork",
    tag: TAG,
    release: { state: "none", attention: "new", skipped: [] },
    pins: { baseSha: "base", upstreamSha: "upstream", mergeBaseSha: "base" },
    now: AT,
  });
  const commit: MergeCommit = {
    sha: "foreign",
    parents: [run.pins.baseSha, run.pins.upstreamSha],
    tree: "tree",
  };
  const facts = factsOf(run, folderCommitObservation(run, commit), AT);
  expect(facts["branch-pushed"].state).toBe("no");
  expect(facts["ci-green"].state).toBe("no");
});

it("an unknown folder commit keeps outside branch and CI unknown", () => {
  const run = createRun({
    runId: "run-1",
    projectId: PROJECT_ID,
    forkCheckoutPath: "/fork",
    tag: TAG,
    release: { state: "none", attention: "new", skipped: [] },
    pins: { baseSha: "base", upstreamSha: "upstream", mergeBaseSha: "base" },
    now: AT,
  });
  const commit: MergeCommit = {
    sha: "merge",
    parents: [run.pins.baseSha, run.pins.upstreamSha],
    tree: "tree",
  };
  const facts = factsOf(
    outsideRun(run),
    {
      ...folderCommitObservation(run, commit),
      localCommit: { known: false, reason: "folder unreadable" },
    },
    AT,
  );
  expect(facts["branch-pushed"]).toMatchObject({ state: "unknown", evidence: "folder unreadable" });
  expect(facts["ci-green"]).toMatchObject({ state: "unknown", evidence: "folder unreadable" });
});

it("an outside run without a folder commit keeps branch and CI unmet", () => {
  const run = createRun({
    runId: "run-1",
    projectId: PROJECT_ID,
    forkCheckoutPath: "/fork",
    tag: TAG,
    release: { state: "none", attention: "new", skipped: [] },
    pins: { baseSha: "base", upstreamSha: "upstream", mergeBaseSha: "base" },
    now: AT,
  });
  const facts = factsOf(outsideRun(run), knownObservation(run), AT);
  expect(facts["branch-pushed"].state).toBe("no");
  expect(facts["ci-green"].state).toBe("no");
});

it.live("GitHub lookup and check failures remain unknown", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const failedReader = yield* readerFor(world, {
      detail: () => Effect.fail(operationError("offline")),
    });
    const failed = yield* failedReader.observe(prRun(world), "now");
    expect(failed.pullRequest.known).toBe(false);
    expect(failed.checks.known).toBe(false);
    expect(factsOf(prRun(world), failed, AT)["pr-open"]).toMatchObject({
      state: "unknown",
      evidence: expect.stringContaining("offline"),
    });

    const checksReader = yield* readerFor(world, {
      detail: () => Effect.succeed(detail(world, { headSha: undefined })),
    });
    const checks = yield* checksReader.observe(prRun(world), "now");
    expect(checks.pullRequest.known).toBe(true);
    expect(checks.checks.known).toBe(false);
    expect(factsOf(prRun(world), checks, AT)["ci-green"].state).toBe("unknown");
  }).pipe(Effect.provide(layerGit), Effect.scoped),
);

it.live("required checks are exact-head, complete, and not green for any unsuccessful state", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld();
    let returned = passingChecks;
    let currentDetail = detail(world);
    const reader = yield* readerFor(world, {
      detail: () => Effect.succeed({ ...currentDetail, checks: returned }),
    });
    const read = () => reader.observe(prRun(world), "now");
    const ci = (observation: Observation) => factsOf(prRun(world), observation, AT)["ci-green"];

    expect(ci(yield* read()).state).toBe("yes");
    for (const status of ["skipped", "neutral", "cancelled", "failure"] as const) {
      returned = [providerCheck("Check", status), ...passingChecks.slice(1)];
      expect(ci(yield* read()).state).toBe("failed");
    }
    for (const status of ["pending", "action-required"] as const) {
      returned = [providerCheck("Check", status), ...passingChecks.slice(1)];
      expect(ci(yield* read()).state).toBe("no");
    }
    returned = passingChecks.slice(1);
    const missing = yield* read();
    expect(ci(missing).state).toBe("no");
    expect(missing.checks.known && missing.checks.value?.required[0]?.state).toBe("queued");

    returned = [{ ...passingChecks[0]!, placeholder: true }, ...passingChecks.slice(1)];
    const placeholder = yield* read();
    expect(placeholder.checks.known && placeholder.checks.value?.required[0]?.state).toBe("queued");

    returned = passingChecks;
    currentDetail = detail(world, { headSha: world.baseSha });
    expect(ci(yield* read()).state).toBe("no");

    currentDetail = detail(world, { headSha: undefined });
    expect(ci(yield* read()).state).toBe("unknown");

    currentDetail = detail(world);
    returned = passingChecks;
    returned = [
      providerCheck("Check", "success"),
      providerCheck("Check", "failure"),
      ...passingChecks.slice(1),
      providerCheck("Advisory", "failure"),
    ];
    const duplicate = yield* read();
    expect(duplicate.checks.known && duplicate.checks.value?.required[0]?.state).toBe("failed");
    expect(
      duplicate.checks.known && duplicate.checks.value?.otherFailed.map((check) => check.label),
    ).toEqual(["Advisory"]);
  }).pipe(Effect.provide(layerGit), Effect.scoped),
);

interface RecordedJob {
  readonly run: number;
  readonly name: string;
  readonly end: PullRequestCheck["status"];
  readonly from: string;
  readonly to: string;
}

// Recorded on GitHub from one commit: opening its pull request and each label started CI again.
const [CI_1, CI_2, BUDGET, CI_3] = [50716671844, 50716673560, 50716754522, 50716754729] as const;
const RECORDED_JOBS: ReadonlyArray<RecordedJob> = [
  { run: CI_1, name: "Check", end: "failure", from: "02:47:31", to: "02:47:38" },
  { run: CI_1, name: "Fork Boundaries", end: "cancelled", from: "02:47:26", to: "02:47:26" },
  { run: CI_2, name: "Changes", end: "success", from: "02:47:44", to: "02:47:50" },
  { run: CI_2, name: "Release Smoke", end: "cancelled", from: "02:47:56", to: "02:48:12" },
  { run: CI_2, name: "Fork Boundaries", end: "cancelled", from: "02:48:24", to: "02:48:24" },
  { run: CI_2, name: "Check", end: "failure", from: "02:48:41", to: "02:48:49" },
  { run: BUDGET, name: "Agent context budget", end: "success", from: "02:48:12", to: "02:48:20" },
  { run: CI_3, name: "Changes", end: "success", from: "02:48:57", to: "02:49:06" },
  { run: CI_3, name: "Release Smoke", end: "failure", from: "02:49:23", to: "02:51:42" },
  { run: CI_3, name: "Fork Boundaries", end: "cancelled", from: "02:52:08", to: "02:53:45" },
  { run: CI_3, name: "Check", end: "failure", from: "02:54:14", to: "02:54:25" },
];

/** What the pull request listed at that time, through the real removal of repeated checks. */
const checksAt = (time: string, jobs = RECORDED_JOBS): ReadonlyArray<PullRequestCheck> =>
  dedupeChecks(
    jobs
      .filter((job) => job.from <= time)
      .map((job) => {
        const isOver = job.to <= time;
        const url = `https://${FORK_HOST}/${FORK_REPOSITORY}/actions/runs/${job.run}/job/1`;
        return {
          check: { ...providerCheck(job.name, isOver ? job.end : "pending"), url },
          workflowName: job.name === "Agent context budget" ? "Agent Context Budget" : "CI",
          at: isOver ? `2026-12-21T${job.to}Z` : "9999-12-31T23:59:59Z",
        };
      }),
  );

it.live("only the newest CI run of a commit counts, also before it has its own Check", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld();
    let returned: ReadonlyArray<PullRequestCheck> = [];
    const reader = yield* readerFor(world, {
      detail: () => Effect.succeed(detail(world, { checks: returned })),
    });
    const read = Effect.fnUntraced(function* (checks: ReadonlyArray<PullRequestCheck>) {
      returned = checks;
      const observation = yield* reader.observe(prRun(world), "now");
      const reading = observation.checks.known ? observation.checks.value : null;
      return {
        ci: factsOf(prRun(world), observation, AT)["ci-green"].state,
        required: reading?.required.map((check) => check.state),
        otherFailed: reading?.otherFailed.map((check) => check.label),
      };
    });

    const waiting = { ci: "no", required: ["queued", "passed", "queued"], otherFailed: [] };
    expect(yield* read(checksAt("02:49:10"))).toEqual(waiting);
    const olderPassed = RECORDED_JOBS.map((job) =>
      job.run === CI_2 ? { ...job, end: "success" as const } : job,
    );
    expect(yield* read(checksAt("02:49:10", olderPassed))).toEqual(waiting);

    const failed = {
      ci: "failed",
      required: ["failed", "passed", "failed"],
      otherFailed: ["Release Smoke"],
    };
    expect(yield* read(checksAt("02:54:30"))).toEqual(failed);
    const newerBudget = RECORDED_JOBS.map((job) =>
      job.run === BUDGET ? { ...job, run: CI_3 + 1 } : job,
    );
    expect(yield* read(checksAt("02:54:30", newerBudget))).toEqual(failed);

    const rerun = [
      ...RECORDED_JOBS,
      { run: CI_3, name: "Fork Boundaries", end: "success", from: "03:00:00", to: "03:01:00" },
      { run: CI_3, name: "Check", end: "success", from: "03:02:00", to: "03:03:00" },
    ] as const;
    expect((yield* read(checksAt("03:02:30", rerun))).ci).toBe("no");
    expect((yield* read(checksAt("03:03:30", rerun))).ci).toBe("yes");
  }).pipe(Effect.provide(layerGit), Effect.scoped),
);

it("unchanged facts keep every checkedAt", () => {
  const run = createRun({
    runId: "run-1",
    projectId: PROJECT_ID,
    forkCheckoutPath: "/fork",
    tag: TAG,
    release: { state: "none", attention: "new", skipped: [] },
    pins: { baseSha: "a", upstreamSha: "b", mergeBaseSha: "c" },
    now: AT,
  });
  const observation = knownObservation(run);
  const first = factsOf(run, observation, AT);
  const second = factsOf({ ...run, facts: first }, observation, "2026-01-02T00:00:00.000Z");
  expect(second).toEqual(first);
  expect(second["merge-commit"].checkedAt).toBe(AT);
});

it.live("SSH, HTTPS, .git and letter case are accepted, and an upstream remote is ignored", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const reader = yield* readerFor(world, {
      resolveHandle: () =>
        Effect.succeed({
          provider: strictFake<
            import("@t3tools/source-control-core/server/SourceControlProvider").SourceControlProvider["Service"]
          >("GitHubProvider", {
            kind: SourceControlProviderKind.make("github"),
            createsChangeRequestsIn: () => Effect.succeed(true),
          }),
          context: null,
        }),
    });
    yield* world.git(world.checkout, ["remote", "add", "upstream", OTHER_URL]);
    for (const url of [
      `git@${FORK_HOST}:${FORK_REPOSITORY}.git`,
      `https://${FORK_HOST.toUpperCase()}/wianvdm/T3CODE`,
      `ssh://git@${FORK_HOST}/${FORK_REPOSITORY}.git`,
      FORK_URL,
    ]) {
      yield* world.git(world.checkout, ["remote", "set-url", "origin", url]);
      yield* reader.requireFork(world.run, "push");
      yield* reader.requireFork(world.run, "pull-request");
    }
  }).pipe(Effect.provide(layerGit), Effect.scoped),
);

it.live("wrong fetch and push addresses name the culprit and fix", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const reader = yield* readerFor(world);
    yield* world.git(world.checkout, ["remote", "set-url", "origin", OTHER_URL]);
    const wrongOrigin = yield* Effect.flip(reader.requireFork(world.run, "push"));
    expect(wrongOrigin.message).toContain(OTHER_URL);
    expect(wrongOrigin.message).toContain("git remote set-url origin");

    yield* world.git(world.checkout, ["remote", "set-url", "origin", FORK_URL]);
    yield* world.git(world.checkout, ["remote", "set-url", "--push", "origin", OTHER_URL]);
    const wrongPush = yield* Effect.flip(reader.requireFork(world.run, "merge"));
    expect(wrongPush.message).toContain("remote.origin.pushurl");
    expect(wrongPush.message).toContain(OTHER_URL);
    expect(wrongPush.message).toContain("git remote set-url --push origin");

    yield* world.git(world.checkout, ["remote", "rm", "origin"]);
    const missing = yield* Effect.flip(reader.requireFork(world.run, "push"));
    expect(missing.message).toContain("origin is missing");
    expect(missing.message).toContain("git remote set-url origin");
  }).pipe(Effect.provide(layerGit), Effect.scoped),
);

it.live("push guards reject network shares and platform-dependent SSH paths", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld();
    let resolved = "";
    const reader = yield* readerFor(world, {
      platform: "linux",
      gitResult: (args) =>
        args[0] === "remote" && args[1] === "get-url" && args.includes("--push")
          ? gitSuccess(`${resolved}\n`)
          : undefined,
    });
    for (const address of ["//host/share", "\\\\host\\share", "file://host/share", "x:/path"]) {
      resolved = address;
      const refusal = yield* Effect.flip(reader.requireFork(world.run, "push"));
      expect(refusal.message).toContain("Origin push resolves to");
    }
    resolved = "file://localhost/share";
    yield* reader.requireFork(world.run, "push");

    const windowsReader = yield* readerFor(world, {
      platform: "win32",
      gitResult: (args) =>
        args[0] === "remote" && args[1] === "get-url" && args.includes("--push")
          ? gitSuccess("x:/path\n")
          : undefined,
    });
    yield* windowsReader.requireFork(world.run, "push");
  }).pipe(Effect.provide(layerGit), Effect.scoped),
);

it.live("origin readings refuse a resolved remote without fetching", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld("merged");
    const gitCalls: string[] = [];
    const reader = yield* readerFor(world, {
      onGit: (args) => gitCalls.push(args[0]!),
      gitResult: (args) =>
        args[0] === "remote" && args[1] === "get-url" && !args.includes("--push")
          ? gitSuccess(`${OTHER_URL}\n`)
          : undefined,
    });
    const observed = yield* reader.observe(world.run, "now");
    for (const reading of [
      observed.remoteSha,
      observed.baseSha,
      observed.upstreamInBase,
      observed.commitInBase,
      observed.landedWithoutMerge,
    ]) {
      expect(reading.known).toBe(false);
      expect(reading.known ? "" : reading.reason).toContain(OTHER_URL);
    }
    expect(gitCalls).not.toContain("fetch");
  }).pipe(Effect.provide(layerGit), Effect.scoped),
);

it.live("refuses push rewrites outside the fork and accepts local mirrors", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const reader = yield* readerFor(world);
    const pushSetting = `url.${OTHER_URL}.pushInsteadOf`;
    yield* world.git(world.checkout, ["config", pushSetting, FORK_URL]);
    const pushRefusal = yield* Effect.flip(reader.requireFork(world.run, "push"));
    expect(pushRefusal.message).toContain(OTHER_URL);
    expect(pushRefusal.message).toContain(pushSetting);
    yield* world.git(world.checkout, ["config", "--unset-all", pushSetting]);

    const fileUrl = (yield* world.path.toFileUrl(world.origin)).href;
    yield* world.git(world.checkout, ["config", "--unset-all", `url.${fileUrl}.insteadOf`]);
    const fetchSetting = `url.${OTHER_URL}.insteadOf`;
    yield* world.git(world.checkout, ["config", fetchSetting, FORK_URL]);
    const fetchRefusal = yield* Effect.flip(reader.requireFork(world.run, "push"));
    expect(fetchRefusal.message).toContain(fetchSetting);
    yield* world.git(world.checkout, ["config", "--unset-all", fetchSetting]);

    yield* world.git(world.checkout, ["config", `url.${world.origin}.insteadOf`, FORK_URL]);
    yield* reader.requireFork(world.run, "push");
  }).pipe(Effect.provide(layerGit), Effect.scoped),
);

it.live("a repointed stored origin makes remote and base unknown without fetching", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld("merged");
    const fileUrl = (yield* world.path.toFileUrl(world.origin)).href;
    yield* world.git(world.checkout, ["config", `url.${fileUrl}.insteadOf`, OTHER_URL]);
    yield* world.git(world.checkout, ["remote", "set-url", "origin", OTHER_URL]);
    const gitCalls: string[] = [];
    const reader = yield* readerFor(world, { onGit: (args) => gitCalls.push(args[0]!) });
    const observed = yield* reader.observe(world.run, "now");

    for (const reading of [
      observed.remoteSha,
      observed.baseSha,
      observed.upstreamInBase,
      observed.commitInBase,
      observed.landedWithoutMerge,
    ]) {
      expect(reading.known).toBe(false);
      expect(reading.known ? "" : reading.reason).toContain(OTHER_URL);
    }
    expect(gitCalls).not.toContain("fetch");
  }).pipe(Effect.provide(layerGit), Effect.scoped),
);

it.live("pull-request resolution no, failure and missing support all refuse with diagnostics", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld();
    yield* world.git(world.checkout, ["remote", "add", "upstream", OTHER_URL]);
    yield* world.git(world.checkout, ["config", "remote.upstream.gh-resolved", "base"]);
    const provider = (
      kind: string,
      answer?: Effect.Effect<boolean, SourceControlProviderError>,
    ) => {
      const service = strictFake<
        import("@t3tools/source-control-core/server/SourceControlProvider").SourceControlProvider["Service"]
      >("Provider", {
        kind: SourceControlProviderKind.make(kind),
        ...(answer === undefined
          ? {}
          : { createsChangeRequestsIn: () => answer as unknown as Effect.Effect<boolean> }),
      });
      if (answer === undefined) {
        Object.defineProperty(service, "createsChangeRequestsIn", { value: undefined });
      }
      return service;
    };
    const refusalFor = (resolveHandle: NonNullable<Fakes["resolveHandle"]>) =>
      Effect.gen(function* () {
        const reader = yield* readerFor(world, {
          resolveHandle,
          environment: { GH_REPO: "somebody/else" },
        });
        return yield* Effect.flip(reader.requireFork(world.run, "pull-request"));
      });
    const cases = [
      refusalFor(() =>
        Effect.succeed({ provider: provider("github", Effect.succeed(false)), context: null }),
      ),
      refusalFor(() => Effect.succeed({ provider: provider("github"), context: null })),
      refusalFor(() =>
        Effect.succeed(
          null as unknown as SourceControlProviderRegistry.SourceControlProviderHandle,
        ),
      ),
      refusalFor(() =>
        Effect.succeed({ provider: provider("gitlab", Effect.succeed(true)), context: null }),
      ),
      refusalFor(() =>
        Effect.succeed({
          provider: provider(
            "github",
            Effect.fail(
              new SourceControlProviderError({
                provider: SourceControlProviderKind.make("github"),
                operation: "createsChangeRequestsIn",
                cwd: world.checkout,
                detail: "target lookup failed",
              }),
            ),
          ),
          context: null,
        }),
      ),
      refusalFor(() =>
        Effect.fail(
          new SourceControlProviderError({
            provider: SourceControlProviderKind.make("github"),
            operation: "resolve",
            cwd: world.checkout,
            detail: "resolution failed",
          }),
        ),
      ),
    ];
    for (const effect of cases) {
      const refusal = yield* effect;
      expect(refusal.message).toContain("GH_REPO=somebody/else");
      expect(refusal.message).toContain("remote.upstream.gh-resolved");
      expect(refusal.message).toContain(`gh repo set-default ${FORK_REPOSITORY}`);
      expect(refusal.message).toMatch(/unset GH_REPO/i);
    }
  }).pipe(Effect.provide(layerGit), Effect.scoped),
);

it.live("lists the fork even without a branch upstream", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld();
    let listCalls = 0;
    const reader = yield* readerFor(world, {
      resolveHandle: resolverForList(() =>
        Effect.sync(() => {
          listCalls++;
          return [changeSummary(7)];
        }),
      ),
      detail: () =>
        Effect.succeed(
          detail(world, {
            checks: passingChecks,
            labels: [{ name: "upstream-sync", color: null, description: null }],
          }),
        ),
    });
    const observed = yield* reader.observe(world.run, "now");
    expect(observed.pullRequest).toMatchObject({
      known: true,
      value: { number: 7, state: "open", labels: ["upstream-sync"] },
    });
    expect(observed.checks).toMatchObject({ known: true, value: { headSha: world.mergeSha } });
    expect(listCalls).toBe(1);
  }).pipe(Effect.provide(layerGit), Effect.scoped),
);

it.live("only an open listed pull request replaces a saved one", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const details = (candidate: number) => {
      if (candidate === 9) return detail(world, { number: 9, state: "closed" });
      if (candidate === 5) return detail(world, { number: 5, state: "closed" });
      return detail(world, { number: 10, state: "open", checks: passingChecks });
    };
    const savedRun = {
      ...prRun(world),
      ship: { stage: "pr-closed", prNumber: 9, requiredChecks: [] },
    } as const;
    const closedReader = yield* readerFor(world, {
      branchPullRequest: () => Effect.succeed(branchSummary(5, { state: "closed" })),
      resolveHandle: resolverForList(() => Effect.succeed([changeSummary(5, { state: "closed" })])),
      detail: (ref) => Effect.succeed(details(ref.number)),
    });
    expect((yield* closedReader.observe(savedRun, "now")).pullRequest).toMatchObject({
      known: true,
      value: { number: 9, state: "closed" },
    });

    const openReader = yield* readerFor(world, {
      branchPullRequest: () => Effect.succeed(branchSummary(5, { state: "closed" })),
      resolveHandle: resolverForList(() =>
        Effect.succeed([changeSummary(5, { state: "closed" }), changeSummary(10)]),
      ),
      detail: (ref) => Effect.succeed(details(ref.number)),
    });
    expect((yield* openReader.observe(savedRun, "now")).pullRequest).toMatchObject({
      known: true,
      value: { number: 10, state: "open" },
    });

    const wrongBaseReader = yield* readerFor(world, {
      resolveHandle: resolverForList(() => Effect.succeed([changeSummary(10)])),
      detail: (ref) =>
        Effect.succeed(
          ref.number === 9
            ? detail(world, { number: 9, baseBranch: "other" })
            : details(ref.number),
        ),
    });
    const wrongBase = yield* wrongBaseReader.observe(
      { ...prRun(world), ship: { stage: "ci", prNumber: 9, requiredChecks: [] } },
      "now",
    );
    expect(wrongBase.pullRequest).toMatchObject({ known: true, value: { number: 10 } });
  }).pipe(Effect.provide(layerGit), Effect.scoped),
);

it.live.each(["base", "head", "repository"] as const)(
  "rejects a detail with the wrong %s",
  (variant) =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      const mismatch: Partial<PullRequestDetail> =
        variant === "base"
          ? { baseBranch: "other" }
          : variant === "head"
            ? { headBranch: "other" }
            : { headRepositoryNameWithOwner: "somebody/else" };
      const reader = yield* readerFor(world, {
        detail: () => Effect.succeed(detail(world, mismatch)),
      });
      const observed = yield* reader.observe(prRun(world), "now");
      expect(observed.pullRequest).toEqual({ known: true, value: null });
      expect(observed.checks).toEqual({ known: true, value: null });
    }).pipe(Effect.provide(layerGit), Effect.scoped),
);

it.live("an absent remote branch is null and a failed fetch is unknown", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld("no-remote-branch");
    const reader = yield* readerFor(world);
    expect((yield* reader.observe(world.run, "now")).remoteSha).toEqual({
      known: true,
      value: null,
    });

    const failedReader = yield* readerFor(world, {
      gitResult: (args) => (args[0] === "fetch" ? gitFailure("fatal: fetch failed") : undefined),
    });
    const failed = yield* failedReader.observe(world.run, "now");
    expect(failed.baseSha.known).toBe(false);
    expect(failed.upstreamInBase.known).toBe(false);
    expect(failed.commitInBase.known).toBe(false);
  }).pipe(Effect.provide(layerGit), Effect.scoped),
);

it.live.each(["without-match", "with-match"] as const)(
  "full pages are incomplete unless they contain an open match (%s)",
  (variant) =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      const others = Array.from({ length: variant === "with-match" ? 99 : 100 }, (_, index) =>
        changeSummary(index + 1, { headRepositoryNameWithOwner: "somebody/else" }),
      );
      const listed = variant === "with-match" ? [...others, changeSummary(100)] : others;
      const reader = yield* readerFor(world, {
        resolveHandle: resolverForList(() => Effect.succeed(listed)),
        detail: (ref) =>
          Effect.succeed(
            ref.number === 9
              ? detail(world, { number: 9, state: "closed" })
              : detail(world, { number: 100, checks: passingChecks }),
          ),
      });
      const run: Run =
        variant === "without-match"
          ? { ...prRun(world), ship: { stage: "pr-closed", prNumber: 9, requiredChecks: [] } }
          : world.run;
      const observed = yield* reader.observe(run, "now");
      if (variant === "without-match") {
        expect(observed.pullRequest.known).toBe(false);
        expect(observed.pullRequest.known ? "" : observed.pullRequest.reason).toContain("100");
      } else {
        expect(observed.pullRequest).toMatchObject({ known: true, value: { number: 100 } });
      }
    }).pipe(Effect.provide(layerGit), Effect.scoped),
);

it.live("a failed branch list is unknown even with a saved closed pull request", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const reader = yield* readerFor(world, {
      resolveHandle: resolverForList(() => Effect.fail(sourceControlFailure("list failed"))),
      detail: () => Effect.succeed(detail(world, { number: 9, state: "closed" })),
    });
    const observed = yield* reader.observe(
      { ...prRun(world), ship: { stage: "pr-closed", prNumber: 9, requiredChecks: [] } },
      "now",
    );
    expect(observed.pullRequest.known).toBe(false);
    expect(observed.checks.known).toBe(false);
  }).pipe(Effect.provide(layerGit), Effect.scoped),
);

it.live("checks and head come from one detail read", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld();
    let detailCalls = 0;
    const reader = yield* readerFor(world, {
      detail: () =>
        Effect.sync(() => {
          detailCalls++;
          return detail(world, { checks: passingChecks });
        }),
    });
    const observed = yield* reader.observe(prRun(world), "now");
    expect(observed.checks).toMatchObject({ known: true, value: { headSha: world.mergeSha } });
    expect(
      observed.checks.known &&
        observed.checks.value?.required.every((check) => check.state === "passed"),
    ).toBe(true);
    expect(detailCalls).toBe(1);
  }).pipe(Effect.provide(layerGit), Effect.scoped),
);

it.live("equal network failures keep equal evidence", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld();
    let attempt = 0;
    const reader = yield* readerFor(world, {
      gitResult: (args) =>
        args[0] === "ls-remote" && args[1] === "origin"
          ? gitFailure(`fatal: connection failed after ${++attempt} ms`)
          : undefined,
    });
    const first = yield* reader.observe(world.run, "now");
    const second = yield* reader.observe(world.run, "now");
    expect(second.remoteSha).toEqual(first.remoteSha);
    const firstFacts = factsOf(world.run, first, AT);
    expect(
      factsOf({ ...world.run, facts: firstFacts }, second, "2026-01-02T00:00:00.000Z"),
    ).toEqual(firstFacts);
  }).pipe(Effect.provide(layerGit), Effect.scoped),
);

it.live("accepts user info and default ports but never leaks credentials", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const reader = yield* readerFor(world);
    for (const url of [
      `https://user:token@${FORK_HOST}/${FORK_REPOSITORY}.git`,
      `https://${FORK_HOST}:443/${FORK_REPOSITORY}.git`,
      `ssh://git@${FORK_HOST}:22/${FORK_REPOSITORY}.git`,
      `ssh://git@ssh.${FORK_HOST}:443/${FORK_REPOSITORY}.git`,
    ]) {
      yield* world.git(world.checkout, ["remote", "set-url", "origin", url]);
      yield* reader.requireFork(world.run, "push");
    }
    const secret = "do-not-show-this-token";
    yield* world.git(world.checkout, [
      "remote",
      "set-url",
      "origin",
      `https://user:${secret}@${FORK_HOST}/somebody/else.git`,
    ]);
    const refusal = yield* Effect.flip(reader.requireFork(world.run, "push"));
    expect(refusal.message).not.toContain(secret);
  }).pipe(Effect.provide(layerGit), Effect.scoped),
);

it.live("a detail older than the read is unknown", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const reader = yield* readerFor(world, {
      detail: () => Effect.succeed(detail(world, { observedAt: 0, checks: passingChecks })),
    });
    const observed = yield* reader.observe(prRun(world), "now");
    expect(observed.pullRequest.known).toBe(false);
    expect(observed.checks.known).toBe(false);
  }).pipe(Effect.provide(layerGit), Effect.scoped),
);

it.effect("failed tags retry after one minute and successful tags after ten", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld();
    let tagCalls = 0;
    const reader = yield* readerFor(world, {
      gitResult: (args) => {
        if (args[0] !== "ls-remote" || args[1] !== UPSTREAM_URL) return undefined;
        tagCalls++;
        return tagCalls === 1 ? gitFailure("fatal: tag unavailable") : undefined;
      },
    });
    expect((yield* reader.observe(world.run, "now")).upstreamTagSha?.known).toBe(false);
    yield* TestClock.adjust("59 seconds");
    expect((yield* reader.observe(world.run, "now")).upstreamTagSha).toBeNull();
    expect(tagCalls).toBe(1);
    yield* TestClock.adjust("1 second");
    expect((yield* reader.observe(world.run, "now")).upstreamTagSha).toEqual({
      known: true,
      value: world.upstreamSha,
    });
    expect(tagCalls).toBe(2);
    yield* TestClock.adjust("9 minutes");
    expect((yield* reader.observe(world.run, "now")).upstreamTagSha).toBeNull();
    yield* TestClock.adjust("1 minute");
    expect((yield* reader.observe(world.run, "now")).upstreamTagSha?.known).toBe(true);
    expect(tagCalls).toBe(3);
  }).pipe(Effect.provide(layerGit), Effect.scoped),
);

it.effect("the five second memory starts when the reads end", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let calls = 0;
    const wait = Effect.gen(function* () {
      calls++;
      yield* Deferred.succeed(started, undefined);
      yield* Deferred.await(release);
    });
    const reader = yield* readerFor(world, {
      branchPullRequest: () => wait.pipe(Effect.as(null)),
      resolveHandle: resolverForList(() => wait.pipe(Effect.as([]))),
    });
    const running = yield* reader.observe(world.run, "now").pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* TestClock.adjust("6 seconds");
    yield* Deferred.succeed(release, undefined);
    const first = yield* Fiber.join(running);
    expect(yield* reader.observe(world.run, "recent")).toBe(first);
    expect(calls).toBe(1);
    yield* TestClock.adjust("5 seconds");
    expect(yield* reader.observe(world.run, "recent")).toBe(first);
    yield* TestClock.adjust("1 millis");
    yield* reader.observe(world.run, "recent");
    expect(calls).toBe(2);
  }).pipe(Effect.provide(layerGit), Effect.scoped),
);

it.live("shared refs are read when the merge folder is absent", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const reader = yield* readerFor(world);
    const run = { ...world.run, worktreePath: world.path.join(world.root, "missing") };
    expect((yield* reader.observe(run, "now")).localCommit).toEqual({
      known: true,
      value: world.commit,
    });
  }).pipe(Effect.provide(layerGit), Effect.scoped),
);

it.live("fork guard reads the checkout when the merge folder is absent", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const reader = yield* readerFor(world);
    const run = { ...world.run, worktreePath: world.path.join(world.root, "missing") };
    yield* reader.requireFork(run, "push");
  }).pipe(Effect.provide(layerGit), Effect.scoped),
);

it("pending checks on the right head have no moved-head evidence", () => {
  const run: Run = {
    ...createRun({
      runId: "run-1",
      projectId: PROJECT_ID,
      forkCheckoutPath: "/fork",
      tag: TAG,
      release: { state: "none", attention: "new", skipped: [] },
      pins: { baseSha: "a", upstreamSha: "b", mergeBaseSha: "c" },
      now: AT,
    }),
    commit: { sha: "merge", parents: ["a", "b"], tree: "tree" },
  };
  const withChecks: Observation = {
    ...knownObservation(run),
    checks: {
      known: true,
      value: {
        headSha: run.commit!.sha,
        required: REQUIRED_CHECKS.map((name) => ({
          id: name,
          label: name,
          state: "running",
          findings: [],
        })),
        otherFailed: [],
      },
    },
  };
  expect(factsOf(run, withChecks, AT)["ci-green"]).toEqual({ state: "no", checkedAt: AT });
});
