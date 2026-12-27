import * as Effect from "effect/Effect";
import { Command } from "effect/cli";

import { type UpstreamSyncOptions, UpstreamSyncError, git, runWithSharedOptions } from "./core.ts";
import { runGate, say } from "./events.ts";
import {
  type VerifiedMergeRecord,
  readVerifiedMergeRecord,
  clearVerifiedMergeRecord,
  clearResolverRecord,
} from "./records.ts";
import { readStagedRegistry } from "./lockfile.ts";
import { requireReplayIdentity } from "./gates.ts";
import { resolveContext, verifyMergeState, requireSeamRefresh } from "./mergeState.ts";

// finish prints no gate lines, so only the machine reader gets gate results.
const finishGate = <A, E extends { readonly message: string; readonly detail?: string }, R>(
  options: UpstreamSyncOptions,
  gate: string,
  check: Effect.Effect<A, E, R>,
) => (options.events === "jsonl" ? runGate(options, gate, check) : check);

const requireVerifiedState = Effect.fn("upstream-sync.requireVerifiedState")(function* (input: {
  readonly tag: string;
  readonly record: Pick<VerifiedMergeRecord, "head" | "mergeHead" | "tree">;
  readonly state: Pick<VerifiedMergeRecord, "head" | "mergeHead" | "tree">;
}) {
  const { tag, record, state } = input;
  const drift: string[] = [];
  if (record.head !== state.head) drift.push(`HEAD moved from ${record.head} to ${state.head}`);
  if (record.mergeHead !== state.mergeHead)
    drift.push(`MERGE_HEAD changed from ${record.mergeHead} to ${state.mergeHead}`);
  if (record.tree !== state.tree)
    drift.push(`the staged tree changed from ${record.tree} to ${state.tree}`);
  if (drift.length === 0) return;
  const message = `The pending merge no longer matches the verified resolution: ${drift.join("; ")}. Run verify --tag ${tag} again before finish.`;
  return yield* new UpstreamSyncError({ message, detail: message });
});

export const finishUpstreamSync = Effect.fn("upstream-sync.finish")(function* (
  options: UpstreamSyncOptions,
) {
  const { cwd, tag } = yield* resolveContext(options);
  const state = yield* verifyMergeState(cwd, tag);
  yield* requireSeamRefresh(tag, state.seamProblems);
  const record = yield* readVerifiedMergeRecord(cwd, tag);

  yield* finishGate(options, "finish-state", requireVerifiedState({ tag, record, state }));

  yield* requireReplayIdentity({ cwd, tag, registry: yield* readStagedRegistry(cwd) });
  // Hooks off through an empty hooksPath: the commit must be the verified merge, not what a clone's hooks make of it.
  const commitOutput = yield* git(cwd, ["-c", "core.hooksPath=", "commit", "--no-edit"]);

  // On mismatch the record stays, so a later finish cannot hide the drift. rev-list lists every
  // parent, rejecting octopus merges that a HEAD^1/HEAD^2-only check would pass.
  const parentsLine = (yield* git(cwd, ["rev-list", "--parents", "-n", "1", "HEAD"])).trim();
  const [commitHead, ...commitParents] = parentsLine.split(/\s+/);
  const commitTree = (yield* git(cwd, ["rev-parse", "--verify", "HEAD^{tree}"])).trim();
  const isVerifiedCommit =
    commitParents.length === 2 &&
    commitParents[0] === record.head &&
    commitParents[1] === record.mergeHead &&
    commitTree === record.tree;
  const mismatchMessage = `The commit ${commitHead} is not the verified merge of ${tag} (expected parents ${record.head} and ${record.mergeHead} with tree ${record.tree}). Inspect the repository before retrying.`;
  const commitMismatch = isVerifiedCommit
    ? Effect.void
    : Effect.fail(new UpstreamSyncError({ message: mismatchMessage, detail: mismatchMessage }));
  yield* finishGate(options, "finish-commit", commitMismatch);

  yield* clearVerifiedMergeRecord(cwd);
  yield* clearResolverRecord(cwd);
  yield* say(options, commitOutput.trimEnd() || `Created merge commit for ${tag}.`);
});

export const finishCommand = Command.make("finish").pipe(
  Command.withDescription("Verify and explicitly commit the pending upstream merge."),
  Command.withHandler(() => runWithSharedOptions(finishUpstreamSync)),
);
