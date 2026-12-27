import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { Command, Flag } from "effect/cli";

import {
  FULL_OBJECT_SHA_PATTERN,
  jsonText,
  EXPECTED_REMOTES,
  SYNC_BRANCH_PREFIX,
  UpstreamSyncError,
  indentLines,
  UPSTREAM_RELEASE_REF_PREFIX,
  git,
  runGit,
  GitCommandError,
  type UpstreamSyncOptions,
  canonicalJson,
  prettyJsonText,
  runWithSharedOptions,
  upstreamSyncRootCommand,
} from "./core.ts";
import {
  parseSyncBranchTag,
  findAddedConflictMarkers,
  parseLines,
  parseLsRemoteTags,
  nextForkTag,
  parseUpstreamTag,
  parseNullSeparated,
} from "./parsers.ts";
import {
  requireExpectedRemotes,
  readCommitIdentity,
  fetchUpstreamTagNamespaced,
  resolveContext,
  readRegistryAt,
} from "./mergeState.ts";
import {
  type ImpactReport,
  type DryRunStatus,
  type DryRunReport,
  DRY_RUN_REPORT_SCHEMA_VERSION,
  summaryList,
  renderResolverSection,
  renderRates,
  renderGateHaltsSection,
  renderSignalsSection,
  renderImpactReport,
  renderSeamRefreshSection,
  renderResolverPathRules,
  decodeDryRunReport,
} from "./render.ts";
import { buildImpactReport } from "./impact.ts";

type DryRunLaneState = "passed" | "verification_failed" | "error" | "skipped";
type DryRunOverallOutcome =
  | "passed"
  | "already_integrated"
  | "conflict"
  | "merge_verification_failed"
  | "verification_failed"
  | "error";

interface LaneOutcomeInput {
  readonly result: string;
  readonly verification: string | null;
}

export interface DryRunOutcomeInput {
  readonly mergeStatus: string | null;
  readonly mergeResult: string;
  readonly reportPresent: boolean;
  readonly linux: LaneOutcomeInput;
  readonly windows: LaneOutcomeInput;
}

interface DryRunOutcome {
  readonly outcome: DryRunOverallOutcome;
  readonly success: boolean;
  readonly problems: ReadonlyArray<string>;
  readonly lanes: { readonly linux: DryRunLaneState; readonly windows: DryRunLaneState };
}

// Fail-closed reporting policy: missing outputs, missing diagnostics,
// cancellation, lanes in the wrong state, and surprises are infrastructure
// errors, and an infrastructure error outranks a verification failure.
export function resolveDryRunOutcome(input: DryRunOutcomeInput): DryRunOutcome {
  const problems: Array<string> = [];
  const laneState = (lane: string, { result, verification }: LaneOutcomeInput): DryRunLaneState => {
    switch (result) {
      case "success":
        // A lane's verify step is continue-on-error, so a failing check still
        // concludes the job as success; its verification_result tells the truth.
        if (verification === "passed" || verification === "verification_failed") {
          return verification;
        }
        problems.push(
          `${lane}: succeeded without a usable verification_result (${JSON.stringify(verification)})`,
        );
        return "error";
      case "failure":
        if (verification === "verification_failed" || verification === "error") {
          return verification;
        }
        problems.push(
          `${lane}: failed without a usable verification_result (${JSON.stringify(verification)})`,
        );
        return "error";
      case "skipped":
        return "skipped";
      case "cancelled":
        problems.push(`${lane}: cancelled`);
        return "error";
      default:
        problems.push(`${lane}: unexpected job result ${JSON.stringify(result)}`);
        return "error";
    }
  };
  const lanes = {
    linux: laneState("linux", input.linux),
    windows: laneState("windows", input.windows),
  };

  const decideOutcome = (): DryRunOverallOutcome => {
    if (input.mergeResult === "cancelled") {
      problems.push("the merge job was cancelled");
      return "error";
    }
    if (input.mergeResult === "") {
      problems.push("the merge job reported no result");
      return "error";
    }
    const status = input.mergeStatus;
    if (status === null || status === "") {
      problems.push("the merge job produced no status output");
      return "error";
    }
    if (!input.reportPresent) {
      problems.push("the diagnostics report artifact is missing");
      return "error";
    }
    const requireSkippedLanes = (because: string) => {
      for (const [lane, entry] of [
        ["linux", input.linux],
        ["windows", input.windows],
      ] as const) {
        if (entry.result !== "skipped") {
          problems.push(`${lane} verification ran despite ${because}`);
        }
      }
    };
    switch (status) {
      case "already_integrated": {
        requireSkippedLanes("an already integrated tag");
        return "already_integrated";
      }
      case "conflict":
      case "merge_verification_failed": {
        if (input.mergeResult !== "success") {
          problems.push(
            `the merge job result is ${JSON.stringify(input.mergeResult)} despite ${JSON.stringify(
              status,
            )}`,
          );
        }
        requireSkippedLanes(status === "conflict" ? "a conflict" : "a failed merge verification");
        return status;
      }
      case "error": {
        requireSkippedLanes("an infrastructure error");
        return "error";
      }
      case "clean": {
        if (input.mergeResult !== "success") {
          problems.push(
            `the merge job result is ${JSON.stringify(input.mergeResult)} despite a clean merge`,
          );
        }
        for (const [lane, state] of [
          ["linux", lanes.linux],
          ["windows", lanes.windows],
        ] as const) {
          if (state === "skipped") {
            problems.push(`${lane} verification skipped despite a clean merge`);
          }
        }
        if (lanes.linux === "error" || lanes.windows === "error") return "error";
        if (lanes.linux === "verification_failed" || lanes.windows === "verification_failed") {
          return "verification_failed";
        }
        return "passed";
      }
      default:
        problems.push(`unexpected merge status ${JSON.stringify(status)}`);
        return "error";
    }
  };

  const outcome = decideOutcome();
  return {
    outcome: problems.length > 0 ? "error" : outcome,
    success: problems.length === 0 && outcome !== "error",
    problems,
    lanes,
  };
}

function renderDryRunOutcomeSummary(input: DryRunOutcomeInput, outcome: DryRunOutcome): string {
  const lane = (label: string, entry: LaneOutcomeInput, state: DryRunLaneState): string =>
    `- ${label}: ${state} (job result ${JSON.stringify(entry.result)}, verification ${JSON.stringify(
      entry.verification,
    )})`;
  const lines = [
    "## Final lane states",
    "",
    `- Merge: status ${JSON.stringify(input.mergeStatus)}, job result ${JSON.stringify(
      input.mergeResult,
    )}, diagnostics report ${input.reportPresent ? "present" : "missing"}`,
    lane("Linux verification", input.linux, outcome.lanes.linux),
    lane("Windows verification", input.windows, outcome.lanes.windows),
    `- Overall outcome: **${outcome.outcome}**`,
  ];
  if (outcome.problems.length > 0) {
    lines.push("", "Problems:", "");
    for (const problem of outcome.problems) lines.push(`- ${problem}`);
  }
  return `${lines.join("\n")}\n`;
}

interface SyncPullRequestMetadata {
  readonly prNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly baseRepo: string;
  readonly baseRef: string;
  readonly headRepo: string;
  readonly headRef: string;
}

export function validateSyncPullRequestMetadata(metadata: SyncPullRequestMetadata): {
  tag: string | undefined;
  problems: Array<string>;
} {
  const problems: Array<string> = [];
  if (!Number.isInteger(metadata.prNumber) || metadata.prNumber <= 0) {
    problems.push("the PR number must be a positive integer");
  }
  for (const [label, value] of [
    ["head SHA", metadata.headSha],
    ["base SHA", metadata.baseSha],
  ] as const) {
    if (!FULL_OBJECT_SHA_PATTERN.test(value)) {
      problems.push(`the ${label} ${jsonText(value)} must be a full lowercase hex object SHA`);
    }
  }
  if (metadata.baseRepo.toLowerCase() !== EXPECTED_REMOTES.origin.toLowerCase()) {
    problems.push(
      `the base repository must be ${EXPECTED_REMOTES.origin}, got ${jsonText(metadata.baseRepo)}`,
    );
  }
  if (metadata.baseRef !== "main") {
    problems.push(`the base branch must be main, got ${jsonText(metadata.baseRef)}`);
  }
  if (metadata.headRepo.toLowerCase() !== metadata.baseRepo.toLowerCase()) {
    problems.push(`a fork head (${jsonText(metadata.headRepo)}) can never be a designated sync PR`);
  }
  const tag = parseSyncBranchTag(metadata.headRef);
  if (tag === undefined) {
    problems.push(
      `the head branch ${jsonText(metadata.headRef)} is not exactly ${SYNC_BRANCH_PREFIX}vX.Y.Z`,
    );
  }
  return problems.length > 0 ? { tag: undefined, problems } : { tag, problems };
}

interface ValidateMergeOptions extends SyncPullRequestMetadata {
  readonly cwd: string;
}

export const validateUpstreamSyncMerge = Effect.fn("upstream-sync.validateMerge")(function* (
  options: ValidateMergeOptions,
) {
  const path = yield* Path.Path;
  const cwd = path.resolve(options.cwd);
  const { tag, problems } = validateSyncPullRequestMetadata(options);
  if (problems.length > 0 || tag === undefined) {
    return yield* new UpstreamSyncError({
      message: `The sync PR metadata is invalid:\n${indentLines(problems)}`,
    });
  }
  yield* requireExpectedRemotes(cwd);

  const prRef = `${UPSTREAM_RELEASE_REF_PREFIX}pr/${options.prNumber}`;
  yield* git(cwd, [
    "fetch",
    "--no-recurse-submodules",
    "--no-tags",
    "origin",
    `+refs/pull/${options.prNumber}/head:${prRef}`,
  ]);
  const identity = yield* readCommitIdentity(cwd, prRef);
  if (identity.commit !== options.headSha) {
    return yield* new UpstreamSyncError({
      message: `The fetched PR head ${identity.commit} does not match the payload SHA ${options.headSha}.`,
    });
  }

  const upstreamSha = yield* fetchUpstreamTagNamespaced(cwd, tag);
  if (
    identity.parents.length !== 2 ||
    identity.parents[0] !== options.baseSha ||
    identity.parents[1] !== upstreamSha
  ) {
    return yield* new UpstreamSyncError({
      message: `The PR head ${identity.commit} has parents [${identity.parents.join(
        ", ",
      )}], expected exactly the current PR base ${options.baseSha} first and ${tag} (${upstreamSha}) second. Squash, single-parent, swapped, octopus, stale-base, and moved-tag merges are rejected.`,
    });
  }

  // Upstream parent only, as verify does: the fork parent's diff includes upstream's
  // own vendored whitespace and marker-like lines.
  const patch = yield* git(cwd, [
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--unified=0",
    upstreamSha,
    identity.commit,
    "--",
  ]);
  const markers = findAddedConflictMarkers(patch);
  if (markers.length > 0) {
    return yield* new UpstreamSyncError({
      message: `Conflict markers were added against ${tag} (${upstreamSha}):\n${indentLines(markers)}`,
    });
  }
  const checkArgs = ["diff", "--no-color", "--check", upstreamSha, identity.commit, "--"];
  const check = yield* runGit(cwd, checkArgs);
  if (check.exitCode !== 0) {
    return yield* new GitCommandError({ args: checkArgs, ...check });
  }

  yield* Console.log(
    `Validated the sync merge ${identity.commit} of ${tag} (${upstreamSha}) onto ${options.baseSha}.`,
  );
  return { headSha: identity.commit, tag, upstreamSha };
});

const nextUpstreamForkTag = Effect.fn("upstream-sync.nextTag")(function* (
  options: UpstreamSyncOptions,
) {
  const { cwd, tag } = yield* resolveContext(options);
  const localTags = parseLines(yield* git(cwd, ["tag", "--list", `${tag}-fork.*`]));
  const originTags = parseLsRemoteTags(
    yield* git(cwd, ["ls-remote", "--tags", "--refs", "origin"]),
  );
  const next = nextForkTag(tag, [...localTags, ...originTags]);
  yield* Console.log(next);
  return next;
});

// Trusted report for designated sync PRs (#50). The artifact is passive data:
// decoded through the versioned schema and validated against the real merge or a
// recomputation, never republished. Only seamRefreshProblems is trusted through
// default-branch run provenance (rankDryRunArtifactRuns); it waives just the tree pin.
const HOTSPOT_COMMENT_MARKER = "<!-- upstream-sync-hotspot-report -->";
const HOTSPOT_ARTIFACT_NAME = "upstream-sync-dry-run-report";

interface HotspotRealMerge {
  readonly tag: string;
  readonly baseSha: string;
  readonly upstreamSha: string;
  readonly headSha: string;
  readonly headTree: string;
  readonly mergeBaseSha: string;
  readonly incomingPaths: ReadonlyArray<string>;
  // Recomputed from the base registry and the real merge parents.
  readonly impact: ImpactReport;
}

const HOTSPOT_SHA_FIELDS = [
  "baseSha",
  "mergeBaseSha",
  "upstreamSha",
  "mergeCommit",
  "tree",
] as const;
type HotspotShaField = (typeof HOTSPOT_SHA_FIELDS)[number] | "tag";

const STATUS_REQUIRED_NON_NULL: Readonly<Record<DryRunStatus, ReadonlyArray<HotspotShaField>>> = {
  clean: ["tag", "baseSha", "mergeBaseSha", "upstreamSha", "mergeCommit", "tree"],
  conflict: ["tag", "baseSha", "mergeBaseSha", "upstreamSha"],
  merge_verification_failed: ["tag", "baseSha", "mergeBaseSha", "upstreamSha"],
  already_integrated: ["tag", "baseSha", "upstreamSha"],
  error: [],
};
const STATUS_REQUIRED_NULL: Readonly<Record<DryRunStatus, ReadonlyArray<HotspotShaField>>> = {
  clean: [],
  conflict: ["mergeCommit", "tree"],
  merge_verification_failed: ["mergeCommit", "tree"],
  already_integrated: ["mergeBaseSha", "mergeCommit", "tree"],
  error: [],
};
const LEGAL_CONFLICT_STAGES = new Set([1, 2, 3]);

export function validateHotspotReport(report: DryRunReport, real: HotspotRealMerge): Array<string> {
  const problems: Array<string> = [];
  if (report.schemaVersion !== DRY_RUN_REPORT_SCHEMA_VERSION) {
    problems.push(`unsupported schemaVersion ${report.schemaVersion}`);
  }
  if (report.tag === null || parseUpstreamTag(report.tag) === undefined) {
    problems.push(`tag ${jsonText(report.tag)} is not a strict upstream release tag`);
  }
  for (const field of HOTSPOT_SHA_FIELDS) {
    const value = report[field];
    if (value !== null && !FULL_OBJECT_SHA_PATTERN.test(value)) {
      problems.push(`${field} ${jsonText(value)} is not a full object SHA`);
    }
  }
  // A registry the real sync must still fix has no tree to pin.
  const pinsTree = report.seamRefreshProblems.length === 0;
  if (!pinsTree && report.tree !== null) {
    problems.push("tree must be null while the seam registry refresh has problems");
  }
  for (const field of STATUS_REQUIRED_NON_NULL[report.status]) {
    if (report[field] === null && (field !== "tree" || pinsTree)) {
      problems.push(`${field} must be set for status ${jsonText(report.status)}`);
    }
  }
  for (const field of STATUS_REQUIRED_NULL[report.status]) {
    if (report[field] !== null) {
      problems.push(`${field} must be null for status ${jsonText(report.status)}`);
    }
  }
  if (
    report.resolver === undefined &&
    (report.status === "clean" ||
      report.status === "conflict" ||
      report.status === "merge_verification_failed")
  ) {
    problems.push(`resolver must be set for status ${jsonText(report.status)}`);
  }
  const resolverStopCount = report.resolver?.stops.length ?? 0;
  if (report.status === "conflict" && report.conflicts.length === 0 && resolverStopCount === 0) {
    problems.push("a conflict status requires conflict entries or resolver stops");
  }
  if (report.status !== "conflict" && resolverStopCount > 0) {
    problems.push(`status ${jsonText(report.status)} must not carry resolver stops`);
  }
  if (report.status !== "conflict" && report.conflicts.length > 0) {
    problems.push(`status ${jsonText(report.status)} must not carry conflict entries`);
  }
  for (const conflict of report.conflicts) {
    if (
      conflict.stages.length === 0 ||
      conflict.stages.some((stage) => !LEGAL_CONFLICT_STAGES.has(stage))
    ) {
      problems.push(
        `conflict ${jsonText(conflict.path)} has illegal stages [${conflict.stages.join(", ")}]`,
      );
    }
  }
  if (
    (report.status === "clean" || report.status === "conflict") &&
    report.incomingPaths.length === 0
  ) {
    problems.push(`status ${jsonText(report.status)} requires incoming paths`);
  }
  if (report.tag !== real.tag) {
    problems.push(
      `report tag ${jsonText(report.tag)} does not match the real merge tag ${jsonText(real.tag)}`,
    );
  }
  if (report.baseSha !== real.baseSha) {
    problems.push(
      `report base ${jsonText(report.baseSha)} does not match the real merge base ${jsonText(
        real.baseSha,
      )}`,
    );
  }
  if (report.upstreamSha !== real.upstreamSha) {
    problems.push(
      `report upstream ${jsonText(report.upstreamSha)} does not match the real merged upstream ${jsonText(
        real.upstreamSha,
      )}`,
    );
  }
  if (report.mergeBaseSha !== real.mergeBaseSha) {
    problems.push(
      `report merge base ${jsonText(report.mergeBaseSha)} does not match the recomputed ${jsonText(
        real.mergeBaseSha,
      )}`,
    );
  }
  if (report.status === "clean" && pinsTree && report.tree !== real.headTree) {
    problems.push("the clean report tree does not equal the real merged tree");
  }
  const reportIncoming = [...report.incomingPaths].sort();
  const realIncoming = [...real.incomingPaths].sort();
  if (jsonText(reportIncoming) !== jsonText(realIncoming)) {
    problems.push(
      "the report incoming paths do not match the recomputed mergeBase...upstream diff",
    );
  }
  if (report.impact === null) {
    problems.push("the report carries no impact section");
  } else if (canonicalJson(report.impact) !== canonicalJson(real.impact)) {
    problems.push("the report impact does not match the impact recomputed from the base registry");
  }
  return problems;
}

interface HotspotReportView {
  readonly report: DryRunReport;
  readonly real: HotspotRealMerge;
  readonly sourceRun: string;
  readonly artifactName: string;
}

export function renderHotspotReport(view: HotspotReportView): string {
  const { report, real } = view;
  const value = (label: string, text: string | null): string =>
    `- ${label}: ${text === null ? "(unresolved)" : `\`${text}\``}`;
  const lines: Array<string> = [
    HOTSPOT_COMMENT_MARKER,
    "",
    "## Upstream sync hotspot report",
    "",
    "Generated by the trusted sync-PR automation from validated dry-run data; the artifact's own Markdown is never republished.",
    "",
    `- Source: ${view.sourceRun} (artifact \`${view.artifactName}\`)`,
    value("Upstream tag", report.tag),
    value("Fork base", real.baseSha),
    value("Upstream commit", real.upstreamSha),
    value("PR head (real merge)", real.headSha),
    `- Dry-run status: **${report.status}**`,
    "",
    "### Real merge validation",
    "",
    `- Head parents: exactly two, \`${real.baseSha}\` (current PR base) then \`${real.upstreamSha}\` (${report.tag}).`,
    "- Incoming paths and the ++ impact report were recomputed from the real merge and match the report.",
  ];
  if (report.tree !== null) {
    lines.push(`- Merged tree matches the dry-run tree (${report.tree}).`);
  } else {
    lines.push(
      `- The resolved tree may differ from the dry run (status: ${report.status}); only a clean dry run with a refreshable registry pins the tree.`,
    );
  }
  lines.push("", `- Incoming paths: ${report.incomingPaths.length}`);
  if (report.conflicts.length > 0) {
    lines.push("", `### Conflicts (${report.conflicts.length})`, "");
    lines.push(
      ...summaryList(
        report.conflicts.map(
          (conflict) => `- ${jsonText(conflict.path)} (stages ${conflict.stages.join(", ")})`,
        ),
      ),
    );
  }
  lines.push(...renderResolverSection(report));
  if (report.rates !== undefined) lines.push("", ...renderRates(report.rates));
  if (report.gateHalts !== undefined) lines.push(...renderGateHaltsSection(report.gateHalts));
  if (report.signals !== undefined) lines.push(...renderSignalsSection(report.signals));
  lines.push("", ...renderImpactReport(real.impact));
  lines.push(...renderSeamRefreshSection(report.seamRefreshProblems));
  lines.push(...renderResolverPathRules(report.resolver));
  return `${lines.join("\n")}\n`;
}

interface HotspotReportOptions {
  readonly cwd: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly reportPath: string;
  readonly sourceRun: string;
  readonly outputPath: string;
  readonly artifactName?: string | undefined;
}

export const generateHotspotReport = Effect.fn("upstream-sync.hotspotReport")(function* (
  options: HotspotReportOptions,
) {
  if (!Number.isInteger(options.prNumber) || options.prNumber <= 0) {
    return yield* new UpstreamSyncError({ message: "The PR number must be a positive integer." });
  }
  if (!FULL_OBJECT_SHA_PATTERN.test(options.headSha)) {
    return yield* new UpstreamSyncError({
      message: `The head SHA ${jsonText(options.headSha)} must be a full lowercase hex object SHA.`,
    });
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd = path.resolve(options.cwd);

  const text = yield* fs.readFileString(options.reportPath).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamSyncError({
          message:
            cause.reason._tag === "NotFound"
              ? `The dry-run report JSON is missing at ${options.reportPath}.`
              : `Failed to read the dry-run report at ${options.reportPath}: ${cause.message}`,
        }),
    ),
  );
  const report = yield* decodeDryRunReport(text).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamSyncError({ message: `The dry-run report JSON is invalid: ${cause.message}` }),
    ),
  );
  if (report.tag === null || parseUpstreamTag(report.tag) === undefined) {
    return yield* new UpstreamSyncError({
      message: `The dry-run report does not name a strict upstream tag: ${jsonText(report.tag)}.`,
    });
  }

  yield* requireExpectedRemotes(cwd);
  const prRef = `${UPSTREAM_RELEASE_REF_PREFIX}pr/${options.prNumber}`;
  yield* git(cwd, [
    "fetch",
    "--no-recurse-submodules",
    "--no-tags",
    "origin",
    `+refs/pull/${options.prNumber}/head:${prRef}`,
  ]);
  const identity = yield* readCommitIdentity(cwd, prRef);
  if (identity.commit !== options.headSha) {
    return yield* new UpstreamSyncError({
      message: `The fetched PR head ${identity.commit} does not match the payload SHA ${options.headSha}; aborting the stale report.`,
    });
  }
  if (identity.parents.length !== 2) {
    return yield* new UpstreamSyncError({
      message: `The PR head has ${identity.parents.length} parents; a designated sync PR must be an exact two-parent merge.`,
    });
  }
  const baseSha = identity.parents[0]!;
  const upstreamSha = identity.parents[1]!;

  const upstreamTagSha = yield* fetchUpstreamTagNamespaced(cwd, report.tag);
  if (upstreamTagSha !== upstreamSha) {
    return yield* new UpstreamSyncError({
      message: `Tag ${report.tag} now resolves to ${upstreamTagSha}, not the merged ${upstreamSha}. The tag moved since the dry run.`,
    });
  }

  const mergeBaseSha = (yield* git(cwd, ["merge-base", baseSha, upstreamSha])).trim();
  const incomingPaths = parseNullSeparated(
    yield* git(cwd, [
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      `${mergeBaseSha}...${upstreamSha}`,
      "--",
    ]),
  );
  const real: HotspotRealMerge = {
    tag: report.tag,
    baseSha,
    upstreamSha,
    headSha: identity.commit,
    headTree: identity.tree,
    mergeBaseSha,
    incomingPaths,
    impact: yield* buildImpactReport({
      cwd,
      registry: yield* readRegistryAt(cwd, baseSha),
      forkSha: baseSha,
      targetSha: upstreamSha,
    }),
  };

  // Validation completes before any rendering or output write.
  const problems = validateHotspotReport(report, real);
  if (problems.length > 0) {
    return yield* new UpstreamSyncError({
      message: `The dry-run report does not survive validation against the real merge:\n${indentLines(
        problems,
      )}`,
    });
  }

  const markdown = renderHotspotReport({
    report,
    real,
    sourceRun: options.sourceRun,
    artifactName: options.artifactName ?? HOTSPOT_ARTIFACT_NAME,
  });
  yield* fs.writeFileString(options.outputPath, markdown).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamSyncError({
          message: `Failed to write the hotspot report at ${options.outputPath}: ${cause.message}`,
        }),
    ),
  );
  yield* Console.log(
    `Hotspot report for PR #${options.prNumber} (${report.tag}): ${incomingPaths.length} incoming paths, ${report.conflicts.length} conflicts, ${real.impact.unregisteredConflicts.length} unregistered conflicts.`,
  );
  return { headSha: identity.commit, tag: report.tag };
});

const resolveDryRunOutcomeCommand = Effect.fn("upstream-sync.resolveOutcome")(function* (
  githubOutput: boolean,
  lanesPath: string | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const readEnv = (name: string) =>
    Config.String(name).pipe(
      Config.withDefault(""),
      Effect.mapError(
        (cause) => new UpstreamSyncError({ message: `Failed to read ${name}: ${String(cause)}` }),
      ),
    );
  const nullWhenEmpty = (value: string): string | null => (value === "" ? null : value);
  const input: DryRunOutcomeInput = {
    mergeStatus: nullWhenEmpty(yield* readEnv("DRY_RUN_MERGE_STATUS")),
    mergeResult: yield* readEnv("DRY_RUN_MERGE_RESULT"),
    reportPresent: (yield* readEnv("DRY_RUN_REPORT_PRESENT")) === "true",
    linux: {
      result: yield* readEnv("DRY_RUN_LINUX_RESULT"),
      verification: nullWhenEmpty(yield* readEnv("DRY_RUN_LINUX_VERIFICATION")),
    },
    windows: {
      result: yield* readEnv("DRY_RUN_WINDOWS_RESULT"),
      verification: nullWhenEmpty(yield* readEnv("DRY_RUN_WINDOWS_VERIFICATION")),
    },
  };
  const outcome = resolveDryRunOutcome(input);

  if (lanesPath !== undefined) {
    yield* fs.writeFileString(lanesPath, renderDryRunOutcomeSummary(input, outcome)).pipe(
      Effect.mapError(
        (cause) =>
          new UpstreamSyncError({
            message: `Failed to write the lane states at ${lanesPath}: ${cause.message}`,
          }),
      ),
    );
  }
  if (githubOutput) {
    const outputPath = yield* Config.NonEmptyString("GITHUB_OUTPUT").pipe(
      Effect.mapError(
        (cause) =>
          new UpstreamSyncError({ message: `Failed to resolve GITHUB_OUTPUT: ${String(cause)}` }),
      ),
    );
    const serialized = `outcome=${outcome.outcome}\noutcome_json=${jsonText(outcome).replace(
      /[\r\n]/g,
      " ",
    )}\n`;
    yield* fs.writeFileString(outputPath, serialized, { flag: "a" }).pipe(
      Effect.mapError(
        (cause) =>
          new UpstreamSyncError({
            message: `Failed to append the outcome to ${outputPath}: ${cause.message}`,
          }),
      ),
    );
  }

  yield* Console.log(prettyJsonText(outcome));
  for (const problem of outcome.problems) {
    yield* Console.error(`::error::${problem}`);
  }
  if (!outcome.success) {
    return yield* new UpstreamSyncError({
      message: `Dry-run outcome: ${outcome.outcome}`,
    });
  }
});

export const nextTagCommand = Command.make("next-tag").pipe(
  Command.withDescription("Print the next fork release tag for an upstream release."),
  Command.withHandler(() => runWithSharedOptions(nextUpstreamForkTag)),
);

export const resolveOutcomeCommand = Command.make("resolve-outcome", {
  githubOutput: Flag.Boolean("github-output").pipe(
    Flag.withDescription("Append the overall outcome to GITHUB_OUTPUT."),
    Flag.withDefault(false),
  ),
  lanes: Flag.String("lanes").pipe(
    Flag.withDescription("Write the final lane states Markdown to this path."),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription(
    "Apply the fail-closed outcome matrix to the DRY_RUN_* lane environment values.",
  ),
  Command.withHandler((config) =>
    resolveDryRunOutcomeCommand(config.githubOutput, Option.getOrUndefined(config.lanes)),
  ),
);

export const validateMergeCommand = Command.make("validate-merge", {
  prNumber: Flag.Int("pr-number").pipe(Flag.withDescription("The designated sync PR number.")),
  headSha: Flag.String("head-sha").pipe(
    Flag.withDescription("Full PR head SHA from the trusted event payload."),
  ),
  baseSha: Flag.String("base-sha").pipe(
    Flag.withDescription("Full PR base SHA from the trusted event payload."),
  ),
  baseRepo: Flag.String("base-repo").pipe(
    Flag.withDescription("Base repository full name from the payload."),
  ),
  baseRef: Flag.String("base-ref").pipe(Flag.withDescription("Base branch from the payload.")),
  headRepo: Flag.String("head-repo").pipe(
    Flag.withDescription("Head repository full name from the payload."),
  ),
  headRef: Flag.String("head-ref").pipe(Flag.withDescription("Head branch from the payload.")),
}).pipe(
  Command.withDescription(
    "Validate a designated sync PR head as the exact two-parent merge of the current base and the upstream tag.",
  ),
  Command.withHandler((config) =>
    Effect.gen(function* () {
      const shared = yield* upstreamSyncRootCommand;
      yield* validateUpstreamSyncMerge({
        cwd: shared.cwd,
        prNumber: config.prNumber,
        headSha: config.headSha,
        baseSha: config.baseSha,
        baseRepo: config.baseRepo,
        baseRef: config.baseRef,
        headRepo: config.headRepo,
        headRef: config.headRef,
      });
    }),
  ),
);

export const hotspotReportCommand = Command.make("hotspot-report", {
  prNumber: Flag.Int("pr-number").pipe(Flag.withDescription("The designated sync PR number.")),
  headSha: Flag.String("head-sha").pipe(
    Flag.withDescription("Full PR head SHA from the trusted event payload."),
  ),
  report: Flag.String("report").pipe(
    Flag.withDescription("Path to the downloaded dry-run report JSON artifact."),
  ),
  sourceRun: Flag.String("source-run").pipe(
    Flag.withDescription("URL of the dry-run workflow run the artifact came from."),
  ),
  output: Flag.String("output").pipe(
    Flag.withDescription("Write the hotspot report Markdown to this path."),
  ),
  artifactName: Flag.String("artifact-name").pipe(
    Flag.withDescription("Artifact name cited in the report source line."),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription(
    "Validate a trusted dry-run artifact against the real merge and render the hotspot report.",
  ),
  Command.withHandler((config) =>
    Effect.gen(function* () {
      const shared = yield* upstreamSyncRootCommand;
      yield* generateHotspotReport({
        cwd: shared.cwd,
        prNumber: config.prNumber,
        headSha: config.headSha,
        reportPath: config.report,
        sourceRun: config.sourceRun,
        outputPath: config.output,
        artifactName: Option.getOrUndefined(config.artifactName),
      });
    }),
  ),
);
