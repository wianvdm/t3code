#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import { Command } from "effect/cli";

import { upstreamSyncCommand } from "./upstreamSync/cli.ts";

export {
  EXPECTED_REMOTES,
  GitCommandError,
  UPSTREAM_URL,
  UpstreamSyncError,
} from "./upstreamSync/core.ts";
export {
  addedConflictMarkerFiles,
  exportedNamesOf,
  findAddedConflictMarkers,
  haltingConflictMarkerFiles,
  nextForkTag,
  parseAddedExports,
  parseCommitPaths,
  parseConflictStages,
  parseGitHubRepository,
  parseNameStatus,
  parseUpstreamTagKind,
  parseSyncBranchTag,
  selectLatestUpstreamTag,
} from "./upstreamSync/parsers.ts";
export {
  allowedLockfileEntries,
  changedLockfileEntries,
  mergeRoutedStops,
  plusplusLockfileEntries,
  regenerateLockfile,
} from "./upstreamSync/lockfile.ts";
export {
  findActiveDisabledWorkflows,
  findUnknownDisabledWorkflows,
  findWorkflowGateIssues,
  requireForgeWorkflowsDisabled,
  requireI18nOverlay,
  requireProjectionTableSet,
} from "./upstreamSync/gates.ts";
export { computeSyncStats, type SyncStatsFacts } from "./upstreamSync/stats.ts";
export { seamProblemPath } from "./upstreamSync/mergeState.ts";
export {
  decodeDryRunReport,
  DryRunReport,
  renderDryRunSummary,
  renderImpactReport,
  ImpactReport,
} from "./upstreamSync/render.ts";
export { buildImpactReport } from "./upstreamSync/impact.ts";
export { prepareUpstreamSync } from "./upstreamSync/prepare.ts";
export { resolveUpstreamSync } from "./upstreamSync/resolve.ts";
export { verifyUpstreamSync } from "./upstreamSync/verify.ts";
export { finishUpstreamSync } from "./upstreamSync/finish.ts";
export {
  computeFullWindowsPackages,
  dryRunUpstreamSync,
  replayDryRun,
} from "./upstreamSync/dryRun.ts";
export {
  generateHotspotReport,
  renderHotspotReport,
  resolveDryRunOutcome,
  validateHotspotReport,
  validateSyncPullRequestMetadata,
  validateUpstreamSyncMerge,
  type DryRunOutcomeInput,
} from "./upstreamSync/ciReport.ts";

if (import.meta.main) {
  // The server decodes every stdout line as an UpstreamSyncEvent, so jsonl mode must keep the failure report off stdout.
  const eventsAsJsonl = process.argv.join(" ").includes("--events jsonl");
  const program = Command.run(upstreamSyncCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
  );
  NodeRuntime.runMain(
    eventsAsJsonl
      ? program.pipe(Effect.tapCause((cause) => Console.error(Cause.pretty(cause))))
      : program,
    { disableErrorReporting: eventsAsJsonl },
  );
}
