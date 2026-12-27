import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { Command, Flag } from "effect/cli";

import {
  DEFAULT_BASE_REF,
  git,
  GitCommandError,
  runGit,
  runWithSharedOptions,
  upstreamReleaseRef,
} from "./core.ts";
import { scriptEvents } from "./events.ts";
import { parseNullSeparated } from "./parsers.ts";

const CONFLICT_HUNK_START = /^<{7}(?:[\t ].*)?$/;

// Conflicted paths of a trial merge with the hunk count of each. A
// modify/delete conflict leaves no markers and counts 0 hunks.
export const mergeTreeConflicts = Effect.fn("upstream-sync.mergeTreeConflicts")(function* (
  cwd: string,
  forkSha: string,
  targetSha: string,
) {
  const args = ["merge-tree", "--write-tree", "--name-only", "-z", forkSha, targetSha];
  const result = yield* runGit(cwd, args);
  if (result.exitCode > 1) return yield* new GitCommandError({ args, ...result });
  const conflicts = new Map<string, number>();
  if (result.exitCode === 0) return conflicts;

  const [tree = "", ...rest] = result.stdout.split("\0");
  const end = rest.indexOf("");
  for (const path of end === -1 ? rest : rest.slice(0, end)) {
    const merged = yield* runGit(cwd, ["show", `${tree}:${path}`]);
    const hunks =
      merged.exitCode === 0
        ? merged.stdout.split(/\r?\n/).filter((line) => CONFLICT_HUNK_START.test(line)).length
        : 0;
    conflicts.set(path, hunks);
  }
  return conflicts;
});

export const commitOf = Effect.fn("upstream-sync.commitOf")(function* (cwd: string, ref: string) {
  const args = ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`];
  return (yield* git(cwd, args)).trim();
});

// Without rename detection, so both sides of the merge base name a moved file the same way.
const changedPaths = Effect.fn("upstream-sync.changedPaths")(function* (
  cwd: string,
  range: { readonly from: string; readonly to: string },
) {
  const args = ["diff", "--name-only", "--no-renames", "-z", range.from, range.to, "--"];
  return parseNullSeparated(yield* git(cwd, args));
});

const trialMerge = Effect.fn("upstream-sync.trial")(function* (input: {
  readonly cwd: string;
  readonly tag: string;
  readonly baseRef: string;
}) {
  const { cwd } = input;
  const startedAt = yield* Clock.currentTimeMillis;
  const baseSha = yield* commitOf(cwd, input.baseRef);
  const upstreamSha = yield* commitOf(cwd, upstreamReleaseRef(input.tag));
  // Before merge-base, which says nothing about unrelated histories.
  const conflicts = yield* mergeTreeConflicts(cwd, baseSha, upstreamSha);
  const mergeBase = (yield* git(cwd, ["merge-base", baseSha, upstreamSha])).trim();
  const upstreamPaths = yield* changedPaths(cwd, { from: mergeBase, to: upstreamSha });
  const forkPaths = new Set(yield* changedPaths(cwd, { from: mergeBase, to: baseSha }));
  const commits = yield* git(cwd, ["rev-list", "--count", `${baseSha}..${upstreamSha}`]);
  yield* scriptEvents.trial({
    baseSha,
    upstreamSha,
    commits: Number(commits),
    filesChanged: upstreamPaths.length,
    filesBoth: upstreamPaths.filter((path) => forkPaths.has(path)).length,
    estimate: conflicts.size,
    durationMs: (yield* Clock.currentTimeMillis) - startedAt,
  });
});

export const trialCommand = Command.make("trial", {
  baseRef: Flag.String("base-ref").pipe(
    Flag.withDescription("Base ref the trial merges the tag into."),
    Flag.withDefault(DEFAULT_BASE_REF),
  ),
}).pipe(
  Command.withDescription("Estimate the conflicts of an already fetched upstream tag."),
  Command.withHandler((config) =>
    runWithSharedOptions(({ cwd, tag }) => trialMerge({ cwd, tag, baseRef: config.baseRef })),
  ),
);
