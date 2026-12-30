import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  GitCommandError,
  GitRefName,
  ProjectId,
  ProviderInstanceId,
  PullRequestOperationError,
  RunId,
  SourceControlProviderKind,
  ThreadId,
  type OrchestrationProjectShell,
  type OrchestrationV2ServerCommand as OrchestrationCommand,
  type PullRequestActionInput,
  type PullRequestDetail,
  type PullRequestRef,
  type PullRequestStack,
  type PullRequestSummary,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { FORK_HOST, FORK_REPOSITORY } from "@t3tools/plusplus/forkRepository";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { McpSchema, type Tool } from "effect/ai";

import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import {
  gitManagerTestLayer,
  pullRequestServiceTestLayer,
  type PullRequestTestThread,
  v2PullRequestThread,
} from "../../../testkit/PullRequestFixtures.ts";
import * as GitManager from "../../git/GitManager.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as PullRequestSyncReactor from "../../orchestration-v2/PullRequestSyncReactor.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as PullRequestReviewGuides from "../../persistence/PullRequestReviewGuides.ts";
import * as PullRequestReviewGuideService from "../../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../../pullRequest/PullRequestService.ts";
import * as PullRequestWatchService from "../../pullRequest/PullRequestWatchService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as WorkspaceFolders from "../../workspace/WorkspaceFolders.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../mcp/McpToolAccess.testkit.ts";
import * as PullRequestsHandlers from "../../mcp/toolkits/pullRequests/handlers.ts";
import { PullRequestsToolkit } from "../../mcp/toolkits/pullRequests/tools.ts";

const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");
const SYNC_BRANCH = "sync/upstream-v1.2.3";
const REFUSAL = "Only you can do this, on the merge page.";
const PR_URL = `https://${FORK_HOST}/${FORK_REPOSITORY}/pull/42`;

const invocation: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment-1"),
  requestNamespace: "provider-session-1",
  thread: {
    threadId: THREAD_ID,
    providerSessionId: "provider-session-1",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["pull-requests"]),
  issuedAt: 1,
};

const makeProject = (fork = true): OrchestrationProjectShell => ({
  id: PROJECT_ID,
  title: "Project",
  workspaceRoot: "/workspace/project",
  defaultModelSelection: null,
  scripts: [],
  repositoryIdentity: fork
    ? {
        canonicalKey: "github.com/acme/upstream",
        origin: {
          canonicalKey: `${FORK_HOST}/${FORK_REPOSITORY}`,
          remoteUrl: `git@${FORK_HOST}:${FORK_REPOSITORY}.git`,
        },
        locator: {
          source: "git-remote",
          remoteName: "upstream",
          remoteUrl: "git@github.com:acme/upstream.git",
        },
        provider: SourceControlProviderKind.make("github"),
        displayName: "acme/upstream",
        owner: "acme",
        name: "t3code",
      }
    : {
        canonicalKey: "github.com/acme/web",
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: "git@github.com:acme/web.git",
        },
        provider: SourceControlProviderKind.make("github"),
        displayName: "acme/web",
        owner: "acme",
        name: "web",
      },
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-01T00:00:00.000Z",
});

const makeThread = (
  pullRequests: ReadonlyArray<ThreadPullRequestLink> = [],
  repository = FORK_REPOSITORY,
): PullRequestTestThread => ({
  id: THREAD_ID,
  projectId: PROJECT_ID,
  title: "Thread",
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: process.cwd(),
  pullRequests,
  branchPullRequest: {
    projectId: PROJECT_ID,
    repository,
    number: 42,
    url: `https://${FORK_HOST}/${repository}/pull/42`,
  },
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-20T00:00:00.000Z",
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  latestUserMessageAt: "2026-08-20T00:00:00.000Z",
});

interface HarnessOptions {
  readonly thread?: PullRequestTestThread;
  readonly project?: OrchestrationProjectShell;
  readonly pullRequests?: Partial<PullRequestService.PullRequestService["Service"]>;
  readonly git?: Partial<GitManager.GitManager["Service"]>;
  readonly driver?: Partial<GitVcsDriver.GitVcsDriver["Service"]>;
  readonly realGit?: boolean;
  readonly pushOnly?: boolean;
}

const makeSummary = (
  overrides: Partial<PullRequestSummary> & { readonly state: PullRequestSummary["state"] },
): PullRequestSummary => ({
  provider: SourceControlProviderKind.make("github"),
  projectId: PROJECT_ID,
  repository: FORK_REPOSITORY,
  number: 42,
  title: "Add tools",
  url: PR_URL,
  headBranch: GitRefName.make("tools"),
  baseBranch: GitRefName.make("main"),
  updatedAt: "2026-08-02T00:00:00.000Z",
  ...overrides,
});

const makeDetail = (overrides: Partial<PullRequestDetail> = {}): PullRequestDetail => ({
  provider: SourceControlProviderKind.make("github"),
  capabilities: {
    artifacts: true,
    diff: true,
    comment: true,
    actions: ["merge", "close", "reopen", "enable-auto-merge"],
    mergeMethods: ["merge", "squash", "rebase"],
    search: true,
    review: {
      inlineComment: true,
      rangeComment: true,
      reply: true,
      resolve: true,
      verdicts: ["comment", "approve", "request-changes"],
    },
    reviewers: { request: true, listCandidates: true },
  },
  viewerPermissions: {
    actions: ["merge", "close", "reopen", "enable-auto-merge"],
    comment: true,
    resolve: true,
    verdicts: ["comment", "approve", "request-changes"],
    requestReviewers: true,
  },
  projectId: PROJECT_ID,
  projectTitle: "Project",
  workspaceRoot: "/workspace/project",
  repository: FORK_REPOSITORY,
  number: 42,
  title: "Add tools",
  body: "Adds tools.",
  url: PR_URL,
  state: "open",
  isDraft: false,
  author: null,
  headBranch: GitRefName.make("tools"),
  headRepositoryNameWithOwner: FORK_REPOSITORY,
  baseBranch: GitRefName.make("main"),
  headSha: "abc123",
  mergeability: "mergeable",
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-02T00:00:00.000Z",
  mergedAt: null,
  closedAt: null,
  labels: [],
  reviewers: [],
  mergeCapabilities: { merge: true, squash: true, rebase: true },
  checks: [],
  ...overrides,
});

const recordAction = (actions: Array<PullRequestActionInput>) => (input: PullRequestActionInput) =>
  Effect.sync(() => void actions.push(input)).pipe(Effect.as(undefined));

const layerBaseSupport = WorkspaceFolders.layer.pipe(
  Layer.provideMerge(
    McpToolkitSupport.makeMcpTestBaseLayer({
      prefix: "t3-agent-pr-guard-",
      name: "agent-pull-request-guard",
      environmentDescriptor: {
        environmentId: EnvironmentId.make("environment-1"),
        label: "Test",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.0",
        capabilities: { repositoryIdentity: false },
      },
    }),
  ),
);

const makeHarness = Effect.fn("makeAgentPullRequestGuardHarness")(function* (
  options: HarnessOptions = {},
) {
  const realProjects = yield* ProjectService.ProjectService;
  const realOrchestrator = yield* Orchestrator.OrchestratorV2;
  const realThreads = yield* ThreadManagement.ThreadManagementService;
  const realWorkspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
  const realDriver = yield* GitVcsDriver.GitVcsDriver;
  const commands = yield* Ref.make<ReadonlyArray<OrchestrationCommand>>([]);
  const thread = options.thread ?? makeThread();
  const project = options.project ?? makeProject();
  const domainDependencies = Layer.mergeAll(
    Layer.succeed(
      ProjectService.ProjectService,
      ProjectService.ProjectService.of({
        ...realProjects,
        getShell: () => Effect.succeedSome(project),
        listShells: () => Effect.succeed([project]),
      }),
    ),
    Layer.succeed(
      Orchestrator.OrchestratorV2,
      Orchestrator.OrchestratorV2.of({
        ...realOrchestrator,
        getThreadShell: (id) =>
          Effect.succeed(id === thread.id ? v2PullRequestThread(thread) : null),
        dispatch: (command) =>
          Ref.update(commands, (recorded) => [...recorded, command]).pipe(
            Effect.as({ sequence: 1, storedEvents: [] }),
          ),
      }),
    ),
    pullRequestServiceTestLayer({
      addressedProject: () => Effect.succeed(project),
      summary: () => Effect.succeed(makeSummary({ state: "merged" })),
      ...options.pullRequests,
    }),
    options.realGit === true ? Layer.empty : gitManagerTestLayer(options.git),
    Layer.succeed(GitVcsDriver.GitVcsDriver, {
      ...realDriver,
      ...(options.realGit === true
        ? {}
        : {
            readConfigValue: () => Effect.succeed(null),
            resolvePushTarget: () => Effect.succeed(null),
            execute: (input: GitVcsDriver.ExecuteGitInput) =>
              input.args[0] === "remote" && input.args[1] === "-v"
                ? Effect.succeed(
                    remoteGitResult(`fork\thttps://${FORK_HOST}/${FORK_REPOSITORY}.git (fetch)\n`),
                  )
                : input.args[0] === "config"
                  ? Effect.succeed({
                      ...remoteGitResult(""),
                      exitCode: 1 as GitVcsDriver.ExecuteGitResult["exitCode"],
                    })
                  : realDriver.execute(input),
          }),
      ...options.driver,
    }),
    Layer.succeed(
      WorkspaceFolders.WorkspaceFolders,
      WorkspaceFolders.WorkspaceFolders.of({
        ...realWorkspaceFolders,
        forThread: () => Effect.succeed({ folders: [], extraRoots: [] }),
      }),
    ),
    NodeServices.layer,
    ServerSettings.layerTest({}),
    Layer.succeed(
      ThreadManagement.ThreadManagementService,
      ThreadManagement.ThreadManagementService.of({
        ...realThreads,
        getThreadShell: (id) =>
          Effect.succeed(
            id === thread.id
              ? {
                  ...v2PullRequestThread(thread),
                  activeRunId: RunId.make("run:pr-guard-test"),
                  status: "running",
                }
              : McpToolAccessTestkit.liveThreadShell(id),
          ),
      }),
    ),
  );
  const realGitLayer =
    options.realGit === true
      ? GitManager.layer.pipe(Layer.provide(Layer.mergeAll(domainDependencies, layerBaseSupport)))
      : Layer.empty;
  let domainWithGit = Layer.mergeAll(domainDependencies, realGitLayer);
  if (options.realGit === true && options.pushOnly === true) {
    const real = yield* GitManager.GitManager.pipe(Effect.provide(domainWithGit));
    const createPullRequest: GitManager.GitManager["Service"]["createPullRequest"] = (input) =>
      Effect.gen(function* () {
        const branch = input.headBranch ?? (yield* realDriver.readCurrentBranch(input.cwd));
        if (branch === null) {
          return yield* new GitCommandError({
            operation: "test.push",
            command: "git symbolic-ref",
            cwd: input.cwd,
            argumentCount: 3,
            stdoutLength: 0,
            stderrLength: 0,
            detail: "No branch.",
          });
        }
        const merge = yield* realDriver.readConfigValue(input.cwd, `branch.${branch}.merge`);
        const target = yield* realDriver.resolvePushTarget(input.cwd, {
          branch,
          hasUpstream: merge !== null,
        });
        const remoteName = target?.remoteName ?? "origin";
        const branchName = target?.branchName ?? branch;
        yield* realDriver.execute({
          operation: "test.push",
          cwd: input.cwd,
          args: ["push", "--", remoteName, `refs/heads/${branch}:refs/heads/${branchName}`],
          timeoutMs: null,
          pushes: true,
        });
        return { ...created(input.title), headBranch: branchName };
      });
    domainWithGit = Layer.mergeAll(
      domainDependencies,
      Layer.succeed(GitManager.GitManager, { ...real, createPullRequest }),
    );
  }
  const realSupport = Layer.mergeAll(
    PullRequestSyncReactor.layer,
    PullRequestWatchService.layer,
    PullRequestReviewGuideService.layer.pipe(Layer.provideMerge(PullRequestReviewGuides.layer)),
  ).pipe(Layer.provide(Layer.mergeAll(domainWithGit, layerBaseSupport)));
  const layerDependencies = Layer.mergeAll(domainWithGit, realSupport);
  const toolkit = yield* PullRequestsToolkit.pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(PullRequestsHandlers.layer).pipe(
        Layer.provide(layerDependencies),
      ),
    ),
  );
  const call = <Name extends keyof typeof PullRequestsToolkit.tools>(
    name: Name,
    params: Parameters<typeof toolkit.handle<Name>>[1],
  ) =>
    toolkit.handle(name, params).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map(
        (chunk) => chunk.at(-1)!.result as Tool.Success<(typeof PullRequestsToolkit.tools)[Name]>,
      ),
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      Effect.provide(layerDependencies),
    );
  const gitManager = yield* GitManager.GitManager.pipe(Effect.provide(layerDependencies));
  return { commands, call, gitManager };
});

const sessionClient = (onAsk: (message: string) => Effect.Effect<void>) => ({
  provide: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(
        McpSchema.McpRequestContext,
        McpSchema.McpRequestContext.of({
          clientId: 1,
          protocolVersion: "2025-06-18",
          clientCapabilities: new McpSchema.ClientCapabilities({ elicitation: {} }),
        }),
      ),
      Effect.provideService(
        McpSchema.McpServerClient,
        McpSchema.McpServerClient.of({
          clientId: 1,
          protocolVersion: "2025-06-18",
          clientCapabilities: new McpSchema.ClientCapabilities({ elicitation: {} }),
          clientInfo: { name: "agent-pull-request-guard-test", version: "1" },
          initializePayload: {
            protocolVersion: "2025-06-18",
            capabilities: { elicitation: {} },
            clientInfo: { name: "agent-pull-request-guard-test", version: "1" },
          },
          getClient: Effect.succeed({
            listRoots: () => Effect.die("unused"),
            createMessage: () => Effect.die("unused"),
            elicit: (request) =>
              onAsk(request.message).pipe(Effect.as({ action: "accept" as const, content: {} })),
          }),
        }),
      ),
    ),
});

const created = (title: string, repository = FORK_REPOSITORY) => ({
  status: "created" as const,
  url: `https://${FORK_HOST}/${repository}/pull/43`,
  number: 43,
  baseBranch: "main",
  headBranch: "tools",
  title,
});

const localStatus = (refName: string | null) =>
  Effect.succeed({
    isRepo: true,
    hasPrimaryRemote: true,
    isDefaultRef: false,
    refName: refName === null ? null : GitRefName.make(refName),
    hasWorkingTreeChanges: false,
    workingTree: { files: [], insertions: 0, deletions: 0 },
  });

const syncDetail = makeDetail({
  headBranch: GitRefName.make(SYNC_BRANCH),
  headRepositoryNameWithOwner: FORK_REPOSITORY,
});

const stackWithSync = {
  id: "stack-1",
  number: 7,
  url: `https://${FORK_HOST}/${FORK_REPOSITORY}/stacks/7`,
  base: GitRefName.make("main"),
  layers: [
    { number: 40, state: "open" as const, headBranch: GitRefName.make("layer-40"), headSha: "aaa" },
    {
      number: 41,
      state: "open" as const,
      headBranch: GitRefName.make(SYNC_BRANCH),
      headSha: "bbb",
    },
    { number: 42, state: "open" as const, headBranch: GitRefName.make("tools"), headSha: "ccc" },
  ],
};

const remoteGitResult = (stdout: string): GitVcsDriver.ExecuteGitResult => ({
  exitCode: 0 as GitVcsDriver.ExecuteGitResult["exitCode"],
  stdout,
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
});

const git = (cwd: string, args: ReadonlyArray<string>) =>
  GitVcsDriver.GitVcsDriver.pipe(
    Effect.flatMap((driver) =>
      driver.execute({ operation: "agentPullRequestGuard.test.git", cwd, args, timeoutMs: null }),
    ),
  );

const remoteHasRef = (remote: string, branch: string) =>
  GitVcsDriver.GitVcsDriver.pipe(
    Effect.flatMap((driver) =>
      driver.execute({
        operation: "agentPullRequestGuard.test.showRef",
        cwd: remote,
        args: ["--git-dir", remote, "show-ref", "--verify", `refs/heads/${branch}`],
        allowNonZeroExit: true,
        timeoutMs: null,
      }),
    ),
    Effect.map((result) => result.exitCode === 0),
  );

interface RealRepository {
  readonly cwd: string;
  readonly remote: string;
}

const withRealRepository = <A, E, R>(
  body: (repository: RealRepository) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agent-pr-guard-" });
    const cwd = path.join(root, "work");
    const remote = path.join(root, "remote.git");
    yield* git(root, ["init", "--bare", remote]);
    yield* git(root, ["init", cwd]);
    yield* git(cwd, ["config", "user.email", "test@example.invalid"]);
    yield* git(cwd, ["config", "user.name", "Test"]);
    yield* fileSystem.writeFileString(path.join(cwd, "README.md"), "test\n");
    yield* git(cwd, ["add", "README.md"]);
    yield* git(cwd, ["commit", "-m", "initial"]);
    yield* git(cwd, ["branch", "-M", "feature"]);
    yield* git(cwd, ["remote", "add", "origin", remote]);
    yield* git(cwd, ["remote", "add", "fork", `https://${FORK_HOST}/${FORK_REPOSITORY}.git`]);
    return yield* body({ cwd, remote });
  }).pipe(Effect.scoped);

it.layer(layerBaseSupport)("agent pull request guard", (it) => {
  describe("pull_request_create", () => {
    it.effect.each([SYNC_BRANCH, `WianVDM:${SYNC_BRANCH}`, `refs/heads/${SYNC_BRANCH}`])(
      "refuses the sync head %s before a push or create",
      (head) =>
        Effect.gen(function* () {
          const creates: Array<unknown> = [];
          const harness = yield* makeHarness({
            git: {
              createPullRequest: (input) =>
                Effect.sync(() => creates.push(input)).pipe(Effect.as(created(input.title))),
            },
          });
          const error = yield* harness
            .call("pull_request_create", { head, title: "Sync", body: "Merge." })
            .pipe(Effect.flip);
          expect(error).toMatchObject({ _tag: "PullRequestForgeError" });
          expect(error.message).toBe(`Branch ${SYNC_BRANCH} is an upstream merge head. ${REFUSAL}`);
          expect(creates).toEqual([]);
          expect(yield* Ref.get(harness.commands)).toEqual([]);
        }),
    );

    it.effect("reads and refuses the checked-out sync branch before a push or create", () =>
      Effect.gen(function* () {
        const creates: Array<unknown> = [];
        const harness = yield* makeHarness({
          driver: { readCurrentBranch: () => Effect.succeed(SYNC_BRANCH) },
          git: {
            localStatus: () => localStatus(SYNC_BRANCH),
            createPullRequest: (input) =>
              Effect.sync(() => creates.push(input)).pipe(Effect.as(created(input.title))),
          },
        });
        const error = yield* harness
          .call("pull_request_create", { title: "Sync", body: "Merge." })
          .pipe(Effect.flip);
        expect(error.message).toBe(`Branch ${SYNC_BRANCH} is an upstream merge head. ${REFUSAL}`);
        expect(creates).toEqual([]);
      }),
    );

    it.effect("refuses when the checked-out branch cannot be read", () =>
      Effect.gen(function* () {
        const creates: Array<unknown> = [];
        const harness = yield* makeHarness({
          driver: {
            readCurrentBranch: () =>
              Effect.fail(
                new GitCommandError({
                  operation: "test",
                  command: "git symbolic-ref",
                  cwd: "/workspace/worktree",
                  argumentCount: 3,
                  stdoutLength: 0,
                  stderrLength: 0,
                  detail: "Unreadable.",
                }),
              ),
          },
          git: {
            createPullRequest: (input) =>
              Effect.sync(() => creates.push(input)).pipe(Effect.as(created(input.title))),
          },
        });
        const error = yield* harness
          .call("pull_request_create", { title: "Sync", body: "Merge." })
          .pipe(Effect.flip);
        expect(error.message).toBe(
          "The checked-out branch could not be read. Git command failed in test (/workspace/worktree): Unreadable. Try again.",
        );
        expect(error.message).not.toContain(REFUSAL);
        expect(creates).toEqual([]);
      }),
    );

    it.effect.each([false, true])(
      "refuses a local branch whose upstream is the sync head (explicit head: %s)",
      (explicit) =>
        Effect.gen(function* () {
          const creates: Array<unknown> = [];
          const harness = yield* makeHarness({
            driver: {
              readCurrentBranch: () => Effect.succeed("x"),
              readConfigValue: (_cwd, key) =>
                Effect.succeed(
                  key === "branch.x.remote"
                    ? "origin"
                    : key === "branch.x.merge"
                      ? `refs/heads/${SYNC_BRANCH}`
                      : null,
                ),
            },
            git: {
              localStatus: () => localStatus("x"),
              createPullRequest: (input) =>
                Effect.sync(() => creates.push(input)).pipe(Effect.as(created(input.title))),
            },
          });
          const error = yield* harness
            .call("pull_request_create", {
              ...(explicit ? { head: "x" } : {}),
              title: "Sync",
              body: "Merge.",
            })
            .pipe(Effect.flip);
          expect(error.message).toBe(`Branch ${SYNC_BRANCH} is an upstream merge head. ${REFUSAL}`);
          expect(creates).toEqual([]);
        }),
    );

    it.effect("refuses a sync head when the repository identity is unresolved", () =>
      Effect.gen(function* () {
        const creates: Array<unknown> = [];
        const harness = yield* makeHarness({
          project: { ...makeProject(), repositoryIdentity: null },
          git: {
            createPullRequest: (input) =>
              Effect.sync(() => creates.push(input)).pipe(Effect.as(created(input.title))),
          },
        });
        const error = yield* harness
          .call("pull_request_create", { head: SYNC_BRANCH, title: "Sync", body: "Merge." })
          .pipe(Effect.flip);
        expect(error.message).toBe(`Branch ${SYNC_BRANCH} is an upstream merge head. ${REFUSAL}`);
        expect(creates).toEqual([]);
      }),
    );

    it.effect("allows an ordinary head while the repository identity is unresolved", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          project: { ...makeProject(), repositoryIdentity: null },
          git: {
            createPullRequest: (input) => Effect.succeed(created(input.title)),
          },
        });
        const result = yield* harness.call("pull_request_create", {
          head: "feature",
          title: "Ordinary",
          body: "Ordinary.",
        });
        expect(result).toMatchObject({ number: 43, created: true });
      }),
    );

    it.effect("checks the checkout's fork remotes instead of the project identity", () =>
      withRealRepository(({ cwd, remote }) =>
        Effect.gen(function* () {
          yield* git(cwd, ["checkout", "-b", SYNC_BRANCH]);
          const harness = yield* makeHarness({
            project: makeProject(false),
            realGit: true,
            pushOnly: true,
            thread: { ...makeThread(), worktreePath: cwd },
          });
          const error = yield* harness
            .call("pull_request_create", { title: "Sync", body: "Merge." })
            .pipe(Effect.flip);
          expect(error.message).toBe(`Branch ${SYNC_BRANCH} is an upstream merge head. ${REFUSAL}`);
          expect(yield* remoteHasRef(remote, SYNC_BRANCH)).toBe(false);
        }),
      ),
    );

    it.effect.each(["remote prefix", "push remote", "owner prefix"] as const)(
      "refuses every publish spelling of a sync head: %s",
      (kind) =>
        withRealRepository(({ cwd, remote }) =>
          Effect.gen(function* () {
            let head: string | undefined;
            if (kind === "owner prefix") {
              yield* git(cwd, ["config", "branch.other:x.remote", "origin"]);
              yield* git(cwd, ["config", "branch.other:x.merge", `refs/heads/${SYNC_BRANCH}`]);
              head = "other:x";
            } else {
              const remoteName = kind === "remote prefix" ? "origin" : "publish";
              const branch = `${remoteName}/${SYNC_BRANCH}`;
              if (kind === "push remote") yield* git(cwd, ["remote", "add", "publish", remote]);
              yield* git(cwd, ["checkout", "-b", branch]);
              if (kind === "push remote") {
                yield* git(cwd, ["config", `branch.${branch}.pushRemote`, "publish"]);
              }
            }
            const harness = yield* makeHarness({
              realGit: true,
              pushOnly: true,
              thread: { ...makeThread(), worktreePath: cwd },
            });
            const error = yield* harness
              .call("pull_request_create", {
                ...(head === undefined ? {} : { head }),
                title: "Sync",
                body: "Merge.",
              })
              .pipe(Effect.flip);
            expect(error.message).toBe(
              `Branch ${SYNC_BRANCH} is an upstream merge head. ${REFUSAL}`,
            );
            expect(yield* remoteHasRef(remote, SYNC_BRANCH)).toBe(false);
          }),
        ),
    );

    it.effect.each([
      "git@github-work:WianVDM/t3code.git",
      "ssh://git@ssh.github.com:443/WianVDM/t3code.git",
    ])("recognises the fork through SSH remote spelling %s", (remoteUrl) =>
      withRealRepository(({ cwd, remote }) =>
        Effect.gen(function* () {
          yield* git(cwd, ["remote", "set-url", "fork", remoteUrl]);
          yield* git(cwd, ["checkout", "-b", SYNC_BRANCH]);
          const harness = yield* makeHarness({
            realGit: true,
            pushOnly: true,
            thread: { ...makeThread(), worktreePath: cwd },
          });
          const error = yield* harness
            .call("pull_request_create", { title: "Sync", body: "Merge." })
            .pipe(Effect.flip);
          expect(error.message).toBe(`Branch ${SYNC_BRANCH} is an upstream merge head. ${REFUSAL}`);
          expect(yield* remoteHasRef(remote, SYNC_BRANCH)).toBe(false);
        }),
      ),
    );

    it.effect("strips any existing remote prefix when the upstream is deleted", () =>
      withRealRepository(({ cwd, remote }) =>
        Effect.gen(function* () {
          const branch = `origin/${SYNC_BRANCH}`;
          yield* git(cwd, ["checkout", "-b", branch]);
          yield* git(cwd, ["config", `branch.${branch}.remote`, "origin"]);
          yield* git(cwd, ["config", `branch.${branch}.merge`, "refs/heads/gone"]);
          const harness = yield* makeHarness({
            realGit: true,
            pushOnly: true,
            thread: { ...makeThread(), worktreePath: cwd },
          });
          const error = yield* harness
            .call("pull_request_create", { title: "Sync", body: "Merge." })
            .pipe(Effect.flip);
          expect(error.message).toBe(`Branch ${SYNC_BRANCH} is an upstream merge head. ${REFUSAL}`);
          expect(yield* remoteHasRef(remote, SYNC_BRANCH)).toBe(false);
        }),
      ),
    );

    it.effect("judges the branch again after the hook question waits", () =>
      Effect.gen(function* () {
        let branch = "feature";
        const attempts: Array<unknown> = [];
        const harness = yield* makeHarness({
          thread: { ...makeThread(), runtimeMode: "auto-accept-edits" },
          driver: { readCurrentBranch: () => Effect.sync(() => branch) },
          git: {
            createPullRequest: (input) =>
              Effect.suspend(() => {
                attempts.push(input.pushHooks);
                if (input.pushHooks !== undefined && input.pushHooks !== "off") {
                  return input.pushHooks.approvedDigest === "digest-1"
                    ? Effect.succeed(created(input.title))
                    : Effect.fail(
                        new GitManager.GitPushHooksUnapprovedError({
                          branch: "feature",
                          files: [],
                          commands: [],
                          digest: "digest-1",
                        }),
                      );
                }
                return Effect.succeed(created(input.title));
              }),
          },
        });
        const client = sessionClient(() => Effect.sync(() => void (branch = SYNC_BRANCH)));
        const error = yield* harness
          .call("pull_request_create", { title: "Sync", body: "Merge." })
          .pipe(client.provide, Effect.flip);
        expect(error.message).toBe(`Branch ${SYNC_BRANCH} is an upstream merge head. ${REFUSAL}`);
        expect(attempts).toHaveLength(1);
      }),
    );

    it.effect.each(["url", "pushurl"] as const)(
      "reads the stored remote %s behind insteadOf",
      (kind) =>
        withRealRepository(({ cwd, remote }) =>
          Effect.gen(function* () {
            const forkUrl = `https://${FORK_HOST}/${FORK_REPOSITORY}.git`;
            if (kind === "pushurl") {
              yield* git(cwd, ["remote", "set-url", "fork", remote]);
              yield* git(cwd, ["config", "remote.fork.pushurl", forkUrl]);
            }
            yield* git(cwd, ["config", `url.${remote}.insteadOf`, forkUrl]);
            yield* git(cwd, ["checkout", "-b", SYNC_BRANCH]);
            const harness = yield* makeHarness({
              realGit: true,
              pushOnly: true,
              thread: { ...makeThread(), worktreePath: cwd },
            });
            const error = yield* harness
              .call("pull_request_create", { title: "Sync", body: "Merge." })
              .pipe(Effect.flip);
            expect(error.message).toBe(
              `Branch ${SYNC_BRANCH} is an upstream merge head. ${REFUSAL}`,
            );
            expect(yield* remoteHasRef(remote, SYNC_BRANCH)).toBe(false);
          }),
        ),
    );

    it.effect("reads the current branch from git instead of GitManager's cache", () =>
      withRealRepository(({ cwd, remote }) =>
        Effect.gen(function* () {
          const harness = yield* makeHarness({
            realGit: true,
            pushOnly: true,
            thread: { ...makeThread(), worktreePath: cwd },
          });
          yield* harness.gitManager.localStatus({ cwd }, { includeBranchChanges: false });
          yield* git(cwd, ["checkout", "-b", SYNC_BRANCH]);
          const error = yield* harness
            .call("pull_request_create", { title: "Sync", body: "Merge." })
            .pipe(Effect.flip);
          expect(error.message).toBe(`Branch ${SYNC_BRANCH} is an upstream merge head. ${REFUSAL}`);
          expect(yield* remoteHasRef(remote, SYNC_BRANCH)).toBe(false);
        }),
      ),
    );

    it.effect("leaves the same branch name in another repository alone", () =>
      Effect.gen(function* () {
        const creates: Array<unknown> = [];
        const harness = yield* makeHarness({
          project: makeProject(false),
          driver: {
            execute: (input) =>
              input.args[0] === "remote" && input.args[1] === "-v"
                ? Effect.succeed(
                    remoteGitResult("origin\thttps://github.com/acme/web.git (fetch)\n"),
                  )
                : input.args[0] === "config"
                  ? Effect.succeed({
                      ...remoteGitResult(""),
                      exitCode: 1 as GitVcsDriver.ExecuteGitResult["exitCode"],
                    })
                  : Effect.die("unexpected git call"),
          },
          git: {
            createPullRequest: (input) =>
              Effect.sync(() => creates.push(input)).pipe(
                Effect.as(created(input.title, "acme/web")),
              ),
          },
        });
        const result = yield* harness.call("pull_request_create", {
          head: SYNC_BRANCH,
          title: "Ordinary",
          body: "Ordinary.",
        });
        expect(result).toMatchObject({ number: 43, repository: "acme/web", created: true });
        expect(creates).toHaveLength(1);
      }),
    );
  });

  describe("pull_request_merge", () => {
    it.effect.each([{ auto: false }, { auto: true }])(
      "refuses a sync pull request before a plain or auto merge: %j",
      ({ auto }) =>
        Effect.gen(function* () {
          const actions: Array<PullRequestActionInput> = [];
          const reads: Array<PullRequestRef> = [];
          const harness = yield* makeHarness({
            pullRequests: {
              detail: (input) => Effect.sync(() => reads.push(input)).pipe(Effect.as(syncDetail)),
              runAction: recordAction(actions),
            },
          });
          const error = yield* harness
            .call("pull_request_merge", { expectedHeadSha: "abc123", auto })
            .pipe(Effect.flip);
          expect(error.message).toBe(`Pull request #42 is an upstream merge. ${REFUSAL}`);
          expect(reads).toMatchObject([{ number: 42, allowStale: false }]);
          expect(actions).toEqual([]);
        }),
    );

    it.effect("refuses a stack with the sync pull request in the middle", () =>
      Effect.gen(function* () {
        const actions: Array<PullRequestActionInput> = [];
        const harness = yield* makeHarness({
          pullRequests: {
            detail: () => Effect.succeed(makeDetail()),
            stack: (_input, options) =>
              options?.bypassCache === true
                ? Effect.succeed(stackWithSync)
                : Effect.die("stale stack"),
            runAction: recordAction(actions),
          },
        });
        const error = yield* harness
          .call("pull_request_merge", { expectedHeadSha: "abc123", stack: true })
          .pipe(Effect.flip);
        expect(error.message).toBe(`Pull request #41 is an upstream merge. ${REFUSAL}`);
        expect(actions).toEqual([]);
      }),
    );

    it.effect("refuses a plain merge on a host where it lands the stack", () =>
      Effect.gen(function* () {
        const actions: Array<PullRequestActionInput> = [];
        const harness = yield* makeHarness({
          pullRequests: {
            detail: () => Effect.succeed(makeDetail()),
            mergeLandsStack: () => Effect.succeed(true),
            stack: (_input, options) =>
              options?.bypassCache === true
                ? Effect.succeed(stackWithSync)
                : Effect.die("stale stack"),
            runAction: recordAction(actions),
          },
        });
        const error = yield* harness
          .call("pull_request_merge", { expectedHeadSha: "abc123" })
          .pipe(Effect.flip);
        expect(error.message).toBe(`Pull request #41 is an upstream merge. ${REFUSAL}`);
        expect(actions).toEqual([]);
      }),
    );

    it.effect("treats a queued sync layer as one the merge would land", () =>
      Effect.gen(function* () {
        const actions: Array<PullRequestActionInput> = [];
        const queued = {
          ...stackWithSync,
          layers: stackWithSync.layers.map((layer) =>
            layer.number === 41
              ? {
                  ...layer,
                  state: "queued" as unknown as PullRequestStack["layers"][number]["state"],
                }
              : layer,
          ),
        };
        const harness = yield* makeHarness({
          pullRequests: {
            detail: () => Effect.succeed(makeDetail()),
            stack: () => Effect.succeed(queued),
            runAction: recordAction(actions),
          },
        });
        const error = yield* harness
          .call("pull_request_merge", { expectedHeadSha: "abc123", stack: true })
          .pipe(Effect.flip);
        expect(error.message).toBe(`Pull request #41 is an upstream merge. ${REFUSAL}`);
        expect(actions).toEqual([]);
      }),
    );

    it.effect("invalidates the cached detail before judging the sync head", () =>
      Effect.gen(function* () {
        let invalidations = 0;
        const harness = yield* makeHarness({
          pullRequests: {
            invalidate: () => Effect.sync(() => invalidations++),
            detail: () => Effect.succeed(syncDetail),
          },
        });
        const error = yield* harness
          .call("pull_request_merge", { expectedHeadSha: "abc123" })
          .pipe(Effect.flip);
        expect(error.message).toBe(`Pull request #42 is an upstream merge. ${REFUSAL}`);
        expect(invalidations).toBe(1);
      }),
    );

    it.effect("checks a native stack that appears only after linkStack", () =>
      Effect.gen(function* () {
        const actions: Array<PullRequestActionInput> = [];
        const answers = [null, stackWithSync, stackWithSync];
        let links = 0;
        const harness = yield* makeHarness({
          pullRequests: {
            detail: () => Effect.succeed(makeDetail()),
            stack: () => Effect.succeed(answers.shift() as PullRequestStack | null),
            linkStack: () => Effect.sync(() => links++).pipe(Effect.as(stackWithSync)),
            runAction: recordAction(actions),
          },
        });
        const error = yield* harness
          .call("pull_request_merge", { expectedHeadSha: "abc123", stack: true })
          .pipe(Effect.flip);
        expect(error.message).toBe(`Pull request #41 is an upstream merge. ${REFUSAL}`);
        expect(links).toBe(1);
        expect(actions).toEqual([]);
      }),
    );

    it.effect("keeps the host's not-found error for a missing pull request", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          pullRequests: {
            detail: () =>
              Effect.fail(
                new PullRequestOperationError({
                  operation: "detail",
                  detail: "No such pull request.",
                  reason: "not-found",
                }),
              ),
          },
        });
        const error = yield* harness
          .call("pull_request_merge", { expectedHeadSha: "abc123" })
          .pipe(Effect.flip);
        expect(error.message).toBe("Pull request operation detail failed: No such pull request.");
        expect(error.message).not.toContain(REFUSAL);
      }),
    );

    it.effect("refuses when the fresh target head cannot be read", () =>
      Effect.gen(function* () {
        const actions: Array<PullRequestActionInput> = [];
        const harness = yield* makeHarness({
          pullRequests: {
            detail: () =>
              Effect.fail(
                new PullRequestOperationError({ operation: "detail", detail: "Unreadable." }),
              ),
            runAction: recordAction(actions),
          },
        });
        const error = yield* harness
          .call("pull_request_merge", { expectedHeadSha: "abc123" })
          .pipe(Effect.flip);
        expect(error.message).toBe(
          "Pull request #42's head could not be read. Pull request operation detail failed: Unreadable. Try again.",
        );
        expect(error.message).not.toContain(REFUSAL);
        expect(actions).toEqual([]);
      }),
    );

    it.effect("uses the fresh target and stack heads, not a stale cache", () =>
      Effect.gen(function* () {
        const actions: Array<PullRequestActionInput> = [];
        const harness = yield* makeHarness({
          pullRequests: {
            detail: (input) =>
              Effect.succeed(input.allowStale === false ? syncDetail : makeDetail()),
            runAction: recordAction(actions),
          },
        });
        const error = yield* harness
          .call("pull_request_merge", { expectedHeadSha: "abc123" })
          .pipe(Effect.flip);
        expect(error.message).toBe(`Pull request #42 is an upstream merge. ${REFUSAL}`);
        expect(actions).toEqual([]);
      }),
    );

    it.effect("allows an ordinary fork merge with one fresh detail read and no extra write", () =>
      Effect.gen(function* () {
        const calls: Array<string> = [];
        const actions: Array<PullRequestActionInput> = [];
        const harness = yield* makeHarness({
          pullRequests: {
            detail: (input) =>
              Effect.sync(() => calls.push(`detail:${input.allowStale}`)).pipe(
                Effect.as(makeDetail()),
              ),
            mergeLandsStack: () =>
              Effect.sync(() => {
                calls.push("lands:false");
                return false;
              }),
            runAction: (input) =>
              Effect.sync(() => {
                calls.push("merge");
                actions.push(input);
                return undefined;
              }),
            summary: () =>
              Effect.sync(() => void calls.push("summary")).pipe(
                Effect.as(makeSummary({ state: "merged" })),
              ),
          },
        });
        const result = yield* harness.call("pull_request_merge", { expectedHeadSha: "abc123" });
        expect(result).toMatchObject({ number: 42, state: "merged" });
        expect(calls).toEqual(["detail:false", "lands:false", "merge", "summary"]);
        expect(actions).toHaveLength(1);
      }),
    );

    it.effect("checks a fresh stack before pinning an ordinary native stack merge", () =>
      Effect.gen(function* () {
        let stackReads = 0;
        const actions: Array<PullRequestActionInput> = [];
        const ordinaryStack = {
          ...stackWithSync,
          layers: stackWithSync.layers.map((layer) =>
            layer.number === 41 ? { ...layer, headBranch: GitRefName.make("layer-41") } : layer,
          ),
        };
        const harness = yield* makeHarness({
          pullRequests: {
            detail: () => Effect.succeed(makeDetail()),
            stack: (_input, options) =>
              options?.bypassCache === true
                ? Effect.sync(() => stackReads++).pipe(Effect.as(ordinaryStack))
                : Effect.die("stale stack"),
            runAction: recordAction(actions),
          },
        });
        yield* harness.call("pull_request_merge", { expectedHeadSha: "abc123", stack: true });
        expect(stackReads).toBe(2);
        expect(actions).toMatchObject([
          {
            action: "merge",
            expectedStackHeads: [
              { number: 40, headSha: "aaa" },
              { number: 41, headSha: "bbb" },
              { number: 42, headSha: "abc123" },
            ],
          },
        ]);
      }),
    );

    it.effect("allows another repository's sync-named head without a new host read", () =>
      Effect.gen(function* () {
        let details = 0;
        const actions: Array<PullRequestActionInput> = [];
        const harness = yield* makeHarness({
          thread: makeThread([], "acme/web"),
          pullRequests: {
            detail: () => Effect.sync(() => details++).pipe(Effect.as(syncDetail)),
            runAction: recordAction(actions),
            summary: () => Effect.succeed(makeSummary({ state: "merged", repository: "acme/web" })),
          },
        });
        const result = yield* harness.call("pull_request_merge", { expectedHeadSha: "abc123" });
        expect(result).toMatchObject({ repository: "acme/web", state: "merged" });
        expect(details).toBe(0);
        expect(actions).toHaveLength(1);
      }),
    );

    it.effect("allows a sync-named branch when the host names another canonical repository", () =>
      Effect.gen(function* () {
        const actions: Array<PullRequestActionInput> = [];
        const harness = yield* makeHarness({
          pullRequests: {
            detail: () =>
              Effect.succeed(
                makeDetail({
                  headBranch: GitRefName.make(SYNC_BRANCH),
                  headRepositoryNameWithOwner: "another/t3code",
                  repository: "another/t3code",
                  url: "https://github.com/another/t3code/pull/42",
                }),
              ),
            runAction: recordAction(actions),
          },
        });
        yield* harness.call("pull_request_merge", { expectedHeadSha: "abc123" });
        expect(actions).toHaveLength(1);
      }),
    );
  });
});
