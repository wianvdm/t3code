import {
  type Activity,
  type Check,
  type Finding,
  type MergeCommit,
  MergeFailure,
  type Run,
  type Sha,
  type Ship,
  type Status,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import { FORK_HOST, FORK_REPOSITORY } from "@t3tools/plusplus/forkRepository";
import { activityText, isImportantActivity } from "@t3tools/plusplus/upstreamMergeActivity";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import { flow } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";

import { GitManager, GitVcsDriver, ProcessRunner, PullRequestService } from "../facade.server.ts";
import { capFindings, runGit } from "./checkList.ts";
import {
  factsOf,
  type Observation,
  type PullRequestReading,
  type Reading,
  RepositoryReader,
  REQUIRED_CHECKS,
} from "./facts.ts";
import { MergeConfig } from "./mergeConfig.ts";
import { trimActivity } from "./applyDecisions.ts";
import { type Allowed, RunStore, ShipModule } from "./modules.ts";
import { adopt, adoptable, landedPatch, outsideNotes } from "./outsideMerge.ts";
import { pullRequestBody, pullRequestTitle, replaceMergeRecord } from "./pullRequestBody.ts";

// A release can push about 100 MiB, and a push that is cut off starts again from zero.
const PUSH_LIMIT = Duration.minutes(30);
const GITHUB_WRITE_LIMIT = Duration.minutes(2);
const LOG_LIMIT = Duration.minutes(1);
const GITHUB_READ_LIMIT = Duration.minutes(1);
const LOG_CONCURRENCY = 4;
const MERGE_READ_BACKS = 5;
const MERGE_READ_BACK_PAUSE = Duration.seconds(2);
const LOG_TAIL_LINES = 200;
const LAST_LOG_LINES = 15;
const SYNC_LABEL = "upstream-sync";
const FORGE_CHECK_ID = "workflow-forge";
const CONTEXT_BUDGET_CHECK = REQUIRED_CHECKS[1];
const CONTEXT_GROWTH_TEXT = "Agent context grew compared to main";
const CONTEXT_LABEL = "agent-context-increase";

const COMMAND_STATE = { step: ["ship"], status: ["waiting"] } as const;

const CREDENTIALS = /\/\/[^/@\s]+@/g;
const ANSI_ESCAPE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
// `gh` puts the job and the step, each ending in a tab, before the time.
const LOG_TIMESTAMP = /^(?:[^\t]*\t){0,2}\uFEFF?\d{4}-\d{2}-\d{2}T[\d:.]+Z ?/;
// GitHub also prints each step's script, so only a line it marked itself is an error.
const ERROR_LINE = /^##\[error\](?:::error(?:\s+(.*?))?::)?(.*)$/;
const ERROR_PLACE = /^(.+?)\((\d+),\d+\):\s+(.*)$/;
const ERROR_FILE = /(?:^|,)file=([^,]+)/;
const ERROR_LINE_NUMBER = /(?:^|,)line=(\d+)/;
const ERROR_MARK = "##[error]";
const EXIT_NOISE = "Process completed with exit code";
const UNREADABLE_LOG = "Could not read the log of";
const OVER: ReadonlyArray<Status> = ["done", "removing", "discarded", "closed"];

type ShipServices =
  | RunStore
  | RepositoryReader
  | MergeConfig
  | GitVcsDriver.GitVcsDriver
  | GitManager.GitManager
  | PullRequestService.PullRequestService
  | ProcessRunner.ProcessRunner
  | FileSystem.FileSystem
  | Path.Path;

/** A run that waits in step `ship`. */
type Shipping = Run & { readonly ship: Ship; readonly commit: MergeCommit };

interface Derived {
  readonly ship: Ship;
  readonly note?: string;
}

const reasonOf = (cause: { readonly message: string }) => cause.message.replace(CREDENTIALS, "//");

const refusal = (code: MergeFailure["code"], message: string) =>
  new MergeFailure({ code, message });
const operationFailed = (message: string) => refusal("operation_failed", message);
const failedBy = (cause: { readonly message: string }) => operationFailed(reasonOf(cause));

const tookTooLong = (what: string, limit: Duration.Duration) => () =>
  Effect.fail({ message: `${what} took longer than ${Duration.format(limit)}.` });

const known = <A>(reading: Reading<A>, what: string) =>
  reading.known
    ? Effect.succeed(reading.value)
    : Effect.fail(operationFailed(`Could not read ${what}: ${reading.reason}`));

const isKnown = <A>(reading: Reading<A>, value: A) => reading.known && reading.value === value;

const currentTime = Effect.map(DateTime.now, DateTime.formatIso);

const withActivity = (run: Run, entries: ReadonlyArray<Activity>): Run => ({
  ...run,
  activity: trimActivity([...run.activity, ...entries]),
});

/** The page shows a line of scope `step` only during its step, so a later step writes it again. */
const isNewText = (run: Run) => (text: string) => {
  const since = isImportantActivity(text) === "step" ? run.stepStartedAt : "";
  return !run.activity.some((each) => each.text === text && each.at >= since);
};

const isShipping = (run: Run): run is Shipping =>
  run.step === "ship" &&
  run.status === "waiting" &&
  run.ship !== undefined &&
  run.commit !== undefined;

const forgeChecks = (run: Run) =>
  run.checks.results.filter(
    (check) => check.id === FORGE_CHECK_ID && check.state === "passed" && check.findings.length > 0,
  );

const withoutPullRequest = (ship: Ship): Ship => {
  const {
    prNumber: _number,
    prUrl: _url,
    openedAt: _openedAt,
    mergedAt: _mergedAt,
    ...rest
  } = ship;
  return rest;
};

const withPullRequest = (ship: Ship, pullRequest: PullRequestReading): Ship => ({
  ...withoutPullRequest(ship),
  prNumber: pullRequest.number,
  prUrl: pullRequest.url,
  openedAt: pullRequest.createdAt,
});

interface Change {
  readonly ship?: Ship;
  readonly texts?: ReadonlyArray<string>;
}

/** A merged pull request of the same branch name can be an earlier run's. */
const ownReading = (run: Run, observation: Observation): Observation => {
  const { pullRequest, upstreamInBase } = observation;
  if (!pullRequest.known || pullRequest.value?.state !== "merged") return observation;
  const { number, headSha } = pullRequest.value;
  const heads = [run.commit?.sha, run.ship?.pushedSha];
  const isOwn = number === run.ship?.prNumber || (headSha !== null && heads.includes(headSha));
  if (isOwn || isKnown(upstreamInBase, true)) return observation;
  // Without the base reading it cannot be told apart from none, so nothing is taken from it.
  const other: Observation["pullRequest"] = upstreamInBase.known
    ? { known: true, value: null }
    : { known: false, reason: upstreamInBase.reason };
  return { ...observation, pullRequest: other };
};

const observeRun = Effect.fn("upstreamMerge.ship.observeRun")(function* (
  run: Run,
  age: "now" | "recent",
) {
  const reader = yield* RepositoryReader;
  return ownReading(run, yield* reader.observe(run, age));
});

/** What a command saves, once it has read the remote back. */
const record = Effect.fn("upstreamMerge.ship.record")(function* (
  run: Run,
  observation: Observation,
  { ship, texts = [] }: Change,
) {
  const store = yield* RunStore;
  const at = yield* currentTime;
  return yield* store.change(run.runId, COMMAND_STATE, (current) => {
    const entries = texts.map((text) => ({ at, by: "you" as const, text }));
    const next = withActivity({ ...current, ...(ship === undefined ? {} : { ship }) }, entries);
    return { ...next, facts: factsOf(next, observation, at) };
  });
});

const failWrite = Effect.fn("upstreamMerge.ship.failWrite")(function* (
  run: Run,
  observation: Observation,
  message: string,
) {
  yield* record(run, observation, {});
  return yield* operationFailed(message);
});

/** How to bring the branch back to the merge commit. */
const restoreBranch = Effect.fn("upstreamMerge.ship.restoreBranch")(function* (run: Run, sha: Sha) {
  const ref = `refs/heads/${run.branch}`;
  const args = ["rev-parse", "--verify", "--quiet", ref];
  const { exitCode } = yield* runGit({ cwd: run.forkCheckoutPath, args, answer: 1 });
  if (exitCode === 1) return `Create it again: \`git branch ${run.branch} ${sha}\`.`;
  return `Keep extra commits on another branch (\`git branch <name> ${run.branch}\`), then point it back: \`git -C "${run.worktreePath}" reset --keep ${sha}\`.`;
});

const requireCommit = Effect.fn("upstreamMerge.ship.requireCommit")(function* (
  run: Run,
  observation: Observation,
) {
  const local = yield* known(observation.localCommit, "the local merge commit");
  if (run.commit !== undefined && local === null) {
    const { sha } = run.commit;
    const restore = yield* restoreBranch(run, sha);
    return yield* refusal(
      "stale",
      `${run.branch} no longer points at ${sha}, the merge commit. ${restore}`,
    );
  }
  if (run.commit === undefined || local?.sha !== run.commit.sha) {
    return yield* refusal("stale", "The merge commit changed.");
  }
  return run.commit;
});

// Push

const foreignBranch = (run: Run, observation: Observation, remote: Sha) => {
  const { branch, ship } = run;
  const reset =
    ship?.pushedSha === undefined
      ? `delete origin/${branch}`
      : `reset origin/${branch} to ${ship.pushedSha}`;
  const { pullRequest } = observation;
  const isOpen = pullRequest.known && pullRequest.value?.state === "open";
  const close = isOpen ? " or close the pull request and discard this merge" : "";
  return operationFailed(
    `origin/${branch} is at ${remote}, which this merge did not push. Nothing was pushed. To go on, ${reset}${close}.`,
  );
};

const pushArguments = (branch: string, sha: Sha, expected: Sha | "") => [
  "push",
  "--no-verify",
  "--porcelain",
  "--no-follow-tags",
  "--recurse-submodules=no",
  `--force-with-lease=refs/heads/${branch}:${expected}`,
  "origin",
  `${sha}:refs/heads/${branch}`,
];

/** Git's own words for a push that failed, or null. */
const pushCommit = Effect.fn("upstreamMerge.ship.pushCommit")(function* (
  run: Run,
  sha: Sha,
  expected: Sha | "",
) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  return yield* git
    .execute({
      operation: "upstreamMerge.ship.push",
      cwd: run.forkCheckoutPath,
      args: pushArguments(run.branch, sha, expected),
      timeoutMs: Duration.toMillis(PUSH_LIMIT),
      allowNonZeroExit: true,
      pushes: true,
    })
    .pipe(
      Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "none" }),
      Effect.map(({ exitCode, stdout, stderr }) => {
        if (exitCode === 0) return null;
        const rejected = stdout.split("\n").filter((line) => line.startsWith("!"));
        return reasonOf({ message: [...rejected, stderr.trim()].join("\n") });
      }),
      Effect.catch((cause) => Effect.succeed(reasonOf(cause))),
    );
});

/** Local only. `createPullRequest` pushes when the branch has no upstream or no tracking ref. */
const trackBranch = Effect.fn("upstreamMerge.ship.trackBranch")(function* (run: Run, sha: Sha) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const cwd = run.forkCheckoutPath;
  yield* runGit({ cwd, args: ["update-ref", `refs/remotes/origin/${run.branch}`, sha] });
  yield* git
    .setBranchUpstream({ cwd, branch: run.branch, remoteName: "origin", remoteBranch: run.branch })
    .pipe(Effect.mapError(failedBy));
});

const shipAfterPush = (run: Run, observation: Observation, sha: Sha): Ship => {
  const ship: Ship = {
    ...(run.ship ?? { stage: "push" }),
    pushedSha: sha,
    requiredChecks: forgeChecks(run),
  };
  const reading = observation.pullRequest;
  if (!reading.known) {
    return { ...ship, stage: ship.prNumber === undefined ? "open-pr" : "ci" };
  }
  if (reading.value === null) return { ...withoutPullRequest(ship), stage: "open-pr" };
  const stage = reading.value.state === "open" ? "ci" : "pr-closed";
  return { ...withPullRequest(ship, reading.value), stage };
};

const referenceOf = (run: Run, number: number) => ({
  projectId: run.projectId,
  host: FORK_HOST,
  repository: FORK_REPOSITORY,
  number,
});

const rewriteRecord = Effect.fn("upstreamMerge.ship.rewriteRecord")(function* (
  run: Run & { readonly commit: MergeCommit },
  number: number,
) {
  const pullRequests = yield* PullRequestService.PullRequestService;
  const reference = referenceOf(run, number);
  yield* pullRequests.invalidate({ reference });
  const { body } = yield* pullRequests.detail({ ...reference, allowStale: false }).pipe(
    Effect.timeoutOrElse({
      duration: GITHUB_READ_LIMIT,
      orElse: tookTooLong("Reading the pull request", GITHUB_READ_LIMIT),
    }),
  );
  const next = replaceMergeRecord(body, run);
  if (next === null) {
    return [activityText.descriptionNotUpdated("its record markers are missing or changed.")];
  }
  if (next === body) return [];
  yield* pullRequests.update({ ...reference, body: next }).pipe(
    Effect.timeoutOrElse({
      duration: GITHUB_WRITE_LIMIT,
      orElse: tookTooLong("Updating the pull request", GITHUB_WRITE_LIMIT),
    }),
  );
  return [];
});

/** The description names the merge commit, so a push of another one rewrites that part. */
const describePush = Effect.fn("upstreamMerge.ship.describePush")(function* (
  run: Run,
  observation: Observation,
) {
  const { commit, ship } = run;
  if (commit === undefined || ship?.pushedSha === commit.sha) return [];
  const reading = observation.pullRequest;
  if (!reading.known) {
    return ship?.prNumber === undefined ? [] : [activityText.descriptionNotUpdated(reading.reason)];
  }
  if (reading.value?.state !== "open") return [];
  return yield* rewriteRecord({ ...run, commit }, reading.value.number).pipe(
    Effect.catch((cause) => Effect.succeed([activityText.descriptionNotUpdated(reasonOf(cause))])),
  );
});

/** One event, one line: the outside merge names a squash or a foreign commit itself. */
const ownTexts = (run: Run, observation: Observation, note: string | undefined) => {
  if (note === undefined || outsideNotes(run, observation).length > 0) return [];
  return [note].filter(isNewText(run));
};

/** The line for an open pull request without the label, or none. */
const missingLabel = ({ pullRequest }: Observation) => {
  const open = pullRequest.known && pullRequest.value?.state === "open" ? pullRequest.value : null;
  if (open === null || open.labels.includes(SYNC_LABEL)) return [];
  const command = `gh pr edit ${open.number} -R ${FORK_REPOSITORY} --add-label ${SYNC_LABEL}`;
  return [activityText.labelMissing(SYNC_LABEL, command)];
};

const finishPush = Effect.fn("upstreamMerge.ship.finishPush")(function* (
  run: Run,
  observation: Observation,
  sha: Sha,
) {
  // The push landed, so a local failure must not report it as failed.
  const untracked = yield* trackBranch(run, sha).pipe(
    Effect.as([]),
    Effect.catch((failure) =>
      Effect.succeed([`The local tracking branch was not set: ${failure.message}`]),
    ),
  );
  const undescribed = yield* describePush(run, observation);
  const unlabelled = missingLabel(observation).filter(isNewText(run));
  return yield* record(run, observation, {
    ship: shipAfterPush(run, observation, sha),
    texts: [`Pushed ${sha} to origin/${run.branch}.`, ...unlabelled, ...undescribed, ...untracked],
  });
});

interface LandedSave {
  readonly patch: NonNullable<ReturnType<typeof landedPatch>>;
  readonly allowed: Allowed;
}

const finishLanded = Effect.fn("upstreamMerge.ship.finishLanded")(function* (
  run: Run,
  observation: Observation,
  save: LandedSave,
) {
  const store = yield* RunStore;
  const now = yield* currentTime;
  return yield* store.change(run.runId, save.allowed, (current) => {
    const next = save.patch(current, now);
    return { ...next, facts: factsOf(next, observation, now) };
  });
});

const isMerged = ({ pullRequest }: Observation) =>
  pullRequest.known && pullRequest.value?.state === "merged";

/** After a merge, push and open pull request write nothing to the remote. */
const settleMerged = Effect.fn("upstreamMerge.ship.settleMerged")(function* (
  run: Run,
  observation: Observation,
) {
  const patch = isKnown(observation.upstreamInBase, true) ? landedPatch(run, observation) : null;
  if (patch !== null) {
    return yield* finishLanded(run, observation, { patch, allowed: COMMAND_STATE });
  }
  const derived = isShipping(run) ? yield* deriveShip(run, observation) : undefined;
  const texts = ownTexts(run, observation, derived?.note);
  yield* record(run, observation, derived === undefined ? {} : { ship: derived.ship, texts });
  const reason = derived?.note ?? "This release or its pull request is already merged.";
  return yield* operationFailed(`${reason} Nothing was written to origin.`);
});

const push = Effect.fn("upstreamMerge.ship.push")(function* (run: Run, sha: Sha) {
  const reader = yield* RepositoryReader;
  yield* reader.requireFork(run, "push");
  const observation = yield* observeRun(run, "now");
  if (isKnown(observation.upstreamInBase, true) || isMerged(observation)) {
    return yield* settleMerged(run, observation);
  }
  const commit = yield* requireCommit(run, observation);
  if (commit.sha !== sha) return yield* refusal("stale", "The merge commit changed.");

  const remote = yield* known(observation.remoteSha, "the branch on origin");
  if (remote === sha) return yield* finishPush(run, observation, sha);
  if (remote !== null && remote !== run.ship?.pushedSha) {
    return yield* foreignBranch(run, observation, remote);
  }

  const problem = yield* pushCommit(run, sha, remote ?? "");
  const after = yield* observeRun(run, "now");
  if (isKnown(after.remoteSha, sha)) return yield* finishPush(run, after, sha);
  return yield* failWrite(run, after, problem ?? `origin/${run.branch} does not show ${sha}.`);
});

// Pull request

const requireNoPushRemote = Effect.fn("upstreamMerge.ship.requireNoPushRemote")(function* (
  run: Run,
) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const current = { branch: run.branch, hasUpstream: true };
  const target = yield* git
    .resolvePushTarget(run.worktreePath, current)
    .pipe(Effect.mapError(failedBy));
  if (target?.viaPushRemote !== true) return;
  const branchSetting = `branch.${run.branch}.pushRemote`;
  const ofBranch = yield* git
    .readConfigValue(run.worktreePath, branchSetting)
    .pipe(Effect.mapError(failedBy));
  const setting = ofBranch === null ? "remote.pushDefault" : branchSetting;
  return yield* operationFailed(
    `The git setting ${setting} sends pushes to ${target.remoteName}. Unset it: git config --unset ${setting}`,
  );
});

const requireNothingToPush = Effect.fn("upstreamMerge.ship.requireNothingToPush")(function* (
  run: Run,
) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const status = yield* git
    .statusDetails(run.worktreePath, { includeNumstat: false })
    .pipe(Effect.mapError(failedBy));
  if (status.branch !== run.branch) {
    return yield* operationFailed(`The merge folder is not on the branch ${run.branch}.`);
  }
  if (status.upstreamRef !== `origin/${run.branch}` || status.aheadCount > 0) {
    return yield* operationFailed(
      `${run.branch} does not match origin/${run.branch}, so opening a pull request would push.`,
    );
  }
  yield* requireNoPushRemote(run);
});

const createPullRequest = Effect.fn("upstreamMerge.ship.createPullRequest")(function* (
  run: Run,
  commit: MergeCommit,
) {
  const gitManager = yield* GitManager.GitManager;
  const config = yield* MergeConfig;
  return yield* gitManager
    .createPullRequest({
      cwd: run.forkCheckoutPath,
      headBranch: run.branch,
      projectId: run.projectId,
      title: pullRequestTitle(run),
      body: pullRequestBody({ ...run, commit }),
      baseBranch: config.baseBranch,
      labels: [SYNC_LABEL],
      pushHooks: "off",
    })
    .pipe(
      Effect.timeoutOrElse({
        duration: GITHUB_WRITE_LIMIT,
        orElse: tookTooLong("Opening the pull request", GITHUB_WRITE_LIMIT),
      }),
      Effect.as(null),
      Effect.catch((cause) => Effect.succeed(reasonOf(cause))),
    );
});

interface Opened {
  readonly pullRequest: PullRequestReading;
  readonly sha: Sha;
  readonly texts: ReadonlyArray<string>;
}

const recordOpened = (run: Run, observation: Observation, opened: Opened) => {
  const { pullRequest, sha } = opened;
  const texts = [...opened.texts, ...missingLabel(observation)];
  const ship = run.ship ?? { stage: "open-pr", requiredChecks: forgeChecks(run) };
  return record(run, observation, {
    ship: { ...withPullRequest(ship, pullRequest), pushedSha: sha, stage: "ci" },
    texts,
  });
};

const openPullRequest = Effect.fn("upstreamMerge.ship.openPullRequest")(function* (run: Run) {
  const reader = yield* RepositoryReader;
  yield* reader.requireFork(run, "pull-request");
  const observation = yield* observeRun(run, "now");
  if (isKnown(observation.upstreamInBase, true) || isMerged(observation)) {
    return yield* settleMerged(run, observation);
  }
  const commit = yield* requireCommit(run, observation);
  const { sha } = commit;
  const remote = yield* known(observation.remoteSha, "the branch on origin");
  if (remote !== null && remote !== sha && remote !== run.ship?.pushedSha) {
    return yield* foreignBranch(run, observation, remote);
  }
  if (remote !== sha) {
    return yield* operationFailed(`origin/${run.branch} does not hold the merge commit ${sha}.`);
  }
  const existing = yield* known(observation.pullRequest, "the pull request");
  if (existing?.state === "open") {
    const texts = [`Took over the open pull request #${existing.number}.`];
    return yield* recordOpened(run, observation, { pullRequest: existing, sha, texts });
  }

  yield* trackBranch(run, sha);
  yield* requireNothingToPush(run);
  const problem = yield* createPullRequest(run, commit);
  const after = yield* observeRun(run, "now");
  if (after.remoteSha.known && after.remoteSha.value !== sha) {
    return yield* failWrite(
      run,
      after,
      `origin/${run.branch} moved while the pull request was opened. It no longer holds ${sha}.`,
    );
  }
  const found = after.pullRequest.known ? after.pullRequest.value : null;
  if (found?.state !== "open" || found.headSha !== sha || !after.remoteSha.known) {
    return yield* failWrite(run, after, problem ?? "GitHub does not show the pull request yet.");
  }
  const texts = [`Opened pull request #${found.number}.`];
  return yield* recordOpened(run, after, { pullRequest: found, sha, texts });
});

// Reading the stage

const isInBase = Effect.fn("upstreamMerge.ship.isInBase")(function* (run: Run, sha: Sha) {
  const { baseBranch } = yield* MergeConfig;
  const base = `refs/remotes/origin/${baseBranch}`;
  const args = ["--no-replace-objects", "merge-base", "--is-ancestor", sha, base];
  return yield* runGit({ cwd: run.forkCheckoutPath, args, answer: 1 }).pipe(
    Effect.map(({ exitCode }) => exitCode === 0),
    Effect.orElseSucceed(() => false),
  );
});

const isSquashed = Effect.fn("upstreamMerge.ship.isSquashed")(function* (
  run: Run,
  upstreamInBase: Reading<boolean>,
  pullRequest: PullRequestReading,
) {
  const { mergeCommitSha } = pullRequest;
  if (!isKnown(upstreamInBase, false) || mergeCommitSha === null) return false;
  return yield* isInBase(run, mergeCommitSha);
});

const closedShip = (run: Shipping, pullRequest: PullRequestReading): Ship => ({
  ...withPullRequest(run.ship, pullRequest),
  stage: "pr-closed",
  requiredChecks: forgeChecks(run),
});

const mergedShip = Effect.fn("upstreamMerge.ship.mergedShip")(function* (
  run: Shipping,
  observation: Observation,
  pullRequest: PullRequestReading,
): Effect.fn.Return<Derived, never, MergeConfig | GitVcsDriver.GitVcsDriver> {
  const { upstreamInBase } = observation;
  if (!upstreamInBase.known && run.ship.stage === "pr-closed") return { ship: run.ship };
  const { baseBranch } = yield* MergeConfig;
  const { number } = pullRequest;
  if (yield* isSquashed(run, upstreamInBase, pullRequest)) {
    const note = `Pull request #${number} was squashed or rebased into ${baseBranch}. Git does not know ${run.tag} as merged, so it is not merged.`;
    return { ship: closedShip(run, pullRequest), note };
  }
  const mergedAt = run.ship.mergedAt ?? pullRequest.mergedAt ?? (yield* currentTime);
  const ship = { ...withPullRequest(run.ship, pullRequest), mergedAt };
  if (isKnown(upstreamInBase, true)) return { ship };
  const note = `GitHub merged pull request #${number}, but origin/${baseBranch} does not show ${run.tag} yet.`;
  return { ship, note };
});

const annotationOf = (line: string): ReadonlyArray<Finding> => {
  const [, properties = "", text = ""] = ERROR_LINE.exec(line) ?? [];
  if (text === "" || text.startsWith(EXIT_NOISE)) return [];
  const [, placeFile, placeLine, placeMessage] = ERROR_PLACE.exec(text) ?? [];
  const file = ERROR_FILE.exec(properties)?.[1] ?? placeFile;
  const number = ERROR_LINE_NUMBER.exec(properties)?.[1] ?? placeLine;
  return [
    {
      message: placeMessage ?? text,
      ...(file === undefined ? {} : { path: file }),
      ...(number === undefined ? {} : { line: Number(number) }),
    },
  ];
};

const logLines = (log: string) =>
  log
    .split(/\r?\n/)
    .map((line) => line.replace(ANSI_ESCAPE, "").replace(LOG_TIMESTAMP, ""))
    .filter((line) => line.trim() !== "");

const unreadableLog = (check: Check, reason: string): Finding => ({
  message: [`${UNREADABLE_LOG} ${check.label}: ${reason}`, check.url]
    .filter((part) => part !== undefined)
    .join("\n"),
});

const contextGrowth = (number: number): Finding => ({
  message: `${CONTEXT_GROWTH_TEXT}. Add the label if the growth is meant.`,
  userOnly: true,
  commands: [`gh pr edit ${number} -R ${FORK_REPOSITORY} --add-label ${CONTEXT_LABEL}`],
});

interface FailedLog {
  readonly check: Check;
  readonly number: number;
  readonly log: string;
}

const findingsOf = ({ check, number, log }: FailedLog): ReadonlyArray<Finding> => {
  const lines = logLines(log);
  const annotations = lines.flatMap(annotationOf);
  const isGrowth = annotations.some(({ message }) => message.includes(CONTEXT_GROWTH_TEXT));
  if (check.label === CONTEXT_BUDGET_CHECK && isGrowth) return [contextGrowth(number)];
  if (annotations.length > 0) return capFindings(annotations);
  // GitHub prints clean-up after the error that failed the step.
  const lastError = lines.findLastIndex((line) => line.startsWith(ERROR_MARK));
  const cause = lastError > 0 ? lines.slice(0, lastError) : lines;
  return [{ message: cause.slice(-LAST_LOG_LINES).join("\n") }];
};

/** `deadline` is shared by all logs of one reading. */
const readFindings = Effect.fn("upstreamMerge.ship.readFindings")(function* (
  run: Shipping,
  check: Check,
  deadline: number,
) {
  const remaining = deadline - (yield* Clock.currentTimeMillis);
  const tooSlow = `Reading the logs took longer than ${Duration.format(LOG_LIMIT)}.`;
  if (remaining <= 0) return [unreadableLog(check, tooSlow)];
  const pullRequests = yield* PullRequestService.PullRequestService;
  const number = run.ship.prNumber!;
  return yield* pullRequests
    .checkLogs({
      projectId: run.projectId,
      host: FORK_HOST,
      repository: FORK_REPOSITORY,
      number,
      check: check.label,
      tailLines: LOG_TAIL_LINES,
    })
    .pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(remaining),
        orElse: () => Effect.fail({ message: tooSlow }),
      }),
      Effect.map((logs) => {
        const log = logs.map((entry) => entry.log ?? "").join("\n");
        if (log.trim() !== "") return findingsOf({ check, number, log });
        const detail = logs.map((entry) => entry.detail).find((each) => each !== null);
        return [unreadableLog(check, detail ?? "GitHub holds no log for it.")];
      }),
      Effect.catch((cause) => Effect.succeed([unreadableLog(check, reasonOf(cause))])),
    );
});

/** Whether `saved` holds what the log of this run of the check said. */
const isReadLog = (saved: Check, check: Check) =>
  saved.id === check.id &&
  saved.state === "failed" &&
  saved.url === check.url &&
  saved.findings.length > 0 &&
  !saved.findings.some((finding) => finding.message.startsWith(UNREADABLE_LOG));

/** A log is read once per head and failed check: a new head empties `requiredChecks`. */
const withFindings = Effect.fn("upstreamMerge.ship.withFindings")(function* (
  run: Shipping,
  check: Check,
  deadline: number,
) {
  if (check.state === "skipped") {
    return { ...check, findings: [{ message: `${check.label} did not run on this commit.` }] };
  }
  if (check.state !== "failed") return check;
  const read = run.ship.requiredChecks.find((saved) => isReadLog(saved, check));
  return { ...check, findings: read?.findings ?? (yield* readFindings(run, check, deadline)) };
});

const isFixing = ({ ai }: Run) =>
  ai?.purpose === "ci" && (ai.state === "working" || ai.state === "waiting");

/** `run.ship` carries the open pull request and the pushed commit. */
const checkedShip = Effect.fn("upstreamMerge.ship.checkedShip")(function* (
  run: Shipping,
  observation: Observation,
) {
  const { ship } = run;
  const failedBefore = ship.stage === "ci-failed";
  if (failedBefore && run.checks.state !== "passed") return ship;
  const reading = observation.checks.known ? observation.checks.value : null;
  if (reading === null || reading.headSha !== run.commit.sha) {
    const requiredChecks = ship.requiredChecks.length > 0 ? ship.requiredChecks : forgeChecks(run);
    return { ...ship, stage: failedBefore ? "ci-failed" : "ci", requiredChecks } satisfies Ship;
  }

  const required = REQUIRED_CHECKS.flatMap((name) =>
    reading.required.filter((check) => check.label === name),
  );
  const isPresent = REQUIRED_CHECKS.every((name) => required.some((check) => check.label === name));
  if (isPresent && required.every((check) => check.state === "passed")) {
    const requiredChecks = [...forgeChecks(run), ...required];
    return { ...ship, stage: "ready", requiredChecks } satisfies Ship;
  }
  const hasFailed = required.some((check) => check.state === "failed" || check.state === "skipped");
  const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(LOG_LIMIT);
  const listed = yield* Effect.forEach(
    [...required, ...reading.otherFailed],
    (check) => withFindings(run, check, deadline),
    { concurrency: LOG_CONCURRENCY },
  );
  const requiredChecks = [...forgeChecks(run), ...listed];
  return { ...ship, stage: hasFailed ? "ci-failed" : "ci", requiredChecks } satisfies Ship;
});

const unreadPullRequest = (run: Shipping): Ship => {
  const { ship } = run;
  if (ship.stage === "ready") return { ...ship, stage: "ci" };
  if (ship.stage !== "push" && ship.stage !== "push-fix") return ship;
  const stage = ship.prNumber === undefined ? "open-pr" : "ci";
  return { ...ship, stage, requiredChecks: forgeChecks(run) };
};

/** The run with the merge commit as pushed. Checks of another head are dropped. */
const withPushedHead = (run: Shipping): Shipping => {
  const isSameHead = run.ship.pushedSha === run.commit.sha;
  const requiredChecks = isSameHead ? run.ship.requiredChecks : forgeChecks(run);
  return { ...run, ship: { ...run.ship, pushedSha: run.commit.sha, requiredChecks } };
};

/** GitHub refused it on a moved base, and nothing since shows that this changed. */
const isStillBehind = (run: Shipping, observation: Observation) =>
  run.ship.stage === "main-moved" &&
  run.ship.pushedSha === run.commit.sha &&
  !isKnown(observation.baseSha, run.pins.baseSha);

/** origin holds the merge commit, so the pull request decides. */
const pushedShipOf = Effect.fn("upstreamMerge.ship.pushedShipOf")(function* (
  run: Shipping,
  observation: Observation,
): Effect.fn.Return<
  Derived,
  never,
  MergeConfig | GitVcsDriver.GitVcsDriver | PullRequestService.PullRequestService
> {
  const pushed = withPushedHead(run);
  const reading = observation.pullRequest;
  if (!reading.known) return { ship: unreadPullRequest(pushed) };
  const pullRequest = reading.value;
  if (pullRequest === null) {
    const ship = withoutPullRequest(pushed.ship);
    return { ship: { ...ship, stage: "open-pr", requiredChecks: forgeChecks(run) } };
  }
  if (pullRequest.state === "closed") return { ship: closedShip(pushed, pullRequest) };

  const open = withPullRequest(pushed.ship, pullRequest);
  // Only a push of this app rewrites the description.
  const note =
    run.ship.pushedSha === run.commit.sha
      ? {}
      : { note: activityText.descriptionOutdated(run.commit.sha, pullRequest.number) };
  if (pullRequest.conflicting || isStillBehind(run, observation)) {
    return { ship: { ...open, stage: "main-moved", requiredChecks: forgeChecks(run) }, ...note };
  }
  return { ship: yield* checkedShip({ ...pushed, ship: open }, observation), ...note };
});

/** origin holds another commit than the run's. */
const movedShip = (run: Shipping, observation: Observation, remote: Sha): Derived => {
  const reading = observation.pullRequest;
  const pullRequest = reading.known ? reading.value : null;
  const isForeign = remote !== run.ship.pushedSha;
  const note = isForeign ? { note: activityText.foreignPush(run.branch, remote) } : {};
  if (pullRequest?.state === "closed" && isForeign) {
    return { ship: closedShip(run, pullRequest), ...note };
  }
  if (pullRequest?.state === "closed") {
    const ship = withPullRequest(run.ship, pullRequest);
    return {
      ship: { ...ship, stage: "push-fix", requiredChecks: [] },
      note: activityText.pullRequestClosed(pullRequest.number),
    };
  }
  const neverPushed = pullRequest === null && run.ship.stage === "push";
  if (isForeign && (!reading.known || neverPushed)) return { ship: run.ship, ...note };
  const ship = pullRequest === null ? run.ship : withPullRequest(run.ship, pullRequest);
  return { ship: { ...ship, stage: "push-fix", requiredChecks: [] }, ...note };
};

/** What one reading of the remotes says about the shipping stage. Writes nothing. */
const deriveShip = Effect.fn("upstreamMerge.ship.deriveShip")(function* (
  run: Shipping,
  observation: Observation,
): Effect.fn.Return<
  Derived,
  never,
  MergeConfig | GitVcsDriver.GitVcsDriver | PullRequestService.PullRequestService
> {
  const { remoteSha, pullRequest } = observation;
  const isPushed = isKnown(remoteSha, run.commit.sha);
  // A merged pull request comes first: GitHub deletes its branch.
  if (pullRequest.known && pullRequest.value?.state === "merged") {
    const merged = isPushed ? withPushedHead(run) : run;
    return yield* mergedShip(merged, observation, pullRequest.value);
  }
  if (!remoteSha.known) return { ship: run.ship };
  if (isPushed) return yield* pushedShipOf(run, observation);
  if (remoteSha.value !== null) return movedShip(run, observation, remoteSha.value);
  const { pushedSha: _pushedSha, ...ship } = run.ship;
  return { ship: { ...ship, stage: "push", requiredChecks: [] } };
});

/** Outside step `ship` only a closed, squashed or reopened pull request changes the stage. */
const outOfStepShip = Effect.fn("upstreamMerge.ship.outOfStepShip")(function* (
  run: Run,
  observation: Observation,
): Effect.fn.Return<Derived | undefined, never, MergeConfig | GitVcsDriver.GitVcsDriver> {
  const { ship } = run;
  const reading = observation.pullRequest;
  if (ship?.pushedSha === undefined || OVER.includes(run.status)) return undefined;
  if (!reading.known) return undefined;
  const isGone =
    isKnown(observation.remoteSha, null) &&
    (reading.value === null || reading.value.state === "closed");
  if (isGone) {
    const { pushedSha: _pushedSha, mergedAt: _mergedAt, ...rest } = ship;
    const stage = reading.value === null ? rest.stage : "pr-closed";
    return { ship: { ...rest, stage } };
  }
  if (reading.value === null) return undefined;
  if (reading.value.state === "open") {
    return ship.stage === "pr-closed" ? { ship: { ...ship, stage: "push-fix" } } : undefined;
  }
  const isClosed =
    reading.value.state === "closed" ||
    (yield* isSquashed(run, observation.upstreamInBase, reading.value));
  if (!isClosed) return undefined;
  const { mergedAt: _mergedAt, ...unmerged } = ship;
  return { ship: { ...unmerged, stage: "pr-closed" } };
});

const rereadShip = Effect.fn("upstreamMerge.ship.rereadShip")(function* (
  run: Run,
  observation: Observation,
) {
  // The fix being made answers these findings, so nothing replaces them underneath it.
  if (run.ship?.stage === "ci-failed" && isFixing(run)) return undefined;
  if (isShipping(run)) return yield* deriveShip(run, observation);
  return yield* outOfStepShip(run, observation);
});

// Merge

const mergeRefusal = (run: Run, observation: Observation, sha: Sha): MergeFailure | null => {
  const { upstreamInBase, pullRequest, remoteSha, checks } = observation;
  if (run.commit?.sha !== sha) return refusal("stale", "The merge commit changed.");
  if (!upstreamInBase.known) {
    return operationFailed(`Could not read the base branch: ${upstreamInBase.reason}`);
  }
  if (!pullRequest.known) {
    return operationFailed(`Could not read the pull request: ${pullRequest.reason}`);
  }
  const open = pullRequest.value;
  if (open?.state !== "open") return refusal("invalid_state", "There is no open pull request.");
  if (open.conflicting) return operationFailed("The pull request conflicts with its base.");
  if (!remoteSha.known) {
    return operationFailed(`Could not read the branch on origin: ${remoteSha.reason}`);
  }
  if ([open.headSha, remoteSha.value, run.ship?.pushedSha].some((head) => head !== sha)) {
    return refusal("stale", "The pull request head moved.");
  }
  if (!checks.known) return operationFailed(`Could not read the checks: ${checks.reason}`);
  if (checks.value?.headSha !== sha) return refusal("stale", "The checks are of another commit.");
  const required = checks.value.required;
  const notPassed = REQUIRED_CHECKS.filter((name) => {
    const found = required.filter((check) => check.label === name);
    return found.length === 0 || found.some((check) => check.state !== "passed");
  });
  return notPassed.length === 0
    ? null
    : operationFailed(`These required checks have not passed: ${notPassed.join(", ")}.`);
};

const recordDerived = Effect.fn("upstreamMerge.ship.recordDerived")(function* (
  run: Run,
  observation: Observation,
) {
  if (!isShipping(run)) return yield* record(run, observation, {});
  const { ship, note } = yield* deriveShip(run, observation);
  const texts = ownTexts(run, observation, note);
  return yield* record(run, observation, { ship, texts });
});

/** A lost or refused merge: the stage stays, unless main has to be merged in again. */
const failMerge = Effect.fn("upstreamMerge.ship.failMerge")(function* (
  run: Run,
  observation: Observation,
  problem: string | null,
) {
  const reading = observation.pullRequest;
  const open = reading.known && reading.value?.state === "open" ? reading.value : null;
  const { baseSha } = observation;
  // The ruleset of main refuses every branch that is behind, in words GitHub does not document.
  const behind = problem !== null && baseSha.known && baseSha.value !== run.pins.baseSha;
  const moved = open !== null && (open.conflicting || behind);
  const ship: Ship | undefined =
    moved && run.ship !== undefined ? { ...run.ship, stage: "main-moved" } : undefined;
  yield* record(run, observation, ship === undefined ? {} : { ship });
  return yield* operationFailed(problem ?? "GitHub does not show the merge yet.");
});

const readMergeBack = Effect.fn("upstreamMerge.ship.readMergeBack")(function* (
  run: Run,
  problem: string | null,
) {
  const after = yield* observeRun(run, "now").pipe(
    Effect.repeat({
      schedule: Schedule.spaced(MERGE_READ_BACK_PAUSE),
      times: MERGE_READ_BACKS - 1,
      while: (observation) => !isKnown(observation.upstreamInBase, true),
    }),
  );
  const patch = isKnown(after.upstreamInBase, true) ? landedPatch(run, after) : null;
  if (patch !== null) {
    return yield* finishLanded(run, after, { patch, allowed: COMMAND_STATE });
  }
  if (isMerged(after)) return yield* recordDerived(run, after);
  return yield* failMerge(run, after, problem);
});

const runMerge = Effect.fn("upstreamMerge.ship.runMerge")(function* (
  run: Run,
  number: number,
  sha: Sha,
) {
  const pullRequests = yield* PullRequestService.PullRequestService;
  return yield* pullRequests
    .runAction({
      projectId: run.projectId,
      host: FORK_HOST,
      repository: FORK_REPOSITORY,
      number,
      action: "merge",
      mergeMethod: "merge",
      expectedHeadSha: sha,
    })
    .pipe(
      Effect.timeoutOrElse({
        duration: GITHUB_WRITE_LIMIT,
        orElse: tookTooLong("Merging the pull request", GITHUB_WRITE_LIMIT),
      }),
      Effect.as(null),
      Effect.catch((cause) => Effect.succeed(reasonOf(cause))),
    );
});

const merge = Effect.fn("upstreamMerge.ship.merge")(function* (run: Run, sha: Sha) {
  const reader = yield* RepositoryReader;
  yield* reader.requireFork(run, "merge");
  const observation = yield* observeRun(run, "now");
  const pullRequest = observation.pullRequest.known ? observation.pullRequest.value : null;
  if (isKnown(observation.upstreamInBase, true) || isMerged(observation)) {
    return yield* readMergeBack(run, null);
  }
  const refused = mergeRefusal(run, observation, sha);
  if (refused !== null) {
    yield* recordDerived(run, observation);
    return yield* refused;
  }
  yield* requireCommit(run, observation);
  const problem = yield* runMerge(run, pullRequest!.number, sha);
  return yield* readMergeBack(run, problem);
});

// Refresh

const driftNotes = Effect.fn("upstreamMerge.ship.driftNotes")(function* (
  run: Run,
  observation: Observation,
) {
  // A finished merge moved the base itself.
  if (run.status === "done") return [];
  const { baseBranch } = yield* MergeConfig;
  const { baseSha, upstreamTagSha } = observation;
  const { pins, tag } = run;
  const baseMoved = baseSha.known && baseSha.value !== pins.baseSha;
  const tagMoved = upstreamTagSha?.known === true && upstreamTagSha.value !== pins.upstreamSha;
  return [
    ...(baseMoved
      ? [`origin/${baseBranch} moved on from ${pins.baseSha}, where this merge starts.`]
      : []),
    ...(tagMoved ? [activityText.tagMoved(tag, pins.upstreamSha)] : []),
  ];
});

interface Reread {
  readonly ship: Ship | undefined;
  readonly texts: ReadonlyArray<string>;
}

const saveRefresh = Effect.fn("upstreamMerge.ship.saveRefresh")(function* (
  run: Run,
  { ship, texts }: Reread,
) {
  const added = [...new Set(texts)].filter(isNewText(run));
  const changed = ship !== undefined && !Equal.equals(ship, run.ship);
  if (!changed && added.length === 0) return run;
  const store = yield* RunStore;
  const at = yield* currentTime;
  const allowed = { step: [run.step], status: [run.status] };
  return yield* store.change(run.runId, allowed, (current) => {
    const entries = added.map((text) => ({ at, by: "app" as const, text }));
    return withActivity({ ...current, ...(changed ? { ship } : {}) }, entries);
  });
});

/** Writes nothing to a remote: it runs on a timer, without anybody's click. */
const refresh = Effect.fn("upstreamMerge.ship.refresh")(function* (run: Run) {
  const observation = yield* observeRun(run, "recent");

  const patch = landedPatch(run, observation);
  if (patch !== null) {
    const allowed = { step: [run.step], status: [run.status] };
    return yield* finishLanded(run, observation, { patch, allowed });
  }
  const commit = adoptable(run, observation);
  if (commit !== null) return yield* adopt(run, commit);

  const derived = yield* rereadShip(run, observation);
  const outside = outsideNotes(run, observation);
  // Both name a squash and a foreign commit on origin; one line says it.
  const ownNote = derived?.note === undefined ? [] : [derived.note];
  const texts = [
    ...(outside.length > 0 ? outside : ownNote),
    ...(yield* driftNotes(run, observation)),
  ];
  return yield* saveRefresh(run, { ship: derived?.ship, texts });
});

const make = Effect.gen(function* () {
  const services = yield* Effect.context<ShipServices>();
  return ShipModule.of({
    push: flow(push, Effect.provideContext(services)),
    openPullRequest: flow(openPullRequest, Effect.provideContext(services)),
    merge: flow(merge, Effect.provideContext(services)),
    refresh: flow(refresh, Effect.provideContext(services)),
  });
});

export const layer = Layer.effect(ShipModule, make);
