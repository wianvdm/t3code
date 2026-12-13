import type { UpstreamSyncAction } from "@t3tools/contracts/plusplus/upstreamSync";
import { FORK_REPOSITORY } from "@t3tools/plusplus/forkRepository";
import * as Effect from "effect/Effect";

import { shellQuote, userAction } from "./actions.ts";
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

export interface PreflightHalt {
  readonly reason: string;
  readonly action: UpstreamSyncAction;
}

export const gitRemoteAddOriginCommand = (url: string) =>
  `git remote add origin ${shellQuote(url)}`;
export const gitRemoteSetUrlOriginCommand = (url: string) =>
  `git remote set-url origin ${shellQuote(url)}`;
export const deleteBranchCommand = (branch: string) => `git branch -D ${shellQuote(branch)}`;

const originHalt = (result: ProcessResult, forkCheckoutPath: string): PreflightHalt | undefined => {
  const forkUrl = remoteUrl(FORK_REPOSITORY);
  if (result.exitCode !== 0) {
    return {
      reason: `Remote "origin" is missing. Run: git remote add origin ${forkUrl}`,
      action: userAction({
        next: "resume",
        commands: [gitRemoteAddOriginCommand(forkUrl)],
        cwd: forkCheckoutPath,
      }),
    };
  }
  if (parseGitHubRepository(result.stdout) === FORK_REPOSITORY.toLowerCase()) return undefined;
  return {
    reason: `Remote "origin" must point to ${FORK_REPOSITORY}. Run: git remote set-url origin ${forkUrl}`,
    action: userAction({
      next: "resume",
      commands: [gitRemoteSetUrlOriginCommand(forkUrl)],
      cwd: forkCheckoutPath,
    }),
  };
};

const firstErrorLine = (result: ProcessResult): string =>
  `${result.stderr}\n${result.stdout}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? `exited with code ${result.exitCode}`;

/** `ls-remote --exit-code` exits 2 only when the ref is absent, so any other failure is a lookup problem. */
const tagHalt = Effect.fn("UpstreamSyncPreflight.tag")(function* (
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
    return {
      reason: `Upstream tag ${tag} was not found at ${UPSTREAM_URL}. Discard this run, then start again with an existing release tag.`,
      action: userAction({ next: "discard" }),
    };
  }
  return {
    reason: `Could not check upstream tag ${tag} at ${UPSTREAM_URL}: ${firstErrorLine(lookup)}. Check the network connection and GitHub access, then resume.`,
    action: userAction({ next: "resume" }),
  };
});

export const originIsFork = Effect.fn("UpstreamSyncPreflight.originIsFork")(function* (
  probe: PreflightProbe,
) {
  const origin = yield* probe("git", ["remote", "get-url", "origin"]);
  return originHalt(origin, "") === undefined;
});

const nodeHalt = Effect.fn("UpstreamSyncPreflight.node")(function* (probe: PreflightProbe) {
  const node = yield* probe("node", ["--version"]).pipe(Effect.option);
  if (node._tag === "Some" && node.value.exitCode === 0) return undefined;
  return {
    reason: "node is not on PATH. Install Node.js or add it to PATH for the server, then resume.",
    action: userAction({ next: "resume" }),
  };
});

const vpHalt = Effect.fn("UpstreamSyncPreflight.vp")(function* (probe: PreflightProbe) {
  const vp = yield* probe("vp", ["--version"]).pipe(Effect.option);
  if (vp._tag === "Some" && vp.value.exitCode === 0) return undefined;
  return {
    reason:
      "vp cannot start from the server's PATH. Install Vite+ or put its native vp executable on PATH, then resume.",
    action: userAction({ next: "resume" }),
  };
});

/** The first halt that stops the sync from starting, or undefined when every check passes. */
export const preflightHalt = Effect.fn("UpstreamSyncPreflight.check")(function* (
  probe: PreflightProbe,
  tag: string,
  forkCheckoutPath: string,
) {
  const nodeProblem = yield* nodeHalt(probe);
  if (nodeProblem !== undefined) return nodeProblem;
  const vpProblem = yield* vpHalt(probe);
  if (vpProblem !== undefined) return vpProblem;
  const origin = yield* probe("git", ["remote", "get-url", "origin"]);
  const originProblem = originHalt(origin, forkCheckoutPath);
  if (originProblem !== undefined) return originProblem;
  const tagProblem = yield* tagHalt(probe, tag);
  if (tagProblem !== undefined) return tagProblem;
  const branch = syncBranchName(tag);
  const existing = yield* probe("git", [
    "rev-parse",
    "--verify",
    "--quiet",
    `refs/heads/${branch}`,
  ]);
  if (existing.exitCode !== 0) return undefined;
  return {
    reason: `Branch ${branch} already exists. Run: git branch -D ${branch}`,
    action: userAction({
      next: "resume",
      commands: [deleteBranchCommand(branch)],
      cwd: forkCheckoutPath,
    }),
  };
});

/** Reason only; the checkout path is irrelevant to the text. */
export const preflightHaltReason = (probe: PreflightProbe, tag: string) =>
  preflightHalt(probe, tag, "").pipe(Effect.map((halt) => halt?.reason));
