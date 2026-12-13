import { FORK_REPOSITORY } from "@t3tools/plusplus/forkRepository";
import * as Effect from "effect/Effect";

import type { ProcessResult, ProcessSpawnError } from "./processRunner.ts";

export const UPSTREAM_REPOSITORY = "pingdotgg/t3code";
const UPSTREAM_URL = `https://github.com/${UPSTREAM_REPOSITORY}.git`;
const LS_REMOTE_NOT_FOUND_EXIT_CODE = 2;

const GITHUB_REMOTE_PATTERN =
  /^(?:(?:https?|git):\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/]+)\/([^/]+?)\/?$/i;

/** Runs a command in the fork checkout. */
export type PreflightProbe = (
  command: string,
  args: ReadonlyArray<string>,
) => Effect.Effect<ProcessResult, ProcessSpawnError>;

export const syncBranchName = (tag: string) => `sync/upstream-${tag}`;

const remoteUrl = (repository: string) => `https://github.com/${repository}.git`;

export function parseGitHubRepository(remote: string): string | undefined {
  const match = GITHUB_REMOTE_PATTERN.exec(remote.trim());
  const owner = match?.[1];
  const repository = match?.[2]?.replace(/\.git$/i, "");
  if (!owner || !repository) return undefined;
  return `${owner}/${repository}`.toLowerCase();
}

const originHaltReason = (result: ProcessResult): string | undefined => {
  if (result.exitCode !== 0) {
    return `Remote "origin" is missing. Run: git remote add origin ${remoteUrl(FORK_REPOSITORY)}`;
  }
  if (parseGitHubRepository(result.stdout) === FORK_REPOSITORY.toLowerCase()) return undefined;
  return `Remote "origin" must point to ${FORK_REPOSITORY}. Run: git remote set-url origin ${remoteUrl(FORK_REPOSITORY)}`;
};

const firstErrorLine = (result: ProcessResult): string =>
  `${result.stderr}\n${result.stdout}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? `exited with code ${result.exitCode}`;

/** `ls-remote --exit-code` exits 2 only when the ref is absent, so any other failure is a lookup problem. */
const tagHaltReason = Effect.fn("UpstreamSyncPreflight.tag")(function* (
  probe: PreflightProbe,
  tag: string,
) {
  const lookup = yield* probe("git", [
    "ls-remote",
    "--exit-code",
    UPSTREAM_URL,
    `refs/tags/${tag}`,
  ]);
  if (lookup.exitCode === 0) return undefined;
  if (lookup.exitCode === LS_REMOTE_NOT_FOUND_EXIT_CODE) {
    return `Upstream tag ${tag} was not found at ${UPSTREAM_URL}. Discard this run, then start again with an existing release tag.`;
  }
  return `Could not check upstream tag ${tag} at ${UPSTREAM_URL}: ${firstErrorLine(lookup)}. Check the network connection and GitHub access, then resume.`;
});

export const originIsFork = Effect.fn("UpstreamSyncPreflight.originIsFork")(function* (
  probe: PreflightProbe,
) {
  const origin = yield* probe("git", ["remote", "get-url", "origin"]);
  return originHaltReason(origin) === undefined;
});

const nodeHaltReason = Effect.fn("UpstreamSyncPreflight.node")(function* (probe: PreflightProbe) {
  const node = yield* probe("node", ["--version"]).pipe(Effect.option);
  if (node._tag === "Some" && node.value.exitCode === 0) return undefined;
  return "node is not on PATH. Install Node.js or add it to PATH for the server, then resume.";
});

const vpHaltReason = Effect.fn("UpstreamSyncPreflight.vp")(function* (probe: PreflightProbe) {
  const vp = yield* probe("vp", ["--version"]).pipe(Effect.option);
  if (vp._tag === "Some" && vp.value.exitCode === 0) return undefined;
  return "vp cannot start from the server's PATH. Install Vite+ or put its native vp executable on PATH, then resume.";
});

/** The first reason the sync cannot start, or undefined when every check passes. */
export const preflightHaltReason = Effect.fn("UpstreamSyncPreflight.check")(function* (
  probe: PreflightProbe,
  tag: string,
) {
  const nodeReason = yield* nodeHaltReason(probe);
  if (nodeReason !== undefined) return nodeReason;
  const vpReason = yield* vpHaltReason(probe);
  if (vpReason !== undefined) return vpReason;
  const origin = yield* probe("git", ["remote", "get-url", "origin"]);
  const originReason = originHaltReason(origin);
  if (originReason !== undefined) return originReason;
  const tagReason = yield* tagHaltReason(probe, tag);
  if (tagReason !== undefined) return tagReason;
  const branch = syncBranchName(tag);
  const existing = yield* probe("git", [
    "rev-parse",
    "--verify",
    "--quiet",
    `refs/heads/${branch}`,
  ]);
  if (existing.exitCode !== 0) return undefined;
  return `Branch ${branch} already exists. Run: git branch -D ${branch}`;
});
