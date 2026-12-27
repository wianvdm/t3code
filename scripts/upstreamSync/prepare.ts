import * as Effect from "effect/Effect";
import { Command } from "effect/cli";

import { syncStartedEvent } from "../upstreamResolver.ts";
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
} from "./core.ts";
import { parseConflictStages } from "./parsers.ts";
import { emitEvents, say } from "./events.ts";
import { clearVerifiedMergeRecord, clearResolverRecord } from "./records.ts";
import {
  unmergedPathsOf,
  classifyUpstreamPaths,
  applyResolution,
  resolutionStops,
  recordResolution,
  recordedEntries,
  resolutionEvents,
  haltedError,
} from "./apply.ts";
import { workflowGateIssues, workflowStops, renderWorkflowGateHalt } from "./gates.ts";
import { resolveContext, readRegistryAt } from "./mergeState.ts";

export const prepareUpstreamSync = Effect.fn("upstream-sync.prepare")(function* (
  options: UpstreamSyncOptions,
) {
  const { cwd, tag } = yield* resolveContext(options);
  yield* clearVerifiedMergeRecord(cwd);
  yield* clearResolverRecord(cwd);
  const status = yield* git(cwd, ["status", "--porcelain=v1", "--untracked-files=all"]);
  if (status.length > 0) {
    return yield* new UpstreamSyncError({
      message: `The working tree must be clean before prepare:\n${status.trimEnd()}`,
    });
  }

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

  const branch = `sync/upstream-${tag}`;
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

  // -m keeps the fork's "Merge tag '<tag>'" history now that the tag ref is namespaced.
  const mergeArgs = [
    "merge",
    "--no-commit",
    "--no-ff",
    "--no-edit",
    "-m",
    `Merge tag '${tag}' into ${branch}`,
    releaseRef,
  ];
  const merge = yield* runGit(cwd, mergeArgs);
  if (merge.exitCode !== 0 && (yield* unmergedPathsOf(cwd)).length === 0) {
    return yield* new GitCommandError({ args: mergeArgs, ...merge });
  }
  const mergeOutput = merge.stdout.trim();
  if (mergeOutput) yield* say(options, mergeOutput);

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

export const prepareCommand = Command.make("prepare").pipe(
  Command.withDescription("Create a branch and stage an upstream merge without committing it."),
  Command.withHandler(() => runWithSharedOptions(prepareUpstreamSync)),
);
