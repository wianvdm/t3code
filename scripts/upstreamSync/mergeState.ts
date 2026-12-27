import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import {
  SEAM_REGISTRY_PATH,
  readFileAt,
  parseSeamRegistry,
  type SeamRegistry,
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
  upstreamReleaseRef,
  GitCommandError,
  UPSTREAM_URL,
  TAG_REF_PREFIX,
  asSyncError,
  jsonText,
} from "./core.ts";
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

export const requireExpectedRemotes = Effect.fn("upstream-sync.requireExpectedRemotes")(function* (
  cwd: string,
) {
  const url = (yield* git(cwd, ["remote", "get-url", "origin"])).trim();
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

const requireNoLeftoverPaths = Effect.fn("upstream-sync.requireNoLeftoverPaths")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
  options: { readonly message: string; readonly instruction: string },
) {
  const paths = parseNullSeparated(yield* git(cwd, args));
  if (paths.length > 0) {
    const message = `${options.message}:\n${indentLines(paths)}`;
    return yield* new UpstreamSyncError({
      message,
      detail: message,
      stops: paths.map((path) => ({
        stop: GATE_FAILED_STOP,
        path,
        reason: `${options.instruction}, then Re-run: ${path}`,
      })),
    });
  }
});

export const requirePendingMerge = Effect.fn("upstream-sync.requirePendingMerge")(function* (
  cwd: string,
  tag: string,
) {
  // MERGE_HEAD can hold several entries (octopus merge) and rev-parse does not surface extras
  // reliably, so read the file directly.
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const noPendingMerge = new UpstreamSyncError({
    message: `No pending merge was found. Run prepare --tag ${tag} before verify or finish.`,
  });
  const gitPathResult = yield* runGit(cwd, ["rev-parse", "--git-path", "MERGE_HEAD"]);
  if (gitPathResult.exitCode !== 0) {
    return yield* noPendingMerge;
  }
  const mergeHeadPathRaw = gitPathResult.stdout.trim();
  const mergeHeadPath = path.isAbsolute(mergeHeadPathRaw)
    ? mergeHeadPathRaw
    : path.resolve(cwd, mergeHeadPathRaw);
  const mergeHeadText = yield* fs.readFileString(mergeHeadPath).pipe(
    Effect.mapError((cause) =>
      cause.reason._tag === "NotFound"
        ? noPendingMerge
        : new UpstreamSyncError({
            message: `Failed to read MERGE_HEAD at ${mergeHeadPath}: ${cause.message}`,
          }),
    ),
  );

  const mergeHeadEntries = parseLines(mergeHeadText);
  const tagHead = (yield* git(cwd, [
    "rev-parse",
    "--verify",
    `${upstreamReleaseRef(tag)}^{commit}`,
  ])).trim();
  if (mergeHeadEntries.length !== 1 || mergeHeadEntries[0] !== tagHead) {
    return yield* new UpstreamSyncError({
      message: `MERGE_HEAD (${mergeHeadEntries.join(", ")}) must contain exactly ${tag} (${tagHead}) and no other entries.`,
    });
  }
  return tagHead;
});

export const verifyMergeState = Effect.fn("upstream-sync.verifyMergeState")(function* (
  cwd: string,
  tag: string,
) {
  const mergeHead = yield* requirePendingMerge(cwd, tag);

  yield* requireNoLeftoverPaths(cwd, ["diff", "--name-only", "--diff-filter=U", "-z", "--"], {
    message: "Unmerged paths remain. Resolve and stage them before continuing",
    instruction: "Resolve and stage this path",
  });

  const seamProblems = yield* stageSeamRefresh(cwd, tag, mergeHead);

  yield* requireNoLeftoverPaths(cwd, ["diff", "--name-only", "-z", "--"], {
    message:
      "Tracked working-tree changes are not staged for the merge. Stage or revert these paths so the commit matches the verified tree",
    instruction: "Stage or revert this path",
  });

  yield* requireNoLeftoverPaths(cwd, ["ls-files", "--others", "--exclude-standard", "-z", "--"], {
    message:
      "Untracked files would not be part of the merge commit. Remove, stage, or ignore these paths so the working tree matches the verified tree",
    instruction: "Remove, stage, or ignore this path",
  });

  for (const target of [
    { label: "staged merge", diffArgs: ["--cached"] },
    { label: "working tree", diffArgs: [] },
  ] as const) {
    const diffAgainst = (parent: string) =>
      git(cwd, [
        "-c",
        "core.quotePath=false",
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        "--unified=0",
        ...target.diffArgs,
        parent,
        "--",
      ]);
    const patch = yield* diffAgainst("HEAD");
    const mergeHeadPatch = yield* diffAgainst(mergeHead);
    const markerFiles = haltingConflictMarkerFiles(patch, mergeHeadPatch).map(
      ({ path, markers }) => ({
        path,
        detail: `${path === undefined ? "" : `${path}: `}${markers.join("; ")}`,
      }),
    );
    if (markerFiles.length > 0) {
      const message = `Conflict markers remain in the ${target.label}. Remove them and stage the fixes:\n${indentLines(markerFiles.map((file) => file.detail))}`;
      return yield* new UpstreamSyncError({
        message,
        detail: message,
        stops: markerFiles.map(({ path, detail }) => ({
          stop: GATE_FAILED_STOP,
          ...(path === undefined ? {} : { path }),
          reason: `Remove the conflict markers and stage the fix, then Re-run: ${detail}`,
        })),
      });
    }

    // Against the upstream side, so upstream's own vendored whitespace doesn't block every sync.
    const diffCheckArgs = ["diff", "--no-color", "--check", ...target.diffArgs, mergeHead, "--"];
    const diffCheck = yield* runGit(cwd, diffCheckArgs);
    if (diffCheck.exitCode !== 0) {
      const output = [diffCheck.stdout, diffCheck.stderr]
        .filter((text) => text.length > 0)
        .join("\n");
      const problems = parseLines(output).flatMap((detail) => {
        const match = /^(.*?):(\d+): .+$/.exec(detail);
        return match === null ? [] : [{ path: match[1]!, detail }];
      });
      if (problems.length === 0) {
        return yield* new GitCommandError({ args: diffCheckArgs, ...diffCheck });
      }
      const message = `Whitespace errors remain in the ${target.label}. Fix them and stage the fixes:\n${indentLines(problems.map((problem) => problem.detail))}`;
      return yield* new UpstreamSyncError({
        message,
        detail: message,
        stops: problems.map(({ path, detail }) => ({
          stop: GATE_FAILED_STOP,
          path,
          reason: `Fix the whitespace error and stage the fix, then Re-run: ${detail}`,
        })),
      });
    }
  }

  const head = (yield* git(cwd, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  const tree = (yield* git(cwd, ["write-tree"])).trim();
  return { head, mergeHead, tree, seamProblems };
});

export const seamProblemPath = (problem: string): string | undefined => {
  for (const prefix of ["unregistered fork delta: ", "registry entry without a fork delta: "]) {
    if (problem.startsWith(prefix)) return problem.slice(prefix.length);
  }
  const sibling =
    /^sibling (.*?): (?:file is absent at the upstream ref|stored fingerprint \S+ is stale)$/.exec(
      problem,
    );
  if (sibling !== null) return sibling[1];
  return /^[^ ]+ \((.*?)\)(?: \{|:)/.exec(problem)?.[1];
};

export const requireSeamRefresh = Effect.fn("upstream-sync.requireSeamRefresh")(function* (
  tag: string,
  seamProblems: ReadonlyArray<string>,
) {
  if (seamProblems.length === 0) return;
  const message = `The seam registry cannot be refreshed for ${tag}. Fix each anchor, or register each fork delta, then run verify again:\n${indentLines(seamProblems)}`;
  return yield* new UpstreamSyncError({
    message,
    detail: message,
    stops: seamProblems.map((problem) => {
      const path = seamProblemPath(problem);
      return {
        stop: GATE_FAILED_STOP,
        ...(path === undefined ? {} : { path }),
        reason: `Fix the anchor, or register the fork delta in ${SEAM_REGISTRY_PATH}; stage the edit, then Re-run: ${problem}`,
      };
    }),
  });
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

export const readCommitIdentity = Effect.fn("upstream-sync.readCommitIdentity")(function* (
  cwd: string,
  ref = "HEAD",
) {
  const parentsLine = (yield* git(cwd, ["rev-list", "--parents", "-n", "1", ref])).trim();
  const [commit, ...parents] = parentsLine.split(/\s+/);
  const tree = (yield* git(cwd, ["rev-parse", "--verify", `${ref}^{tree}`])).trim();
  return { commit: commit ?? "", parents, tree };
});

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

// Stages the registry and history refresh into the pending merge; idempotent.
// Returns the problems that blocked it (nothing is staged then) so callers
// decide whether to refuse or only report.
const stageSeamRefresh = Effect.fn("upstream-sync.stageSeamRefresh")(function* (
  cwd: string,
  tag: string,
  mergeHead: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stagedRegistry = yield* readStagedRegistry(cwd);
  const registry = yield* rekeyRenamedRows(cwd, { registry: stagedRegistry, mergeHead });
  const forkTree = (yield* git(cwd, ["write-tree"])).trim();
  const refreshed = yield* refreshRegistry({
    cwd,
    registry,
    upstreamRef: mergeHead,
    forkTree,
  }).pipe(Effect.mapError(asSyncError));
  const problems = [
    ...refreshed.broken,
    ...refreshed.unregistered.map((unregistered) => `unregistered fork delta: ${unregistered}`),
  ];
  if (problems.length > 0) return problems;

  const head = (yield* git(cwd, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  const historyText = Option.getOrElse(
    yield* readFileAt(cwd, forkTree, SYNC_HISTORY_PATH).pipe(Effect.mapError(asSyncError)),
    () => jsonText({ version: 1, syncs: [] }),
  );
  const history = yield* parseSyncHistory(historyText).pipe(Effect.mapError(asSyncError));
  const statsText = Option.getOrElse(
    yield* readFileAt(cwd, forkTree, SYNC_STATS_PATH).pipe(Effect.mapError(asSyncError)),
    () => jsonText({ version: 1, syncs: [] }),
  );
  const stats = yield* parseSyncStats(statsText).pipe(Effect.mapError(asSyncError));
  const statsEntry = yield* syncStatsEntryOf(cwd, {
    registry: yield* readRegistryAt(cwd, "HEAD"),
    tag,
    upstreamSha: mergeHead,
  });
  const existing = history.syncs.find((sync) => sync.upstreamRef === mergeHead);
  const conflicts = existing === undefined ? yield* mergeTreeConflicts(cwd, head, mergeHead) : null;
  const entry: SyncHistoryEntry = existing ?? {
    tag,
    upstreamRef: mergeHead,
    previousUpstreamRef: registry.upstreamRef,
    conflicts: [...(conflicts ?? [])].map(([conflictPath, hunks]) => ({
      path: conflictPath,
      hunks,
      features: featuresOf(registry, conflictPath),
    })),
    dropped: refreshed.dropped,
  };
  const nextHistory: SyncHistory = upsertSyncEntry(history, entry);

  // The refresh overwrites these files, so an unstaged or untracked copy would be lost.
  for (const listing of [
    ["diff", "--name-only"],
    ["ls-files", "--others", "--exclude-standard"],
  ]) {
    yield* requireNoLeftoverPaths(
      cwd,
      [...listing, "-z", "--", SEAM_REGISTRY_PATH, SYNC_HISTORY_PATH, SYNC_STATS_PATH],
      {
        message:
          "The seam registry refresh would overwrite unstaged edits. Stage or revert these paths",
        instruction: "Stage or revert this path",
      },
    );
  }

  const writes = [
    [SEAM_REGISTRY_PATH, serializeRegistry(refreshed.registry)],
    [SYNC_HISTORY_PATH, serializeSyncHistory(nextHistory)],
    [SYNC_STATS_PATH, serializeSyncStats(upsertSyncStatsEntry(stats, statsEntry))],
  ] as const;
  for (const [target, contents] of writes) {
    yield* fs.writeFileString(path.join(cwd, target), contents).pipe(Effect.mapError(asSyncError));
  }
  yield* git(cwd, ["add", "--", SEAM_REGISTRY_PATH, SYNC_HISTORY_PATH, SYNC_STATS_PATH]);
  return [];
});
