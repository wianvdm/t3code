import {
  type Item,
  type ItemDecision,
  LEAVE_TO_ME,
  type MergeCommit,
  MergeFailure,
  type Request,
  type Run,
  type Sha,
  type Ship,
  type Stop,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { GitVcsDriver, ProcessRunner } from "../facade.server.ts";
import { isMergeOfPins, readRawCommit, runGit } from "./checkList.ts";
import type { Observation } from "./facts.ts";
import { loadItems, type LoadedItem, skippedIn } from "./itemContent.ts";
import { trimActivity } from "./applyDecisions.ts";
import { upstreamLabels } from "./mergeResult.ts";
import { RunStore } from "./modules.ts";
import { applyOutcome } from "./runMachine.ts";
import { dropsLockedPick } from "./settleFolder.ts";

const LANDED_ACTIVITY = "The release is reachable from the base; the merge is finished.";
const SQUASH_NOTE =
  "Release content landed in the base by squash or rebase; git does not know the release as merged, so this run is not done.";
const TEMP_PREFIX = "t3-outside-merge-blob-";
const PATHS_PER_BATCH = 200;
const PATH_ARGUMENT_BUDGET = 20_000;
const BLOB_CONCURRENCY = 4;
const SHORT_COMMIT_LENGTH = 7;
const SKIPPED_READ_WARNING =
  "The upstream changes skipped by the outside merge could not be read; the pull request body may not list them.";

const operationFailed = (cause: { readonly message: string }) =>
  new MergeFailure({ code: "operation_failed", message: cause.message });

const currentTime = Effect.map(DateTime.now, DateTime.formatIso);

const hasIdleStatus = (run: Run) =>
  run.status === "waiting" || run.status === "stopped" || run.status === "interrupted";

// The watch sees no stopped run, so a waiting AI there would hold the take-over off for good.
const isIdle = (run: Run) =>
  hasIdleStatus(run) &&
  run.ai?.state !== "working" &&
  (run.ai?.state !== "waiting" || run.status === "stopped");

const canLand = (run: Run) => hasIdleStatus(run) && run.ai?.state !== "working";

/** Continue recovers an interrupted commit step, or stops it, and a stopped one is taken over. */
const isCommitRecovery = (run: Run) => run.step === "commit" && run.status === "interrupted";

const canAdopt = (run: Run) =>
  isIdle(run) &&
  !isCommitRecovery(run) &&
  run.step !== "rules" &&
  run.step !== "land" &&
  run.stop?.action !== "rebuild";

const landedShip = (run: Run, observation: Observation): Pick<Run, "ship"> => {
  if (run.ship === undefined) return {};
  const pullRequest = observation.pullRequest.known ? observation.pullRequest.value : null;
  if (pullRequest?.state !== "merged" || pullRequest.mergedAt === null) {
    return { ship: run.ship };
  }
  return { ship: { ...run.ship, mergedAt: pullRequest.mergedAt } };
};

/** Done, when the tag is reachable from the base. Null otherwise, also when that is unknown. */
export const landedPatch: (
  run: Run,
  observation: Observation,
) => ((current: Run, now: string) => Run) | null = (run, observation) => {
  if (!canLand(run)) return null;
  if (!observation.upstreamInBase.known || !observation.upstreamInBase.value) return null;
  if (!observation.commitInBase.known) return null;
  // The app ships only from step `ship`, so a release found in the base earlier came from elsewhere.
  const outside =
    run.commit === undefined || run.step !== "ship" || !observation.commitInBase.value;
  return (current, now) => {
    const { stop: _stop, progress: _progress, outside: _outside, ...rest } = current;
    return {
      ...rest,
      ...landedShip(current, observation),
      step: "land",
      status: "done",
      stepStartedAt: now,
      ...(outside ? { outside: true as const } : {}),
      activity: trimActivity([
        ...current.activity,
        { at: now, by: "app" as const, text: LANDED_ACTIVITY },
      ]),
    };
  };
};

/** The merge commit made elsewhere that the run should take over, or null. */
export const adoptable: (run: Run, observation: Observation) => MergeCommit | null = (
  run,
  observation,
) => {
  if (!canAdopt(run)) return null;
  if (!observation.localCommit.known) return null;
  const commit = observation.localCommit.value;
  return commit !== null && commit.sha !== run.commit?.sha ? commit : null;
};

const foreignRemoteSha = (run: Run, observation: Observation) => {
  if (!observation.remoteSha.known || !observation.localCommit.known) return null;
  const remoteSha = observation.remoteSha.value;
  const localSha = observation.localCommit.value?.sha ?? null;
  if (
    remoteSha === null ||
    remoteSha === run.pins.baseSha ||
    remoteSha === run.commit?.sha ||
    remoteSha === run.ship?.pushedSha ||
    remoteSha === localSha
  ) {
    return null;
  }
  return remoteSha;
};

/** Lines for the activity: squashed content, or a merge on origin that this folder does not have. */
export const outsideNotes: (run: Run, observation: Observation) => ReadonlyArray<string> = (
  run,
  observation,
) => {
  if (!isIdle(run)) return [];
  const remoteSha = foreignRemoteSha(run, observation);
  return [
    ...(observation.landedWithoutMerge.known && observation.landedWithoutMerge.value
      ? [SQUASH_NOTE]
      : []),
    ...(remoteSha === null
      ? []
      : [
          `Origin has merge commit ${remoteSha} that this folder does not have. This run will not move the local branch to take it over.`,
        ]),
  ];
};

interface BlobEntry {
  readonly path: string;
  readonly blobSha: Sha;
}

const pathBatches = (items: ReadonlyArray<Item>): ReadonlyArray<ReadonlyArray<string>> => {
  const batches: string[][] = [];
  let current: string[] = [];
  let characters = 0;
  for (const item of items) {
    const cost = item.path.length + 1;
    const full = current.length === PATHS_PER_BATCH || characters + cost > PATH_ARGUMENT_BUDGET;
    if (current.length > 0 && full) {
      batches.push(current);
      current = [];
      characters = 0;
    }
    current.push(item.path);
    characters += cost;
  }
  if (current.length > 0) batches.push(current);
  return batches;
};

const readBlobEntries = Effect.fn("upstreamMerge.outsideMerge.readBlobEntries")(function* (
  run: Run,
  commit: MergeCommit,
  paths: ReadonlyArray<string>,
) {
  const { stdout } = yield* runGit({
    cwd: run.forkCheckoutPath,
    args: ["--literal-pathspecs", "ls-tree", "-z", commit.sha, "--", ...paths],
  });
  const byPath = new Map<string, BlobEntry>();
  for (const entry of stdout.split("\0")) {
    if (entry === "") continue;
    const separator = entry.indexOf("\t");
    if (separator === -1) {
      return yield* operationFailed({ message: "git ls-tree returned an invalid entry." });
    }
    const file = entry.slice(separator + 1);
    const [, type, blobSha] = entry.slice(0, separator).split(" ");
    if (type === "tree") continue;
    if (type !== "blob" || blobSha === undefined) {
      return yield* operationFailed({ message: `${file} is not a file in commit ${commit.sha}.` });
    }
    byPath.set(file, { path: file, blobSha });
  }
  return paths.map((file) => byPath.get(file) ?? null);
});

interface ReadBytesInput {
  readonly entry: BlobEntry;
  readonly gitDir: string;
  readonly temporary: string;
}

const readBytes = Effect.fn("upstreamMerge.outsideMerge.readBytes")(function* ({
  entry,
  gitDir,
  temporary,
}: ReadBytesInput) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // unpack-file writes the blob itself, without the eol, ident and filter changes of a checkout.
  const { stdout } = yield* runGit({
    cwd: temporary,
    args: [`--git-dir=${gitDir}`, "unpack-file", entry.blobSha],
  });
  const name = stdout.trim();
  if (name === "" || path.basename(name) !== name) {
    return yield* operationFailed({ message: `Could not unpack ${entry.path} safely.` });
  }
  return yield* fs.readFile(path.join(temporary, name)).pipe(Effect.mapError(operationFailed));
});

interface ReadResultInput {
  readonly entry: BlobEntry | null;
  readonly gitDir: string;
  readonly temporary: string;
}

interface CommittedContent {
  readonly result: Sha | null;
  readonly bytes: Uint8Array | null;
}

const readResult = Effect.fn("upstreamMerge.outsideMerge.readResult")(function* (
  run: Run,
  input: ReadResultInput,
) {
  if (input.entry === null) return { result: null, bytes: null } satisfies CommittedContent;
  const store = yield* RunStore;
  const bytes = yield* readBytes({ ...input, entry: input.entry });
  const result = yield* store.putBlob(run.runId, bytes);
  return { result, bytes } satisfies CommittedContent;
});

const readResults = Effect.fn("upstreamMerge.outsideMerge.readResults")(function* (
  run: Run,
  commit: MergeCommit,
) {
  const fs = yield* FileSystem.FileSystem;
  const gitDir = (yield* runGit({
    cwd: run.forkCheckoutPath,
    args: ["rev-parse", "--absolute-git-dir"],
  })).stdout.trim();
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const temporary = yield* fs
        .makeTempDirectoryScoped({ prefix: TEMP_PREFIX })
        .pipe(Effect.mapError(operationFailed));
      const batches = yield* Effect.forEach(pathBatches(run.items), (paths) =>
        readBlobEntries(run, commit, paths),
      );
      const results = yield* Effect.forEach(
        batches.flat(),
        (entry) => readResult(run, { entry, gitDir, temporary }),
        { concurrency: BLOB_CONCURRENCY },
      );
      return new Map(
        run.items.map((item, index) => [
          item.path,
          results[index] ?? { result: null, bytes: null },
        ]),
      );
    }),
  );
});

const equalBytes = (left: Uint8Array | null, right: Uint8Array | null) => {
  if (left === null || right === null) return left === right;
  return left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index]);
};

const skippedFor = (loaded: LoadedItem, bytes: Uint8Array | null) => {
  if (equalBytes(bytes, loaded.sides.upstream)) return undefined;
  if (equalBytes(bytes, loaded.sides.ours)) {
    return {
      whole: true,
      labels: loaded.kind === "text" ? upstreamLabels(loaded.segments) : [],
    };
  }
  return skippedIn(loaded, bytes);
};

interface AdoptionReadings {
  readonly contents: ReadonlyMap<string, CommittedContent>;
  readonly loaded: ReadonlyArray<LoadedItem> | null;
}

interface DecisionInput {
  readonly run: Run;
  readonly item: Item;
  readonly content: CommittedContent;
  readonly loaded: LoadedItem | undefined;
  readonly at: string;
}

const decisionFor = ({ run, item, content, loaded, at }: DecisionInput): ItemDecision => {
  const { result } = content;
  if (
    item.decision !== undefined &&
    item.decision.choice !== "rebuild" &&
    item.decision.result === result
  ) {
    return item.decision;
  }
  const skipped = loaded === undefined ? undefined : skippedFor(loaded, content.bytes);
  return {
    by: run.ai !== undefined && item.assigned !== "you" ? "ai" : "you",
    choice: "custom",
    result,
    at,
    ...(skipped === undefined ? {} : { skipped }),
  };
};

const updateItems = (run: Run, readings: AdoptionReadings, at: string): ReadonlyArray<Item> =>
  run.items.map((item, index) => {
    const content = readings.contents.get(item.path) ?? { result: null, bytes: null };
    const decision = decisionFor({
      run,
      item,
      content,
      loaded: readings.loaded?.[index],
      at,
    });
    const replaced = decision !== item.decision;
    const changed =
      replaced || item.locked !== true || item.draft !== undefined || item.assigned !== undefined;
    const { draft: _draft, assigned: _assigned, picks, ...rest } = item;
    return {
      ...rest,
      ...(!replaced && picks !== undefined ? { picks } : {}),
      changes: replaced
        ? item.changes.map(({ choice: _choice, locked: _locked, ...change }) => change)
        : item.changes,
      decision,
      locked: true,
      revision: item.revision + (changed ? 1 : 0),
    };
  });

const handsToUser = (run: Run, { kind, answer }: Request) =>
  kind === "reopen"
    ? answer?.value === "me"
    : run.ai?.purpose === "items" && answer?.value === LEAVE_TO_ME;

/** The answer is newer than what its file holds, so nothing has applied it. */
const isUnapplied = (run: Run, request: Request) => {
  const decision = run.items.find((item) => item.path === request.path)?.decision;
  return decision !== undefined && decision.at < request.answer!.at;
};

/** A take-over settles every unapplied answer: applied later, it would open the file again. */
const aiAfterAdoption = (run: Run): Pick<Run, "ai"> => {
  if (run.ai === undefined) return {};
  return {
    ai: {
      ...run.ai,
      state: "finished",
      requests: run.ai.requests.filter(
        (request) => request.answer !== undefined && !isUnapplied(run, request),
      ),
    },
  };
};

const shipAfterAdoption = (ship: Ship | undefined, sha: Sha): Pick<Run, "ship"> => {
  if (ship?.pushedSha === undefined) return {};
  if (ship.pushedSha === sha) return { ship };
  return { ship: { ...ship, stage: "push-fix", requiredChecks: [] } };
};

const LOCKED_LINE_START = "The commit ";
const LOCKED_LINE_END = " changes files you decided or kept:";
const LISTED_PATHS = 20;

/** The commit a locked-files Stop names. Null for any other Stop. */
export const lockedStopSha = (stopped: Stop | undefined): string | null => {
  if (stopped?.step !== "ai" || stopped.code !== "git" || stopped.action !== "retry") return null;
  const line = stopped.lines[0];
  if (!line?.startsWith(LOCKED_LINE_START) || !line.endsWith(LOCKED_LINE_END)) return null;
  return line.slice(LOCKED_LINE_START.length, -LOCKED_LINE_END.length);
};

/** The commands that keep a foreign commit and put the branch back where this merge left it. */
export const keepCommitLines = (run: Run, sha: Sha): ReadonlyArray<string> => {
  const expected = run.commit?.sha ?? run.pins.baseSha;
  // Without a commit of its own the merge was only in the folder, and a reset does not restore it.
  const rebuild = run.commit === undefined ? ", then rebuild the merge" : "";
  return [
    `Keep it on another branch: \`git -C "${run.worktreePath}" branch <name> ${sha}\`.`,
    `Then point the branch back: \`git -C "${run.worktreePath}" reset --keep ${expected}\`${rebuild}.`,
    // Discard is refused once the branch is pushed.
    ...(run.ship?.pushedSha === undefined
      ? ["Or discard the merge if you do not need the commit."]
      : []),
  ];
};

const stopFor = (run: Run, commit: MergeCommit, paths: ReadonlyArray<string>): Stop => {
  const changed = new Set(paths);
  const drafts = run.items.flatMap((item) =>
    changed.has(item.path) && item.draft !== undefined ? [item.path] : [],
  );
  return {
    step: "ai",
    code: "git",
    lines: [
      `${LOCKED_LINE_START}${commit.sha}${LOCKED_LINE_END}`,
      ...paths.slice(0, LISTED_PATHS),
      ...(paths.length > LISTED_PATHS ? [`and ${paths.length - LISTED_PATHS} more`] : []),
      ...(drafts.length > 0
        ? [`Accepting also replaces text you started in: ${drafts.join(", ")}`]
        : []),
      "Try again accepts the commit as it is.",
      ...keepCommitLines(run, commit.sha),
    ],
    action: "retry",
    hasOutput: false,
  };
};

type Claim = "changed" | "check-picks" | "untouched";

/** A text or a choice the user began and has not locked. */
const hasOpenWork = (item: Item) =>
  item.draft !== undefined ||
  item.changes.some((change) => change.choice !== undefined && change.locked !== true);

/** A saved answer that hands the file to the user counts before anything has applied it. */
const isAnsweredForUser = (run: Run, item: Item) =>
  run.ai?.requests.some((request) => {
    if (request.path !== item.path) return false;
    // An open file handed to AI after the answer is AI's again.
    if (item.decision === undefined) {
      return item.assigned !== "ai" && handsToUser(run, request);
    }
    // As `applyAnswers`: a question takes back only what AI decided.
    if (request.kind === "question" && item.decision.by !== "ai") return false;
    return handsToUser(run, request) && isUnapplied(run, request);
  }) === true;

/** What the committed result of an item does to the user's decision, draft or locked choices. */
const claimOf = (run: Run, item: Item, result: Sha | null): Claim => {
  if (isAnsweredForUser(run, item)) return "changed";
  if (item.decision !== undefined) {
    // What the run already holds, as after the app's own commit or a saved fix.
    if (item.decision.result === result) return "untouched";
    if (item.decision.by === "you") return "changed";
  } else if (item.assigned !== "ai" || hasOpenWork(item)) {
    // An open file is the user's until they hand it to AI, also after they took the rest back.
    return item.draft === result ? "untouched" : "changed";
  }
  return item.changes.some((change) => change.locked === true) ? "check-picks" : "untouched";
};

/** The files whose committed content changes something the user decided or kept. */
const readChangedPaths = Effect.fn("upstreamMerge.outsideMerge.readChangedPaths")(function* (
  run: Run,
  contents: AdoptionReadings["contents"],
) {
  const claims = new Map(
    run.items.map((item) => [
      item.path,
      claimOf(run, item, contents.get(item.path)?.result ?? null),
    ]),
  );
  const picked = yield* loadItems(
    run,
    run.items.filter((item) => claims.get(item.path) === "check-picks"),
  );
  for (const loaded of picked) {
    const { path } = loaded.item;
    const bytes = contents.get(path)?.bytes ?? null;
    if (yield* dropsLockedPick(run.runId, loaded, bytes)) claims.set(path, "changed");
  }
  return run.items.flatMap((item) => (claims.get(item.path) === "changed" ? [item.path] : []));
});

interface LockedReading {
  readonly contents: AdoptionReadings["contents"];
  readonly stop: Stop | null;
}

const readLocked = Effect.fn("upstreamMerge.outsideMerge.readLocked")(function* (
  run: Run,
  commit: MergeCommit,
): Effect.fn.Return<
  LockedReading,
  MergeFailure,
  | RunStore
  | GitVcsDriver.GitVcsDriver
  | ProcessRunner.ProcessRunner
  | FileSystem.FileSystem
  | Path.Path
> {
  const contents = yield* readResults(run, commit);
  if (run.ai === undefined) return { contents, stop: null };
  const paths = yield* readChangedPaths(run, contents);
  return { contents, stop: paths.length === 0 ? null : stopFor(run, commit, paths) };
});

/**
 * The AI stop when the commit changes something the user decided or kept. Every way an AI commit can
 * enter the merge asks here: the take-over, the watch and the commit step.
 */
const lockedChangesStop = Effect.fn("upstreamMerge.outsideMerge.lockedChangesStop")(function* (
  run: Run,
  commit: MergeCommit,
) {
  return (yield* readLocked(run, commit)).stop;
});

/** The same stop for what HEAD holds, when that is a merge of the pins at the branch tip. */
export const headChangesStop = Effect.fn("upstreamMerge.outsideMerge.headChangesStop")(function* (
  run: Run,
) {
  if (run.ai === undefined) return null;
  const cwd = run.worktreePath;
  const sha = (yield* runGit({ cwd, args: ["rev-parse", "--verify", "HEAD"] })).stdout.trim();
  const { tree, parents } = yield* readRawCommit(cwd, sha);
  if (!isMergeOfPins(run.pins, parents)) return null;
  const tipArgs = ["rev-parse", "--verify", "--quiet", `refs/heads/${run.branch}`];
  const tip = yield* runGit({ cwd, args: tipArgs, answer: 1 });
  if (tip.stdout.trim() !== sha) return null;
  return yield* lockedChangesStop(run, { sha, tree, parents: [parents[0]!, parents[1]!] });
});

const saveLockedStop = Effect.fn("upstreamMerge.outsideMerge.saveLockedStop")(function* (
  run: Run,
  stopped: Stop,
) {
  if (run.ai?.state === "stopped" && Equal.equals(run.stop, stopped)) return run;
  const store = yield* RunStore;
  const at = yield* currentTime;
  return yield* store.change(run.runId, {}, (current) =>
    applyOutcome({ ...current, ai: { ...current.ai!, state: "stopped" } }, { stopped }, at),
  );
});

const applyAdoption: (
  run: Run,
  commit: MergeCommit,
  committed?: AdoptionReadings["contents"],
) => Effect.Effect<
  Run,
  MergeFailure,
  | RunStore
  | GitVcsDriver.GitVcsDriver
  | ProcessRunner.ProcessRunner
  | FileSystem.FileSystem
  | Path.Path
> = Effect.fn("upstreamMerge.outsideMerge.applyAdoption")(function* (
  run: Run,
  commit: MergeCommit,
  committed?: AdoptionReadings["contents"],
) {
  if (run.commit?.sha === commit.sha) return run;
  if (!isMergeOfPins(run.pins, commit.parents)) return run;
  const contents = committed ?? (yield* readResults(run, commit));
  const reading = yield* loadItems(run, run.items).pipe(
    Effect.map((loaded) => ({ loaded, failed: false }) as const),
    Effect.orElseSucceed(() => ({ loaded: null, failed: true }) as const),
  );
  const at = yield* currentTime;
  const items = updateItems(run, { contents, loaded: reading.loaded }, at);
  const store = yield* RunStore;
  return yield* store.change(run.runId, { step: [run.step], status: [run.status] }, (current) => {
    const { stop: _stop, progress: _progress, ship, ...rest } = current;
    return {
      ...rest,
      ...aiAfterAdoption(current),
      ...shipAfterAdoption(ship, commit.sha),
      items,
      checks: { state: "not-run", results: [] },
      commit: { ...commit, byUser: true as const },
      step: "checks",
      status: "waiting",
      stepStartedAt: at,
      activity: trimActivity([
        ...current.activity,
        {
          at,
          by: "app" as const,
          text: `Merge commit ${commit.sha.slice(0, SHORT_COMMIT_LENGTH)} was made outside the app and now goes through the checks.`,
        },
        ...(reading.failed ? [{ at, by: "app" as const, text: SKIPPED_READ_WARNING }] : []),
      ]),
    };
  });
});

/** Takes an explicitly accepted commit over and sends its tree to the checks. */
export const adoptAccepted = Effect.fn("upstreamMerge.outsideMerge.adoptAccepted")(function* (
  run: Run,
  commit: MergeCommit,
) {
  return yield* applyAdoption(run, commit);
});

/** Takes the commit over and sends its tree to the checks. */
export const adopt = Effect.fn("upstreamMerge.outsideMerge.adopt")(function* (
  run: Run,
  commit: MergeCommit,
) {
  if (!canAdopt(run) || run.commit?.sha === commit.sha) return run;
  if (!isMergeOfPins(run.pins, commit.parents)) return run;
  const { contents, stop } = yield* readLocked(run, commit);
  if (stop !== null) return yield* saveLockedStop(run, stop);
  return yield* applyAdoption(run, commit, contents);
});
