import { FORK_REPOSITORY } from "@t3tools/plusplus/forkRepository";
import * as Effect from "effect/Effect";

import type { ProcessResult, ProcessSpawnError } from "./processRunner.ts";

const UPSTREAM_REPOSITORY = "pingdotgg/t3code";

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

const remoteHaltReason = (
  name: "origin" | "upstream",
  expected: string,
  result: ProcessResult,
): string | undefined => {
  if (result.exitCode !== 0) {
    return `Remote "${name}" is missing. Run: git remote add ${name} ${remoteUrl(expected)}`;
  }
  if (parseGitHubRepository(result.stdout) === expected.toLowerCase()) return undefined;
  return `Remote "${name}" must point to ${expected}. Run: git remote set-url ${name} ${remoteUrl(expected)}`;
};

export const originIsFork = Effect.fn("UpstreamSyncPreflight.originIsFork")(function* (
  probe: PreflightProbe,
) {
  const origin = yield* probe("git", ["remote", "get-url", "origin"]);
  return remoteHaltReason("origin", FORK_REPOSITORY, origin) === undefined;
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
  const originReason = remoteHaltReason("origin", FORK_REPOSITORY, origin);
  if (originReason !== undefined) return originReason;
  const upstream = yield* probe("git", ["remote", "get-url", "upstream"]);
  const upstreamReason = remoteHaltReason("upstream", UPSTREAM_REPOSITORY, upstream);
  if (upstreamReason !== undefined) return upstreamReason;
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
