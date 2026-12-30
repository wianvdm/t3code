import {
  type Check,
  type Item,
  MergeFailure,
  type Pins,
  type Progress,
  type Run,
  type Stop,
  StopCode,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import type { ScriptEvent } from "@t3tools/contracts/plusplus/upstreamMergeScript";
import { activityText } from "@t3tools/plusplus/upstreamMergeActivity";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { LOCKFILE_PATH } from "../../../../../scripts/upstreamSync/core.ts";
import {
  LOCKFILE_SCOPE_REASON,
  SEAM_REGISTRY_PATH,
} from "../../../../../scripts/upstreamSync/paths.ts";
import { GitVcsDriver } from "../facade.server.ts";
import { isManifest } from "./applyDecisions.ts";
import { requireStoredFork } from "./facts.ts";
import { findMergeBase } from "./history.ts";
import * as KeptWork from "./keptWork.ts";
import { MergeConfig } from "./mergeConfig.ts";
import {
  type Allowed,
  CleanupModule,
  DecisionsModule,
  FolderModule,
  type Outcome,
  RulesModule,
  RunStore,
  runTrackedScript,
  type Script,
} from "./modules.ts";
import { createMergeFolder, foreignNamesStop, readMergeNames } from "./setup.ts";

const GIT_LIMIT = Duration.minutes(2);
const FETCH_LIMIT = Duration.minutes(5);
const FOLDER_LIMIT = Duration.minutes(15);
const PREPARE_LIMIT = Duration.minutes(30);
const REAPPLY_LIMIT = Duration.minutes(15);
/** Nobody can answer a prompt here, so a missing login must fail instead of waiting. */
const FETCH_ENVIRONMENT = { GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", LC_ALL: "C" };
const REAPPLY_LABEL = "Putting your choices back";
const REFIT_LABEL = "Rebuilding the lockfile";
const CHANGES_LABEL = "Reading the changes";
/** A cancel waits for this, so it must end. Without the record a retry saves the folder. */
const RECORD_LIMIT = Duration.seconds(30);
const CHANGES_FAILED = "Could not read the changes.";

class RulesFailed extends Schema.TaggedError<RulesFailed>()("RulesFailed", {
  code: StopCode,
  lines: Schema.Array(Schema.String),
}) {}

type RulesServices =
  | RunStore
  | Script
  | GitVcsDriver.GitVcsDriver
  | Path.Path
  | Effect.Services<ReturnType<typeof createMergeFolder>>;

const failure = (message: string) => new MergeFailure({ code: "operation_failed", message });

/** Reaching the limit interrupts the work, which ends its child process. */
const limited = <A, E, R>(
  work: Effect.Effect<A, E, R>,
  limit: { readonly duration: Duration.Duration; readonly name: string },
) =>
  work.pipe(
    Effect.timeoutOrElse({
      duration: limit.duration,
      orElse: () =>
        Effect.fail(
          new RulesFailed({
            code: "timeout",
            lines: [`${limit.name} took longer than ${Duration.format(limit.duration)}.`],
          }),
        ),
    }),
  );

const allowedNow = (run: Run): Allowed =>
  run.status === "removing" ? { status: ["removing"] } : { step: ["rules"], status: ["running"] };

/** Only a shipped merge that waits can be rebuilt without a stop, and then because main moved. */
const wasMovedMain = ({ removal }: Run) =>
  removal?.from.step === "ship" && removal.from.status === "waiting";

const prepareArguments = ({ worktreePath, tag, pins }: Run) => [
  "--cwd",
  worktreePath,
  "--tag",
  tag,
  "--base-sha",
  pins.baseSha,
  "--upstream-sha",
  pins.upstreamSha,
  "--merge-base-sha",
  pins.mergeBaseSha,
];

/**
 * A file that was open before keeps the user's choices together with the inputs they were made on:
 * `reapply` compares those inputs with `pins` and reopens what moved. A file that is no longer open
 * is dropped. An interrupted rebuild that starts over gets the same result.
 */
const keepChoices = (before: ReadonlyArray<Item>, found: ReadonlyArray<Item>) => {
  const byPath = new Map(before.map((item) => [item.path, item]));
  return found.map((item): Item => {
    const known = byPath.get(item.path);
    if (known === undefined) return item;
    const choices = Struct.pick(known, [
      "inputs",
      "changes",
      "picks",
      "decision",
      "assigned",
      "draft",
      "locked",
      "revision",
    ]);
    return { ...item, ...choices };
  });
};

const make = Effect.gen(function* () {
  const services = yield* Effect.context<RulesServices>();
  const store = yield* RunStore;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fileSystem = yield* FileSystem.FileSystem;
  const { baseBranch } = yield* MergeConfig;
  const folder = yield* FolderModule;
  const cleanup = yield* CleanupModule;
  const decisions = yield* DecisionsModule;
  /** For work under `limited`, whose limit the driver's own 30 seconds would undercut. */
  const gitWithoutLimit = GitVcsDriver.GitVcsDriver.of({
    ...git,
    execute: Effect.fn("RulesModule.gitWithoutLimit")((input) =>
      git.execute({ ...input, timeoutMs: null }),
    ),
  });

  const log = (run: Run, text: string) => store.appendOutput(run.runId, "rules", `${text}\n`);

  const saveProgress = Effect.fn("RulesModule.saveProgress")(function* (
    run: Run,
    progress: Progress,
  ) {
    yield* store
      .change(run.runId, allowedNow(run), (current) => ({ ...current, progress }))
      .pipe(
        // A label that could not be saved is no reason to give up a merge that works.
        Effect.catchIf(
          (error) => error.code === "save_failed",
          () => store.report(run.runId, progress),
        ),
      );
    yield* log(run, progress.label);
  });

  const isSound = (run: Run) =>
    folder.validate(run).pipe(
      Effect.map((stop) => stop === null),
      Effect.orElseSucceed(() => false),
    );

  const readMerging = (run: Run) =>
    git
      .execute({
        operation: "RulesModule.isMerging",
        cwd: run.worktreePath,
        args: ["rev-parse", "--quiet", "--verify", "MERGE_HEAD"],
        allowNonZeroExit: true,
      })
      .pipe(
        Effect.mapError((error) => failure(error.message)),
        Effect.flatMap(({ exitCode, stderr }) =>
          exitCode === 0 || exitCode === 1
            ? Effect.succeed(exitCode === 0)
            : Effect.fail(failure(stderr.trim() || "Git could not read the merge folder.")),
        ),
      );

  const isMerging = (run: Run) => readMerging(run).pipe(Effect.orElseSucceed(() => false));

  /** A retry goes on from what is in the folder, so it is offered only where that can work. */
  const actionAfter = Effect.fn("RulesModule.actionAfter")(function* (run: Run, code: StopCode) {
    if (!(yield* isSound(run))) return "rebuild";
    if (code === "git") return (yield* isMerging(run)) ? "retry" : "rebuild";
    return code === "timeout" || code === "cancelled" || code === "tool" ? "retry" : "rebuild";
  });

  const stopWith = Effect.fn("RulesModule.stopWith")(function* (
    run: Run,
    stop: Pick<Stop, "code" | "lines" | "action">,
  ) {
    yield* log(run, stop.lines.join("\n"));
    return { stopped: { ...stop, step: "rules", hasOutput: true } } satisfies Outcome;
  });

  const gitUnavailable = {
    GitCommandError: (error: { readonly message: string }) => Effect.fail(failure(error.message)),
  };

  /** The names are free or the run's own when this is null. */
  const findForeignNames = Effect.fn("RulesModule.findForeignNames")(function* (run: Run) {
    return foreignNamesStop(run, yield* readMergeNames(run));
  });

  const readyFolder = Effect.fn("RulesModule.readyFolder")(function* (run: Run) {
    const exists = yield* fileSystem
      .exists(run.worktreePath)
      .pipe(Effect.mapError(() => failure("Could not look for the merge folder.")));
    if (exists) return (yield* findForeignNames(run)) ?? (yield* folder.validate(run));
    return yield* limited(createMergeFolder(run), {
      duration: FOLDER_LIMIT,
      name: "Making the merge folder",
    });
  });

  const prepare = Effect.fn("RulesModule.prepare")(function* (run: Run) {
    const items = new Map<string, Item>();
    const checks = new Map<string, Check>();
    let noted = 0;
    let label: string | undefined;

    const onEvent = Effect.fnUntraced(function* (event: ScriptEvent) {
      if (event._tag === "item") items.set(event.item.path, event.item);
      if (event._tag === "check") checks.set(event.check.id, event.check);
      if (event._tag === "noted") noted = event.count;
      if (event._tag !== "progress") return;
      const progress: Progress = Struct.omit(event, ["_tag"]);
      if (progress.label === label) return yield* store.report(run.runId, progress);
      label = progress.label;
      yield* saveProgress(run, progress);
    });

    const done = yield* limited(
      runTrackedScript({
        runId: run.runId,
        label: "prepare",
        command: "prepare",
        args: prepareArguments(run),
        onEvent,
      }),
      { duration: PREPARE_LIMIT, name: "Merging the release" },
    );
    return {
      items: [...items.values()],
      noted,
      ...(done.files === undefined ? {} : { files: done.files }),
      checks: { state: "not-run", results: [...checks.values()] },
    } satisfies Partial<Run>;
  });

  /** What the folder holds when the rules stop, so that a retry can tell a later edit from it. */
  const recordLeft = Effect.fn("RulesModule.recordLeft")(function* (run: Run) {
    if (!(yield* isMerging(run))) return;
    yield* KeptWork.recordLeft(run).pipe(
      Effect.timeoutOption(RECORD_LIMIT),
      Effect.catch((error) => Effect.logWarning("Could not record what the rules left", error)),
    );
  });

  /** A pending merge means that the rules ran here before, and they write over what they find. */
  const saveEdits = Effect.fn("RulesModule.saveEdits")(function* (run: Run) {
    // An unread answer is no "no": the rules would write over an edit.
    yield* readMerging(run).pipe(
      Effect.flatMap((merging) => (merging ? KeptWork.saveEdits(run) : Effect.void)),
      Effect.mapError(
        ({ message }) => new RulesFailed({ code: "tool", lines: message.split("\n") }),
      ),
    );
  });

  const applyRules = Effect.fn("RulesModule.applyRules")(function* (run: Run) {
    // First of all: the script's own first event takes about two seconds on Windows.
    yield* saveProgress(run, { label: "Preparing the merge folder" });
    const unusable = yield* readyFolder(run);
    if (unusable !== null) return { stopped: unusable };
    yield* saveEdits(run);
    return yield* prepare(run).pipe(Effect.onError(() => recordLeft(run)));
  });

  /**
   * The script names the files and `reapply` adds the changes inside them. The rules result is saved
   * first, and a failure here does not stop the step, because the result must not be lost.
   */
  const readChanges = Effect.fn("RulesModule.readChanges")(function* (
    current: Run,
    result: Partial<Run>,
  ) {
    const saved = yield* store.change(current.runId, allowedNow(current), (latest) => ({
      ...latest,
      ...result,
      progress: { label: CHANGES_LABEL },
    }));
    yield* log(current, CHANGES_LABEL);
    const reportFailure = (lines: ReadonlyArray<string>) =>
      log(current, [...lines, CHANGES_FAILED].join("\n")).pipe(
        Effect.andThen(KeptWork.note(current, [activityText.changesUnread()])),
      );
    // Without the marker a later rebuild still saves the folder, but carries nothing over.
    yield* KeptWork.readRules(saved).pipe(
      Effect.flatMap((rules) => KeptWork.finishRules(saved, { rules, carried: null })),
      Effect.catchTags({ MergeFailure: ({ message }) => log(current, message) }),
    );
    yield* limited(decisions.reapply(saved), {
      duration: REAPPLY_LIMIT,
      name: CHANGES_LABEL,
    }).pipe(
      Effect.catchTags({
        MergeFailure: ({ message }) => reportFailure([message]),
        RulesFailed: ({ lines }) => reportFailure(lines),
      }),
      Effect.catchDefect((defect) =>
        Effect.logWarning(CHANGES_FAILED, defect).pipe(Effect.andThen(reportFailure([]))),
      ),
    );
  });

  const run = Effect.fn("RulesModule.run")(function* (current: Run) {
    const stopWithAction = Effect.fnUntraced(function* ({
      code,
      lines,
    }: Pick<Stop, "code" | "lines">) {
      return yield* stopWith(current, { code, lines, action: yield* actionAfter(current, code) });
    });
    const result = yield* applyRules(current).pipe(
      Effect.catchTags({ ScriptFailed: stopWithAction, RulesFailed: stopWithAction }),
    );
    if ("stopped" in result) return result;
    yield* readChanges(current, result).pipe(Effect.onInterrupt(() => recordLeft(current)));
    // No patch: it would overwrite the items that `reapply` saved.
    return { next: "decide", status: "waiting" } satisfies Outcome;
  }, Effect.provideContext(services));

  const trackingRef = `refs/remotes/origin/${baseBranch}`;

  const fetchBase = Effect.fn("RulesModule.fetchBase")(function* (run: Run) {
    const fetched = yield* limited(
      gitWithoutLimit.execute({
        operation: "RulesModule.fetchBase",
        cwd: run.forkCheckoutPath,
        args: [
          "fetch",
          "--no-tags",
          "--no-recurse-submodules",
          "--no-write-fetch-head",
          "origin",
          `+refs/heads/${baseBranch}:${trackingRef}`,
        ],
        env: FETCH_ENVIRONMENT,
        allowNonZeroExit: true,
      }),
      { duration: FETCH_LIMIT, name: `Getting the newest ${baseBranch}` },
    );
    if (fetched.exitCode === 0) return;
    // Clients can read the lines, and a remote address may hold a token.
    const reason = fetched.stderr.replace(/\/\/[^/@\s]+@/g, "//");
    return yield* new RulesFailed({
      code: "git",
      lines: [
        ...reason.split(/\r?\n/).filter((line) => line.trim() !== ""),
        `Could not get the newest ${baseBranch}.`,
      ],
    });
  }, Effect.catchTags(gitUnavailable));

  /**
   * No merge commit is made in step `rules`, so one in the folder shows that an earlier rebuild
   * stopped before it removed anything.
   */
  const keptFinishedMerge = Effect.fn("RulesModule.keptFinishedMerge")(function* (run: Run) {
    if (run.removal?.from.step !== "rules") return false;
    return yield* git
      .execute({
        operation: "RulesModule.keptFinishedMerge",
        cwd: run.worktreePath,
        args: ["merge-base", "--is-ancestor", run.pins.upstreamSha, "HEAD"],
        allowNonZeroExit: true,
      })
      .pipe(
        Effect.map(({ exitCode }) => exitCode === 0),
        Effect.orElseSucceed(() => false),
      );
  });

  /**
   * False when origin refused and the old base will do, so that a rebuild after a stop also works
   * offline. When main moved, the old base would only end in the same place again.
   */
  const refreshBase = Effect.fn("RulesModule.refreshBase")(function* (run: Run) {
    const keepBase = (refused: RulesFailed) =>
      log(run, [...refused.lines, "The merge keeps its base."].join("\n")).pipe(Effect.as(false));
    const settleRefusal = Effect.fnUntraced(function* (refused: RulesFailed) {
      const needsNewBase = wasMovedMain(run) || (yield* keptFinishedMerge(run));
      return yield* needsNewBase ? Effect.fail(refused) : keepBase(refused);
    });
    return yield* fetchBase(run).pipe(
      Effect.as(true),
      Effect.catchTags({ RulesFailed: settleRefusal }),
    );
  });

  const readBase = Effect.fn("RulesModule.readBase")(function* (run: Run) {
    const read = yield* limited(
      gitWithoutLimit.execute({
        operation: "RulesModule.readBase",
        cwd: run.forkCheckoutPath,
        args: ["rev-parse", "--verify", `${trackingRef}^{commit}`],
      }),
      { duration: GIT_LIMIT, name: `Reading the newest ${baseBranch}` },
    );
    return read.stdout.trim();
  }, Effect.catchTags(gitUnavailable));

  const currentPins = Effect.fn("RulesModule.currentPins")(function* (run: Run) {
    yield* saveProgress(run, { label: `Looking for changes on ${baseBranch}` });
    if (!(yield* refreshBase(run))) return run.pins;
    const baseSha = yield* readBase(run);
    if (baseSha === run.pins.baseSha) return run.pins;
    const { upstreamSha } = run.pins;
    const mergeBaseSha = yield* limited(
      findMergeBase({ cwd: run.forkCheckoutPath, base: baseSha, target: upstreamSha }).pipe(
        Effect.provideService(GitVcsDriver.GitVcsDriver, gitWithoutLimit),
      ),
      { duration: GIT_LIMIT, name: "Comparing the histories" },
    );
    if (mergeBaseSha === null) {
      return yield* new RulesFailed({
        code: "git",
        lines: [`The release and the newest ${baseBranch} share no history here.`],
      });
    }
    return { baseSha, upstreamSha, mergeBaseSha } satisfies Pins;
  });

  /** A lockfile on the list is rebuilt with the choices. One that is not fits only git's merge. */
  const refitLockfile = Effect.fn("RulesModule.refitLockfile")(function* (
    run: Run,
    carried: ReadonlyArray<string>,
  ) {
    const isListed = run.items.some((item) => item.path === LOCKFILE_PATH);
    if (isListed || !carried.some(isManifest)) return null;
    const putBack = git
      .execute({
        operation: "RulesModule.refitLockfile",
        cwd: run.worktreePath,
        args: ["checkout-index", "--force", "--", LOCKFILE_PATH],
        allowNonZeroExit: true,
      })
      .pipe(Effect.mapError((error) => failure(error.message)));
    const rebuilt = runTrackedScript({
      runId: run.runId,
      label: "rebuild",
      command: "rebuild",
      args: ["--cwd", run.worktreePath, "--target-ref", run.pins.upstreamSha],
      onEvent: () => Effect.void,
    });
    return yield* limited(rebuilt, { duration: REAPPLY_LIMIT, name: REFIT_LABEL }).pipe(
      Effect.as(null),
      Effect.catchTags({
        ScriptFailed: ({ lines }) => {
          const text = activityText.notRebuilt(LOCKFILE_PATH, lines.join("\n"));
          return putBack.pipe(Effect.andThen(KeptWork.note(run, [text])), Effect.as(text));
        },
      }),
    );
  });

  /** Without the registry left behind, a changed package has no row, and trying again fails again. */
  const explainLockfile = Effect.fn("RulesModule.explainLockfile")(function* (
    run: Run,
    { branch, refusal }: { readonly branch: string; readonly refusal: string | null },
  ) {
    const refused = activityText.notRebuilt(LOCKFILE_PATH, LOCKFILE_SCOPE_REASON);
    if (refusal?.startsWith(refused)) {
      const text = activityText.unlistedLockfileNeedsRegistry(branch, run.worktreePath);
      return yield* KeptWork.note(run, [text]);
    }
    // `reapply` rebuilds a lockfile on the list and leaves only a line when it cannot.
    const { activity } = yield* store.get(run.runId);
    if (!activity.some(({ at, text }) => at >= run.updatedAt && text.startsWith(refused))) return;
    yield* KeptWork.note(run, [activityText.lockfileNeedsRegistry(branch, run.worktreePath)]);
  });

  const repeatRules = Effect.fn("RulesModule.repeatRules")(function* (current: Run) {
    // Everything that can refuse comes before the removal, so a refusal leaves the old folder whole.
    yield* KeptWork.requireSettled(current);
    yield* requireStoredFork(current.forkCheckoutPath);
    const pins = yield* currentPins(current);
    // Then the base contains the release: it was merged elsewhere. Closing removes the folder.
    if (pins.mergeBaseSha === pins.upstreamSha) {
      return { next: "land", status: "done", patch: { outside: true } } satisfies Outcome;
    }

    yield* saveProgress(current, { label: "Removing the old merge folder" });
    const removed = yield* cleanup.remove(current, "rebuild");
    if ("stopped" in removed) return removed;

    const afterRemoval = yield* store.get(current.runId);
    const result = yield* applyRules({ ...afterRemoval, step: "rules", pins });
    if ("stopped" in result) return result;
    const saved = yield* store.change(current.runId, allowedNow(current), (latest) => ({
      ...latest,
      ...result,
      pins,
      items: keepChoices(latest.items, result.items),
      // This rebuild reads the changes again, or stops.
      activity: latest.activity.filter(({ text }) => text !== activityText.changesUnread()),
      progress: { label: REAPPLY_LABEL },
    }));
    yield* log(current, REAPPLY_LABEL);
    const rules = yield* KeptWork.readRules(saved);
    // Before the choices, which rebuild the lockfile from the manifests in the folder.
    const carried = yield* KeptWork.carry(saved);
    yield* limited(decisions.reapply(saved), { duration: REAPPLY_LIMIT, name: REAPPLY_LABEL });
    if (carried !== null) {
      const refusal = yield* refitLockfile(saved, [...carried.files, ...carried.conflicts]);
      const left = yield* KeptWork.nameScriptFiles(saved);
      if (left.includes(SEAM_REGISTRY_PATH)) {
        yield* explainLockfile(saved, { branch: carried.branch, refusal });
      }
    }
    const settled = carried === null ? null : Struct.pick(carried, ["branch", "conflicts"]);
    yield* KeptWork.finishRules(saved, { rules, carried: settled });
    // No patch: it would overwrite the items that `reapply` saved.
    return { next: "decide", status: "waiting" } satisfies Outcome;
  });

  const rebuild = Effect.fn("RulesModule.rebuild")(function* (current: Run) {
    const stopWithRebuild = ({ code, lines }: Pick<Stop, "code" | "lines">) =>
      stopWith(current, { code, lines, action: "rebuild" });
    return yield* repeatRules(current).pipe(
      Effect.catchTags({
        ScriptFailed: stopWithRebuild,
        RulesFailed: stopWithRebuild,
        MergeFailure: ({ message }) =>
          stopWithRebuild({ code: "tool", lines: message.split("\n") }),
      }),
    );
  }, Effect.provideContext(services));

  return RulesModule.of({ run, rebuild });
});

export const layer = Layer.effect(RulesModule, make);
