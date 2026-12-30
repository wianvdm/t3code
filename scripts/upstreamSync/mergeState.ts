import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import { Flag } from "effect/cli";

import type { Finding } from "@t3tools/contracts/plusplus/upstreamMerge";

import {
  SEAM_REGISTRY_PATH,
  readFileAt,
  readFilesAt,
  parseSeamRegistry,
  type SeamRegistry,
  type RegistryFile,
  refreshRegistry,
  SYNC_HISTORY_PATH,
  parseSyncHistory,
  SYNC_STATS_PATH,
  parseSyncStats,
  type SyncHistoryEntry,
  type SyncHistory,
  upsertSyncEntry,
  serializeRegistry,
  serializeSyncHistory,
  serializeSyncStats,
  upsertSyncStatsEntry,
} from "../seamRegistry.ts";
import {
  git,
  EXPECTED_REMOTES,
  UpstreamSyncError,
  type UpstreamSyncOptions,
  indentLines,
  GATE_FAILED_STOP,
  runGit,
  runProcess,
  shellQuote,
  upstreamReleaseRef,
  GitCommandError,
  UPSTREAM_URL,
  TAG_REF_PREFIX,
  asSyncError,
  jsonText,
  storedOriginUrl,
  FULL_OBJECT_SHA_PATTERN,
} from "./core.ts";
import { IsV2Run } from "./events.ts";
import { CLEAR, combinedOutcome, type GateOutcome, requireClear } from "./gates.ts";
import {
  parseGitHubRepository,
  parseUpstreamTag,
  parseNullSeparated,
  parseLines,
  haltingConflictMarkerFiles,
  parseNameStatus,
} from "./parsers.ts";
import { readStagedRegistry } from "./lockfile.ts";
import { mergeTreeConflicts } from "./trial.ts";
import { renameSimilarityOf } from "./apply.ts";
import { syncStatsEntryOf } from "./stats.ts";
import { featuresOf } from "./impact.ts";

const LOCK_RETRY = Schedule.spaced("250 millis");
const LOCK_RETRIES = 8;

const isIndexLocked = (error: GitCommandError | UpstreamSyncError): error is GitCommandError =>
  error._tag === "GitCommandError" && error.stderr.includes("index.lock");

const failIndexLocked = Effect.fn("upstream-sync.failIndexLocked")(function* (cwd: string) {
  const path = yield* Path.Path;
  const lock = (yield* git(cwd, ["rev-parse", "--git-path", "index.lock"])).trim();
  return yield* new UpstreamSyncError({
    message: `${path.resolve(cwd, lock)} is held by another git process, or one was cut off while it held it. Nothing was deleted: if no git runs in this folder, delete that file and try again.`,
  });
});

// Waits out another git process that holds the index lock for a moment. A lock that stays is named
// and left alone, because only its owner knows whether it is still writing.
const gitWritingIndex = (cwd: string, args: ReadonlyArray<string>) =>
  git(cwd, args).pipe(
    Effect.retry({ schedule: LOCK_RETRY, times: LOCK_RETRIES, while: isIndexLocked }),
    Effect.catchIf(isIndexLocked, () => failIndexLocked(cwd)),
  );

/** The index as a tree. */
export const writeTree = (cwd: string) =>
  gitWritingIndex(cwd, ["write-tree"]).pipe(Effect.map((text) => text.trim()));

export const requireExpectedRemotes = Effect.fn("upstream-sync.requireExpectedRemotes")(function* (
  cwd: string,
) {
  const url = yield* storedOriginUrl(cwd);
  if (parseGitHubRepository(url) !== EXPECTED_REMOTES.origin.toLowerCase()) {
    return yield* new UpstreamSyncError({
      message: `Wrong origin remote "${url}". Expected ${EXPECTED_REMOTES.origin}.`,
    });
  }
});

export const resolveContext = Effect.fn("upstream-sync.resolveContext")(function* (
  options: UpstreamSyncOptions,
) {
  if (parseUpstreamTag(options.tag) === undefined) {
    return yield* new UpstreamSyncError({
      message: `Invalid upstream tag "${options.tag}". Expected vX.Y.Z (for example, v1.2.3).`,
    });
  }

  const path = yield* Path.Path;
  const cwd = path.resolve(options.cwd);
  yield* requireExpectedRemotes(cwd);
  return { cwd, tag: options.tag };
});

/** The two parents of the merge commit, as the caller knows them. */
export interface MergeShas {
  readonly baseSha: string;
  readonly upstreamSha: string;
}

// `pending`: the merge is in progress on baseSha. `committed`: HEAD is the merge of the two.
export interface MergeSubject extends MergeShas {
  readonly kind: "pending" | "committed";
}

const shaFlag = (name: string, description: string) =>
  Flag.String(name).pipe(Flag.withDescription(description), Flag.optional);

export const shaFlags = {
  baseSha: shaFlag("base-sha", "Fork commit the merge stands on."),
  upstreamSha: shaFlag("upstream-sha", "Upstream commit being merged."),
};

export const requestedShas = Effect.fn("upstream-sync.requestedShas")(function* (
  flags: Readonly<Record<keyof MergeShas, Option.Option<string>>>,
) {
  if (Option.isNone(flags.baseSha) && Option.isNone(flags.upstreamSha)) return undefined;
  const shas = Option.getOrUndefined(
    Option.all({ baseSha: flags.baseSha, upstreamSha: flags.upstreamSha }),
  );
  if (shas !== undefined && Object.values(shas).every((sha) => FULL_OBJECT_SHA_PATTERN.test(sha))) {
    return shas;
  }
  return yield* new UpstreamSyncError({
    message: "Pass --base-sha and --upstream-sha together, each a full commit SHA.",
  });
});

const noPendingMerge = (tag: string) =>
  new UpstreamSyncError({
    message: `No pending merge was found. Run prepare --tag ${tag} before verify or finish.`,
  });

const otherState = ({ baseSha, upstreamSha }: MergeShas) =>
  new UpstreamSyncError({
    message: `The merge folder holds neither the pending merge of ${upstreamSha} into ${baseSha} nor its commit. Rebuild the folder.`,
  });

// MERGE_HEAD can hold several entries (octopus merge) and rev-parse does not surface extras
// reliably, so the file is read directly. Empty without a merge in progress.
const readMergeHeads = Effect.fn("upstream-sync.readPendingMergeHeads")(function* (cwd: string) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const gitPathResult = yield* runGit(cwd, ["rev-parse", "--git-path", "MERGE_HEAD"]);
  if (gitPathResult.exitCode !== 0) return [];
  const mergeHeadPathRaw = gitPathResult.stdout.trim();
  const mergeHeadPath = path.isAbsolute(mergeHeadPathRaw)
    ? mergeHeadPathRaw
    : path.resolve(cwd, mergeHeadPathRaw);
  return yield* fs.readFileString(mergeHeadPath).pipe(
    Effect.map(parseLines),
    Effect.catch((cause) =>
      cause.reason._tag === "NotFound"
        ? Effect.succeed([])
        : Effect.fail(
            new UpstreamSyncError({
              message: `Failed to read MERGE_HEAD at ${mergeHeadPath}: ${cause.message}`,
            }),
          ),
    ),
  );
});

const tagCommitArgs = (tag: string) => [
  "rev-parse",
  "--verify",
  `${upstreamReleaseRef(tag)}^{commit}`,
];

export const requirePendingMerge = Effect.fn("upstream-sync.requirePendingMerge")(function* (
  cwd: string,
  tag: string,
) {
  const mergeHeadEntries = yield* readMergeHeads(cwd);
  if (mergeHeadEntries.length === 0) return yield* noPendingMerge(tag);
  const tagHead = (yield* git(cwd, tagCommitArgs(tag))).trim();
  if (mergeHeadEntries.length !== 1 || mergeHeadEntries[0] !== tagHead) {
    return yield* new UpstreamSyncError({
      message: `MERGE_HEAD (${mergeHeadEntries.join(", ")}) must contain exactly ${tag} (${tagHead}) and no other entries.`,
    });
  }
  return tagHead;
});

const TREE_LINE = "tree ";
const PARENT_LINE = "parent ";

export const readCommitIdentity = Effect.fn("upstream-sync.readCommitIdentity")(function* (
  cwd: string,
  ref = "HEAD",
) {
  // The commit's own header lines: neither a refs/replace entry nor a grafts line may stand in.
  const real = (args: ReadonlyArray<string>) => git(cwd, ["--no-replace-objects", ...args]);
  const commit = (yield* real(["rev-parse", "--verify", `${ref}^{commit}`])).trim();
  // As git reads it: the tree, then the parents. A `parent` line further down is not one.
  const [first = "", ...rest] = (yield* real(["cat-file", "-p", commit])).split("\n");
  const end = rest.findIndex((line) => !line.startsWith(PARENT_LINE));
  const parents = rest.slice(0, Math.max(0, end)).map((line) => line.slice(PARENT_LINE.length));
  const tree = first.startsWith(TREE_LINE) ? first.slice(TREE_LINE.length) : "";
  return { commit, parents, tree };
});

const headSha = (cwd: string) =>
  git(cwd, ["rev-parse", "--verify", "HEAD^{commit}"]).pipe(Effect.map((text) => text.trim()));

interface SubjectRequest {
  readonly tag: string;
  readonly shas?: MergeShas | undefined;
}

const pendingSubject = Effect.fn("upstream-sync.pendingSubject")(function* (
  cwd: string,
  { tag, shas }: SubjectRequest,
) {
  if (shas === undefined) {
    const upstreamSha = yield* requirePendingMerge(cwd, tag);
    return { kind: "pending", baseSha: yield* headSha(cwd), upstreamSha } satisfies MergeSubject;
  }
  const mergeHeads = yield* readMergeHeads(cwd);
  const isAsked =
    (yield* headSha(cwd)) === shas.baseSha &&
    mergeHeads.length === 1 &&
    mergeHeads[0] === shas.upstreamSha;
  if (!isAsked) return yield* otherState(shas);
  return { kind: "pending", ...shas } satisfies MergeSubject;
});

// Without both SHAs, a commit is the merge when its second parent is the tag's commit.
const committedSubject = Effect.fn("upstream-sync.committedSubject")(function* (
  cwd: string,
  { tag, shas }: SubjectRequest,
) {
  const { parents } = yield* readCommitIdentity(cwd);
  const [baseSha = "", upstreamSha = ""] = parents;
  const isMergeCommit = parents.length === 2;
  if (shas !== undefined) {
    if (!isMergeCommit || baseSha !== shas.baseSha || upstreamSha !== shas.upstreamSha) {
      return yield* otherState(shas);
    }
    return { kind: "committed", ...shas } satisfies MergeSubject;
  }
  if (!isMergeCommit) return yield* noPendingMerge(tag);
  const tagCommit = yield* runGit(cwd, tagCommitArgs(tag));
  if (tagCommit.exitCode !== 0 || tagCommit.stdout.trim() !== upstreamSha) {
    return yield* noPendingMerge(tag);
  }
  return { kind: "committed", baseSha, upstreamSha } satisfies MergeSubject;
});

// A commit killed after it moved HEAD leaves MERGE_HEAD behind, naming the second parent.
const isLeftByCommit = Effect.fn("upstream-sync.isLeftByCommit")(function* (
  cwd: string,
  mergeHeads: ReadonlyArray<string>,
) {
  const { parents } = yield* readCommitIdentity(cwd);
  return mergeHeads.length === 1 && parents.length === 2 && parents[1] === mergeHeads[0];
});

export const readMergeSubject = Effect.fn("upstream-sync.readMergeSubject")(function* (
  cwd: string,
  request: SubjectRequest,
) {
  const mergeHeads = yield* readMergeHeads(cwd);
  const isCommitted = mergeHeads.length === 0 || (yield* isLeftByCommit(cwd, mergeHeads));
  return isCommitted ? yield* committedSubject(cwd, request) : yield* pendingSubject(cwd, request);
});

interface Leftovers {
  readonly message: string;
  readonly instruction: string;
  /** Paths that are not a problem here. */
  readonly skipped?: ReadonlySet<string>;
}

function leftoverOutcome(listed: ReadonlyArray<string>, options: Leftovers): GateOutcome {
  const paths = listed.filter((path) => !options.skipped?.has(path));
  if (paths.length === 0) return CLEAR;
  const message = `${options.message}:\n${indentLines(paths)}`;
  return {
    findings: paths.map((path) => ({
      path,
      message: `${options.message}. ${options.instruction}: ${path}`,
    })),
    halt: new UpstreamSyncError({
      message,
      detail: message,
      stops: paths.map((path) => ({
        stop: GATE_FAILED_STOP,
        path,
        reason: `${options.instruction}, then Re-run: ${path}`,
      })),
    }),
  };
}

const leftoverGate = (cwd: string, args: ReadonlyArray<string>, options: Leftovers) =>
  git(cwd, args).pipe(
    Effect.map((listing) => leftoverOutcome(parseNullSeparated(listing), options)),
  );

const unmergedGate = (cwd: string) =>
  leftoverGate(cwd, ["diff", "--name-only", "--diff-filter=U", "-z", "--"], {
    message: "Unmerged paths remain. Resolve and stage them before continuing",
    instruction: "Resolve and stage this path",
  });

const unstagedGate = (cwd: string, skipped: ReadonlySet<string> = new Set()) =>
  leftoverGate(cwd, ["diff", "--name-only", "-z", "--"], {
    message:
      "Tracked working-tree changes are not staged for the merge. Stage or revert these paths so the commit matches the verified tree",
    instruction: "Stage or revert this path",
    skipped,
  });

const untrackedGate = (cwd: string, skipped: ReadonlySet<string> = new Set()) =>
  leftoverGate(cwd, ["ls-files", "--others", "--exclude-standard", "-z", "--"], {
    message:
      "Untracked files would not be part of the merge commit. Remove, stage, or ignore these paths so the working tree matches the verified tree",
    instruction: "Remove, stage, or ignore this path",
    skipped,
  });

const MARKER_LINE_PATTERN = "^(<{7}|={7}|>{7}|\\|{7})";
// More paths than this could overrun the Windows command line.
const MAX_MARKER_CANDIDATES = 100;

// Without paths, the whole staged diff.
const haltingMarkersIn = Effect.fn("upstream-sync.haltingMarkersIn")(function* (
  cwd: string,
  { baseSha, upstreamSha }: MergeShas,
  paths: ReadonlyArray<string>,
) {
  const diffAgainst = (parent: string) =>
    git(cwd, [
      "--literal-pathspecs",
      "-c",
      "core.quotePath=false",
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "--unified=0",
      "--cached",
      parent,
      "--",
      ...paths,
    ]);
  const patch = yield* diffAgainst(baseSha);
  return haltingConflictMarkerFiles(patch, yield* diffAgainst(upstreamSha));
});

// The staged diff of a whole release runs past 100 MB, so only files holding a marker line are
// diffed first. That diff sees no renames and can only report too much, so the whole one decides.
const stagedMarkerFiles = Effect.fn("upstream-sync.stagedMarkerFiles")(function* (
  cwd: string,
  shas: MergeShas,
) {
  // --no-color: with color.ui=always the listed paths would carry escape codes and match nothing.
  const args = ["grep", "--no-color", "--cached", "-l", "-z", "-E", "-e", MARKER_LINE_PATTERN];
  const found = yield* runGit(cwd, args);
  // git grep exits 1 when nothing matches.
  if (found.exitCode === 1) return [];
  if (found.exitCode !== 0) return yield* new GitCommandError({ args, ...found });
  const candidates = parseNullSeparated(found.stdout);
  if (candidates.length <= MAX_MARKER_CANDIDATES) {
    if ((yield* haltingMarkersIn(cwd, shas, candidates)).length === 0) return [];
  }
  return yield* haltingMarkersIn(cwd, shas, []);
});

// The index is what gets checked and committed; the unstaged gate proves the worktree equals it.
const markerGate = Effect.fn("upstream-sync.markerGate")(function* (cwd: string, shas: MergeShas) {
  const markerFiles = (yield* stagedMarkerFiles(cwd, shas)).map(({ path, markers }) => ({
    path,
    detail: `${path === undefined ? "" : `${path}: `}${markers.join("; ")}`,
  }));
  if (markerFiles.length === 0) return CLEAR;
  const message = `Conflict markers remain in the staged merge. Remove them and stage the fixes:\n${indentLines(markerFiles.map((file) => file.detail))}`;
  return {
    findings: markerFiles.map(({ path, detail }) => ({
      ...(path === undefined ? {} : { path }),
      message: `Remove the conflict markers and stage the fix: ${detail}`,
    })),
    halt: new UpstreamSyncError({
      message,
      detail: message,
      stops: markerFiles.map(({ path, detail }) => ({
        stop: GATE_FAILED_STOP,
        ...(path === undefined ? {} : { path }),
        reason: `Remove the conflict markers and stage the fix, then Re-run: ${detail}`,
      })),
    }),
  };
});

// Against the upstream side, so upstream's own vendored whitespace doesn't block every sync.
const whitespaceGate = Effect.fn("upstream-sync.whitespaceGate")(function* (
  cwd: string,
  { upstreamSha }: MergeShas,
) {
  const args = ["diff", "--no-color", "--check", "--cached", upstreamSha, "--"];
  const diffCheck = yield* runGit(cwd, args);
  if (diffCheck.exitCode === 0) return CLEAR;
  const output = [diffCheck.stdout, diffCheck.stderr].filter((text) => text.length > 0).join("\n");
  const problems = parseLines(output).flatMap((detail) => {
    const match = /^(.*?):(\d+): .+$/.exec(detail);
    return match === null ? [] : [{ path: match[1]!, line: Number(match[2]), detail }];
  });
  if (problems.length === 0) return yield* new GitCommandError({ args, ...diffCheck });
  const message = `Whitespace errors remain in the staged merge. Fix them and stage the fixes:\n${indentLines(problems.map((problem) => problem.detail))}`;
  return {
    findings: problems.map(({ path, line, detail }) => ({
      path,
      line,
      message: `Fix the whitespace error and stage the fix: ${detail}`,
    })),
    halt: new UpstreamSyncError({
      message,
      detail: message,
      stops: problems.map(({ path, detail }) => ({
        stop: GATE_FAILED_STOP,
        path,
        reason: `Fix the whitespace error and stage the fix, then Re-run: ${detail}`,
      })),
    }),
  };
});

/** Ends the message of a stop that only a rebuild clears; the app offers Rebuild for it. */
export const REBUILD_ADVICE = "Rebuild the merge.";
// As many as the page names in one row.
const MAX_NAMED_FILES = 50;
const EXAMPLE_FILES = 3;
const RAW_CHANGE_PATTERN = /^:(\d{6}) (\d{6}) ([0-9a-f]{40}) ([0-9a-f]{40}) [A-Z]\d*$/;
const ABSENT_MODE = "000000";
// A replace ref or a grafts line could move the merge base, and with it hide what is missing.
const REAL_HISTORY = { GIT_GRAFT_FILE: "/dev/null" };

/** Mode and blob of a path on both sides. */
interface TreeChange {
  readonly from: string;
  readonly to: string;
}

interface MissingFile {
  readonly path: string;
  /** Whether the fork changed it too. */
  readonly isForked: boolean;
  /** What the fork held before the merge. */
  readonly old: string;
  readonly upstream: string;
  readonly held: string;
}

const isAbsent = (entry: string) => entry.startsWith(ABSENT_MODE);

const runOnRealHistory = (cwd: string, args: ReadonlyArray<string>) =>
  runProcess(cwd, {
    command: "git",
    args: ["--no-replace-objects", ...args],
    env: REAL_HISTORY,
  });

// Undefined when the listing does not end with a whole record.
function parseRawChanges(listing: string): Map<string, TreeChange> | undefined {
  const fields = listing.split("\0");
  if (fields.pop() !== "" || fields.length % 2 !== 0) return undefined;
  const changes = new Map<string, TreeChange>();
  for (let index = 0; index < fields.length; index += 2) {
    const match = RAW_CHANGE_PATTERN.exec(fields[index]!);
    if (match === null) return undefined;
    const [, fromMode, toMode, fromSha, toSha] = match;
    changes.set(fields[index + 1]!, {
      from: `${fromMode} ${fromSha}`,
      to: `${toMode} ${toSha}`,
    });
  }
  return changes;
}

const readTreeChanges = Effect.fn("upstream-sync.readTreeChanges")(function* (
  cwd: string,
  [command, ...sides]: readonly [string, ...ReadonlyArray<string>],
) {
  const args = [command, "-r", "--raw", "--no-renames", "--exit-code", "-z", ...sides];
  const { stdout, stderr, exitCode } = yield* runOnRealHistory(cwd, args);
  if (exitCode !== 0 && exitCode !== 1) {
    return yield* new GitCommandError({ args, exitCode, stdout: "", stderr });
  }
  const changes = parseRawChanges(stdout);
  const isEmpty = changes?.size === 0;
  // Exit 1 says there are changes, so an empty listing was cut off as well.
  if (changes === undefined || isEmpty !== (exitCode === 0)) {
    return yield* new UpstreamSyncError({
      message: `The output of git ${args.join(" ")} was cut off.`,
    });
  }
  return changes;
});

const mergeBaseOf = Effect.fn("upstream-sync.realMergeBaseOf")(function* (
  cwd: string,
  { baseSha, upstreamSha }: MergeShas,
) {
  const args = ["merge-base", baseSha, upstreamSha];
  const result = yield* runOnRealHistory(cwd, args);
  const sha = result.stdout.trim();
  if (result.exitCode === 0 && FULL_OBJECT_SHA_PATTERN.test(sha)) return sha;
  return yield* new GitCommandError({ args, ...result });
});

/**
 * Whether a registry row accounts for the file. None does for a file missing on either side: rows
 * describe edits of upstream files. At the old version, only overrides with ops say that the fork
 * replaces upstream's text.
 */
function isExplained(row: RegistryFile | undefined, { old, upstream, held }: MissingFile): boolean {
  if (row === undefined || isAbsent(upstream) || isAbsent(held)) return false;
  if (held !== old) return true;
  return (
    "seams" in row &&
    row.seams.every((seam) => seam.mechanism === "override" && seam.op !== undefined)
  );
}

// The replay of the ops covers a file that both sides changed, except one with a legacy row.
const isMissing = (row: RegistryFile | undefined, file: MissingFile): boolean =>
  file.isForked ? row !== undefined && "legacy" in row : !isExplained(row, file);

// Compares the index, which is what gets committed or amended.
const missingFromMerge = Effect.fn("upstream-sync.missingFromMerge")(function* (
  cwd: string,
  shas: MergeShas,
) {
  const { baseSha, upstreamSha } = shas;
  const mergeBase = yield* mergeBaseOf(cwd, shas);
  const [byUpstream, byFork, differing] = yield* Effect.all(
    [
      readTreeChanges(cwd, ["diff-tree", mergeBase, upstreamSha]),
      readTreeChanges(cwd, ["diff-tree", mergeBase, baseSha]),
      readTreeChanges(cwd, ["diff-index", "--cached", upstreamSha]),
    ],
    { concurrency: 3 },
  );
  const files = [...byUpstream].flatMap(([path, { from, to }]): Array<MissingFile> => {
    const held = differing.get(path)?.to;
    if (held === undefined) return [];
    const forked = byFork.get(path)?.to;
    // A merged file holds more than the fork's version.
    if (forked !== undefined && forked !== held) return [];
    return [{ path, isForked: forked !== undefined, old: forked ?? from, upstream: to, held }];
  });
  const total = byUpstream.size;
  if (files.length === 0) return { mergeBase, total, files };
  const registry = yield* rekeyRenamedRows(cwd, {
    registry: yield* readStagedRegistry(cwd),
    mergeHead: upstreamSha,
  });
  const missing = files.filter((file) => isMissing(registry.files[file.path], file));
  return { mergeBase, total, files: missing };
});

const stateOfMissing = ({ old, upstream, held }: MissingFile): string => {
  if (isAbsent(upstream)) return "still holds it";
  if (isAbsent(held)) return "lacks it";
  return held === old ? "still holds the old version" : "holds another version";
};

interface MergePlace {
  readonly cwd: string;
  readonly tag: string;
  readonly mergeBase: string;
  readonly upstreamSha: string;
}

const repairOf = ({ mergeBase, upstreamSha }: MergePlace, file: MissingFile) => {
  // Upstream's file would drop the fork's own change, so the command only shows what is missing.
  if (file.isForked) {
    return {
      command: `diff ${mergeBase} ${upstreamSha}`,
      advice: "The command shows upstream's change: put it in by hand, or leave it out on purpose.",
    };
  }
  return {
    command: isAbsent(file.upstream) ? "rm" : `checkout ${upstreamSha}`,
    advice: "Take upstream's side with the command, or keep it on purpose.",
  };
};

const missingFileFinding = (place: MergePlace, file: MissingFile): Finding => {
  const change = isAbsent(file.upstream) ? "deleted" : "changed";
  const forkSide = file.isForked
    ? "the fork has its own changes in it"
    : "the fork never changed it";
  const { command, advice } = repairOf(place, file);
  return {
    path: file.path,
    message: `Upstream ${change} this file in ${place.tag}, ${forkSide}, and the merge ${stateOfMissing(file)}. ${advice}`,
    userOnly: true,
    commands: [`git -C ${shellQuote(place.cwd)} ${command} -- ${shellQuote(file.path)}`],
  };
};

// The page cannot open the full output of a check that passed, so the rest is counted here.
function shownFindings(findings: ReadonlyArray<Finding>): ReadonlyArray<Finding> {
  const shown = findings.slice(0, MAX_NAMED_FILES);
  const last = shown.at(-1);
  const more = findings.length - shown.length;
  if (last === undefined || more === 0) return shown;
  const message = `${last.message}\n${more} more files differ from upstream in the same way and are not named here.`;
  return [...shown.slice(0, -1), { ...last, message }];
}

const failedOutcome = (message: string): GateOutcome => ({
  findings: [{ message }],
  halt: new UpstreamSyncError({
    message,
    detail: message,
    stops: [{ stop: GATE_FAILED_STOP, reason: message }],
  }),
});

/**
 * Finds what upstream changed and the merge does not hold. Git counts a release as merged from its
 * parents alone and never offers those changes again.
 */
const missingUpstreamGate = Effect.fn("upstream-sync.missingUpstreamGate")(
  function* (cwd: string, tag: string, shas: MergeShas) {
    const { mergeBase, total, files } = yield* missingFromMerge(cwd, shas);
    if (files.length === 0) return CLEAR;
    // A rebuild repairs these and carries every edit, so edits alone must never ask for one.
    const outdated = files.filter((file) => file.held === file.old);
    const edited = files.filter((file) => file.held !== file.old);
    if (outdated.length > MAX_NAMED_FILES) {
      const examples = outdated.slice(0, EXAMPLE_FILES).map((file) => file.path);
      return failedOutcome(
        `${outdated.length} of ${total} files that upstream changed in ${tag} are still as they were before the merge, for example: ${examples.join(", ")}. A commit of this folder would mark ${tag} as merged without them. ${REBUILD_ADVICE}`,
      );
    }
    const place = { cwd, tag, mergeBase, upstreamSha: shas.upstreamSha };
    const findings = [...outdated, ...edited].map((file) => missingFileFinding(place, file));
    const lines = findings.map(({ path, message }) => `${path}: ${message}`);
    return { findings: shownFindings(findings), note: lines.join("\n") } satisfies GateOutcome;
  },
  (gate, _cwd, tag) => {
    const failed = (error: { readonly message: string }) =>
      Effect.succeed(failedOutcome(`Could not compare the merge with ${tag}: ${error.message}`));
    return gate.pipe(Effect.catchTags({ GitCommandError: failed, UpstreamSyncError: failed }));
  },
);

const leftoversBeside = Effect.fn("upstream-sync.leftoversBeside")(function* (
  cwd: string,
  unmerged: GateOutcome,
  ours: ReadonlySet<string>,
) {
  const unmergedPaths = unmerged.findings.flatMap((finding) => finding.path ?? []);
  return combinedOutcome([
    unmerged,
    yield* unstagedGate(cwd, new Set([...unmergedPaths, ...ours])),
    yield* untrackedGate(cwd, ours),
  ]);
});

/** Whether everything in the folder is staged, every kind of leftover at once. */
export const folderLeftovers = Effect.fn("upstream-sync.folderLeftovers")(function* (cwd: string) {
  return yield* leftoversBeside(cwd, yield* unmergedGate(cwd), new Set());
});

/** Every merge-state problem that can be judged now. Changes nothing. */
export const mergeStateGate = Effect.fn("upstream-sync.mergeStateGate")(function* (
  cwd: string,
  tag: string,
  subject: MergeSubject,
) {
  const unmerged = yield* unmergedGate(cwd);
  // An unmerged path has no staged text to read.
  if (unmerged.halt !== undefined) return yield* leftoversBeside(cwd, unmerged, new Set());
  const leftovers = cutRefreshFiles(cwd, tag, subject).pipe(
    Effect.flatMap((ours) => leftoversBeside(cwd, unmerged, ours)),
  );
  const [missing, ...others] = yield* Effect.all(
    [
      missingUpstreamGate(cwd, tag, subject),
      leftovers,
      markerGate(cwd, subject),
      whitespaceGate(cwd, subject),
    ],
    { concurrency: 3 },
  );
  // A row shows a limited number of findings: what fails the check comes before what is only named.
  const outcome = combinedOutcome(
    missing.halt === undefined ? [...others, missing] : [missing, ...others],
  );
  return missing.note === undefined ? outcome : { ...outcome, note: missing.note };
});

// The pending subject of `verify` and `finish` without SHAs, stopping at the first problem.
export const verifyMergeState = Effect.fn("upstream-sync.verifyMergeState")(function* (
  cwd: string,
  tag: string,
  known?: MergeSubject,
) {
  const subject = known ?? (yield* pendingSubject(cwd, { tag }));

  yield* requireClear({}, unmergedGate(cwd));

  const seamProblems = yield* stageSeamRefresh(cwd, tag, subject);

  yield* requireClear({}, unstagedGate(cwd));
  yield* requireClear({}, untrackedGate(cwd));
  yield* requireClear({}, markerGate(cwd, subject));
  yield* requireClear({}, whitespaceGate(cwd, subject));
  // Callers may owe their stdout to a machine reader, so the names go to stderr.
  yield* requireClear({ events: "jsonl" }, missingUpstreamGate(cwd, tag, subject));

  const tree = yield* writeTree(cwd);
  return { head: subject.baseSha, mergeHead: subject.upstreamSha, tree, seamProblems };
});

const UNREGISTERED_DELTA = "unregistered fork delta: ";

export const seamProblemPath = (problem: string): string | undefined => {
  for (const prefix of [UNREGISTERED_DELTA, "registry entry without a fork delta: "]) {
    if (problem.startsWith(prefix)) return problem.slice(prefix.length);
  }
  const sibling =
    /^sibling (.*?): (?:file is absent at the upstream ref|stored fingerprint \S+ is stale)$/.exec(
      problem,
    );
  if (sibling !== null) return sibling[1];
  return /^[^ ]+ \((.*?)\)(?: \{|:)/.exec(problem)?.[1];
};

const seamAdviceFor = (problem: string) =>
  problem.startsWith(UNREGISTERED_DELTA)
    ? `Take upstream's version of the file. Only if the fork needs the change, register the fork delta in ${SEAM_REGISTRY_PATH}; stage the edit`
    : `Fix the anchor in ${SEAM_REGISTRY_PATH}; stage the edit`;

function seamProblemsOutcome(tag: string, seamProblems: ReadonlyArray<string>): GateOutcome {
  if (seamProblems.length === 0) return CLEAR;
  const message = `The seam registry cannot be refreshed for ${tag}. Fix each anchor, or register each fork delta, then run verify again:\n${indentLines(seamProblems)}`;
  // Installed older apps read this text in the stops, so it stays as it is.
  const text = `Fix the anchor, or register the fork delta in ${SEAM_REGISTRY_PATH}; stage the edit`;
  const problems = seamProblems.map((problem) => {
    const path = seamProblemPath(problem);
    return { location: path === undefined ? {} : { path }, problem };
  });
  return {
    findings: problems.map(({ location, problem }) => ({
      ...location,
      message: `${seamAdviceFor(problem)}: ${problem}`,
    })),
    halt: new UpstreamSyncError({
      message,
      detail: message,
      stops: problems.map(({ location, problem }) => ({
        stop: GATE_FAILED_STOP,
        ...location,
        reason: `${text}, then Re-run: ${problem}`,
      })),
    }),
  };
}

export const requireSeamRefresh = (tag: string, seamProblems: ReadonlyArray<string>) =>
  requireClear({}, Effect.succeed(seamProblemsOutcome(tag, seamProblems)));

/** Stages the registry refresh, or reports what blocks it. */
export const seamRefreshGate = Effect.fn("upstream-sync.seamRefreshGate")(function* (
  cwd: string,
  tag: string,
  subject: MergeSubject,
) {
  return seamProblemsOutcome(tag, yield* stageSeamRefresh(cwd, tag, subject));
});

export const fetchUpstreamTagNamespaced = Effect.fn("upstream-sync.fetchUpstreamTagNamespaced")(
  function* (cwd: string, tag: string) {
    const releaseRef = upstreamReleaseRef(tag);
    // --no-tags and a namespaced refspec: a dry run must never write refs/tags/*.
    yield* git(cwd, [
      "fetch",
      "--no-recurse-submodules",
      "--no-tags",
      UPSTREAM_URL,
      `+${TAG_REF_PREFIX}${tag}:${releaseRef}`,
    ]);
    return (yield* git(cwd, ["rev-parse", "--verify", `${releaseRef}^{commit}`])).trim();
  },
);

export const readRegistryAt = Effect.fn("upstream-sync.readRegistryAt")(function* (
  cwd: string,
  ref: string,
) {
  const text = yield* readFileAt(cwd, ref, SEAM_REGISTRY_PATH).pipe(Effect.mapError(asSyncError));
  if (Option.isNone(text)) {
    return yield* new UpstreamSyncError({
      message: `${SEAM_REGISTRY_PATH} does not exist at ${ref}; the impact report needs the registry of the fork base.`,
    });
  }
  return yield* parseSeamRegistry(text.value).pipe(Effect.mapError(asSyncError));
});

// Moves the registry rows (and sibling sources) of paths upstream renamed since `upstreamRef` to
// their new names, so the refresh anchors them where the file now lives.
const rekeyRenamedRows = Effect.fn("upstream-sync.rekeyRenamedRows")(function* (
  cwd: string,
  input: { readonly registry: SeamRegistry; readonly mergeHead: string },
) {
  const { registry, mergeHead } = input;
  if (registry.upstreamRef === mergeHead) return registry;
  const renames = parseNameStatus(
    yield* git(cwd, [
      "diff",
      "--name-status",
      `-M${renameSimilarityOf(registry)}%`,
      "-z",
      registry.upstreamRef,
      mergeHead,
      "--",
    ]),
  ).filter((change) => change.renamedFrom !== undefined);
  const renamedTo = new Map(renames.map((change) => [change.renamedFrom!, change.path]));
  return {
    ...registry,
    files: Object.fromEntries(
      Object.entries(registry.files).map(([path, row]) => [renamedTo.get(path) ?? path, row]),
    ),
    siblings: registry.siblings.map((sibling) => ({
      ...sibling,
      upstream: renamedTo.get(sibling.upstream) ?? sibling.upstream,
    })),
  };
});

// The committed registry under upstream's new names, and the rows a first refresh of it drops.
const firstRefreshOf = Effect.fn("upstream-sync.firstRefreshOf")(function* (
  cwd: string,
  input: {
    readonly committed: SeamRegistry;
    readonly upstreamSha: string;
    readonly forkTree: string;
  },
) {
  const { committed, upstreamSha, forkTree } = input;
  const registry = yield* rekeyRenamedRows(cwd, { registry: committed, mergeHead: upstreamSha });
  const refreshed = yield* refreshRegistry({
    cwd,
    registry,
    upstreamRef: upstreamSha,
    forkTree,
  }).pipe(Effect.mapError(asSyncError));
  return { registry, dropped: refreshed.dropped };
});

// What the refresh would write, or the problems that block it. Changes nothing in the folder.
const planSeamRefresh = Effect.fn("upstream-sync.planSeamRefresh")(function* (
  cwd: string,
  tag: string,
  { baseSha, upstreamSha }: MergeShas,
) {
  const stagedRegistry = yield* readStagedRegistry(cwd);
  const registry = yield* rekeyRenamedRows(cwd, {
    registry: stagedRegistry,
    mergeHead: upstreamSha,
  });
  const forkTree = yield* writeTree(cwd);
  const refreshed = yield* refreshRegistry({
    cwd,
    registry,
    upstreamRef: upstreamSha,
    forkTree,
  }).pipe(Effect.mapError(asSyncError));
  const problems = [
    ...refreshed.broken,
    ...refreshed.unregistered.map((unregistered) => `${UNREGISTERED_DELTA}${unregistered}`),
  ];
  if (problems.length > 0) return { problems, writes: new Map<string, string>() };

  const saved = yield* readFilesAt(cwd, forkTree, [SYNC_HISTORY_PATH, SYNC_STATS_PATH]).pipe(
    Effect.mapError(asSyncError),
  );
  const savedText = (file: string) =>
    Option.getOrElse(saved.get(file) ?? Option.none<string>(), () =>
      jsonText({ version: 1, syncs: [] }),
    );
  const historyText = savedText(SYNC_HISTORY_PATH);
  const history = yield* parseSyncHistory(historyText).pipe(Effect.mapError(asSyncError));
  const statsText = savedText(SYNC_STATS_PATH);
  const stats = yield* parseSyncStats(statsText).pipe(Effect.mapError(asSyncError));
  const committed = yield* readRegistryAt(cwd, baseSha);
  const statsEntry = yield* syncStatsEntryOf(cwd, {
    registry: committed,
    tag,
    baseSha,
    upstreamSha,
  });
  const existing = history.syncs.find((sync) => sync.upstreamRef === upstreamSha);
  const conflicts =
    existing === undefined ? yield* mergeTreeConflicts(cwd, baseSha, upstreamSha) : null;
  const isRefreshed = stagedRegistry.upstreamRef !== committed.upstreamRef;
  // A staged registry from an earlier merge folder is already refreshed: it names this release and
  // has lost the rows to drop.
  const first =
    existing === undefined && isRefreshed
      ? yield* firstRefreshOf(cwd, { committed, upstreamSha, forkTree })
      : { registry, dropped: refreshed.dropped };
  const entry: SyncHistoryEntry = existing ?? {
    tag,
    upstreamRef: upstreamSha,
    previousUpstreamRef: committed.upstreamRef,
    conflicts: [...(conflicts ?? [])].map(([conflictPath, hunks]) => ({
      path: conflictPath,
      hunks,
      features: featuresOf(
        conflictPath in registry.files ? registry : first.registry,
        conflictPath,
      ),
    })),
    dropped: first.dropped,
  };
  const nextHistory: SyncHistory = upsertSyncEntry(history, entry);

  const writes = new Map<string, string>([
    [SEAM_REGISTRY_PATH, serializeRegistry(refreshed.registry)],
    [SYNC_HISTORY_PATH, serializeSyncHistory(nextHistory)],
    [SYNC_STATS_PATH, serializeSyncStats(upsertSyncStatsEntry(stats, statsEntry))],
  ]);
  return { problems, writes };
});

const REFRESHED_PATHS = [SEAM_REGISTRY_PATH, SYNC_HISTORY_PATH, SYNC_STATS_PATH];

// Unstaged, then untracked, copies of the files the refresh writes.
const REFRESHED_LISTINGS = [
  ["diff", "--name-only"],
  ["ls-files", "--others", "--exclude-standard"],
].map((listing) => [...listing, "-z", "--", ...REFRESHED_PATHS]);

const REFRESH_OVERWRITES = {
  message: "The seam registry refresh would overwrite unstaged edits. Stage or revert these paths",
  instruction: "Stage or revert this path",
};

const leftoverRefreshFiles = Effect.fn("upstream-sync.leftoverRefreshFiles")(function* (
  cwd: string,
) {
  const listings = yield* Effect.forEach(REFRESHED_LISTINGS, (args) => git(cwd, args));
  return listings.flatMap(parseNullSeparated);
});

// A file that holds exactly what the refresh writes is one a killed run never staged.
const ownRefreshFiles = Effect.fn("upstream-sync.ownRefreshFiles")(function* (
  cwd: string,
  writes: ReadonlyMap<string, string>,
  files: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const own = yield* Effect.filter(files, (file) =>
    fs.readFileString(path.join(cwd, file)).pipe(
      Effect.map((text) => text === writes.get(file)),
      // A deleted file is an edit like any other.
      Effect.catch((cause) =>
        cause.reason._tag === "NotFound" ? Effect.succeed(false) : Effect.fail(asSyncError(cause)),
      ),
    ),
  );
  return new Set(own);
});

const cutRefreshFiles = Effect.fn("upstream-sync.cutRefreshFiles")(function* (
  cwd: string,
  tag: string,
  shas: MergeShas,
) {
  // Only a v2 run repairs a cut refresh; the other modes refuse it.
  if (!(yield* IsV2Run)) return new Set<string>();
  const files = yield* leftoverRefreshFiles(cwd);
  if (files.length === 0) return new Set<string>();
  // A refresh that cannot be planned owns nothing; the seam refresh check then says why.
  return yield* planSeamRefresh(cwd, tag, shas).pipe(
    Effect.flatMap(({ writes }) => ownRefreshFiles(cwd, writes, files)),
    Effect.catchTags({ UpstreamSyncError: () => Effect.succeed(new Set<string>()) }),
  );
});

// The refresh overwrites these files, so any other edit of them would be lost.
const requireRefreshFilesFree = Effect.fn("upstream-sync.requireRefreshFilesFree")(function* (
  cwd: string,
  writes: ReadonlyMap<string, string>,
) {
  if (yield* IsV2Run) {
    const files = yield* leftoverRefreshFiles(cwd);
    const skipped = yield* ownRefreshFiles(cwd, writes, files);
    const overwritten = leftoverOutcome(files, { ...REFRESH_OVERWRITES, skipped });
    return yield* requireClear({}, Effect.succeed(overwritten));
  }
  // Older apps read these stops, so the unstaged files halt before the untracked ones are listed.
  for (const args of REFRESHED_LISTINGS) {
    yield* requireClear({}, leftoverGate(cwd, args, REFRESH_OVERWRITES));
  }
});

// Stages the registry and history refresh into the merge; idempotent.
// Returns the problems that blocked it (nothing is staged then) so callers
// decide whether to refuse or only report.
const stageSeamRefresh = Effect.fn("upstream-sync.stageSeamRefresh")(function* (
  cwd: string,
  tag: string,
  shas: MergeShas,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { problems, writes } = yield* planSeamRefresh(cwd, tag, shas);
  if (problems.length > 0) return problems;

  yield* requireRefreshFilesFree(cwd, writes);
  for (const [target, contents] of writes) {
    yield* fs.writeFileString(path.join(cwd, target), contents).pipe(Effect.mapError(asSyncError));
  }
  yield* gitWritingIndex(cwd, ["add", "--", ...REFRESHED_PATHS]);
  return [];
});
