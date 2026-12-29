import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  IssueTrackerKind,
  type OrchestrationProjectShell,
  ProjectId,
  type RepositoryIdentity,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import { FORK_HOST, FORK_REPOSITORY } from "@t3tools/plusplus/forkRepository";
import type {
  IssueTrackerApi,
  TrackerIssueDetail,
} from "@t3tools/source-control-core/server/IssueTracker";
import type { ProviderChangeRequestDetail } from "@t3tools/source-control-core/server/PullRequestProvider";
import { fakePullRequestProvider } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { makePullRequestServiceHarness } from "../../testkit/PullRequestServiceHarness.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as IssueTrackerRegistry from "../issue/IssueTrackerRegistry.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { StepReferences } from "./runReferences.ts";
import * as WorkflowForge from "./WorkflowForge.ts";
import type { ReferenceInput } from "./WorkflowStore.ts";
import { PullRequestProviderError } from "@t3tools/source-control-core/server/PullRequestProvider";

const projectId = ProjectId.make("project-1");
const TIMESTAMP = "2026-07-01T00:00:00.000Z";

const ME_APP: RepositoryIdentity = {
  canonicalKey: "github.com/me/app",
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: "https://github.com/Me/App.git",
  },
  provider: SourceControlProviderKind.make("github"),
  displayName: "Me/App",
  owner: "Me",
  name: "App",
};

const makeProject = (workspaceRoot: string): OrchestrationProjectShell => ({
  id: projectId,
  title: "App",
  workspaceRoot,
  repositoryIdentity: ME_APP,
  defaultModelSelection: null,
  scripts: [],
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
});

const changeRequestDetail: ProviderChangeRequestDetail = {
  number: 7,
  title: "Minutes wrap at the hour",
  url: "https://github.com/Me/App/pull/7",
  author: null,
  body: "",
  baseBranch: "main",
  headBranch: "fix/minutes",
  headSha: "1".repeat(40),
  state: "merged",
  isDraft: false,
  mergeability: "mergeable",
  additions: 1,
  deletions: 1,
  changedFiles: 1,
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
  mergedAt: TIMESTAMP,
  closedAt: null,
  reviewRequestLogins: [],
  reviewers: [],
  labels: [],
  checks: [],
  mergeCapabilities: { merge: true, squash: false, rebase: false },
  viewerPermissions: {
    actions: ["merge"],
    comment: true,
    resolve: true,
    verdicts: ["comment"],
    requestReviewers: false,
  },
};

const issueDetail = (key: string): TrackerIssueDetail => ({
  key,
  displayKey: `#${key}`,
  title: `Issue ${key}`,
  url: `https://github.com/me/app/issues/${key}`,
  author: null,
  state: { category: "open", name: "open" },
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
  closedAt: null,
  assignees: [],
  labels: [],
  commentCount: 0,
  body: "",
  viewer: "me",
  viewerPermissions: { setState: true, comment: true, edit: true, labels: true, assignees: true },
  states: [],
  comments: [],
  commentsCursor: null,
  events: [],
  linkedPullRequests: [],
});

const fakeGithubTracker: IssueTrackerApi = {
  kind: IssueTrackerKind.make("github"),
  capabilities: {
    create: true,
    edit: true,
    comment: true,
    labels: true,
    assignees: true,
    reactions: false,
    templates: false,
    linkedPullRequests: true,
    events: true,
    search: true,
  },
  getViewer: () => Effect.succeed("me"),
  listIssues: () => Effect.succeed({ items: [], nextCursor: null }),
  getIssue: (input) => Effect.succeed(issueDetail(input.key)),
  getComments: () => Effect.succeed({ comments: [], nextCursor: null }),
  comment: () => Effect.void,
  update: () => Effect.void,
  setState: () => Effect.void,
};

const makeForge = (
  workspaceRoot: string,
  options: {
    readonly detail?: ProviderChangeRequestDetail;
    readonly actions?: Array<string>;
    readonly identity?: RepositoryIdentity;
    readonly reads?: Array<string>;
    readonly readError?: PullRequestProviderError;
  } = {},
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const prHarness = yield* makePullRequestServiceHarness({
        projects: [
          {
            ...makeProject(workspaceRoot),
            repositoryIdentity: options.identity ?? ME_APP,
          },
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            getChangeRequest: (input) =>
              Effect.suspend(() => {
                options.reads?.push(input.repository);
                return options.readError === undefined
                  ? Effect.succeed(options.detail ?? changeRequestDetail)
                  : Effect.fail(options.readError);
              }),
            runAction: (input) => Effect.sync(() => void options.actions?.push(input.action)),
          }),
        ],
      });
      const projectServiceLayer = Layer.succeed(
        ProjectService.ProjectService,
        prHarness.projectService,
      );
      const issueServiceLayer = IssueService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IssueTrackerBindings.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
            Layer.succeed(
              IssueTrackerRegistry.IssueTrackerRegistry,
              IssueTrackerRegistry.fromTrackers([fakeGithubTracker]),
            ),
            projectServiceLayer,
            Layer.succeed(
              RepositoryIdentityResolver.RepositoryIdentityResolver,
              RepositoryIdentityResolver.RepositoryIdentityResolver.of({
                resolve: () => Effect.succeed(null),
              }),
            ),
          ),
        ),
      );
      return WorkflowForge.layer.pipe(
        Layer.provide(Layer.mergeAll(issueServiceLayer, prHarness.layer, projectServiceLayer)),
      );
    }),
  );

const syncChangeRequest: ProviderChangeRequestDetail = {
  ...changeRequestDetail,
  state: "open",
  headBranch: "sync/upstream-v1.2.3",
  headRepositoryNameWithOwner: FORK_REPOSITORY,
  url: `https://${FORK_HOST}/${FORK_REPOSITORY}/pull/7`,
};

it.effect.each(["merge", "enable-auto-merge"] as const)(
  "refuses to %s an upstream merge pull request through a workflow",
  (action) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-workflow-forge-" });
      const actions: Array<string> = [];
      const error = yield* Effect.gen(function* () {
        const { pullRequests } = yield* WorkflowForge.WorkflowForge;
        return yield* pullRequests.act(
          { project: workspaceRoot, url: syncChangeRequest.url },
          action,
        );
      }).pipe(
        Effect.flip,
        Effect.provide(makeForge(workspaceRoot, { detail: syncChangeRequest, actions })),
      );
      assert.strictEqual(error._tag, "WorkflowForgeError");
      assert.strictEqual(
        error.message,
        "Pull request #7 is an upstream merge. Only you can do this, on the merge page.",
      );
      assert.deepStrictEqual(actions, []);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

const forkIdentity: RepositoryIdentity = {
  ...ME_APP,
  canonicalKey: `github.com/${FORK_REPOSITORY}`,
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: `https://github.com/${FORK_REPOSITORY}.git`,
  },
  displayName: FORK_REPOSITORY,
  owner: "WianVDM",
  name: "t3code",
};

it.effect.each(
  [
    { name: "hostless", host: undefined, repository: FORK_REPOSITORY },
    { name: "padded", host: " GitHub.COM ", repository: ` ${FORK_REPOSITORY} ` },
    { name: "differently cased", host: "GitHub.com", repository: FORK_REPOSITORY.toUpperCase() },
  ].flatMap((reference) =>
    (["merge", "enable-auto-merge"] as const).map((action) => ({ reference, action })),
  ),
)("normalises the $reference.name reference before workflow $action", ({ reference, action }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-workflow-forge-" });
    const actions: Array<string> = [];
    const error = yield* Effect.gen(function* () {
      const { pullRequests } = yield* WorkflowForge.WorkflowForge;
      return yield* pullRequests.act(
        {
          projectId,
          repository: reference.repository,
          number: 7,
          // The service accepts a missing host although PullRequestAddress marks it required.
          host: reference.host as string,
        },
        action,
      );
    }).pipe(
      Effect.flip,
      Effect.provide(
        makeForge(workspaceRoot, {
          detail: syncChangeRequest,
          actions,
          identity: forkIdentity,
        }),
      ),
    );
    assert.strictEqual(error._tag, "WorkflowForgeError");
    assert.strictEqual(
      error.message,
      "Pull request #7 is an upstream merge. Only you can do this, on the merge page.",
    );
    assert.deepStrictEqual(actions, []);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect.each([
  `${FORK_REPOSITORY}/`,
  "WianVDM//t3code",
  `github.com/${FORK_REPOSITORY}`,
  `${FORK_REPOSITORY}.git`,
])("judges the host answer rather than the repository spelling %s", (repository) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-workflow-forge-" });
    const error = yield* Effect.gen(function* () {
      const { pullRequests } = yield* WorkflowForge.WorkflowForge;
      return yield* pullRequests.act(
        { projectId, host: "github.com", repository, number: 7 },
        "merge",
      );
    }).pipe(
      Effect.flip,
      Effect.provide(
        makeForge(workspaceRoot, { detail: syncChangeRequest, identity: forkIdentity }),
      ),
    );
    assert.strictEqual(
      error.message,
      "Pull request #7 is an upstream merge. Only you can do this, on the merge page.",
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("reads a sync head on an unknown host before refusing it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-workflow-forge-" });
    const error = yield* Effect.gen(function* () {
      const { pullRequests } = yield* WorkflowForge.WorkflowForge;
      return yield* pullRequests.act(
        {
          projectId,
          host: "git.example.com",
          repository: FORK_REPOSITORY,
          number: 7,
        },
        "merge",
      );
    }).pipe(
      Effect.flip,
      Effect.provide(
        makeForge(workspaceRoot, {
          detail: syncChangeRequest,
          identity: {
            ...forkIdentity,
            canonicalKey: `git.example.com/${FORK_REPOSITORY}`,
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: `https://git.example.com/${FORK_REPOSITORY}.git`,
            },
          },
        }),
      ),
    );
    assert.strictEqual(
      error.message,
      "Pull request #7 is an upstream merge. Only you can do this, on the merge page.",
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("keeps the workflow not-found text after the guard reads", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-workflow-forge-" });
    const error = yield* Effect.gen(function* () {
      const { pullRequests } = yield* WorkflowForge.WorkflowForge;
      return yield* pullRequests.act(
        { projectId, host: "github.com", repository: FORK_REPOSITORY, number: 7 },
        "merge",
      );
    }).pipe(
      Effect.flip,
      Effect.provide(
        makeForge(workspaceRoot, {
          identity: forkIdentity,
          readError: new PullRequestProviderError({
            provider: SourceControlProviderKind.make("github"),
            operation: "detail",
            detail: "Missing.",
            reason: "not-found",
          }),
        }),
      ),
    );
    assert.strictEqual(error.message, "Could not merge the pull request");
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("adds a guard read only for the fork, not another owner or repository", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-workflow-forge-" });
    const reads: Array<string> = [];
    const ordinary = (owner: string): ProviderChangeRequestDetail => ({
      ...changeRequestDetail,
      state: "open",
      url: `https://github.com/${owner}/t3code/pull/7`,
    });
    yield* Effect.gen(function* () {
      const { pullRequests } = yield* WorkflowForge.WorkflowForge;
      yield* pullRequests.act(
        { projectId, host: "github.com", repository: FORK_REPOSITORY, number: 7 },
        "merge",
      );
      yield* pullRequests.act(
        { projectId, host: "github.com", repository: "another/t3code", number: 7 },
        "merge",
      );
    }).pipe(
      Effect.provide(
        makeForge(workspaceRoot, { reads, detail: ordinary("another"), identity: forkIdentity }),
      ),
    );
    assert.deepStrictEqual(reads, [FORK_REPOSITORY, FORK_REPOSITORY, "another/t3code"]);
    yield* Effect.gen(function* () {
      const { pullRequests } = yield* WorkflowForge.WorkflowForge;
      yield* pullRequests.act(
        { projectId, host: "github.com", repository: "me/app", number: 7 },
        "merge",
      );
    }).pipe(Effect.provide(makeForge(workspaceRoot, { reads })));
    assert.deepStrictEqual(reads, [FORK_REPOSITORY, FORK_REPOSITORY, "another/t3code", "Me/App"]);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("allows an enterprise host and another repository", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-workflow-forge-" });
    const enterpriseIdentity: RepositoryIdentity = {
      ...forkIdentity,
      canonicalKey: "github.enterprise.example/wianvdm/t3code",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.enterprise.example/wianvdm/t3code.git",
      },
    };
    const actions: Array<string> = [];
    yield* Effect.gen(function* () {
      const { pullRequests } = yield* WorkflowForge.WorkflowForge;
      yield* pullRequests.act(
        {
          projectId,
          host: "github.enterprise.example",
          repository: FORK_REPOSITORY,
          number: 7,
        },
        "merge",
      );
    }).pipe(Effect.provide(makeForge(workspaceRoot, { actions, identity: enterpriseIdentity })));
    yield* Effect.gen(function* () {
      const { pullRequests } = yield* WorkflowForge.WorkflowForge;
      yield* pullRequests.act(
        { projectId, host: "github.com", repository: "me/app", number: 7 },
        "merge",
      );
    }).pipe(Effect.provide(makeForge(workspaceRoot, { actions })));
    assert.deepStrictEqual(actions, ["merge", "merge"]);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("keeps ready, close and an ordinary pull request merge unchanged", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-workflow-forge-" });
    const actions: Array<string> = [];
    yield* Effect.gen(function* () {
      const { pullRequests } = yield* WorkflowForge.WorkflowForge;
      yield* pullRequests.act({ project: workspaceRoot, url: syncChangeRequest.url }, "ready");
      yield* pullRequests.act({ project: workspaceRoot, url: syncChangeRequest.url }, "close");
    }).pipe(Effect.provide(makeForge(workspaceRoot, { detail: syncChangeRequest, actions })));
    yield* Effect.gen(function* () {
      const { pullRequests } = yield* WorkflowForge.WorkflowForge;
      yield* pullRequests.act({ project: workspaceRoot, url: changeRequestDetail.url }, "merge");
    }).pipe(Effect.provide(makeForge(workspaceRoot, { actions })));
    assert.deepStrictEqual(actions, ["ready", "close", "merge"]);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("what a step does through the forge is kept against it, one key per thing", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-workflow-forge-" });
    yield* Effect.gen(function* () {
      const { issues, pullRequests } = yield* WorkflowForge.WorkflowForge;
      const noted: Array<ReferenceInput> = [];
      const inStep = Context.make(StepReferences, {
        note: (reference) => Effect.sync(() => void noted.push(reference)),
      });
      const issue = {
        projectId,
        tracker: IssueTrackerKind.make("github"),
        host: "github.com",
        scope: "me/app",
        key: "3",
      };
      yield* Effect.provideContext(
        Effect.all([
          // By its address, then as a listing names it: the same pull request either way.
          pullRequests.act(
            { project: workspaceRoot, url: "https://github.com/Me/App/pull/7" },
            "merge",
          ),
          pullRequests.read({ projectId, host: "github.com", repository: "me/app", number: 7 }),
          issues.comment(issue, "Looking at it."),
        ]),
        inStep,
      );
      // Outside a step nothing is kept.
      yield* issues.comment(issue, "Again.");
      assert.deepStrictEqual(
        noted.map(({ kind, key, title, state }) => ({ kind, key, title, state })),
        [
          { kind: "pullRequest", key: noted[1]!.key, title: "", state: undefined },
          {
            kind: "pullRequest",
            key: '["github.com","me/app",7]',
            title: "Minutes wrap at the hour",
            state: "merged",
          },
          {
            kind: "issue",
            key: '["github","github.com","me/app","3"]',
            title: "",
            state: undefined,
          },
        ],
      );
      assert.deepStrictEqual(noted[1]!.address, {
        projectId,
        host: "github.com",
        repository: "me/app",
        number: 7,
      });
    }).pipe(Effect.provide(makeForge(workspaceRoot)));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
