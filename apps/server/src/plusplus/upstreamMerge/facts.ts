import {
  SourceControlProviderKind,
  type ChangeRequest,
  type PullRequestCheck,
  type PullRequestDetail,
} from "@t3tools/contracts";
import { FORK_HOST, FORK_REPOSITORY } from "@t3tools/plusplus/forkRepository";
import {
  type Check,
  type Fact,
  type Facts,
  type FactName,
  type MergeCommit,
  MergeFailure,
  type Run,
  type Sha,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import { UPSTREAM_URL } from "../../../../../scripts/upstreamSync/core.ts";
import {
  GitVcsDriver,
  PullRequestService,
  SourceControlProviderRegistry,
} from "../facade.server.ts";
import { isMergeOfPins, readRawCommit, runGit } from "./checkList.ts";
import { MergeConfig } from "./mergeConfig.ts";
import { FactsModule } from "./modules.ts";

export const REQUIRED_CHECKS = ["Check", "Agent context budget", "Fork Boundaries"] as const;

/** A failed lookup is never an answer. */
export type Reading<A> =
  | { readonly known: true; readonly value: A }
  | { readonly known: false; readonly reason: string };

export interface PullRequestReading {
  readonly number: number;
  readonly url: string;
  readonly state: "open" | "closed" | "merged";
  readonly headSha: string | null;
  readonly conflicting: boolean;
  readonly createdAt: string;
  readonly mergedAt: string | null;
  readonly mergeCommitSha: string | null;
  readonly labels: ReadonlyArray<string>;
}

/** The required checks read on exactly this head. Every other failed check follows them. */
export interface ChecksReading {
  readonly headSha: string;
  readonly required: ReadonlyArray<Check>;
  readonly otherFailed: ReadonlyArray<Check>;
}

export interface Observation {
  readonly localCommit: Reading<MergeCommit | null>;
  readonly remoteSha: Reading<Sha | null>;
  readonly baseSha: Reading<Sha>;
  readonly upstreamInBase: Reading<boolean>;
  readonly commitInBase: Reading<boolean>;
  readonly landedWithoutMerge: Reading<boolean>;
  readonly pullRequest: Reading<PullRequestReading | null>;
  readonly checks: Reading<ChecksReading | null>;
  readonly upstreamTagSha: Reading<Sha | null> | null;
}

export class RepositoryReader extends Context.Service<
  RepositoryReader,
  {
    /** `recent` may answer with an observation of the same commit and PR number made at most 5 seconds ago. Commands use `now`. Never fails: a failure is an unknown reading. */
    readonly observe: (run: Run, age: "now" | "recent") => Effect.Effect<Observation>;
    /** Fails with `operation_failed`, naming what points elsewhere and the command that fixes it. `pull-request` also checks where GitHub's tools would open it. */
    readonly requireFork: (
      run: Run,
      use: "push" | "pull-request" | "merge",
    ) => Effect.Effect<void, MergeFailure>;
  }
>()("t3/plusplus/upstreamMerge/facts/RepositoryReader") {}

const RECENT_OBSERVATION_MS = Duration.toMillis(Duration.seconds(5));
const TAG_READ_INTERVAL_MS = Duration.toMillis(Duration.minutes(10));
const TAG_FAILURE_RETRY_MS = Duration.toMillis(Duration.minutes(1));
const PULL_REQUEST_PAGE_LIMIT = 100;
const GITHUB_READ_LIMIT = Duration.minutes(1);
const MAX_REASON_LENGTH = 2_000;
const FORK_URL = `https://${FORK_HOST}/${FORK_REPOSITORY}.git`;
const GITHUB_PROVIDER = {
  kind: SourceControlProviderKind.make("github"),
  name: "GitHub",
  baseUrl: `https://${FORK_HOST}`,
} as const;
const CHECK_RANK: Readonly<Record<Check["state"], number>> = {
  passed: 0,
  queued: 1,
  running: 2,
  skipped: 3,
  failed: 4,
};

interface TagRead {
  readonly at: number;
  readonly succeeded: boolean;
}

interface CachedObservation {
  readonly observedAt: number;
  readonly commitSha: string | null;
  readonly prNumber: number | null;
  readonly observation: Observation;
}

interface BaseReadings {
  readonly baseSha: Reading<Sha>;
  readonly upstreamInBase: Reading<boolean>;
  readonly commitInBase: Reading<boolean>;
  readonly landedWithoutMerge: Reading<boolean>;
}

interface PullRequestSelection {
  readonly reading: PullRequestReading | null;
  readonly openDetail: PullRequestDetail | null;
}

const known = <A>(value: A): Reading<A> => ({ known: true, value });
const unknown = <A>(reason: string): Reading<A> => ({ known: false, reason });
const failed = (message: string) => new MergeFailure({ code: "operation_failed", message });

const safeText = (value: string) =>
  value
    .replace(/\/\/[^/@\s]+@/g, "//")
    .replace(
      /\b(after|within)\s+\d+(?:\.\d+)?\s*(?:ms|milliseconds?|s|seconds?|m|minutes?)\b/gi,
      "$1 <duration>",
    )
    .slice(0, MAX_REASON_LENGTH);

const pathIsFork = (pathname: string) => {
  const parts = pathname.replace(/^\/+|\/+$/g, "").split("/");
  if (parts.length !== 2) return false;
  const [owner, rawRepository] = parts;
  const repository = rawRepository!.replace(/\.git$/i, "");
  if (owner === undefined || !/^[a-z0-9-]+$/i.test(owner)) return false;
  if (!/^[a-z0-9_.-]+$/i.test(repository)) return false;
  return `${owner}/${repository}`.toLowerCase() === FORK_REPOSITORY.toLowerCase();
};

const isForkAddress = (remote: string) => {
  const trimmed = remote.trim();
  const scp = /^(?:[^@/\s]+@)?github\.com:([^/]+)\/([^/]+?)\/?$/i.exec(trimmed);
  if (scp !== null) return pathIsFork(`${scp[1]}/${scp[2]}`);
  try {
    const url = new URL(trimmed);
    if (url.search !== "" || url.hash !== "") return false;
    const host = url.hostname.toLowerCase();
    if (host === `ssh.${FORK_HOST}`) {
      return url.protocol === "ssh:" && url.port === "443" && pathIsFork(url.pathname);
    }
    if (host !== FORK_HOST) return false;
    if (url.protocol === "https:") {
      return (url.port === "" || url.port === "443") && pathIsFork(url.pathname);
    }
    if (url.protocol === "http:") {
      return (url.port === "" || url.port === "80") && pathIsFork(url.pathname);
    }
    if (url.protocol === "git:") {
      return (url.port === "" || url.port === "9418") && pathIsFork(url.pathname);
    }
    if (url.protocol === "ssh:") {
      return (url.port === "" || url.port === "22") && pathIsFork(url.pathname);
    }
    return false;
  } catch {
    return false;
  }
};

const isLocalFolder = (remote: string, platform: NodeJS.Platform) => {
  const trimmed = remote.trim();
  if (trimmed.startsWith("//") || trimmed.startsWith("\\\\")) return false;
  if (/^file:/i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      const host = url.hostname.toLowerCase();
      return (host === "" || host === "localhost") && !url.pathname.startsWith("//");
    } catch {
      return false;
    }
  }
  if (trimmed.startsWith("/")) return true;
  return platform === "win32" && /^[a-z]:[\\/]/i.test(trimmed);
};

const reasonOf = (cause: unknown) => {
  if (typeof cause === "object" && cause !== null && "detail" in cause) {
    const detail = cause.detail;
    if (typeof detail === "string" && detail.trim() !== "") return safeText(detail);
  }
  if (typeof cause === "object" && cause !== null && "message" in cause) {
    const message = cause.message;
    if (typeof message === "string" && message.trim() !== "") return safeText(message);
  }
  return safeText(String(cause));
};

const readConfigValues = (cwd: string, name: string) =>
  runGit({ cwd, args: ["config", "--get-all", name], answer: 1 }).pipe(
    Effect.map(({ stdout }) => stdout.split(/\r?\n/).filter((line) => line !== "")),
    Effect.mapError((error) =>
      failed(
        `Could not read ${name}: ${reasonOf(error)}. Fix origin with git remote set-url origin ${FORK_URL}.`,
      ),
    ),
  );

const requireStoredAddresses = (
  name: string,
  addresses: ReadonlyArray<string>,
  missing: string,
) => {
  if (addresses.length === 0 && missing !== "") return Effect.fail(failed(missing));
  const wrong = addresses.find((address) => !isForkAddress(address));
  if (wrong === undefined) return Effect.void;
  return Effect.fail(
    failed(
      `${name} points to ${safeText(wrong)}, not ${FORK_REPOSITORY}. Fix it with git remote set-url${name.includes("pushurl") ? " --push" : ""} origin ${FORK_URL}.`,
    ),
  );
};

const rewriteFor = (lines: ReadonlyArray<string>, address: string) => {
  const candidates = lines.flatMap((line) => {
    const [key] = line.trim().split(/\s+/);
    if (key === undefined) return [];
    const lower = key.toLowerCase();
    const push = lower.endsWith(".pushinsteadof");
    const suffix = push ? ".pushinsteadof" : ".insteadof";
    if (!lower.endsWith(suffix)) return [];
    const replacement = key.slice(4, key.length - suffix.length);
    if (!address.startsWith(replacement)) return [];
    return [
      { name: `url.${replacement}.${push ? "pushInsteadOf" : "insteadOf"}`, replacement, push },
    ];
  });
  candidates.sort(
    (left, right) =>
      right.replacement.length - left.replacement.length || Number(right.push) - Number(left.push),
  );
  return candidates[0]?.name ?? "git remote get-url --all origin";
};

const requireOriginForReads = Effect.fn("RepositoryReader.requireOriginForReads")(function* (
  cwd: string,
) {
  const urls = yield* readConfigValues(cwd, "remote.origin.url");
  yield* requireStoredAddresses(
    "remote.origin.url",
    urls,
    `The git remote origin is missing. Fix it with git remote set-url origin ${FORK_URL}.`,
  );
  const platform = yield* HostProcess.Platform;
  const resolved = yield* runGit({
    cwd,
    args: ["remote", "get-url", "--all", "origin"],
  });
  const addresses = resolved.stdout.split(/\r?\n/).filter((line) => line.trim() !== "");
  if (addresses.length === 0) {
    return yield* failed("git remote get-url --all origin returned no address.");
  }
  const wrong = addresses.find(
    (address) => !isForkAddress(address) && !isLocalFolder(address, platform),
  );
  if (wrong !== undefined) {
    const rewrites = yield* runGit({
      cwd,
      args: ["config", "--get-regexp", "^url\\..*\\.(pushInsteadOf|insteadOf)$"],
      answer: 1,
    });
    const setting = rewriteFor(rewrites.stdout.split(/\r?\n/), wrong);
    return yield* failed(
      `Origin fetch resolves to ${safeText(wrong)}, not ${FORK_REPOSITORY} or a local folder. Check ${setting}.`,
    );
  }
  return urls;
});

export const requireStoredFork = Effect.fn("RepositoryReader.requireStoredFork")(function* (
  cwd: string,
) {
  const urls = yield* requireOriginForReads(cwd);
  const pushUrls = yield* readConfigValues(cwd, "remote.origin.pushurl");
  yield* requireStoredAddresses("remote.origin.pushurl", pushUrls, "");
  return urls;
});

const gitReading = <A>(
  label: string,
  effect: Effect.Effect<A, MergeFailure, GitVcsDriver.GitVcsDriver>,
) =>
  effect.pipe(
    Effect.map(known),
    Effect.catch((error) => Effect.succeed(unknown<A>(`${label}: ${reasonOf(error)}`))),
  );

const githubReading = <A, E, R>(label: string, effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.map(known),
    Effect.timeoutOrElse({
      duration: GITHUB_READ_LIMIT,
      orElse: () => Effect.succeed(unknown<A>(`${label}: GitHub did not answer in time.`)),
    }),
    Effect.catch((error: E) => Effect.succeed(unknown<A>(`${label}: ${reasonOf(error)}`))),
  );

const readLocalCommit = Effect.fn("RepositoryReader.readLocalCommit")(function* (run: Run) {
  const ref = `refs/heads/${run.branch}`;
  const effect = Effect.gen(function* () {
    const head = yield* runGit({
      cwd: run.forkCheckoutPath,
      args: ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`],
      answer: 1,
    });
    if (head.exitCode === 1) return null;
    const sha = head.stdout.trim();
    const commit = yield* readRawCommit(run.forkCheckoutPath, sha);
    if (!isMergeOfPins(run.pins, commit.parents)) return null;
    return {
      sha,
      parents: [commit.parents[0]!, commit.parents[1]!],
      tree: commit.tree,
    } satisfies MergeCommit;
  });
  return yield* gitReading("Could not read the local merge commit", effect);
});

const readRemoteSha = Effect.fn("RepositoryReader.readRemoteSha")(function* (run: Run) {
  const ref = `refs/heads/${run.branch}`;
  const effect = Effect.gen(function* () {
    const { stdout } = yield* runGit({
      cwd: run.forkCheckoutPath,
      args: ["ls-remote", "origin", ref],
    });
    const line = stdout.split(/\r?\n/).find((each) => each.trim() !== "");
    if (line === undefined) return null;
    const [sha, foundRef] = line.trim().split(/\s+/);
    if (sha === undefined || foundRef !== ref) {
      return yield* failed(`git ls-remote gave an unexpected answer for ${ref}.`);
    }
    return sha;
  });
  return yield* gitReading("Could not read the branch on origin", effect);
});

export const readBaseSha = Effect.fn("RepositoryReader.readBaseSha")(function* (
  run: Pick<Run, "forkCheckoutPath">,
  baseBranch: string,
) {
  const baseRef = `refs/remotes/origin/${baseBranch}`;
  const effect = Effect.gen(function* () {
    yield* runGit({
      cwd: run.forkCheckoutPath,
      args: [
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        "--no-recurse-submodules",
        "origin",
        `+refs/heads/${baseBranch}:${baseRef}`,
      ],
    });
    const { stdout } = yield* runGit({
      cwd: run.forkCheckoutPath,
      args: ["rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`],
    });
    return stdout.trim();
  });
  return yield* gitReading(`Could not fetch and read origin/${baseBranch}`, effect);
});

const readAncestor = Effect.fn("RepositoryReader.readAncestor")(function* (
  run: Run,
  sha: Sha,
  base: Reading<Sha>,
) {
  if (!base.known) return unknown<boolean>(base.reason);
  const effect = runGit({
    cwd: run.forkCheckoutPath,
    args: ["--no-replace-objects", "merge-base", "--is-ancestor", sha, base.value],
    answer: 1,
  }).pipe(Effect.map(({ exitCode }) => exitCode === 0));
  return yield* gitReading(`Could not test whether ${sha} is in the fetched base`, effect);
});

const readLandedWithoutMerge = Effect.fn("RepositoryReader.readLandedWithoutMerge")(function* (
  run: Run,
  base: Pick<BaseReadings, "baseSha" | "upstreamInBase">,
) {
  if (run.commit === undefined) return known(false);
  if (!base.upstreamInBase.known) return unknown<boolean>(base.upstreamInBase.reason);
  if (base.upstreamInBase.value) return known(false);
  if (!base.baseSha.known) return unknown<boolean>(base.baseSha.reason);
  const effect = runGit({
    cwd: run.forkCheckoutPath,
    args: [
      "--no-replace-objects",
      "log",
      "--format=%H%x00%T",
      `${run.pins.baseSha}..${base.baseSha.value}`,
    ],
  }).pipe(
    Effect.map(({ stdout }) =>
      stdout.split(/\r?\n/).some((line) => line.split("\0")[1] === run.commit!.tree),
    ),
  );
  return yield* gitReading("Could not look for the merge tree in the fetched base", effect);
});

const readBase = Effect.fn("RepositoryReader.readBase")(function* (run: Run, baseBranch: string) {
  const baseSha = yield* readBaseSha(run, baseBranch);
  const upstreamInBase = yield* readAncestor(run, run.pins.upstreamSha, baseSha);
  const commitInBase =
    run.commit === undefined ? known(false) : yield* readAncestor(run, run.commit.sha, baseSha);
  const base = { baseSha, upstreamInBase, commitInBase };
  const landedWithoutMerge = yield* readLandedWithoutMerge(run, base);
  return { ...base, landedWithoutMerge };
});

const readUpstreamTag = Effect.fn("RepositoryReader.readUpstreamTag")(function* (
  run: Run,
): Effect.fn.Return<Reading<Sha | null>, never, GitVcsDriver.GitVcsDriver> {
  const tagRef = `refs/tags/${run.tag}`;
  const peeledRef = `${tagRef}^{}`;
  const effect = runGit({
    cwd: run.forkCheckoutPath,
    args: ["ls-remote", UPSTREAM_URL, tagRef, peeledRef],
  }).pipe(
    Effect.map(({ stdout }) => {
      const refs = new Map(
        stdout.split(/\r?\n/).flatMap((line) => {
          const [sha, ref] = line.trim().split(/\s+/);
          return sha === undefined || ref === undefined ? [] : [[ref, sha] as const];
        }),
      );
      return refs.get(peeledRef) ?? refs.get(tagRef) ?? null;
    }),
  );
  return yield* gitReading(`Could not read upstream tag ${run.tag}`, effect);
});

const refFor = (run: Run, number: number) => ({
  projectId: run.projectId,
  host: FORK_HOST,
  repository: FORK_REPOSITORY,
  number,
  allowStale: false as const,
});

const readingOfDetail = (run: Run, baseBranch: string, detail: PullRequestDetail) => {
  const matches =
    detail.repository.toLowerCase() === FORK_REPOSITORY.toLowerCase() &&
    detail.headBranch === run.branch &&
    detail.baseBranch === baseBranch &&
    detail.headRepositoryNameWithOwner?.toLowerCase() === FORK_REPOSITORY.toLowerCase();
  if (!matches) return null;
  return {
    number: detail.number,
    url: detail.url,
    state: detail.state,
    headSha: detail.headSha ?? null,
    conflicting: detail.mergeability === "conflicting",
    createdAt: detail.createdAt,
    mergedAt: detail.mergedAt,
    mergeCommitSha: detail.mergeCommitSha ?? null,
    labels: detail.labels.map((label) => label.name),
  } satisfies PullRequestReading;
};

const summaryMatches = (run: Run, baseBranch: string, summary: ChangeRequest) =>
  summary.headRefName === run.branch &&
  summary.baseRefName === baseBranch &&
  summary.headRepositoryNameWithOwner?.toLowerCase() === FORK_REPOSITORY.toLowerCase();

const orderedSummaries = (run: Run, baseBranch: string, summaries: ReadonlyArray<ChangeRequest>) =>
  summaries
    .filter((summary) => summaryMatches(run, baseBranch, summary))
    .sort(
      (left, right) =>
        Number(right.state === "open") - Number(left.state === "open") ||
        right.number - left.number,
    );

const checkStateOf = (status: PullRequestCheck["status"]): Check["state"] => {
  switch (status) {
    case "success":
      return "passed";
    case "failure":
    case "cancelled":
      return "failed";
    case "skipped":
    case "neutral":
      return "skipped";
    case "pending":
    case "action-required":
      return "running";
  }
};

const slugOf = (name: string) => {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return slug === "" ? "check" : slug;
};

const asCheck = (check: PullRequestCheck): Check => ({
  id: slugOf(check.name),
  label: check.name,
  state: checkStateOf(check.status),
  ...(check.url === null ? {} : { url: check.url }),
  findings: [],
});

const mergeDuplicate = (left: Check, right: Check) =>
  CHECK_RANK[right.state] > CHECK_RANK[left.state] ? right : left;

// A CI run creates `Check` and `Fork Boundaries` last. `Changes` is there from its start.
const CI_JOBS: ReadonlySet<string> = new Set(["Changes", "Check", "Fork Boundaries"]);
const ACTIONS_RUN = /\/actions\/runs\/(\d+)(?:\/|$)/;

const actionsRunOf = ({ url }: PullRequestCheck) => {
  const id = ACTIONS_RUN.exec(url ?? "")?.[1];
  return id === undefined ? null : Number(id);
};

/**
 * A second CI run on the same commit cancels the first, whose `Check` then ends as failed. The
 * list holds each name of a workflow once, so the two runs have no name in common to compare.
 */
const withoutOlderCi = (checks: ReadonlyArray<PullRequestCheck>) => {
  const ciRuns = new Set(checks.filter(({ name }) => CI_JOBS.has(name)).map(actionsRunOf));
  const newest = Math.max(...[...ciRuns].filter((id) => id !== null));
  return checks.filter((check) => {
    const id = actionsRunOf(check);
    return id === null || id === newest || !ciRuns.has(id);
  });
};

const summarizeChecks = (headSha: string, read: ReadonlyArray<PullRequestCheck>): ChecksReading => {
  const grouped = new Map<string, Check>();
  for (const candidate of withoutOlderCi(read)) {
    if (candidate.placeholder === true) continue;
    const check = asCheck(candidate);
    const previous = grouped.get(check.label);
    grouped.set(check.label, previous === undefined ? check : mergeDuplicate(previous, check));
  }
  const required = REQUIRED_CHECKS.map(
    (name) =>
      grouped.get(name) ?? {
        id: slugOf(name),
        label: name,
        state: "queued" as const,
        findings: [],
      },
  );
  const requiredNames = new Set<string>(REQUIRED_CHECKS);
  const otherFailed = [...grouped.values()].filter(
    (check) => !requiredNames.has(check.label) && check.state === "failed",
  );
  return { headSha, required, otherFailed };
};

const nextFact = (state: Fact["state"], evidence?: string): Fact => ({
  state,
  ...(evidence === undefined ? {} : { evidence }),
});

const noConflictsFact = (run: Run): Fact => {
  if (run.step === "rules") return nextFact("no");
  return run.items.every((item) => item.decision !== undefined) ? nextFact("yes") : nextFact("no");
};

const checksPassFact = (run: Run): Fact => {
  if (run.checks.state === "passed") return nextFact("yes");
  if (run.checks.state === "failed") return nextFact("failed");
  return nextFact("no");
};

const mergeCommitFact = (reading: Observation["localCommit"]): Fact => {
  if (!reading.known) return nextFact("unknown", reading.reason);
  if (reading.value === null) return nextFact("no");
  return nextFact("yes", reading.value.sha);
};

const commitForFacts = (run: Run, observation: Observation): Observation["localCommit"] => {
  if (run.commit !== undefined) return { known: true, value: run.commit };
  if (run.outside === true) return observation.localCommit;
  return { known: true, value: null };
};

const branchPushedFact = (run: Run, observation: Observation): Fact => {
  const reading = observation.remoteSha;
  if (!reading.known) return nextFact("unknown", reading.reason);
  const commit = commitForFacts(run, observation);
  if (!commit.known) return nextFact("unknown", commit.reason);
  if (commit.value !== null && reading.value === commit.value.sha) {
    return nextFact("yes", commit.value.sha);
  }
  return nextFact("no");
};

const prOpenFact = (reading: Observation["pullRequest"]): Fact => {
  if (!reading.known) return nextFact("unknown", reading.reason);
  if (reading.value?.state === "open") return nextFact("yes", reading.value.url);
  return nextFact("no");
};

const ciGreenFact = (run: Run, observation: Observation): Fact => {
  const reading = observation.checks;
  if (!reading.known) return nextFact("unknown", reading.reason);
  if (reading.value === null) return nextFact("no");
  const checks = reading.value;
  const unsuccessful = checks.required.find(
    (check) => check.state === "failed" || check.state === "skipped",
  );
  if (unsuccessful !== undefined) {
    return nextFact("failed", `${unsuccessful.label}: ${unsuccessful.state}`);
  }
  const commit = commitForFacts(run, observation);
  if (!commit.known) return nextFact("unknown", commit.reason);
  if (commit.value === null || checks.headSha !== commit.value.sha) {
    return nextFact(
      "no",
      `Checks are on ${checks.headSha}; the merge commit is ${commit.value?.sha ?? "missing"}.`,
    );
  }
  if (checks.required.every((check) => check.state === "passed")) {
    return nextFact("yes", checks.headSha);
  }
  return nextFact("no");
};

const tagInMainFact = (run: Run, observation: Observation): Fact => {
  const upstream = observation.upstreamInBase;
  if (!upstream.known) return nextFact("unknown", upstream.reason);
  if (upstream.value) return nextFact("yes", run.pins.upstreamSha);
  const landed = observation.landedWithoutMerge;
  if (!landed.known) return nextFact("unknown", landed.reason);
  if (landed.value) {
    return nextFact(
      "no",
      "The release content landed by squash or rebase. Git does not know the release as merged, so it is not merged.",
    );
  }
  return nextFact("no");
};

export const factsOf: (run: Run, observation: Observation, now: string) => Facts = (
  run,
  observation,
  now,
) => {
  const next = {
    "no-conflicts": noConflictsFact(run),
    "checks-pass": checksPassFact(run),
    "merge-commit": mergeCommitFact(observation.localCommit),
    "branch-pushed": branchPushedFact(run, observation),
    "pr-open": prOpenFact(observation.pullRequest),
    "ci-green": ciGreenFact(run, observation),
    "tag-in-main": tagInMainFact(run, observation),
  };
  const settle = (name: FactName) => {
    const fact = next[name];
    const saved = run.facts[name];
    return saved.state === fact.state && saved.evidence === fact.evidence
      ? saved
      : { ...fact, checkedAt: now };
  };
  return {
    "no-conflicts": settle("no-conflicts"),
    "checks-pass": settle("checks-pass"),
    "merge-commit": settle("merge-commit"),
    "branch-pushed": settle("branch-pushed"),
    "pr-open": settle("pr-open"),
    "ci-green": settle("ci-green"),
    "tag-in-main": settle("tag-in-main"),
  };
};

const make = Effect.gen(function* () {
  const config = yield* MergeConfig;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const sourceControlProviders = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const environment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const observations = new Map<string, CachedObservation>();
  const tagReads = new Map<string, TagRead>();

  const selectionOfDetail = (run: Run, detail: PullRequestDetail): PullRequestSelection => {
    const reading = readingOfDetail(run, config.baseBranch, detail);
    return { reading, openDetail: reading?.state === "open" ? detail : null };
  };

  const readDetailSelection = Effect.fn("RepositoryReader.readDetailSelection")(function* (
    run: Run,
    number: number,
    startedAt: number,
  ) {
    const ref = refFor(run, number);
    yield* pullRequests.invalidate({ reference: ref });
    const detail = yield* pullRequests.detail(ref);
    if (detail.observedAt !== undefined && detail.observedAt < startedAt) {
      return yield* failed(`Pull request #${number} returned a detail cached before this read.`);
    }
    return selectionOfDetail(run, detail);
  });

  const listPullRequests = Effect.fn("RepositoryReader.listPullRequests")(function* (run: Run) {
    const urls = yield* readConfigValues(run.forkCheckoutPath, "remote.origin.url");
    const remoteUrl = urls[0];
    if (remoteUrl === undefined) return yield* failed("The git remote origin is missing.");
    const context = { provider: GITHUB_PROVIDER, remoteName: "origin", remoteUrl };
    const handle = (yield* sourceControlProviders.resolveHandle({
      cwd: run.forkCheckoutPath,
      context,
    })) as SourceControlProviderRegistry.SourceControlProviderHandle | null;
    if (handle === null) return yield* failed("GitHub's repository resolution is missing.");
    if (handle.provider.kind !== GITHUB_PROVIDER.kind) {
      return yield* failed(
        `The selected source control provider is ${handle.provider.kind}, not GitHub.`,
      );
    }
    return yield* handle.provider.listChangeRequests({
      cwd: run.forkCheckoutPath,
      context: handle.context ?? context,
      headSelector: run.branch,
      state: "all",
      limit: PULL_REQUEST_PAGE_LIMIT,
      repository: FORK_REPOSITORY,
    });
  });

  const readPullRequest = Effect.fn("RepositoryReader.readPullRequest")(function* (
    run: Run,
    startedAt: number,
  ) {
    const savedNumber = run.ship?.prNumber;
    const saved =
      savedNumber === undefined ? null : yield* readDetailSelection(run, savedNumber, startedAt);
    if (saved?.reading?.state === "open") return saved;

    const listed = yield* listPullRequests(run);
    const candidates = orderedSummaries(run, config.baseBranch, listed);
    const open = candidates.find((candidate) => candidate.state === "open");
    if (open !== undefined) {
      const replacement = yield* readDetailSelection(run, open.number, startedAt);
      if (replacement.reading?.state === "open" || saved === null) return replacement;
      return saved;
    }
    if (listed.length >= PULL_REQUEST_PAGE_LIMIT) {
      return yield* failed(
        `The pull request list returned ${PULL_REQUEST_PAGE_LIMIT} results without an open match, so an open pull request may be hidden.`,
      );
    }
    if (saved !== null) return saved;
    const newest = candidates[0];
    if (newest === undefined) return null;
    return yield* readDetailSelection(run, newest.number, startedAt);
  });

  const checksOfSelection = (
    selection: PullRequestSelection | null,
  ): Reading<ChecksReading | null> => {
    const detail = selection?.openDetail;
    if (detail === undefined || detail === null) return known(null);
    if (detail.headSha === undefined) {
      return unknown(`Pull request #${detail.number} has no head sha.`);
    }
    return known(summarizeChecks(detail.headSha, detail.checks));
  };

  const readPullRequestFacts = Effect.fn("RepositoryReader.readPullRequestFacts")(function* (
    run: Run,
    startedAt: number,
  ) {
    const read = yield* githubReading(
      "Could not read the pull request",
      readPullRequest(run, startedAt),
    );
    if (!read.known) {
      return {
        pullRequest: unknown<PullRequestReading | null>(read.reason),
        checks: unknown<ChecksReading | null>(read.reason),
      };
    }
    return {
      pullRequest: known(read.value?.reading ?? null),
      checks: checksOfSelection(read.value),
    };
  });

  const unknownBase = (reason: string): BaseReadings => ({
    baseSha: unknown(reason),
    upstreamInBase: unknown(reason),
    commitInBase: unknown(reason),
    landedWithoutMerge: unknown(reason),
  });

  const readRemoteAndBase = Effect.fn("RepositoryReader.readRemoteAndBase")(function* (run: Run) {
    const origin = yield* Effect.result(requireOriginForReads(run.forkCheckoutPath));
    if (Result.isFailure(origin)) {
      const reason = reasonOf(origin.failure);
      return { remoteSha: unknown<Sha | null>(reason), base: unknownBase(reason) };
    }
    const [remoteSha, base] = yield* Effect.all(
      [readRemoteSha(run), readBase(run, config.baseBranch)],
      { concurrency: "unbounded" },
    );
    return { remoteSha, base };
  });

  const observeNow = Effect.fn("RepositoryReader.observeNow")(function* (run: Run) {
    const startedAt = yield* Clock.currentTimeMillis;
    const previousTag = tagReads.get(run.runId);
    const tagInterval =
      previousTag?.succeeded === false ? TAG_FAILURE_RETRY_MS : TAG_READ_INTERVAL_MS;
    const tagIsDue = previousTag === undefined || startedAt - previousTag.at >= tagInterval;
    const [localCommit, repository, pr, tag] = yield* Effect.all(
      [
        readLocalCommit(run),
        readRemoteAndBase(run),
        readPullRequestFacts(run, startedAt),
        tagIsDue ? readUpstreamTag(run) : Effect.succeed(null),
      ],
      { concurrency: "unbounded" },
    );
    const observedAt = yield* Clock.currentTimeMillis;
    const upstreamTagSha = tag === null ? null : tag;
    if (tag !== null) tagReads.set(run.runId, { at: observedAt, succeeded: tag.known });
    const observation: Observation = {
      localCommit,
      remoteSha: repository.remoteSha,
      ...repository.base,
      pullRequest: pr.pullRequest,
      checks: pr.checks,
      upstreamTagSha,
    };
    observations.set(run.runId, {
      observedAt,
      commitSha: run.commit?.sha ?? null,
      prNumber: run.ship?.prNumber ?? null,
      observation,
    });
    return observation;
  });

  const observe = Effect.fn("RepositoryReader.observe")(
    function* (run: Run, age: "now" | "recent") {
      const cached = observations.get(run.runId);
      if (age === "recent" && cached !== undefined) {
        const now = yield* Clock.currentTimeMillis;
        const sameSubject =
          cached.commitSha === (run.commit?.sha ?? null) &&
          cached.prNumber === (run.ship?.prNumber ?? null);
        if (sameSubject && now - cached.observedAt <= RECENT_OBSERVATION_MS) {
          return cached.observation;
        }
      }
      return yield* observeNow(run);
    },
    Effect.provideService(GitVcsDriver.GitVcsDriver, git),
  );

  const requireResolvedPushTargets = Effect.fn("RepositoryReader.requireResolvedPushTargets")(
    function* (run: Run) {
      const resolved = yield* runGit({
        cwd: run.forkCheckoutPath,
        args: ["remote", "get-url", "--push", "--all", "origin"],
      });
      const addresses = resolved.stdout.split(/\r?\n/).filter((line) => line.trim() !== "");
      if (addresses.length === 0) {
        return yield* failed("git remote get-url --push --all origin returned no address.");
      }
      const wrong = addresses.find(
        (address) => !isForkAddress(address) && !isLocalFolder(address, platform),
      );
      if (wrong === undefined) return;
      const rewrites = yield* runGit({
        cwd: run.forkCheckoutPath,
        args: ["config", "--get-regexp", "^url\\..*\\.(pushInsteadOf|insteadOf)$"],
        answer: 1,
      });
      const setting = rewriteFor(rewrites.stdout.split(/\r?\n/), wrong);
      return yield* failed(
        `Origin push resolves to ${safeText(wrong)}, not ${FORK_REPOSITORY} or a local folder. Check ${setting}.`,
      );
    },
  );

  const pullRequestDiagnostics = Effect.fn("RepositoryReader.pullRequestDiagnostics")(function* (
    run: Run,
  ) {
    const remotes = yield* runGit({ cwd: run.worktreePath, args: ["remote"] }).pipe(
      Effect.map(({ stdout }) => stdout.trim()),
      Effect.orElseSucceed(() => ""),
    );
    const marks = yield* runGit({
      cwd: run.worktreePath,
      args: ["config", "--get-regexp", "^remote\\..*\\.gh-resolved$"],
      answer: 1,
    }).pipe(
      Effect.map(({ stdout }) => stdout.trim()),
      Effect.orElseSucceed(() => ""),
    );
    return safeText(
      [
        environment.GH_REPO === undefined ? "" : `GH_REPO=${environment.GH_REPO}`,
        remotes === "" ? "" : `git remotes: ${remotes.replaceAll("\n", ", ")}`,
        marks === "" ? "" : `GitHub resolution marks: ${marks.replaceAll("\n", "; ")}`,
      ]
        .filter((line) => line !== "")
        .join(". "),
    );
  });

  const refusePullRequest = (run: Run, message: string) =>
    pullRequestDiagnostics(run).pipe(
      Effect.flatMap((diagnostics) =>
        Effect.fail(
          failed(
            `${message}${diagnostics === "" ? "" : ` ${diagnostics}.`} Unset GH_REPO or run gh repo set-default ${FORK_REPOSITORY}; fix the remote with git remote set-url origin ${FORK_URL}.`,
          ),
        ),
      ),
    );

  const requirePullRequestTarget = Effect.fn("RepositoryReader.requirePullRequestTarget")(
    function* (run: Run, remoteUrl: string) {
      const context = { provider: GITHUB_PROVIDER, remoteName: "origin", remoteUrl };
      const resolved = yield* Effect.result(
        sourceControlProviders.resolveHandle({ cwd: run.worktreePath, context }),
      );
      if (Result.isFailure(resolved)) {
        return yield* refusePullRequest(
          run,
          `Could not resolve GitHub's pull-request target: ${reasonOf(resolved.failure)}.`,
        );
      }
      const handle = resolved.success as typeof resolved.success | null;
      if (handle === null) {
        return yield* refusePullRequest(run, "GitHub's repository resolution is missing.");
      }
      if (handle.provider.kind !== GITHUB_PROVIDER.kind) {
        return yield* refusePullRequest(
          run,
          `The selected source control provider is ${handle.provider.kind}, not GitHub.`,
        );
      }
      const createsChangeRequestsIn = handle.provider.createsChangeRequestsIn;
      if (createsChangeRequestsIn === undefined) {
        return yield* refusePullRequest(
          run,
          "The GitHub provider cannot verify its pull-request target.",
        );
      }
      const target = yield* Effect.result(
        createsChangeRequestsIn({
          cwd: run.worktreePath,
          context: handle.context ?? context,
          repository: FORK_REPOSITORY,
        }),
      );
      if (Result.isFailure(target)) {
        return yield* refusePullRequest(
          run,
          `Could not verify GitHub's pull-request target: ${reasonOf(target.failure)}.`,
        );
      }
      if (!target.success) {
        return yield* refusePullRequest(
          run,
          `GitHub's repository resolution does not target ${FORK_REPOSITORY}.`,
        );
      }
    },
  );

  const requireFork = Effect.fn("RepositoryReader.requireFork")(
    function* (run: Run, use: "push" | "pull-request" | "merge") {
      const originUrls = yield* requireStoredFork(run.forkCheckoutPath);
      yield* requireResolvedPushTargets(run);
      if (use === "pull-request") yield* requirePullRequestTarget(run, originUrls[0]!);
    },
    Effect.provideService(GitVcsDriver.GitVcsDriver, git),
  );

  return RepositoryReader.of({ observe, requireFork });
});

const readerLayer = Layer.effect(RepositoryReader, make);

export const layer = Layer.effect(
  FactsModule,
  Effect.gen(function* () {
    const reader = yield* RepositoryReader;
    const read = Effect.fn("FactsModule.read")(function* (run: Run) {
      const observation = yield* reader.observe(run, "now");
      return factsOf(run, observation, DateTime.formatIso(yield* DateTime.now));
    });
    return FactsModule.of({ read });
  }),
).pipe(Layer.provideMerge(readerLayer));
