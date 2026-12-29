import type { PullRequestDetail, PullRequestRef, PullRequestStack } from "@t3tools/contracts";
import { FORK_HOST, FORK_REPOSITORY } from "@t3tools/plusplus/forkRepository";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";

import {
  GitVcsDriver,
  PullRequestForgeError,
  PullRequestService,
  sourceControlDefinitions,
} from "../facade.mcp.ts";

const REFUSAL = "Only you can do this, on the merge page.";
const SYNC_PREFIX = "sync/upstream-";
const FORK_KEY = `${FORK_HOST}/${FORK_REPOSITORY}`.toLowerCase();

const refusal = (detail: string) => new PullRequestForgeError({ detail: `${detail} ${REFUSAL}` });
const readFailure = (detail: string) =>
  new PullRequestForgeError({ detail: `${detail} Try again.` });
const isSyncBranch = (branch: string) => branch.startsWith(SYNC_PREFIX);
const isForkRepository = (repository: string) =>
  sourceControlDefinitions.canonicalRepositoryKey(`${FORK_HOST}/${repository.trim()}`) === FORK_KEY;
const isForkPullRequest = (ref: PullRequestRef) =>
  (ref.host === undefined || ref.host.trim().toLowerCase() === FORK_HOST) &&
  isForkRepository(ref.repository);

export const create = Effect.fn("agentPullRequestGuard.create")(function* (input: {
  readonly cwd: string;
  readonly head?: string | undefined;
  readonly fileSystem: FileSystem.FileSystem;
}) {
  const folderExists = yield* input.fileSystem
    .exists(input.cwd)
    .pipe(Effect.mapError(() => readFailure("The folder could not be read.")));
  if (!folderExists) return;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const named = input.head?.replace(/^refs\/heads\//, "");
  const separator = named?.indexOf(":") ?? -1;
  const shortBranch = named === undefined || separator === -1 ? named : named.slice(separator + 1);
  let branch: string | null | undefined = named;
  if (branch === undefined) {
    branch = yield* driver
      .readCurrentBranch(input.cwd)
      .pipe(Effect.mapError(() => readFailure("The checked-out branch could not be read.")));
  }
  if (branch === null) return;

  const unreadable = readFailure(`Branch ${branch}'s publish head could not be read.`);
  const merge = yield* driver
    .readConfigValue(input.cwd, `branch.${branch}.merge`)
    .pipe(Effect.mapError(() => unreadable));
  const upstream = merge?.startsWith("refs/heads/") ? merge.slice("refs/heads/".length) : undefined;
  const target = yield* driver
    .resolvePushTarget(input.cwd, { branch, hasUpstream: merge !== null })
    .pipe(Effect.mapError(() => unreadable));
  const remotes = yield* driver
    .execute({
      operation: "agentPullRequestGuard.create.remotes",
      cwd: input.cwd,
      args: ["remote", "-v"],
      allowNonZeroExit: true,
    })
    .pipe(Effect.mapError(() => readFailure(`Branch ${branch}'s remotes could not be read.`)));
  if (remotes.exitCode !== 0) {
    return yield* readFailure(`Branch ${branch}'s remotes could not be read.`);
  }
  const rewritten = remotes.stdout.split(/\r?\n/).map((line) => line.trim().split(/\s+/)[1]);
  const withoutRemote = remotes.stdout.split(/\r?\n/).flatMap((line) => {
    const remote = line.trim().split(/\s+/)[0];
    return remote !== undefined && branch.startsWith(`${remote}/`)
      ? [branch.slice(remote.length + 1)]
      : [];
  });
  const names = new Set(
    [branch, shortBranch, upstream, target?.branchName, ...withoutRemote].filter(
      (name) => name !== undefined,
    ),
  );
  const sync = [...names].find(isSyncBranch);
  if (sync === undefined) return;

  const stored = yield* driver
    .execute({
      operation: "agentPullRequestGuard.create.storedRemotes",
      cwd: input.cwd,
      args: ["config", "-z", "--get-regexp", "^remote\\..*\\.(url|pushurl)$"],
      allowNonZeroExit: true,
    })
    .pipe(Effect.mapError(() => readFailure(`Branch ${sync}'s remotes could not be read.`)));
  const configured = stored.stdout
    .split("\0")
    .map((record) => record.slice(record.indexOf("\n") + 1));
  const fork = [...rewritten, ...configured].some(
    (url) =>
      url !== undefined &&
      sourceControlDefinitions
        .repositoryKeyFromRemote(url)
        .toLowerCase()
        .endsWith(`/${FORK_REPOSITORY.toLowerCase()}`),
  );
  if (remotes.exitCode !== 0 || (stored.exitCode !== 0 && stored.exitCode !== 1) || fork) {
    return yield* refusal(`Branch ${sync} is an upstream merge head.`);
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
    .pipe(
      Effect.mapError(() => readFailure(`Pull request #${ref.number}'s stack could not be read.`)),
    );

const checkStack = (ref: PullRequestRef, stack: PullRequestStack | null) => {
  if (stack === null) return Effect.void;
  const target = stack.layers.findIndex((layer) => layer.number === ref.number);
  if (target === -1) {
    return Effect.fail(readFailure(`Pull request #${ref.number}'s stack head could not be read.`));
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
  readonly forgeFailure: (error: { readonly message: string }) => PullRequestForgeError;
}) {
  const { pullRequests, ref } = input;
  if (!isForkPullRequest(ref)) return;

  yield* pullRequests.invalidate({ reference: ref });
  const detail = yield* pullRequests
    .detail({ ...ref, allowStale: false })
    .pipe(
      Effect.mapError((error) =>
        error.reason === "not-found"
          ? input.forgeFailure(error)
          : readFailure(`Pull request #${ref.number}'s head could not be read.`),
      ),
    );
  if (isSyncDetail(detail)) {
    return yield* refusal(`Pull request #${ref.number} is an upstream merge.`);
  }

  const mergeLandsStack = yield* pullRequests.mergeLandsStack(ref);
  if (input.input.stack !== true && !mergeLandsStack) return;
  let stack = yield* readStack(pullRequests, ref);
  if (stack === null && input.input.stack === true && !mergeLandsStack) {
    const linked = yield* pullRequests.linkStack(ref).pipe(Effect.mapError(input.forgeFailure));
    if (linked !== null) stack = yield* readStack(pullRequests, ref);
  }
  yield* checkStack(ref, stack);
});
