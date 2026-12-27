import * as Effect from "effect/Effect";
import { Command } from "effect/cli";

import { haltOrReadyEvent } from "../upstreamResolver.ts";
import { type UpstreamSyncOptions, NO_REGISTRY_WORKFLOWS, runWithSharedOptions } from "./core.ts";
import { emitEvents, runGate, say } from "./events.ts";
import { writeVerifiedMergeRecord } from "./records.ts";
import { readStagedRegistry } from "./lockfile.ts";
import {
  requireProjectionTableSet,
  requireReplayIdentity,
  requireWorkflowGate,
  workflowGateIssues,
  requireIdentityGate,
  requireLockfileScope,
  requireI18nOverlay,
  requireForgeWorkflowsDisabled,
} from "./gates.ts";
import {
  resolveContext,
  verifyMergeState,
  requireSeamRefresh,
  readRegistryAt,
} from "./mergeState.ts";

export const verifyUpstreamSync = Effect.fn("upstream-sync.verify")(function* (
  options: UpstreamSyncOptions,
) {
  const { cwd, tag } = yield* resolveContext(options);
  const state = yield* Effect.gen(function* () {
    const mergeState = yield* verifyMergeState(cwd, tag);
    yield* requireSeamRefresh(tag, mergeState.seamProblems);
    return mergeState;
  }).pipe(
    Effect.catchTags({
      UpstreamSyncError: (error) => {
        if (error.stops === undefined || options.events === undefined) return Effect.fail(error);
        return emitEvents(options, [haltOrReadyEvent(error.stops)]).pipe(
          Effect.flatMap(() => Effect.fail(error)),
        );
      },
    }),
  );
  yield* runGate(options, "projection-table-set", requireProjectionTableSet({ cwd, tag }));
  // The base registry pins the diff; the staged one carries the maintainer's clearing.
  const baseRegistry = yield* readRegistryAt(cwd, "HEAD");
  const stagedRegistry = yield* readStagedRegistry(cwd);
  const workflows = stagedRegistry.workflows ?? NO_REGISTRY_WORKFLOWS;
  yield* runGate(
    options,
    "replay-identity",
    requireReplayIdentity({ cwd, tag, registry: stagedRegistry }),
  );
  yield* runGate(
    options,
    "workflow",
    requireWorkflowGate(
      tag,
      yield* workflowGateIssues(
        cwd,
        { upstreamRef: baseRegistry.upstreamRef, targetRef: state.mergeHead },
        workflows,
      ),
    ),
  );
  yield* runGate(
    options,
    "identity-scan",
    requireIdentityGate({ cwd, tag, stagedTree: state.tree, registry: stagedRegistry }),
  );
  yield* runGate(
    options,
    "lockfile-scope",
    requireLockfileScope({ cwd, tag, registry: stagedRegistry, targetRef: state.mergeHead }),
  );
  yield* runGate(options, "i18n-overlay", requireI18nOverlay(cwd, tag));
  yield* runGate(options, "workflow-forge", requireForgeWorkflowsDisabled(cwd, workflows, options));
  yield* writeVerifiedMergeRecord(cwd, state);
  yield* emitEvents(options, [{ _tag: "syncReady" }]);
  yield* say(options, `Verified pending merge of ${tag} at ${state.mergeHead}.`);
  return { mergeHead: state.mergeHead };
});

export const verifyCommand = Command.make("verify").pipe(
  Command.withDescription("Check the pending upstream merge without committing it."),
  Command.withHandler(() => runWithSharedOptions(verifyUpstreamSync)),
);
