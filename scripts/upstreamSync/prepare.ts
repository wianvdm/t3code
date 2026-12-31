import type { Item, Pins } from "@t3tools/contracts/plusplus/upstreamMerge";
import type { UpstreamSyncStop } from "@t3tools/contracts/plusplus/upstreamSync";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { type PathDecision, syncStartedEvent } from "../upstreamResolver.ts";
import {
  type UpstreamSyncOptions,
  git,
  UpstreamSyncError,
  upstreamReleaseRef,
  UPSTREAM_URL,
  TAG_REF_PREFIX,
  runGit,
  DEFAULT_BASE_REF,
  GitCommandError,
  runWithSharedOptions,
  asSyncError,
  FULL_OBJECT_SHA_PATTERN,
  GATE_FAILED_STOP,
  gitPaths,
  LOCKFILE_PATH,
  SYNC_BRANCH_PREFIX,
} from "./core.ts";
import { parseConflictStages, parseLines, parseNullSeparated } from "./parsers.ts";
import { emitEvents, recordCheckedFiles, say, scriptEvents } from "./events.ts";
import {
  clearVerifiedMergeRecord,
  clearResolverRecord,
  readResolverRecord,
  readResolverRecordIfPresent,
} from "./records.ts";
import {
  unmergedPathsOf,
  classifyUpstreamPaths,
  applyResolution,
  resolutionStops,
  recordResolution,
  recordedEntries,
  resolutionEvents,
  haltedError,
  haltedPathsOf,
  prepareFactsOf,
  readBlobTexts,
  readPathInputs,
  renameSimilarityOf,
  recordIntendedResolution,
} from "./apply.ts";
import { workflowGateIssues, workflowStops, renderWorkflowGateHalt } from "./gates.ts";
import { itemsOf, notedCountOf, workflowCheckOf } from "./items.ts";
import { type RoutedStop, treeBlobs } from "./lockfile.ts";
import { resolveContext, readRegistryAt } from "./mergeState.ts";
import { commitOf } from "./trial.ts";

const PINNED_PHASES = [
  "Checking the merge folder",
  "Merging the release",
  "Comparing the changed files",
  "Applying the rules",
  "Updating the lockfile",
  "Listing what needs a decision",
] as const;
// Windows git cannot write the longest paths of .repos without core.longpaths.
const PINNED_GIT_CONFIG = ["-c", "core.hooksPath=/dev/null", "-c", "core.longpaths=true"];
// Nothing listens there. Even with --offline, pnpm asks the registry for the version that
// packageManager names, and corepack downloads it. A version already on disk still runs.
const CLOSED_ADDRESS = "http://127.0.0.1:9";
const NO_NETWORK = {
  HTTP_PROXY: CLOSED_ADDRESS,
  HTTPS_PROXY: CLOSED_ADDRESS,
  NO_PROXY: "",
  http_proxy: CLOSED_ADDRESS,
  https_proxy: CLOSED_ADDRESS,
  no_proxy: "",
  COREPACK_ENABLE_NETWORK: "0",
};
const PACKAGE_FILE_SUFFIX = "/package.json";
const VENDORED_DIRECTORY = ".repos/";

const requireCleanTree = Effect.fn("upstream-sync.requireCleanTree")(function* (cwd: string) {
  const status = yield* git(cwd, ["status", "--porcelain=v1", "--untracked-files=all"]);
  if (status.length === 0) return;
  return yield* new UpstreamSyncError({
    message: `The working tree must be clean before prepare:\n${status.trimEnd()}`,
  });
});

// Leaves the merge pending, with or without conflicts. A merge git refused fails.
const mergeRelease = Effect.fn("upstream-sync.mergeRelease")(function* (
  options: UpstreamSyncOptions,
  input: { readonly cwd: string; readonly target: string },
) {
  const { cwd, target } = input;
  // -m keeps the fork's "Merge tag '<tag>'" history now that the tag ref is namespaced.
  const mergeArgs = [
    "merge",
    "--no-commit",
    "--no-ff",
    "--no-edit",
    "-m",
    `Merge tag '${options.tag}' into ${SYNC_BRANCH_PREFIX}${options.tag}`,
    target,
  ];
  const merge = yield* runGit(cwd, mergeArgs);
  if (merge.exitCode !== 0 && (yield* unmergedPathsOf(cwd)).length === 0) {
    return yield* new GitCommandError({ args: mergeArgs, ...merge });
  }
  const mergeOutput = merge.stdout.trim();
  if (mergeOutput) yield* say(options, mergeOutput);
});

export const prepareUpstreamSync = Effect.fn("upstream-sync.prepare")(function* (
  options: UpstreamSyncOptions,
) {
  const { cwd, tag } = yield* resolveContext(options);
  yield* clearVerifiedMergeRecord(cwd);
  yield* clearResolverRecord(cwd);
  yield* requireCleanTree(cwd);

  const releaseRef = upstreamReleaseRef(tag);
  // --no-tags everywhere: auto-followed tags, not just the explicit refspec, are what clobber a fork tag.
  yield* git(cwd, ["fetch", "--no-recurse-submodules", "--no-tags", "origin"]);
  // Explicit refspec into our namespace: proves the tag exists upstream without touching refs/tags.
  yield* git(cwd, [
    "fetch",
    "--no-recurse-submodules",
    "--no-tags",
    UPSTREAM_URL,
    `+${TAG_REF_PREFIX}${tag}:${releaseRef}`,
  ]);
  yield* git(cwd, ["rev-parse", "--verify", `${releaseRef}^{commit}`]);

  const ancestryArgs = ["merge-base", "--is-ancestor", releaseRef, "origin/main"];
  const ancestry = yield* runGit(cwd, ancestryArgs);
  if (ancestry.exitCode === 0) {
    yield* emitEvents(options, [{ _tag: "syncAlreadyIntegrated", tag, baseRef: DEFAULT_BASE_REF }]);
    return { branch: null };
  }
  if (ancestry.exitCode !== 1) {
    return yield* new GitCommandError({ args: ancestryArgs, ...ancestry });
  }

  const branch = `${SYNC_BRANCH_PREFIX}${tag}`;
  yield* git(cwd, ["switch", "--no-track", "--create", branch, "origin/main"]);
  const forkOnly = yield* git(cwd, [
    "log",
    "--no-color",
    "--no-decorate",
    "--oneline",
    `${releaseRef}..HEAD`,
    "--",
  ]);
  yield* say(options, `Fork-only commits relative to ${tag}:\n${forkOnly.trimEnd() || "(none)"}`);
  const registry = yield* readRegistryAt(cwd, "HEAD");
  const workflowIssues = yield* workflowGateIssues(
    cwd,
    { upstreamRef: registry.upstreamRef, targetRef: releaseRef },
    registry.workflows,
  );

  yield* mergeRelease(options, { cwd, target: releaseRef });

  const decisions = yield* classifyUpstreamPaths(cwd, { registry, targetRef: releaseRef });
  yield* emitEvents(options, [
    syncStartedEvent({ tag, upstreamRef: registry.upstreamRef, pathCount: decisions.length }),
  ]);
  const conflicts = parseConflictStages(
    yield* unmergedPathsOf(cwd),
    yield* git(cwd, ["ls-files", "-u", "-s", "-z", "--"]),
  );
  const regenerationStops = yield* applyResolution(cwd, { decisions, targetRef: releaseRef });
  const resolverStops = yield* resolutionStops(cwd, { decisions, regenerationStops });
  yield* recordResolution(cwd, {
    entries: recordedEntries(decisions),
    kept: {},
    carried: { stops: resolverStops, conflicts },
  });
  const stops = [...resolverStops, ...workflowStops(workflowIssues)];
  yield* emitEvents(options, resolutionEvents(decisions, stops));
  if (stops.length > 0) {
    const gateText = workflowIssues.length > 0 ? [renderWorkflowGateHalt(tag, workflowIssues)] : [];
    return yield* haltedError(stops, gateText);
  }
  yield* say(
    options,
    `Prepared ${branch}; the merge is not committed. Run verify --tag ${tag}, then finish --tag ${tag}.`,
  );
  return { branch };
});

const reportPhase = (label: (typeof PINNED_PHASES)[number]) =>
  scriptEvents.progress({
    label,
    done: PINNED_PHASES.indexOf(label),
    total: PINNED_PHASES.length,
  });

const pinnedCommand = (command: ChildProcess.Command): ChildProcess.Command => {
  if (!ChildProcess.isStandardCommand(command)) return command;
  const { args, options } = command;
  if (command.command === "git") {
    return ChildProcess.make("git", [...PINNED_GIT_CONFIG, ...args], options);
  }
  return ChildProcess.make(command.command, args, {
    ...options,
    env: { ...options.env, ...NO_NETWORK },
  });
};

// Git runs a clone's hooks for a merge, a checkout of files and every index change.
const withoutHooksOrNetwork = <A, E, R>(work: Effect.Effect<A, E, R>) =>
  Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, (native) =>
    work.pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => native.spawn(pinnedCommand(command))),
      ),
    ),
  );

const readMergeHeads = Effect.fn("upstream-sync.readMergeHeads")(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const gitPath = (yield* git(cwd, ["rev-parse", "--git-path", "MERGE_HEAD"])).trim();
  const file = path.resolve(cwd, gitPath);
  if (!(yield* fs.exists(file).pipe(Effect.mapError(asSyncError)))) return [];
  return parseLines(yield* fs.readFileString(file).pipe(Effect.mapError(asSyncError)));
});

// Whether the merge of the pinned commits is pending. Any other state of the folder is refused.
const isPinnedMergePending = Effect.fn("upstream-sync.isPinnedMergePending")(function* (
  cwd: string,
  pins: Pins,
) {
  if ((yield* commitOf(cwd, "HEAD")) !== pins.baseSha) {
    return yield* new UpstreamSyncError({
      message: "The merge folder is not at the commit this merge started from.",
    });
  }
  const mergeHeads = yield* readMergeHeads(cwd);
  if (mergeHeads.length === 0) return false;
  if (mergeHeads.length === 1 && mergeHeads[0] === pins.upstreamSha) return true;
  return yield* new UpstreamSyncError({
    message: "The merge folder is merging something other than this release.",
  });
});

const beginPinnedMerge = Effect.fn("upstream-sync.beginPinnedMerge")(function* (
  options: UpstreamSyncOptions,
  input: { readonly cwd: string; readonly pins: Pins },
) {
  const { cwd, pins } = input;
  yield* clearResolverRecord(cwd);
  yield* requireCleanTree(cwd);
  yield* reportPhase("Merging the release");
  yield* mergeRelease(options, { cwd, target: pins.upstreamSha });
  if (yield* isPinnedMergePending(cwd, pins)) return;
  return yield* new UpstreamSyncError({
    message: `Nothing to merge: this branch already contains ${options.tag}.`,
  });
});

interface PinnedResolution {
  readonly cwd: string;
  readonly decisions: ReadonlyArray<PathDecision>;
  readonly targetRef: string;
}

// A run killed while it rewrote an importer leaves that file changed or cut off, and not staged.
// The index still holds it whole, so the resolver starts from there again.
const restoreImporters = Effect.fn("upstream-sync.restoreImporters")(function* ({
  cwd,
  decisions,
}: PinnedResolution) {
  if (!decisions.some((entry) => entry.action._tag === "RenameForkFile")) return;
  const accounted = new Set([
    ...decisions.map((entry) => entry.path),
    ...(yield* unmergedPathsOf(cwd)),
  ]);
  const unstaged = parseNullSeparated(yield* git(cwd, ["diff", "--name-only", "-z", "--"]));
  yield* gitPaths(
    cwd,
    ["checkout-index", "-f"],
    unstaged.filter((path) => !accounted.has(path)),
  );
});

// Last and on its own: without pnpm, or a package it needs, only the lockfile stays open.
const applyLockfile = Effect.fn("upstream-sync.applyLockfile")(function* ({
  cwd,
  decisions,
  targetRef,
}: PinnedResolution) {
  const lockfile = decisions.filter((entry) => entry.path === LOCKFILE_PATH);
  if (lockfile.length === 0) return [];
  yield* reportPhase("Updating the lockfile");
  return yield* applyResolution(cwd, { decisions: lockfile, targetRef }).pipe(
    Effect.catchTags({
      UpstreamSyncError: ({ message }) =>
        Effect.succeed<ReadonlyArray<RoutedStop>>([
          { stop: GATE_FAILED_STOP, path: LOCKFILE_PATH, reason: message },
        ]),
    }),
  );
});

const UNREADABLE = "unreadable" as const;

// Applies the decisions and returns the recorded stops. A run killed before it recorded them, or
// while it did, repeats every decision. One that did record them is finished, so its folder stays
// as it is.
const settlePinnedMerge = Effect.fn("upstream-sync.settlePinnedMerge")(function* (
  options: UpstreamSyncOptions,
  resolution: PinnedResolution,
) {
  const { cwd, decisions, targetRef } = resolution;
  const previous = yield* readResolverRecordIfPresent(cwd, options.tag).pipe(
    Effect.catchTags({ UpstreamSyncError: () => Effect.succeed(UNREADABLE) }),
  );
  const isUnreadable = previous === UNREADABLE;
  if (!isUnreadable && previous?.stops !== undefined) return previous.stops;

  if (previous === undefined) {
    yield* recordIntendedResolution(cwd, { decisions, targetRef, kept: {} });
  } else {
    yield* restoreImporters(resolution);
  }
  // Holds the conflicts git left, which the index no longer shows after a killed run. They are
  // lost with an unreadable record, and then stay out of the new one.
  const facts = isUnreadable ? {} : prepareFactsOf(yield* readResolverRecord(cwd, options.tag));
  yield* applyResolution(cwd, {
    decisions: decisions.filter((entry) => entry.path !== LOCKFILE_PATH),
    targetRef,
  });
  const regenerationStops = yield* applyLockfile(resolution);
  for (const { reason } of regenerationStops) yield* say(options, reason);

  const stops = yield* resolutionStops(cwd, { decisions, regenerationStops });
  yield* recordResolution(cwd, {
    entries: recordedEntries(decisions),
    kept: {},
    carried: { ...facts, stops },
  });
  return stops;
});

const decodePackageFile = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ name: Schema.NonEmptyString })),
);

const workspaceNamesAt = Effect.fn("upstream-sync.workspaceNamesAt")(function* (
  cwd: string,
  ref: string,
) {
  const files = [...(yield* treeBlobs(cwd, ref))].filter(
    ([path]) => path.endsWith(PACKAGE_FILE_SUFFIX) && !path.startsWith(VENDORED_DIRECTORY),
  );
  const texts = yield* readBlobTexts(cwd, [...new Set(files.map(([, sha]) => sha))]);
  const names = new Map<string, string>();
  for (const [path, sha] of files) {
    const file = Option.getOrUndefined(decodePackageFile(texts.get(sha)));
    if (file !== undefined) names.set(path.slice(0, -PACKAGE_FILE_SUFFIX.length), file.name);
  }
  return names;
});

const CONFLICT_SIDES = { "1": "base", "2": "ours", "3": "theirs" } as const;
const isConflictStage = Schema.is(Schema.Literals(["1", "2", "3"]));

// The sides of the conflicts git left. For a file the fork renamed git puts upstream's old name
// under the new one, where no tree but the fork's has it.
const conflictInputs = Effect.fn("upstream-sync.conflictInputs")(function* (cwd: string) {
  const inputs = new Map<string, Item["inputs"]>();
  const unmerged = yield* git(cwd, ["ls-files", "-u", "-s", "-z", "--"]);
  for (const record of parseNullSeparated(unmerged)) {
    const tab = record.indexOf("\t");
    const path = record.slice(tab + 1);
    const [, sha = null, stage] = record.slice(0, tab).split(" ");
    if (!isConflictStage(stage)) continue;
    const sides = inputs.get(path) ?? { base: null, ours: null, theirs: null };
    inputs.set(path, { ...sides, [CONFLICT_SIDES[stage]]: sha });
  }
  return inputs;
});

const emitItems = Effect.fn("upstream-sync.emitItems")(function* (input: {
  readonly cwd: string;
  readonly pins: Pins;
  readonly renameSimilarity: number;
  readonly decisions: ReadonlyArray<PathDecision>;
  readonly stops: ReadonlyArray<UpstreamSyncStop>;
}) {
  const { cwd, pins, decisions, renameSimilarity } = input;
  const halted = haltedPathsOf(decisions);
  const uncarried = input.stops.filter(({ path }) => path !== undefined && !halted.has(path));
  const uncarriedPaths = new Set(uncarried.flatMap(({ path }) => path ?? []));
  const paths = [...halted, ...uncarriedPaths];
  const conflicts = [...(yield* conflictInputs(cwd))].filter(([path]) => uncarriedPaths.has(path));
  const items = itemsOf({
    decisions,
    stops: uncarried,
    inputs: new Map([
      ...(yield* readPathInputs(cwd, { paths, pins, renameSimilarity })),
      ...conflicts,
    ]),
    workspaces: yield* workspaceNamesAt(cwd, pins.baseSha),
  });
  for (const item of items) yield* scriptEvents.item({ item });
});

// Merges the pinned commits in a folder that already stands at the pinned base. It fetches,
// switches and installs nothing. What it leaves open for a person is a result, not a failure.
const preparePinnedMerge = Effect.fn("upstream-sync.preparePinnedMerge")(function* (
  options: UpstreamSyncOptions,
  pins: Pins,
) {
  yield* reportPhase("Checking the merge folder");
  const { cwd } = yield* resolveContext(options);
  const isPending = yield* isPinnedMergePending(cwd, pins);
  yield* clearVerifiedMergeRecord(cwd);
  if (!isPending) yield* beginPinnedMerge(options, { cwd, pins });

  yield* reportPhase("Comparing the changed files");
  const targetRef = pins.upstreamSha;
  const registry = yield* readRegistryAt(cwd, pins.baseSha);
  const decisions = yield* classifyUpstreamPaths(cwd, { registry, targetRef });
  const workflowIssues = yield* workflowGateIssues(
    cwd,
    { upstreamRef: registry.upstreamRef, targetRef },
    registry.workflows,
  );

  yield* reportPhase("Applying the rules");
  const stops = yield* settlePinnedMerge(options, { cwd, decisions, targetRef });

  yield* reportPhase("Listing what needs a decision");
  const renameSimilarity = renameSimilarityOf(registry);
  yield* emitItems({ cwd, pins, renameSimilarity, decisions, stops });
  yield* scriptEvents.noted({ count: notedCountOf(decisions) });
  yield* scriptEvents.check({ check: workflowCheckOf(workflowIssues) });
  yield* recordCheckedFiles(decisions.length);
}, withoutHooksOrNetwork);

const pinFlag = (name: string, description: string) =>
  Flag.String(name).pipe(Flag.withDescription(description), Flag.optional);

const requestedPins = Effect.fn("upstream-sync.requestedPins")(function* (
  flags: Readonly<Record<keyof Pins, Option.Option<string>>>,
) {
  if (Object.values(flags).every(Option.isNone)) return undefined;
  const pins = Option.getOrUndefined(Option.all(flags));
  if (pins !== undefined && Object.values(pins).every((sha) => FULL_OBJECT_SHA_PATTERN.test(sha))) {
    return pins;
  }
  return yield* new UpstreamSyncError({
    message:
      "Pass --base-sha, --upstream-sha and --merge-base-sha together, each a full commit SHA.",
  });
});

export const prepareCommand = Command.make("prepare", {
  baseSha: pinFlag(
    "base-sha",
    "Fork commit the folder stands at. With the other two SHAs, merge there without a fetch, a new branch or an install.",
  ),
  upstreamSha: pinFlag("upstream-sha", "Upstream commit to merge instead of the fetched tag."),
  mergeBaseSha: pinFlag("merge-base-sha", "Common ancestor of the two commits."),
}).pipe(
  Command.withDescription("Create a branch and stage an upstream merge without committing it."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const pins = yield* requestedPins(flags);
      if (pins === undefined) return yield* runWithSharedOptions(prepareUpstreamSync);
      yield* runWithSharedOptions((options) => preparePinnedMerge(options, pins));
    }),
  ),
);
