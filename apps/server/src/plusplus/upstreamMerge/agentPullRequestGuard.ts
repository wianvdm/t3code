import type { PullRequestRef, PullRequestStack } from "@t3tools/contracts";
import { FORK_REPOSITORY } from "@t3tools/plusplus/forkRepository";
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

type ForgeFailure = (error: { readonly message: string }) => PullRequestForgeError;
type PullRequests = PullRequestService.PullRequestService["Service"];

const refusal = (detail: string) => new PullRequestForgeError({ detail: `${detail} ${REFUSAL}` });
const readFailure = (detail: string, cause?: { readonly message: string }) =>
  new PullRequestForgeError({
    detail: [detail, cause?.message, "Try again."].filter(Boolean).join(" "),
    ...(cause === undefined ? {} : { cause }),
  });
const isForkRemote = (url: string | undefined) =>
  url !== undefined &&
  sourceControlDefinitions
    .repositoryKeyFromRemote(url)
    .toLowerCase()
    .endsWith(`/${FORK_REPOSITORY.toLowerCase()}`);
const isSyncBranch = (branch: string) => branch.startsWith(SYNC_PREFIX);
export const create = Effect.fn("agentPullRequestGuard.create")(function* (input: {
  readonly cwd: string;
  readonly head?: string | undefined;
  readonly fileSystem: FileSystem.FileSystem;
}) {
  const unreadable = (what: string) => (error: { readonly message: string }) =>
    readFailure(`${what} could not be read.`, error);
  const folderExists = yield* input.fileSystem
    .exists(input.cwd)
    .pipe(Effect.mapError(unreadable("The folder")));
  if (!folderExists) return;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const named = input.head?.replace(/^refs\/heads\//, "");
  const branch =
    named ??
    (yield* driver
      .readCurrentBranch(input.cwd)
      .pipe(Effect.mapError(unreadable("The checked-out branch"))));
  if (branch === null) return;

  const execute = (args: ReadonlyArray<string>, what: string) =>
    driver
      .execute({
        operation: "agentPullRequestGuard.create",
        cwd: input.cwd,
        args,
        allowNonZeroExit: true,
      })
      .pipe(Effect.mapError(unreadable(what)));
  const merge = yield* driver
    .readConfigValue(input.cwd, `branch.${branch}.merge`)
    .pipe(Effect.mapError(unreadable(`Branch ${branch}'s publish head`)));
  const target = yield* driver
    .resolvePushTarget(input.cwd, { branch, hasUpstream: merge !== null })
    .pipe(Effect.mapError(unreadable(`Branch ${branch}'s publish head`)));
  const remotes = yield* execute(["remote", "-v"], `Branch ${branch}'s remotes`);
  if (remotes.exitCode !== 0) {
    return yield* readFailure(`Branch ${branch}'s remotes could not be read.`);
  }
  const remoteLines = remotes.stdout.split(/\r?\n/).map((line) => line.trim().split(/\s+/));
  const rewritten = remoteLines.map((parts) => parts[1]);
  const withoutRemote = remoteLines.flatMap(([remote]) =>
    remote !== undefined && branch.startsWith(`${remote}/`)
      ? [branch.slice(remote.length + 1)]
      : [],
  );
  const sync = [
    branch,
    named?.replace(/^[^:]*:/, ""),
    merge?.startsWith("refs/heads/") ? merge.slice("refs/heads/".length) : undefined,
    target?.branchName,
    ...withoutRemote,
  ].find((name) => name !== undefined && isSyncBranch(name));
  if (sync === undefined) return;

  const stored = yield* execute(
    ["config", "-z", "--get-regexp", "^remote\\..*\\.(url|pushurl)$"],
    `Branch ${sync}'s remotes`,
  );
  const configured = stored.stdout
    .split("\0")
    .map((record) => record.slice(record.indexOf("\n") + 1));
  const fork = [...rewritten, ...configured].some(isForkRemote);
  if ((stored.exitCode !== 0 && stored.exitCode !== 1) || fork) {
    return yield* refusal(`Branch ${sync} is an upstream merge head.`);
  }
});

const readStack = (pullRequests: PullRequests, ref: PullRequestRef) =>
  pullRequests
    .stack(ref, { bypassCache: true })
    .pipe(
      Effect.mapError((error) =>
        readFailure(`Pull request #${ref.number}'s stack could not be read.`, error),
      ),
    );

const checkStack = (ref: PullRequestRef, stack: PullRequestStack | null) => {
  if (stack === null) return Effect.void;
  const target = stack.layers.findIndex((layer) => layer.number === ref.number);
  if (target === -1) {
    return Effect.fail(
      readFailure(`Pull request #${ref.number}'s stack head could not be read.`, undefined),
    );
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
  readonly pullRequests: PullRequests;
  readonly ref: PullRequestRef;
  readonly input: { readonly stack?: boolean | undefined };
  readonly forgeFailure: ForgeFailure;
}) {
  const { pullRequests, ref } = input;
  if (
    !FORK_REPOSITORY.split("/").every((part) =>
      ref.repository.toLowerCase().includes(part.toLowerCase()),
    )
  )
    return;

  yield* pullRequests.invalidate({ reference: ref });
  const detail = yield* pullRequests
    .detail({ ...ref, allowStale: false })
    .pipe(
      Effect.mapError((error) =>
        error.reason === "not-found"
          ? input.forgeFailure(error)
          : readFailure(`Pull request #${ref.number}'s head could not be read.`, error),
      ),
    );
  const key = sourceControlDefinitions
    .canonicalRepositoryKey(
      sourceControlDefinitions.parseChangeRequestUrl(detail.url)?.link.repository ??
        detail.repository,
    )
    .toLowerCase();
  if (isSyncBranch(detail.headBranch) && (key === "" || key === FORK_REPOSITORY.toLowerCase())) {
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
