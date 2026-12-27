import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { MergeFailure, type Progress } from "@t3tools/contracts/plusplus/upstreamMerge";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { GitVcsDriver } from "../facade.server.ts";

const FIRST_DEEPEN = 900;
/** Doubling from 900, the last round reaches far past the length of upstream's history. */
const MAX_DEEPEN_ROUNDS = 8;
const PROGRESS_LABEL = "Getting older history";
const OBJECT_COUNTS = /^(?:Receiving|Unpacking) objects:\s+\d+% \((\d+)\/(\d+)\)/;
/** The error and progress lines are read back, and a prompt would wait without a time limit. */
const GIT_ENV = { LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
const SHALLOW_LOCK = "shallow.lock";

interface HistoryPair {
  readonly cwd: string;
  readonly base: string;
  readonly target: string;
}

interface RepairInput extends HistoryPair {
  readonly upstreamUrl: string;
  readonly tag: string;
  readonly onProgress: (progress: Progress) => Effect.Effect<void>;
}

const failed = (message: string) => new MergeFailure({ code: "operation_failed", message });

const ERROR_LINE = /^(?:fatal|error):/;

const gitFailed = (command: string, stderr: ReadonlyArray<string>) => {
  const errors = stderr.filter((line) => ERROR_LINE.test(line));
  // Every client gets this text, and a remote address may hold a token.
  const text = errors.join("\n").replace(/\/\/[^/@\s]+@/g, "//");
  if (!text.includes(SHALLOW_LOCK)) return failed(text || `git ${command} failed.`);
  return failed(`${text}\nAnother git may be running; if none is, delete that file and try again.`);
};

const runGit = Effect.fn("history.runGit")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
  options?: Partial<GitVcsDriver.ExecuteGitInput>,
) {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  return yield* driver
    .execute({
      operation: `history.${args[0]}`,
      cwd,
      args,
      env: GIT_ENV,
      allowNonZeroExit: true,
      ...options,
    })
    .pipe(Effect.mapError((error) => failed(error.message)));
});

const readGit = Effect.fn("history.readGit")(function* (cwd: string, args: ReadonlyArray<string>) {
  const result = yield* runGit(cwd, args);
  if (result.exitCode !== 0) return yield* gitFailed(args[0]!, result.stderr.split(/\r?\n/));
  return result.stdout.trim();
});

export const findMergeBase = Effect.fn("history.findMergeBase")(function* ({
  cwd,
  base,
  target,
}: HistoryPair) {
  const result = yield* runGit(cwd, ["merge-base", base, target]);
  if (result.exitCode === 0) return result.stdout.trim();
  // Exit 1 without a word is git's answer for "none"; anything else is a failure.
  if (result.exitCode === 1 && result.stdout === "" && result.stderr === "") return null;
  return yield* gitFailed("merge-base", result.stderr.split(/\r?\n/));
});

const isShallow = (cwd: string) =>
  readGit(cwd, ["rev-parse", "--is-shallow-repository"]).pipe(
    Effect.map((answer) => answer === "true"),
  );

const countCommits = ({ cwd, base, target }: HistoryPair) =>
  readGit(cwd, ["rev-list", "--count", base, target]);

/**
 * Windows ends git without letting it remove its lock, and that lock fails every later fetch that
 * changes the history. Elsewhere git removes it itself, so a lock still there is another git's, as
 * is one that was there before.
 */
const releasingShallowLock = Effect.fn("history.releasingShallowLock")(function* <A, E, R>(
  cwd: string,
  fetch: Effect.Effect<A, E, R>,
) {
  if ((yield* HostProcess.Platform) !== "win32") return yield* fetch;
  const fs = yield* FileSystem.FileSystem;
  const args = ["rev-parse", "--path-format=absolute", "--git-path", SHALLOW_LOCK];
  const lock = yield* readGit(cwd, args);
  if (yield* fs.exists(lock).pipe(Effect.orElseSucceed(() => true))) return yield* fetch;
  const release = fs.remove(lock, { force: true }).pipe(Effect.ignoreCause({ log: true }));
  return yield* fetch.pipe(Effect.onInterrupt(() => release));
}, Effect.provide(NodeFileSystem.layer));

const fetchHistory = Effect.fn("history.fetchHistory")(function* (
  { cwd, upstreamUrl, tag, onProgress }: RepairInput,
  reach: string,
) {
  yield* onProgress({ label: PROGRESS_LABEL });
  // Kept as they arrive: the collected output is cut at a cap that progress can fill.
  const errors: Array<string> = [];
  // FETCH_HEAD belongs to the last fetch of the user, in whose checkout this runs.
  const quiet = ["--no-tags", "--no-recurse-submodules", "--no-write-fetch-head"];
  const args = ["fetch", "--progress", ...quiet, reach];
  const fetch = runGit(cwd, [...args, upstreamUrl, `refs/tags/${tag}`], {
    timeoutMs: null,
    // Progress output of a long fetch passes the output cap; only the lines matter then.
    appendTruncationMarker: true,
    keepLineCallbacksAfterTruncation: true,
    progress: {
      onStderrLine: (line) => {
        if (ERROR_LINE.test(line)) errors.push(line);
        const counts = OBJECT_COUNTS.exec(line);
        if (counts === null) return Effect.void;
        const [, done, total] = counts;
        return onProgress({ label: PROGRESS_LABEL, done: Number(done), total: Number(total) });
      },
    },
  });
  const result = yield* releasingShallowLock(cwd, fetch);
  if (result.exitCode !== 0) return yield* gitFailed("fetch", errors);
});

const unshallow = Effect.fn("history.unshallow")(function* (input: RepairInput) {
  // Git refuses `--unshallow` on a complete repository.
  if (!(yield* isShallow(input.cwd))) return null;
  yield* fetchHistory(input, "--unshallow");
  return yield* findMergeBase(input);
});

const deepen = Effect.fn("history.deepen")(function* (input: RepairInput) {
  for (let round = 0; round < MAX_DEEPEN_ROUNDS; round += 1) {
    // A complete repository that still has no merge base never will.
    if (!(yield* isShallow(input.cwd))) return null;
    const before = yield* countCommits(input);
    yield* fetchHistory(input, `--deepen=${FIRST_DEEPEN * 2 ** round}`);
    const mergeBase = yield* findMergeBase(input);
    if (mergeBase !== null) return mergeBase;
    if ((yield* countCommits(input)) === before) break;
  }
  return yield* unshallow(input);
});

export const repairHistory = Effect.fn("history.repairHistory")(function* (input: RepairInput) {
  const mergeBase = (yield* findMergeBase(input)) ?? (yield* deepen(input));
  if (mergeBase !== null) return mergeBase;
  if (!(yield* isShallow(input.cwd))) {
    return yield* failed(`${input.tag} and the base branch share no history.`);
  }
  // Still shallow after `--unshallow`: the cut is in commits the release repository does not have.
  return yield* failed(
    "This checkout is a shallow clone that lacks part of the base branch's history. " +
      "Run `git fetch --unshallow origin` in the checkout, then check again.",
  );
});
