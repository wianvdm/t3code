import {
  type Blocker,
  LISTED_FILES_LIMIT,
  MergeFailure,
  type Release,
  type Run,
  Tag,
  type Trial,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import { FORK_HOST, FORK_REPOSITORY } from "@t3tools/plusplus/forkRepository";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  REGISTRY_TOO_NEW_MESSAGE,
  SYNC_BRANCH_PREFIX,
  UPSTREAM_URL,
  upstreamReleaseRef,
} from "../../../../../scripts/upstreamSync/core.ts";
import { parseGitHubRepository, parseLines } from "../../../../../scripts/upstreamSync/parsers.ts";
import { GitVcsDriver } from "../facade.server.ts";
import { findMergeBase, repairHistory } from "./history.ts";
import { MergeConfig } from "./mergeConfig.ts";
import {
  CleanupModule,
  type Leftover,
  type Loss,
  type MergeProject,
  ReleaseModule,
  type ReleaseProject,
  RunStore,
  Script,
  type ScriptFailed,
} from "./modules.ts";
import * as Process from "./process.ts";

const UPSTREAM_REPOSITORY = new URL(UPSTREAM_URL).pathname.slice(1).replace(/\.git$/, "");
const LATEST_RELEASE_FIELDS = "{tag_name,draft,prerelease,published_at,html_url}";
const PROBE_LIMIT = Duration.seconds(30);
const FETCH_LIMIT_MS = Duration.toMillis(Duration.minutes(10));
const INSPECT_CONCURRENCY = 4;
const PROBED_TOOLS = ["node", "vp", "git"] as const;
/** Nobody can answer a prompt here, so a missing login must fail instead of waiting. */
const FETCH_ENVIRONMENT = { GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", LC_ALL: "C" };
/** Written by the merge itself, so it names the releases that are in the base branch. */
const MERGED_RELEASE_SUBJECT = "^Merge tag 'v[0-9.]+' into sync/upstream-v";
const FOLDER_INFIX = "-upstream-sync-";
/** Cleanup renames a folder to this before it deletes the contents in the background. */
const BEING_REMOVED = ".removing-";

const decodeLatestRelease = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      tag_name: Tag,
      draft: Schema.Literal(false),
      prerelease: Schema.Literal(false),
      published_at: Schema.String,
      html_url: Schema.String,
    }),
  ),
);
const isTag = Schema.is(Tag);

type FoundRelease = Pick<Release, "publishedAt" | "notesUrl"> & { readonly tag: string };
type CommitPair = Pick<Trial, "baseSha" | "upstreamSha">;
type GitOptions = Pick<GitVcsDriver.ExecuteGitInput, "env" | "timeoutMs">;
type ToolState = "runs" | "missing" | "silent" | "broken";
type Setting = Result.Result<string | null, MergeFailure>;
type FolderLoss = { readonly leftover: Leftover; readonly loss: Loss };
type ClearAnswer = {
  readonly leftover: Leftover;
  readonly result: Result.Result<
    Loss | { readonly kept: ReadonlyArray<string> } | null,
    MergeFailure
  >;
};

interface LocalState {
  readonly gitRuns: boolean;
  readonly originIsFork: boolean;
  /** Everything a `tools` blocker covers, one sentence each. */
  readonly toolProblems: ReadonlyArray<string>;
  readonly leftovers: ReadonlyArray<Leftover>;
  readonly leftoverError: string | null;
}

interface Offer {
  readonly project: ReleaseProject;
  readonly release: Release;
  readonly tag: string;
  readonly local: LocalState;
}

const failure = (code: MergeFailure["code"], message: string) =>
  new MergeFailure({ code, message });
const failed = (message: string) => failure("operation_failed", message);
const checkFirst = failure("invalid_state", "Check the release again first.");

const errorTextOf = (stderr: ReadonlyArray<string>) => {
  const errors = stderr.filter((line) => /^(?:fatal|error):/.test(line));
  // Every client gets this text, and a remote address may hold a token.
  return (errors.length > 0 ? errors : stderr).join("\n").replace(/\/\/[^/@\s]+@/g, "//");
};

const withoutOutcome = (release: Release): Release => {
  const { error: _error, blocker: _blocker, ...rest } = release;
  return rest;
};

const blocked = (release: Release, blocker: Blocker): Release => ({
  ...withoutOutcome(release),
  state: "blocked",
  blocker,
});

const offerOf = (release: Release, found: FoundRelease): Release => {
  if (release.tag === found.tag) return { ...release, ...found };
  const {
    trial: _trial,
    previousTag: _previousTag,
    publishedAt: _publishedAt,
    notesUrl: _notesUrl,
    ...rest
  } = release;
  const attention = release.skipped.includes(found.tag) ? "quiet" : "new";
  return { ...rest, ...found, attention };
};

const mergedOffer = (release: Release, mergedTag: string): Release => ({
  state: "none",
  attention: "quiet",
  skipped: release.skipped,
  mergedTag,
});

/** A finished run no longer needs its tag: only a check can find that the release is merged. */
const heldTagOf = (run: Run | null) =>
  run === null || ["done", "discarded", "closed"].includes(run.status) ? null : run.tag;

const isOwned = (leftover: Leftover) => leftover.ownedBy !== null;

const countFiles = (leftovers: ReadonlyArray<Leftover>) =>
  leftovers.reduce((total, leftover) => total + leftover.realFiles.count, 0);

const toolProblemsOf = (tools: ReadonlyMap<string, ToolState>) => {
  const inState = (wanted: ToolState) =>
    [...tools].filter(([, state]) => state === wanted).map(([tool]) => tool);
  const missing = inState("missing");
  return [
    ...(missing.length === 0
      ? []
      : [
          `The T3 Code server cannot run ${missing.join(", ")}. Install what is missing or add it to PATH, then restart the T3 Code server.`,
        ]),
    ...inState("silent").map((tool) => `${tool} did not answer in time.`),
    ...inState("broken").map((tool) => `${tool} --version failed.`),
  ];
};

const originProblem = (origin: Setting) => {
  if (Result.isFailure(origin)) return 'Could not read the git remote "origin".';
  if (origin.success === null) return 'The git remote "origin" is missing.';
  if (parseGitHubRepository(origin.success) === FORK_REPOSITORY.toLowerCase()) return null;
  return `The git remote "origin" does not point to ${FORK_REPOSITORY}.`;
};

const identityProblem = (setting: string, value: Setting) => {
  if (Result.isFailure(value)) return `Could not read git ${setting}.`;
  if (value.success !== null) return null;
  return `Git has no ${setting}. Set it with git config --global ${setting}.`;
};

const make = Effect.gen(function* () {
  const config = yield* MergeConfig;
  const store = yield* RunStore;
  const cleanup = yield* CleanupModule;
  const script = yield* Script;
  const processes = yield* Process.ProcessRunner;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const baseRef = `refs/remotes/origin/${config.baseBranch}`;

  const runGit = Effect.fn("ReleaseModule.runGit")(function* (
    cwd: string,
    args: ReadonlyArray<string>,
    options?: GitOptions,
  ) {
    return yield* git
      .execute({ operation: "ReleaseModule.git", cwd, args, allowNonZeroExit: true, ...options })
      .pipe(Effect.mapError((error) => failed(`git ${args[0]} did not finish: ${error.detail}`)));
  });

  const requireGit = Effect.fn("ReleaseModule.requireGit")(function* (
    cwd: string,
    args: ReadonlyArray<string>,
    options?: GitOptions,
  ) {
    const result = yield* runGit(cwd, args, options);
    if (result.exitCode === 0) return result.stdout.trim();
    return yield* failed(errorTextOf(parseLines(result.stderr)) || `git ${args[0]} failed.`);
  });

  // Local probes

  const probeTool = Effect.fn("ReleaseModule.probeTool")(function* (tool: string, cwd: string) {
    return yield* processes
      .run<never, never>({ command: tool, args: ["--version"], cwd, totalLimit: PROBE_LIMIT })
      .pipe(
        Effect.map((result): ToolState => (result.exitCode === 0 ? "runs" : "broken")),
        Effect.catchTags({
          ProcessSpawnError: () => Effect.succeed<ToolState>("missing"),
          ProcessTimeoutError: () => Effect.succeed<ToolState>("silent"),
        }),
      );
  });

  const readSetting = Effect.fn("ReleaseModule.readSetting")(function* (
    cwd: string,
    setting: string,
  ) {
    const result = yield* runGit(cwd, ["config", "--get", setting]);
    // 1 is git's answer for a setting that is not there. Anything else is a failed read.
    if (result.exitCode > 1) return yield* failed(`Could not read git ${setting}.`);
    return result.stdout.trim() || null;
  });

  const folderOf = (checkout: string, version: string) => `${checkout}${FOLDER_INFIX}${version}`;

  const siblingVersions = Effect.fn("ReleaseModule.siblingVersions")(function* (checkout: string) {
    const prefix = `${path.basename(checkout)}${FOLDER_INFIX}`;
    const names = yield* fileSystem
      .readDirectory(path.dirname(checkout))
      .pipe(Effect.mapError(() => failed("Could not look for old merge folders.")));
    return names
      .filter((name) => name.startsWith(`${prefix}v`) && !name.includes(BEING_REMOVED))
      .map((name) => name.slice(prefix.length));
  });

  const branchVersions = Effect.fn("ReleaseModule.branchVersions")(function* (checkout: string) {
    const prefix = `refs/heads/${SYNC_BRANCH_PREFIX}`;
    const args = ["for-each-ref", "--format=%(refname)", `${prefix}v*`];
    return parseLines(yield* requireGit(checkout, args)).map((ref) => ref.slice(prefix.length));
  });

  /** Everything that no run holds. Only `inspect` says who owns it. */
  const findLeftovers = Effect.fn("ReleaseModule.findLeftovers")(function* (checkout: string) {
    const versions = yield* Effect.all([siblingVersions(checkout), branchVersions(checkout)], {
      concurrency: "unbounded",
    });
    const paths = [...new Set(versions.flat())]
      .sort()
      .map((version) => folderOf(checkout, version));
    const inspected = yield* Effect.forEach(paths, (folder) => cleanup.inspect(folder), {
      concurrency: INSPECT_CONCURRENCY,
    });
    return inspected.filter((leftover) => leftover.ownedBy !== "run");
  });

  const probeLocally = Effect.fn("ReleaseModule.probeLocally")(function* (checkout: string) {
    const [states, name, email, origin, leftovers] = yield* Effect.all(
      [
        Effect.forEach(PROBED_TOOLS, (tool) => probeTool(tool, checkout), {
          concurrency: "unbounded",
        }),
        Effect.result(readSetting(checkout, "user.name")),
        Effect.result(readSetting(checkout, "user.email")),
        // The stored address: `git remote get-url` would apply a local redirect to it.
        Effect.result(readSetting(checkout, "remote.origin.url")),
        Effect.result(findLeftovers(checkout)),
      ],
      { concurrency: "unbounded" },
    );
    const tools = new Map(PROBED_TOOLS.map((tool, index) => [tool, states[index]!]));
    const gitRuns = tools.get("git") === "runs";
    const wrongOrigin = originProblem(origin);
    // Without git the other answers say nothing about the checkout.
    const gitProblems = gitRuns
      ? [identityProblem("user.name", name), identityProblem("user.email", email), wrongOrigin]
      : [];
    const problems = [...toolProblemsOf(tools), ...gitProblems];
    return {
      gitRuns,
      originIsFork: wrongOrigin === null,
      toolProblems: problems.filter((problem) => problem !== null),
      leftovers: Result.isSuccess(leftovers) ? leftovers.success : [],
      leftoverError: Result.isFailure(leftovers) ? leftovers.failure.message : null,
    } satisfies LocalState;
  });

  /**
   * Discarding or closing a merge deletes its tag ref. The release is news again then, unless it
   * was skipped.
   */
  const reopenOffer = Effect.fn("ReleaseModule.reopenOffer")(function* ({
    forkCheckoutPath,
    release,
  }: MergeProject & { readonly release: Release }) {
    if (release.tag === undefined || release.trial === undefined) return release;
    const args = ["show-ref", "--verify", "--quiet", upstreamReleaseRef(release.tag)];
    const isGone = yield* runGit(forkCheckoutPath, args).pipe(
      Effect.map((result) => result.exitCode === 1),
      Effect.orElseSucceed(() => false),
    );
    if (!isGone) return release;
    const { trial: _trial, ...rest } = release;
    if (release.skipped.includes(release.tag)) return rest;
    return { ...rest, attention: "new" as const };
  });

  // Blockers

  const nameOf = (leftover: Leftover) => {
    const folder = path.basename(leftover.path);
    if (leftover.exists || leftover.registered) return folder;
    const version = folder.slice(folder.lastIndexOf(FOLDER_INFIX) + FOLDER_INFIX.length);
    return `${SYNC_BRANCH_PREFIX}${version}`;
  };

  const listedFiles = (leftovers: ReadonlyArray<Leftover>) =>
    leftovers
      .flatMap((leftover) =>
        leftover.realFiles.paths.map((file) =>
          path.isAbsolute(file) ? file : path.join(path.basename(leftover.path), file),
        ),
      )
      .slice(0, LISTED_FILES_LIMIT);

  const folderProblems = (
    checkout: string,
    leftovers: ReadonlyArray<Leftover>,
    tag: string | undefined,
  ) => {
    const owned = leftovers.filter(isOwned).map(nameOf);
    // A folder of someone else matters only where this merge must put its own.
    const inTheWay = leftovers.filter(
      (leftover) =>
        !isOwned(leftover) && tag !== undefined && leftover.path === folderOf(checkout, tag),
    );
    return [
      ...(owned.length === 0 ? [] : [`An older merge left this behind: ${owned.join(", ")}.`]),
      ...inTheWay.map(
        (leftover) =>
          `${nameOf(leftover)} is in the way, and T3 Code did not make it. Move or rename it, then check again.`,
      ),
    ];
  };

  const folderBlocker = (leftovers: ReadonlyArray<Leftover>, message: string): Blocker => {
    const owned = leftovers.filter(isOwned);
    const fileCount = countFiles(owned);
    const files = fileCount === 0 ? {} : { files: listedFiles(owned), fileCount };
    return { kind: "folder", message, fix: "idle", ...files };
  };

  const lossLeftovers = (losses: ReadonlyArray<FolderLoss>) =>
    losses.map(({ leftover, loss }) => ({ ...leftover, realFiles: loss.realFiles }));

  const lossCommits = (losses: ReadonlyArray<FolderLoss>) =>
    losses.flatMap(({ loss }) => loss.commits);

  const lossMessages = (losses: ReadonlyArray<FolderLoss>) =>
    losses.map(({ leftover, loss }) => {
      const name = nameOf(leftover);
      const count = loss.realFiles.count;
      const files = listedFiles([{ ...leftover, realFiles: loss.realFiles }]);
      const fileMessage =
        count === 0
          ? ""
          : `${name} holds ${count} real ${count === 1 ? "file" : "files"}${files.length < count ? ", including" : ":"} ${files.join(", ")}.`;
      const commitMessages = loss.commits.map(
        (sha) =>
          `Commit '${sha}' would be lost. Put it on another branch with 'git branch keep-${sha.slice(0, 7)} ${sha}', then try again.`,
      );
      return [fileMessage, ...commitMessages, `Confirming removes '${name}' and its branch.`]
        .filter((part) => part !== "")
        .join(" ");
    });

  const lossBlocker = (losses: ReadonlyArray<FolderLoss>, message: string): Blocker => {
    const current = lossLeftovers(losses);
    const commits = lossCommits(losses);
    return {
      ...folderBlocker(current, message),
      files: listedFiles(current),
      fileCount: countFiles(current),
      ...(commits.length === 0 ? {} : { commits }),
    };
  };

  const toolsBlocked = ({ project, release, local }: Omit<Offer, "tag">) => {
    const folders = folderProblems(project.forkCheckoutPath, local.leftovers, release.tag);
    const message = [...local.toolProblems, ...folders].join(" ");
    return blocked(release, { kind: "tools", message, fix: "idle" });
  };

  // Check

  const readLatestRelease = (cwd: string) =>
    processes
      .run<never, never>({
        command: "gh",
        args: [
          "api",
          "--hostname",
          FORK_HOST,
          `repos/${UPSTREAM_REPOSITORY}/releases/latest`,
          "--jq",
          LATEST_RELEASE_FIELDS,
        ],
        cwd,
        totalLimit: PROBE_LIMIT,
      })
      .pipe(
        Effect.catchTags({
          ProcessSpawnError: () =>
            Effect.fail(
              failed(
                "The T3 Code server cannot run gh. Install the GitHub CLI or add it to PATH, then restart the T3 Code server.",
              ),
            ),
          ProcessTimeoutError: () => Effect.fail(failed("GitHub did not answer in time.")),
        }),
      );

  const lookUpRelease = Effect.fn("ReleaseModule.lookUpRelease")(function* (cwd: string) {
    const result = yield* readLatestRelease(cwd);
    if (result.exitCode !== 0) {
      const reason = errorTextOf(Process.failureLines(result));
      return yield* failed(reason || "Could not read the releases from GitHub.");
    }
    const latest = yield* decodeLatestRelease(result.stdoutTail.join("\n")).pipe(
      Effect.mapError(() => failed("GitHub did not answer with a stable release.")),
    );
    return {
      tag: latest.tag_name,
      publishedAt: latest.published_at,
      notesUrl: latest.html_url,
    } satisfies FoundRelease;
  });

  const fetchRef = (cwd: string, remote: string, refspec: string) =>
    requireGit(
      cwd,
      ["fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", remote, refspec],
      { env: FETCH_ENVIRONMENT, timeoutMs: FETCH_LIMIT_MS },
    );

  const commitOf = (cwd: string, ref: string) =>
    requireGit(cwd, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]);

  const isReachable = Effect.fn("ReleaseModule.isReachable")(function* (
    cwd: string,
    { baseSha, upstreamSha }: CommitPair,
  ) {
    const result = yield* runGit(cwd, ["merge-base", "--is-ancestor", upstreamSha, baseSha]);
    if (result.exitCode > 1) return yield* failed(errorTextOf(parseLines(result.stderr)));
    return result.exitCode === 0;
  });

  const lastMergedTag = Effect.fn("ReleaseModule.lastMergedTag")(function* (
    cwd: string,
    baseSha: string,
  ) {
    const subject = yield* requireGit(cwd, [
      "log",
      "-1",
      "--extended-regexp",
      `--grep=${MERGED_RELEASE_SUBJECT}`,
      "--format=%s",
      baseSha,
    ]);
    const tag = /'(.+?)'/.exec(subject)?.[1];
    return isTag(tag) ? tag : undefined;
  });

  const runTrial = Effect.fn("ReleaseModule.runTrial")(function* (offer: Offer, pair: CommitPair) {
    const known = offer.release.trial;
    if (known?.baseSha === pair.baseSha && known.upstreamSha === pair.upstreamSha) return known;
    const trials: Array<Trial> = [];
    const cwd = offer.project.forkCheckoutPath;
    yield* script.run("trial", ["--cwd", cwd, "--tag", offer.tag, "--base-ref", pair.baseSha], {
      onEvent: (event) =>
        Effect.sync(() => {
          if (event._tag !== "trial") return;
          const { _tag, ...trial } = event;
          trials.push(trial);
        }),
      onSpawn: () => Effect.void,
    });
    return trials[0] ?? (yield* failed("The trial merge gave no result."));
  });

  const trialFailed = (release: Release, { lines }: ScriptFailed) => {
    if (!lines.some((line) => line.includes(REGISTRY_TOO_NEW_MESSAGE))) {
      return Effect.fail(failed(lines.join("\n") || "The trial merge failed."));
    }
    const message = REGISTRY_TOO_NEW_MESSAGE;
    return Effect.succeed(blocked(release, { kind: "app-outdated", message, fix: "idle" }));
  };

  const historyBlocked = (release: Release, tag: string) => {
    const message = `This checkout lacks the history that ${tag} and ${config.baseBranch} share.`;
    return blocked(release, { kind: "history", message, fix: "idle" });
  };

  const withMergedTag = Effect.fn("ReleaseModule.withMergedTag")(function* (
    cwd: string,
    release: Release,
    baseSha: string,
  ) {
    const mergedTag = (yield* lastMergedTag(cwd, baseSha)) ?? release.mergedTag;
    return mergedTag === undefined ? release : { ...release, mergedTag, previousTag: mergedTag };
  });

  /** The only part of a check that writes to the repository: the two fetched refs. */
  const examine = Effect.fn("ReleaseModule.examine")(function* (offer: Offer) {
    const { tag, local } = offer;
    const cwd = offer.project.forkCheckoutPath;
    // One after the other, because both may write the same lock files.
    yield* fetchRef(cwd, "origin", `+refs/heads/${config.baseBranch}:${baseRef}`);
    yield* fetchRef(cwd, UPSTREAM_URL, `+refs/tags/${tag}:${upstreamReleaseRef(tag)}`);
    const baseSha = yield* commitOf(cwd, baseRef);
    const upstreamSha = yield* commitOf(cwd, upstreamReleaseRef(tag));
    const pair = { baseSha, upstreamSha };
    if (yield* isReachable(cwd, pair)) return mergedOffer(offer.release, tag);

    const release = yield* withMergedTag(cwd, offer.release, baseSha);
    if (local.toolProblems.length > 0) return toolsBlocked({ ...offer, release });
    const folders = folderProblems(cwd, local.leftovers, tag);
    if (folders.length > 0) {
      return blocked(release, folderBlocker(local.leftovers, folders.join(" ")));
    }
    const mergeBase = yield* findMergeBase({ cwd, base: baseSha, target: upstreamSha }).pipe(
      Effect.provideService(GitVcsDriver.GitVcsDriver, git),
    );
    if (mergeBase === null) return historyBlocked(release, tag);
    return yield* runTrial({ ...offer, release }, pair).pipe(
      Effect.map((trial): Release => ({ ...release, state: "ready", trial })),
      Effect.catchTags({ ScriptFailed: (error) => trialFailed(release, error) }),
    );
  });

  const failedCheck = (
    { release, local }: Pick<Offer, "release" | "local">,
    message: string,
  ): Release => ({
    ...release,
    state: "failed",
    error: [message, ...local.toolProblems].join("\n"),
  });

  const checkOffer = Effect.fn("ReleaseModule.checkOffer")(function* (
    project: ReleaseProject,
    heldTag: string | null,
  ) {
    const cwd = project.forkCheckoutPath;
    const isHeld = project.release.tag === heldTag;
    // Before the fetch, which would make a deleted tag ref again.
    const [local, reopened] = yield* Effect.all(
      [probeLocally(cwd), isHeld ? Effect.succeed(project.release) : reopenOffer(project)],
      { concurrency: "unbounded" },
    );
    const known = { project, release: withoutOutcome(reopened), local };
    if (!local.gitRuns) return toolsBlocked(known);
    if (local.leftoverError !== null) return failedCheck(known, local.leftoverError);
    if (!local.originIsFork) return toolsBlocked(known);

    const found = yield* Effect.result<FoundRelease, MergeFailure, never>(
      config.tag === null ? lookUpRelease(cwd) : Effect.succeed({ tag: config.tag }),
    );
    if (Result.isFailure(found)) return failedCheck(known, found.failure.message);
    const { tag } = found.success;
    // The run pinned the commit of this tag, so the tag must not be fetched again.
    if (tag === heldTag) return project.release;
    const release = offerOf(known.release, found.success);
    return yield* examine({ project, release, tag, local }).pipe(
      Effect.catchTags({
        MergeFailure: (error) => Effect.succeed(failedCheck({ release, local }, error.message)),
      }),
    );
  });

  const check = Effect.fn("ReleaseModule.check")(function* (project: ReleaseProject) {
    const { release } = project;
    const heldTag = heldTagOf(yield* store.current(project.projectId));
    if (heldTag === null || release.tag !== heldTag) {
      yield* project.show({ ...withoutOutcome(release), state: "checking" });
    }
    const checked = yield* checkOffer(project, heldTag);
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const isHeld = heldTag !== null && checked.tag === heldTag;
    return { ...(isHeld ? release : checked), checkedAt };
  });

  // Offer

  const setOffer: ReleaseModule["Service"]["setOffer"] = ({ release }, tag, to) => {
    if (to === "later") return Effect.succeed({ ...release, attention: "quiet" });
    const others = release.skipped.filter((skipped) => skipped !== tag);
    return Effect.succeed(
      to === "skip"
        ? { ...release, attention: "quiet", skipped: [...others, tag] }
        : { ...release, attention: "new", skipped: others },
    );
  };

  // Repair

  const failedFix = ({ release }: ReleaseProject, blocker: Blocker, error: string) => {
    const { progress: _progress, ...rest } = blocker;
    return blocked(release, { ...rest, fix: "failed", error });
  };

  const checkAgain = (project: ReleaseProject) =>
    check({ ...project, release: withoutOutcome(project.release) });

  /** A ref the last check fetched. Only a new check brings it back. */
  const fetchedCommit = Effect.fn("ReleaseModule.fetchedCommit")(function* (
    cwd: string,
    ref: string,
  ) {
    const args = ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`];
    const result = yield* runGit(cwd, args);
    if (result.exitCode !== 0) return yield* checkFirst;
    return result.stdout.trim();
  });

  const repair = Effect.fn("ReleaseModule.repair")(function* (
    project: ReleaseProject,
    blocker: Blocker,
    pins: { readonly tag: string; readonly base: string; readonly target: string },
  ) {
    const { release, forkCheckoutPath: cwd } = project;
    const { error: _error, ...shown } = blocker;
    yield* repairHistory({
      ...pins,
      cwd,
      upstreamUrl: UPSTREAM_URL,
      onProgress: (progress) =>
        project.show(blocked(release, { ...shown, fix: "running", progress })),
    }).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, git));
  });

  const fixHistory = Effect.fn("ReleaseModule.fixHistory")(function* (
    project: ReleaseProject,
    blocker: Blocker,
  ) {
    const { tag } = project.release;
    if (tag === undefined) return yield* checkFirst;
    const base = yield* fetchedCommit(project.forkCheckoutPath, baseRef);
    const target = yield* fetchedCommit(project.forkCheckoutPath, upstreamReleaseRef(tag));
    const repaired = yield* Effect.result(repair(project, blocker, { tag, base, target }));
    if (Result.isFailure(repaired)) return failedFix(project, blocker, repaired.failure.message);
    return yield* checkAgain(project);
  });

  const sameStrings = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
    left.length === right.length && left.every((value, index) => value === right[index]);

  const lossesOf = (answers: ReadonlyArray<ClearAnswer>): ReadonlyArray<FolderLoss> =>
    answers.flatMap(({ leftover, result }) =>
      Result.isSuccess(result) && result.success !== null && !("kept" in result.success)
        ? [{ leftover, loss: result.success }]
        : [],
    );

  const keptMessagesOf = (answers: ReadonlyArray<ClearAnswer>) =>
    answers.flatMap(({ leftover, result }) =>
      Result.isSuccess(result) && result.success !== null && "kept" in result.success
        ? result.success.kept.map(
            (branch) =>
              `A commit was made while '${nameOf(leftover)}' was being removed. It is now on branch '${branch}'. The folder is gone; check again.`,
          )
        : [],
    );

  const errorsOf = (answers: ReadonlyArray<ClearAnswer>) =>
    answers.flatMap(({ result }) => (Result.isFailure(result) ? [result.failure] : []));

  const isConfirmed = (
    losses: ReadonlyArray<FolderLoss>,
    confirmation: Parameters<ReleaseModule["Service"]["fixBlocker"]>[2],
  ) => {
    if (confirmation === undefined) return false;
    const leftovers = lossLeftovers(losses);
    return (
      confirmation.fileCount === countFiles(leftovers) &&
      sameStrings(confirmation.files, listedFiles(leftovers)) &&
      sameStrings(confirmation.commits, lossCommits(losses))
    );
  };

  const clearAll = Effect.fn("ReleaseModule.clearAll")(function* (
    leftovers: ReadonlyArray<Leftover>,
  ) {
    return yield* Effect.forEach(leftovers, (leftover) =>
      Effect.map(Effect.result(cleanup.clear(leftover, undefined)), (result) => ({
        leftover,
        result,
      })),
    );
  });

  const answerFolder = Effect.fn("ReleaseModule.answerFolder")(function* (
    project: ReleaseProject,
    answers: ReadonlyArray<ClearAnswer>,
    priorError?: MergeFailure,
  ) {
    const losses = lossesOf(answers);
    const kept = keptMessagesOf(answers);
    const errors = [...errorsOf(answers), ...(priorError === undefined ? [] : [priorError])];
    if (kept.length > 0 || errors.length > 0) {
      const error = [...kept, ...errors.map((failure) => failure.message)].join(" ");
      const message = [...lossMessages(losses), error].filter((part) => part !== "").join(" ");
      return failedFix(project, lossBlocker(losses, message), error);
    }
    if (losses.length === 0) return yield* checkAgain(project);
    const message = lossMessages(losses).join(" ");
    const fresh = lossBlocker(losses, message);
    yield* project.show(blocked(project.release, fresh));
    return yield* failure("has_files", message);
  });

  const fixFolder = Effect.fn("ReleaseModule.fixFolder")(function* (
    project: ReleaseProject,
    blocker: Blocker,
    confirmation: Parameters<ReleaseModule["Service"]["fixBlocker"]>[2],
  ) {
    const findOwned = findLeftovers(project.forkCheckoutPath).pipe(
      Effect.map((leftovers) => leftovers.filter(isOwned)),
    );
    const found = yield* Effect.result(findOwned);
    if (Result.isFailure(found)) return failedFix(project, blocker, found.failure.message);
    const answers = yield* clearAll(found.success);
    const losses = lossesOf(answers);
    if (
      keptMessagesOf(answers).length > 0 ||
      errorsOf(answers).length > 0 ||
      !isConfirmed(losses, confirmation)
    ) {
      return yield* answerFolder(project, answers);
    }

    const keptAnswers: ClearAnswer[] = [];
    for (let index = 0; index < losses.length; index++) {
      const current = losses[index]!;
      const answer = yield* Effect.result(cleanup.clear(current.leftover, current.loss));
      if (Result.isSuccess(answer) && answer.success === null) continue;
      if (Result.isSuccess(answer) && answer.success !== null && "kept" in answer.success) {
        keptAnswers.push({ leftover: current.leftover, result: answer });
        continue;
      }
      const firstKept =
        Result.isFailure(answer) && answer.failure.message.includes("A commit was made while ");
      const fresh = Result.isFailure(answer)
        ? yield* Effect.result(cleanup.clear(current.leftover, undefined))
        : answer;
      if (Result.isFailure(answer) && Result.isSuccess(fresh) && fresh.success === null) {
        if (firstKept) keptAnswers.push({ leftover: current.leftover, result: answer });
        continue;
      }
      if (Result.isSuccess(fresh) && fresh.success !== null && "kept" in fresh.success) {
        if (firstKept) keptAnswers.push({ leftover: current.leftover, result: answer });
        keptAnswers.push({ leftover: current.leftover, result: fresh });
        continue;
      }
      const keepFirst =
        Result.isFailure(answer) &&
        Result.isFailure(fresh) &&
        (firstKept || answer.failure.message.includes(" was not fully removed."));
      const remaining: Array<ClearAnswer> = [
        ...keptAnswers,
        { leftover: current.leftover, result: keepFirst ? answer : fresh },
        ...losses.slice(index + 1).map(({ leftover, loss }) => ({
          leftover,
          result: Result.succeed(loss),
        })),
      ];
      const priorError =
        !keepFirst && Result.isFailure(answer) && Result.isSuccess(fresh)
          ? answer.failure
          : undefined;
      return yield* answerFolder(project, remaining, priorError);
    }
    return yield* keptAnswers.length === 0
      ? checkAgain(project)
      : answerFolder(project, keptAnswers);
  });

  const fixBlocker: ReleaseModule["Service"]["fixBlocker"] = Effect.fn("ReleaseModule.fixBlocker")(
    function* (project, kind, confirmation) {
      const { blocker } = project.release;
      if (blocker?.kind !== kind) return yield* checkFirst;
      if (kind === "history") return yield* fixHistory(project, blocker);
      if (kind === "folder") return yield* fixFolder(project, blocker, confirmation);
      return yield* failure("invalid_state", "T3 Code cannot fix this itself.");
    },
  );

  const cancelFix: ReleaseModule["Service"]["cancelFix"] = ({ release }) => {
    if (release.blocker === undefined) return Effect.succeed(release);
    const { progress: _progress, error: _error, ...blocker } = release.blocker;
    return Effect.succeed({ ...release, blocker: { ...blocker, fix: "idle" } });
  };

  return ReleaseModule.of({ check, setOffer, fixBlocker, cancelFix });
});

export const layer = Layer.effect(ReleaseModule, make);
