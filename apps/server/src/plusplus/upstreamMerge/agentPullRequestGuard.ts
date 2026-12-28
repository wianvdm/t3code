import type {
  OrchestrationProjectShell,
  PullRequestDetail,
  PullRequestRef,
  PullRequestStack,
} from "@t3tools/contracts";
import { FORK_HOST, FORK_REPOSITORY } from "@t3tools/plusplus/forkRepository";
import * as Effect from "effect/Effect";

import {
  extractBranchNameFromRemoteRef,
  GitManager,
  GitVcsDriver,
  PullRequestForgeError,
  PullRequestService,
} from "../facade.mcp.ts";

const REFUSAL = "Only you can do this, on the merge page.";
const SYNC_PREFIX = "sync/upstream-";
const FORK_OWNER = FORK_REPOSITORY.split("/")[0]!.toLowerCase();
const FORK_KEY = `${FORK_HOST}/${FORK_REPOSITORY}`.toLowerCase();

const refusal = (detail: string) => new PullRequestForgeError({ detail: `${detail} ${REFUSAL}` });
const isSyncBranch = (branch: string) => branch.startsWith(SYNC_PREFIX);
const isForkRepository = (repository: string) =>
  repository.toLowerCase() === FORK_REPOSITORY.toLowerCase();

const isForkProject = (project: OrchestrationProjectShell) => {
  const identity = project.repositoryIdentity;
  return [identity?.canonicalKey, identity?.origin?.canonicalKey].some(
    (key) => key?.toLowerCase() === FORK_KEY,
  );
};

const isForkPullRequest = (ref: PullRequestRef) =>
  ref.host?.toLowerCase() === FORK_HOST && isForkRepository(ref.repository);

const createHead = (head: string) => {
  const withoutRef = head.replace(/^refs\/heads\//, "");
  const separator = withoutRef.indexOf(":");
  return {
    owner: separator === -1 ? undefined : withoutRef.slice(0, separator).toLowerCase(),
    branch: separator === -1 ? withoutRef : withoutRef.slice(separator + 1),
  };
};

export const create = Effect.fn("agentPullRequestGuard.create")(function* (input: {
  readonly git: GitManager.GitManager["Service"];
  readonly project: OrchestrationProjectShell;
  readonly cwd: string;
  readonly head?: string | undefined;
}) {
  const knownFork = isForkProject(input.project);
  const knownOther =
    input.project.repositoryIdentity !== undefined &&
    input.project.repositoryIdentity !== null &&
    !knownFork;
  if (knownOther) return;

  const driver = yield* GitVcsDriver.GitVcsDriver;
  let head = input.head;
  if (head === undefined && knownFork) {
    const status = yield* input.git
      .localStatus({ cwd: input.cwd }, { includeBranchChanges: false })
      .pipe(Effect.mapError(() => refusal("The checked-out branch could not be read.")));
    if (status.refName === null) {
      return yield* refusal("The checked-out branch could not be read.");
    }
    head = status.refName;
  }
  if (head === undefined) {
    const current = yield* driver
      .readCurrentBranch(input.cwd)
      .pipe(Effect.orElseSucceed(() => null));
    if (current === null) return;
    head = current;
  }
  const { owner, branch } = createHead(head);
  if (owner !== undefined && owner !== FORK_OWNER) return;
  if (isSyncBranch(branch)) {
    return yield* refusal(`Branch ${branch} is an upstream merge head.`);
  }

  const unreadable = refusal(`Branch ${branch}'s upstream could not be read.`);
  const remote = yield* driver
    .readConfigValue(input.cwd, `branch.${branch}.remote`)
    .pipe(Effect.mapError(() => unreadable));
  const merge = yield* driver
    .readConfigValue(input.cwd, `branch.${branch}.merge`)
    .pipe(Effect.mapError(() => unreadable));
  if (merge === null || remote === ".") return;
  const upstreamBranch = merge.replace(/^refs\/heads\//, "");
  const upstreamRef = `refs/remotes/${remote ?? "origin"}/${upstreamBranch}`;
  const headBranch = extractBranchNameFromRemoteRef(upstreamRef, { remoteName: remote });
  if (isSyncBranch(headBranch)) {
    return yield* refusal(`Branch ${headBranch} is an upstream merge head.`);
  }
});

const isSyncDetail = (detail: PullRequestDetail) =>
  isForkRepository(detail.repository) &&
  isSyncBranch(detail.headBranch) &&
  (detail.headRepositoryNameWithOwner === undefined ||
    detail.headRepositoryNameWithOwner === null ||
    isForkRepository(detail.headRepositoryNameWithOwner));

const readStack = (
  pullRequests: PullRequestService.PullRequestService["Service"],
  ref: PullRequestRef,
) =>
  pullRequests
    .stack(ref, { bypassCache: true })
    .pipe(Effect.mapError(() => refusal(`Pull request #${ref.number}'s stack could not be read.`)));

const checkStack = (ref: PullRequestRef, stack: PullRequestStack | null) => {
  if (stack === null) return Effect.void;
  const target = stack.layers.findIndex((layer) => layer.number === ref.number);
  if (target === -1) {
    return Effect.fail(refusal(`Pull request #${ref.number}'s stack head could not be read.`));
  }
  const sync = stack.layers
    .slice(0, target)
    .find(
      (layer) =>
        layer.state !== "merged" && layer.state !== "closed" && isSyncBranch(layer.headBranch),
    );
  return sync === undefined
    ? Effect.void
    : Effect.fail(refusal(`Pull request #${sync.number} is an upstream merge.`));
};

export const merge = Effect.fn("agentPullRequestGuard.merge")(function* (input: {
  readonly pullRequests: PullRequestService.PullRequestService["Service"];
  readonly ref: PullRequestRef;
  readonly input: { readonly stack?: boolean | undefined };
}) {
  const { pullRequests, ref } = input;
  if (!isForkPullRequest(ref)) return;

  const detail = yield* pullRequests
    .detail({ ...ref, allowStale: false })
    .pipe(Effect.mapError(() => refusal(`Pull request #${ref.number}'s head could not be read.`)));
  if (isSyncDetail(detail)) {
    return yield* refusal(`Pull request #${ref.number} is an upstream merge.`);
  }

  const mergeLandsStack = yield* pullRequests.mergeLandsStack(ref);
  if (input.input.stack !== true && !mergeLandsStack) return;

  const stack = yield* readStack(pullRequests, ref);
  yield* checkStack(ref, stack);
});
