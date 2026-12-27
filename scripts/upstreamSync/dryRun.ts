import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { syncStartedEvent } from "../upstreamResolver.ts";
import { decide, readWorkspace } from "../../.github/scripts/ci-changes.cjs";
import {
  git,
  UpstreamSyncError,
  DEFAULT_BASE_REF,
  jsonText,
  UPSTREAM_URL,
  runGit,
  GitCommandError,
  FULL_OBJECT_SHA_PATTERN,
} from "./core.ts";
import {
  type DryRunConflictEntry,
  parseUpstreamTagKind,
  parseLsRemoteTags,
  selectLatestUpstreamTag,
  parseNullSeparated,
  parseConflictStages,
} from "./parsers.ts";
import { say, emitEvents, renderStops } from "./events.ts";
import { readStagedRegistry } from "./lockfile.ts";
import {
  unmergedPathsOf,
  classifyUpstreamPaths,
  applyResolution,
  resolutionStops,
  resolverReportOf,
  resolutionEvents,
} from "./apply.ts";
import { workflowGateIssues, renderWorkflowGateHalt } from "./gates.ts";
import { type SyncStatsResult, type SyncStatsInput, syncStatsOf } from "./stats.ts";
import {
  requireExpectedRemotes,
  fetchUpstreamTagNamespaced,
  readRegistryAt,
  verifyMergeState,
  readCommitIdentity,
} from "./mergeState.ts";
import {
  type DryRunStatus,
  type ImpactReport,
  type ResolverReport,
  type DryRunReport,
  DRY_RUN_REPORT_SCHEMA_VERSION,
  encodeDryRunReport,
  renderDryRunSummary,
} from "./render.ts";
import { buildImpactReport, countLegacyEntries } from "./impact.ts";

// Only the schedule may ask for it; a dispatched tag must stay strict.
const LATEST_TAG_KEYWORD = "latest";

interface DryRunOptions {
  readonly tag: string;
  readonly cwd: string;
  readonly baseRef?: string | undefined;
  readonly reportPath?: string | undefined;
  readonly summaryPath?: string | undefined;
  readonly githubOutput: boolean;
  // Test seam; production always computes the surface with the trusted detector.
  readonly windowsPackages?: ReadonlyArray<string> | undefined;
  readonly events?: "jsonl" | undefined;
}

interface ReplayDryRunOptions {
  readonly tag: string;
  readonly cwd: string;
  readonly baseSha: string;
  readonly upstreamSha: string;
  readonly expectedTree: string;
}

interface DryRunDraft {
  requestedTag: string;
  tag: string | null;
  baseSha: string | null;
  mergeBaseSha: string | null;
  upstreamSha: string | null;
  mergeCommit: string | null;
  tree: string | null;
  // The merge commit's tree the lanes replay; unlike `tree` it is never withheld.
  replayTree: string | null;
  status: DryRunStatus;
  incomingPaths: Array<string>;
  impact: ImpactReport | null;
  conflicts: Array<DryRunConflictEntry>;
  seamRefreshProblems: Array<string>;
  windowsPackages: Array<string>;
  legacyEntries: { before: number; after: number } | undefined;
  workflowGate: Array<string>;
  resolver: ResolverReport | undefined;
  stats: SyncStatsResult | undefined;
}

const emptyDryRunDraft = (requestedTag: string): DryRunDraft => ({
  requestedTag,
  tag: null,
  baseSha: null,
  mergeBaseSha: null,
  upstreamSha: null,
  mergeCommit: null,
  tree: null,
  replayTree: null,
  status: "error",
  incomingPaths: [],
  impact: null,
  conflicts: [],
  seamRefreshProblems: [],
  windowsPackages: [],
  legacyEntries: undefined,
  workflowGate: [],
  resolver: undefined,
  stats: undefined,
});

const draftReport = (draft: DryRunDraft): DryRunReport => ({
  schemaVersion: DRY_RUN_REPORT_SCHEMA_VERSION,
  requestedTag: draft.requestedTag,
  tag: draft.tag,
  baseSha: draft.baseSha,
  mergeBaseSha: draft.mergeBaseSha,
  upstreamSha: draft.upstreamSha,
  mergeCommit: draft.mergeCommit,
  tree: draft.tree,
  status: draft.status,
  incomingPaths: [...draft.incomingPaths],
  impact: draft.impact,
  conflicts: draft.conflicts.map((conflict) => ({ ...conflict, stages: [...conflict.stages] })),
  seamRefreshProblems: [...draft.seamRefreshProblems],
  windowsPackages: [...draft.windowsPackages],
  ...(draft.legacyEntries === undefined ? {} : { legacyEntries: draft.legacyEntries }),
  workflowGate: [...draft.workflowGate],
  ...(draft.resolver === undefined ? {} : { resolver: draft.resolver }),
  ...(draft.stats === undefined
    ? {}
    : { rates: draft.stats.rates, gateHalts: draft.stats.gateHalts, signals: draft.stats.signals }),
});

const resolveDryRunContext = Effect.fn("upstream-sync.resolveDryRunContext")(function* (
  cwdOption: string,
) {
  const path = yield* Path.Path;
  const cwd = path.resolve(cwdOption);
  yield* requireExpectedRemotes(cwd);
  const status = yield* git(cwd, ["status", "--porcelain=v1", "--untracked-files=all"]);
  if (status.length > 0) {
    return yield* new UpstreamSyncError({
      message: `The working tree must be clean before a dry run:\n${status.trimEnd()}`,
    });
  }
  return cwd;
});

// Hooks off through an empty hooksPath; the merge target is always an immutable SHA.
const detachedMergeArgs = (message: string, upstreamSha: string): Array<string> => [
  "-c",
  "core.hooksPath=",
  "merge",
  "--no-commit",
  "--no-ff",
  "--no-edit",
  "-m",
  message,
  upstreamSha,
];

const commitDetachedMerge = Effect.fn("upstream-sync.commitDetachedMerge")(function* (cwd: string) {
  yield* git(cwd, ["-c", "core.hooksPath=", "commit", "--no-gpg-sign", "--no-edit"]);
});

const validateWindowsPackageDirs = Effect.fn("upstream-sync.validateWindowsPackageDirs")(function* (
  cwd: string,
  dirs: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const dir of dirs) {
    const info = yield* fs.stat(path.join(cwd, dir)).pipe(
      Effect.mapError(
        (cause) =>
          new UpstreamSyncError({
            message: `Windows package directory ${dir} is missing from the merged tree: ${cause.message}`,
          }),
      ),
    );
    if (info.type !== "Directory") {
      return yield* new UpstreamSyncError({
        message: `Windows package path ${dir} is not a directory in the merged tree.`,
      });
    }
  }
  return [...dirs];
});

export const computeFullWindowsPackages = Effect.fn("upstream-sync.computeFullWindowsPackages")(
  function* (cwd: string) {
    // ci-changes resolves the workspace from its own repository root, so the
    // result is only trustworthy when cwd is that root; the directory check enforces it.
    const selected = yield* Effect.try({
      try: () => decide([], readWorkspace(), true).outputs.windows_packages,
      catch: (cause) =>
        new UpstreamSyncError({
          message: `Failed to compute the Windows package surface: ${String(cause)}`,
        }),
    });
    const dirs = selected.split(/\s+/).filter((dir) => dir.length > 0);
    if (dirs.length === 0) {
      return yield* new UpstreamSyncError({
        message: "The trusted change detector selected no Windows packages.",
      });
    }
    return yield* validateWindowsPackageDirs(cwd, dirs);
  },
);

const performDryRun = Effect.fn("upstream-sync.performDryRun")(function* (
  cwd: string,
  options: DryRunOptions,
  draft: DryRunDraft,
) {
  // Validate the requested form before touching the repository.
  const baseRef = options.baseRef ?? DEFAULT_BASE_REF;
  if (baseRef.startsWith("-")) {
    return yield* new UpstreamSyncError({ message: "The base ref must not start with '-'." });
  }
  if (options.tag !== LATEST_TAG_KEYWORD && parseUpstreamTagKind(options.tag) === undefined) {
    return yield* new UpstreamSyncError({
      message: `Invalid upstream tag ${jsonText(options.tag)}. Expected vX.Y.Z, vX.Y.Z-nightly.YYYYMMDD.N, or "${LATEST_TAG_KEYWORD}".`,
    });
  }

  // --no-tags everywhere: auto-followed tags are what clobber a same-named fork tag.
  yield* git(cwd, [
    "fetch",
    "--no-recurse-submodules",
    "--no-tags",
    "origin",
    "+refs/heads/main:refs/remotes/origin/main",
  ]);
  const baseSha = (yield* git(cwd, ["rev-parse", "--verify", `${baseRef}^{commit}`])).trim();
  draft.baseSha = baseSha;
  yield* git(cwd, ["switch", "--detach", baseSha]);

  let tag = options.tag;
  if (tag === LATEST_TAG_KEYWORD) {
    const remoteTags = parseLsRemoteTags(
      yield* git(cwd, ["ls-remote", "--tags", "--refs", UPSTREAM_URL, "refs/tags/v*"]),
    );
    const latest = selectLatestUpstreamTag(remoteTags);
    if (latest === undefined) {
      return yield* new UpstreamSyncError({
        message: `No valid upstream stable tag (vX.Y.Z) among ${remoteTags.length} remote tags.`,
      });
    }
    tag = latest;
  }
  draft.tag = tag;
  const upstreamSha = yield* fetchUpstreamTagNamespaced(cwd, tag);
  draft.upstreamSha = upstreamSha;

  const ancestryArgs = ["merge-base", "--is-ancestor", upstreamSha, baseSha];
  const ancestry = yield* runGit(cwd, ancestryArgs);
  if (ancestry.exitCode === 0) {
    draft.status = "already_integrated";
    yield* say(
      options,
      `${tag} (${upstreamSha}) is already integrated into ${baseSha}; nothing to verify.`,
    );
    return;
  }
  if (ancestry.exitCode !== 1) {
    return yield* new GitCommandError({ args: ancestryArgs, ...ancestry });
  }

  // merge-base...upstream so fork-only files are not reported as deletions, and
  // --no-renames so a rename surfaces as the two paths the merge actually touches.
  const mergeBaseSha = (yield* git(cwd, ["merge-base", baseSha, upstreamSha])).trim();
  draft.mergeBaseSha = mergeBaseSha;
  draft.incomingPaths = parseNullSeparated(
    yield* git(cwd, [
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      `${mergeBaseSha}...${upstreamSha}`,
      "--",
    ]),
  );
  const registry = yield* readRegistryAt(cwd, baseSha);
  draft.impact = yield* buildImpactReport({
    cwd,
    registry,
    forkSha: baseSha,
    targetSha: upstreamSha,
  });
  const workflowIssues = yield* workflowGateIssues(
    cwd,
    { upstreamRef: registry.upstreamRef, targetRef: upstreamSha },
    registry.workflows,
  );
  draft.workflowGate = workflowIssues.map((issue) => issue.reason);
  if (workflowIssues.length > 0) yield* say(options, renderWorkflowGateHalt(tag, workflowIssues));

  const mergeArgs = detachedMergeArgs(`Dry-run merge tag '${tag}'`, upstreamSha);
  const merge = yield* runGit(cwd, mergeArgs);
  if (merge.exitCode !== 0 && (yield* unmergedPathsOf(cwd)).length === 0) {
    return yield* new GitCommandError({ args: mergeArgs, ...merge });
  }

  // Report-only: the resolver rewrites this disposable detached worktree, never the fork's branch.
  const decisions = yield* classifyUpstreamPaths(cwd, { registry, targetRef: upstreamSha });
  // Captured before resolution, as prepare does, so the sidecar stats match the real sync.
  const preResolutionConflicts = parseConflictStages(
    yield* unmergedPathsOf(cwd),
    yield* git(cwd, ["ls-files", "-u", "-s", "-z", "--"]),
  );
  const regenerationStops = yield* applyResolution(cwd, { decisions, targetRef: upstreamSha });
  const stops = yield* resolutionStops(cwd, { decisions, regenerationStops });
  draft.resolver = resolverReportOf(decisions, stops);
  const statsInput: SyncStatsInput = {
    registry,
    baseSha,
    mergeBaseSha,
    upstreamSha,
    incomingPaths: draft.incomingPaths,
    impact: draft.impact,
    conflicts: preResolutionConflicts,
    resolver: draft.resolver,
    workflowIssues,
  };
  yield* emitEvents(options, [
    syncStartedEvent({ tag, upstreamRef: registry.upstreamRef, pathCount: decisions.length }),
    ...resolutionEvents(decisions, stops),
  ]);
  if (stops.length > 0) {
    const conflicts = yield* unmergedPathsOf(cwd);
    draft.conflicts = parseConflictStages(
      conflicts,
      yield* git(cwd, ["ls-files", "-u", "-s", "-z", "--"]),
    );
    draft.stats = yield* syncStatsOf(cwd, { ...statsInput, conflicts: draft.conflicts });
    draft.status = "conflict";
    const recovery =
      parseUpstreamTagKind(tag) === "stable"
        ? `\nResolve through the real sync flow: node scripts/upstream-sync.ts prepare --tag ${tag}`
        : "";
    return yield* new UpstreamSyncError({
      message: `Merging ${tag} into the fork base halts the resolver:\n${renderStops(stops)}${recovery}`,
      stops,
    });
  }

  draft.stats = yield* syncStatsOf(cwd, statsInput);

  const verification = yield* verifyMergeState(cwd, tag).pipe(
    Effect.map((state) => ({ state }) as const),
    Effect.catch((error) => Effect.succeed({ error } as const)),
  );
  if ("error" in verification) {
    draft.status = "merge_verification_failed";
    return yield* new UpstreamSyncError({
      message: `The clean merge of ${tag} failed integrity verification: ${verification.error.message}`,
    });
  }
  // A registry that cannot follow the tag is a finding, not a reason to skip the test lanes.
  draft.seamRefreshProblems = [...verification.state.seamProblems];
  if (verification.state.seamProblems.length === 0) {
    draft.legacyEntries = {
      before: countLegacyEntries(registry),
      after: countLegacyEntries(yield* readStagedRegistry(cwd)),
    };
  }

  yield* commitDetachedMerge(cwd);
  const identity = yield* readCommitIdentity(cwd);
  if (
    identity.parents.length !== 2 ||
    identity.parents[0] !== baseSha ||
    identity.parents[1] !== upstreamSha
  ) {
    return yield* new UpstreamSyncError({
      message: `The dry-run merge commit ${identity.commit} has parents [${identity.parents.join(
        ", ",
      )}], expected exactly [${baseSha}, ${upstreamSha}].`,
    });
  }
  draft.mergeCommit = identity.commit;
  // The real sync stages the registry refresh this tree lacks, so its tree cannot be pinned.
  draft.tree = draft.seamRefreshProblems.length > 0 ? null : identity.tree;
  draft.replayTree = identity.tree;

  draft.windowsPackages =
    options.windowsPackages === undefined
      ? yield* computeFullWindowsPackages(cwd)
      : yield* validateWindowsPackageDirs(cwd, options.windowsPackages);
  draft.status = "clean";
});

const writeDryRunArtifacts = Effect.fn("upstream-sync.writeDryRunArtifacts")(function* (
  options: DryRunOptions,
  report: DryRunReport,
  outcome: { readonly detail: string | null; readonly replayTree: string | null },
) {
  const fs = yield* FileSystem.FileSystem;
  const writeFile = (target: string, contents: string, label: string) =>
    fs.writeFileString(target, contents).pipe(
      Effect.mapError(
        (cause) =>
          new UpstreamSyncError({
            message: `Failed to write the ${label} at ${target}: ${cause.message}`,
          }),
      ),
    );

  if (options.reportPath !== undefined) {
    // Encoding through the versioned schema validates before anything consumes the file.
    const json = yield* encodeDryRunReport(report).pipe(
      Effect.mapError(
        (cause) =>
          new UpstreamSyncError({
            message: `Failed to encode the dry-run report: ${String(cause)}`,
          }),
      ),
    );
    yield* writeFile(options.reportPath, `${json}\n`, "JSON report");
  }
  if (options.summaryPath !== undefined) {
    yield* writeFile(
      options.summaryPath,
      renderDryRunSummary(report, outcome.detail),
      "Markdown summary",
    );
  }
  if (options.githubOutput) {
    const outputPath = yield* Config.NonEmptyString("GITHUB_OUTPUT").pipe(
      Effect.mapError(
        (cause) =>
          new UpstreamSyncError({ message: `Failed to resolve GITHUB_OUTPUT: ${String(cause)}` }),
      ),
    );
    const entries = [
      ["status", report.status],
      ["requested_tag", report.requestedTag],
      ["tag", report.tag ?? ""],
      ["base_sha", report.baseSha ?? ""],
      ["merge_base_sha", report.mergeBaseSha ?? ""],
      ["upstream_sha", report.upstreamSha ?? ""],
      ["merge_commit", report.mergeCommit ?? ""],
      ["merge_tree", outcome.replayTree ?? ""],
      ["windows_packages", report.windowsPackages.join(" ")],
    ] as const;
    for (const [key, value] of entries) {
      if (/[\r\n]/.test(value)) {
        return yield* new UpstreamSyncError({
          message: `Refusing to write a multiline ${key} value to GITHUB_OUTPUT.`,
        });
      }
    }
    yield* writeFile(
      outputPath,
      entries.map(([key, value]) => `${key}=${value}\n`).join(""),
      "GitHub outputs",
    );
  }
});

export const dryRunUpstreamSync = Effect.fn("upstream-sync.dryRun")(function* (
  options: DryRunOptions,
) {
  const draft = emptyDryRunDraft(options.tag);
  const failure: { error?: UpstreamSyncError | GitCommandError } = {};
  yield* resolveDryRunContext(options.cwd).pipe(
    Effect.flatMap((cwd) => performDryRun(cwd, options, draft)),
    Effect.catch((error) =>
      Effect.sync(() => {
        failure.error = error;
      }),
    ),
  );
  const report = draftReport(draft);
  yield* writeDryRunArtifacts(options, report, {
    detail: failure.error?.message ?? null,
    replayTree: draft.replayTree,
  });
  yield* say(
    options,
    `Dry-run status: ${report.status}${report.tag === null ? "" : ` for ${report.tag}`}: ` +
      `${report.incomingPaths.length} incoming paths, ${report.conflicts.length} conflicts, ` +
      `${report.resolver?.stops.length ?? 0} resolver stops, ` +
      `${report.windowsPackages.length} Windows packages.`,
  );
  for (const conflict of report.conflicts.slice(0, 10)) {
    yield* say(options, `  conflict: ${conflict.path} (stages ${conflict.stages.join(", ")})`);
  }
  // Report-only: conflicts and failed merge verification are findings, not failures.
  if (failure.error !== undefined && report.status === "error") return yield* failure.error;
  return report;
});

export const replayDryRun = Effect.fn("upstream-sync.replayDryRun")(function* (
  options: ReplayDryRunOptions,
) {
  if (parseUpstreamTagKind(options.tag) === undefined) {
    return yield* new UpstreamSyncError({
      message: `Invalid upstream tag ${jsonText(options.tag)}. Expected vX.Y.Z or vX.Y.Z-nightly.YYYYMMDD.N.`,
    });
  }
  for (const [label, value] of [
    ["base SHA", options.baseSha],
    ["upstream SHA", options.upstreamSha],
    ["expected tree", options.expectedTree],
  ] as const) {
    if (!FULL_OBJECT_SHA_PATTERN.test(value)) {
      return yield* new UpstreamSyncError({
        message: `The ${label} ${jsonText(value)} must be a full lowercase hex object SHA.`,
      });
    }
  }

  const cwd = yield* resolveDryRunContext(options.cwd);

  // Never replay on a branch: the commit must not be able to move a source ref.
  const symbolicRef = yield* runGit(cwd, ["symbolic-ref", "-q", "HEAD"]);
  if (symbolicRef.exitCode === 0) {
    return yield* new UpstreamSyncError({
      message: `Replay requires a detached HEAD, but ${symbolicRef.stdout.trim()} is checked out. Refusing to move a branch.`,
    });
  }
  const head = (yield* git(cwd, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  if (head !== options.baseSha) {
    return yield* new UpstreamSyncError({
      message: `The checked-out base ${head} does not match the dry-run base ${options.baseSha}.`,
    });
  }

  const upstreamSha = yield* fetchUpstreamTagNamespaced(cwd, options.tag);
  if (upstreamSha !== options.upstreamSha) {
    return yield* new UpstreamSyncError({
      message: `Tag ${options.tag} now resolves to ${upstreamSha}, not the merged ${options.upstreamSha}. The tag moved since the dry run.`,
    });
  }

  const mergeArgs = detachedMergeArgs(`Dry-run replay merge tag '${options.tag}'`, upstreamSha);
  const merge = yield* runGit(cwd, mergeArgs);
  if (merge.exitCode !== 0 && (yield* unmergedPathsOf(cwd)).length === 0) {
    return yield* new GitCommandError({ args: mergeArgs, ...merge });
  }
  const decisions = yield* classifyUpstreamPaths(cwd, {
    registry: yield* readRegistryAt(cwd, options.baseSha),
    targetRef: upstreamSha,
  });
  const regenerationStops = yield* applyResolution(cwd, { decisions, targetRef: upstreamSha });
  const stops = yield* resolutionStops(cwd, { decisions, regenerationStops });
  if (stops.length > 0) {
    return yield* new UpstreamSyncError({
      message: `Replaying the merge of ${options.tag} onto ${options.baseSha} halted the resolver even though the dry run resolved it:\n${renderStops(stops)}`,
      stops,
    });
  }

  yield* verifyMergeState(cwd, options.tag);
  yield* commitDetachedMerge(cwd);
  const identity = yield* readCommitIdentity(cwd);
  if (
    identity.parents.length !== 2 ||
    identity.parents[0] !== options.baseSha ||
    identity.parents[1] !== options.upstreamSha
  ) {
    return yield* new UpstreamSyncError({
      message: `The replay merge commit ${identity.commit} has parents [${identity.parents.join(
        ", ",
      )}], expected exactly [${options.baseSha}, ${options.upstreamSha}].`,
    });
  }
  if (identity.tree !== options.expectedTree) {
    return yield* new UpstreamSyncError({
      message: `The replay produced tree ${identity.tree}, expected ${options.expectedTree}.`,
    });
  }

  yield* Console.log(
    `Replayed the clean merge of ${options.tag} at ${identity.commit} (tree ${identity.tree}).`,
  );
  return { mergeCommit: identity.commit, tree: identity.tree };
});
