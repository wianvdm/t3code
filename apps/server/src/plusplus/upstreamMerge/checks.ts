import * as NodeBuffer from "node:buffer";

import {
  type Check,
  type Checks,
  type Finding,
  type FixedFile,
  type ItemDecision,
  MergeFailure,
  type Progress,
  type Run,
  type Stop,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import type { ScriptEvent } from "@t3tools/contracts/plusplus/upstreamMergeScript";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { flow } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Struct from "effect/Struct";

import type { REBUILD_ADVICE as ScriptRebuildAdvice } from "../../../../../scripts/upstreamSync/mergeState.ts";
import { GitVcsDriver, type ProcessRunner } from "../facade.server.ts";
import {
  capFindings,
  type CheckEnd,
  type CheckId,
  type CheckServices,
  type CommandCheck,
  commandChecks,
  isDependencyPath,
  MAX_PARALLEL_CHECKS,
  queuedChecks,
  regenerateTranslations,
  runGit,
  type Subject,
} from "./checkList.ts";
import { commitMerge, readSubject, readUserCommit } from "./commit.ts";
import { ensureInstalled, isInstallSettled } from "./install.ts";
import { headChangesStop } from "./outsideMerge.ts";
import { isManifest, keepEditsUnderFix, withDueLockfile } from "./applyDecisions.ts";
import { loadItems, skippedIn } from "./itemContent.ts";
import {
  type Allowed,
  ChecksModule,
  DecisionsModule,
  type Outcome,
  RunStore,
  runTrackedScript,
  type Script,
  ScriptFailed,
} from "./modules.ts";

type ChecksServices = CheckServices | Script | DecisionsModule | ProcessRunner.ProcessRunner;

type Stage = "state" | "gates";

const STAGE_CHECKS: Readonly<Record<Stage, ReadonlyArray<CheckId>>> = {
  state: ["merge-state", "seam-refresh"],
  gates: [
    "projection-table-set",
    "replay-identity",
    "workflow",
    "identity-scan",
    "lockfile-scope",
    "i18n-overlay",
    "workflow-forge",
  ],
};
const STAGE_LIMITS: Readonly<Record<Stage, Duration.Duration>> = {
  state: Duration.minutes(15),
  gates: Duration.minutes(30),
};
/** The script's gates stage cannot leave a gate out, so its answer on this one is not used. */
const GATES_NEEDING_INSTALL: ReadonlySet<CheckId> = new Set<CheckId>(["i18n-overlay"]);
const NO_CHECKS: ReadonlySet<CheckId> = new Set();
const NEEDS_INSTALL: ReadonlySet<CheckId> = new Set<CheckId>([
  "i18n-regenerate",
  "check",
  "typecheck",
  "boundaries",
  "tests",
  "release-smoke",
  "persistence-compat",
]);
/**
 * These run one after the other: beside "Format, lint and types", which takes up to 16 GB, the test
 * browser cannot start on a 16 GB machine. The shortest comes first, so that a failure shows early.
 */
const HEAVY_CHECKS: ReadonlyArray<CheckId> = ["typecheck", "release-smoke", "check", "tests"];
const INSTALL_FAILED = "Not run: the dependencies could not be installed.";
const STATE_FAILED = "Not run: the merge state checks did not pass.";
// Only the type is shared: importing the script would load the TypeScript compiler into the server.
const REBUILD_ADVICE: typeof ScriptRebuildAdvice = "Rebuild the merge.";
const NO_RESULT = "The script ended without a result for this check.";
const TEMPORARY_SUFFIX = ".upstream-merge-tmp";
const CHECKING: Allowed = { step: ["checks"], status: ["running"] };

const currentTime = Effect.map(DateTime.now, DateTime.formatIso);

const operationFailed = (cause: { readonly message: string }) =>
  new MergeFailure({ code: "operation_failed", message: cause.message });

const isEnded = ({ state }: Check) => state !== "queued" && state !== "running";

const progressOf = (results: ReadonlyArray<Check>): Progress => {
  const running = results.filter((check) => check.state === "running").length;
  const label = running === 0 ? "Running checks" : `Running ${running} of ${results.length} checks`;
  return { label, done: results.filter(isEnded).length, total: results.length };
};

const requeued = (check: Check): Check =>
  check.state === "running"
    ? { id: check.id, label: check.label, state: "queued", findings: [] }
    : check;

const describeFinding = ({ path, line, message, commands = [] }: Finding) => {
  const place = [path, line].filter((part) => part !== undefined).join(":");
  return [place === "" ? message : `${place} ${message}`, ...commands].join("\n");
};

const appendFindings = Effect.fn("ChecksModule.appendFindings")(function* (
  run: Run,
  title: string,
  findings: ReadonlyArray<Finding>,
) {
  if (findings.length === 0) return;
  const store = yield* RunStore;
  const text = [`${title}:`, ...findings.map(describeFinding)].join("\n");
  yield* store.appendOutput(run.runId, "checks", `${text}\n`);
});

const saveCheck = Effect.fn("ChecksModule.saveCheck")(function* (
  run: Run,
  id: string,
  change: (check: Check) => Check,
) {
  const store = yield* RunStore;
  const saved = yield* store.change(run.runId, CHECKING, (current) => {
    const results = current.checks.results.map((check) =>
      check.id === id ? change(check) : check,
    );
    return { ...current, progress: progressOf(results), checks: { ...current.checks, results } };
  });
  return saved.checks.results.find((check) => check.id === id);
});

const startCheck = Effect.fn("ChecksModule.startCheck")(function* (run: Run, id: CheckId) {
  const startedAt = yield* currentTime;
  yield* saveCheck(run, id, ({ label }) => ({
    id,
    label,
    state: "running",
    startedAt,
    findings: [],
  }));
});

interface Ended extends CheckEnd {
  readonly startedAt?: string | undefined;
  readonly endedAt?: string | undefined;
}

const saveEnd = Effect.fn("ChecksModule.saveEnd")(function* (run: Run, id: CheckId, end: Ended) {
  const now = yield* currentTime;
  return yield* saveCheck(run, id, (check) => ({
    id,
    label: check.label,
    state: end.state,
    startedAt: end.startedAt ?? check.startedAt ?? now,
    endedAt: end.endedAt ?? now,
    findings: capFindings(end.findings),
  }));
});

const finishCheck = Effect.fn("ChecksModule.finishCheck")(function* (
  run: Run,
  id: CheckId,
  end: Ended,
) {
  const saved = yield* saveEnd(run, id, end);
  yield* appendFindings(run, saved?.label ?? id, end.findings);
});

interface Reported {
  readonly id: CheckId;
  readonly end: Ended;
}

/** Fails a check that has ended. Its findings are in the full output, so only the reason is added. */
const failEnded = Effect.fn("ChecksModule.failEnded")(function* (
  run: Run,
  { id, end }: Reported,
  message: string,
) {
  const findings = [{ message }, ...end.findings];
  const saved = yield* saveEnd(run, id, { ...end, state: "failed", findings });
  yield* appendFindings(run, saved?.label ?? id, [{ message }]);
});

const skippedFor = (reason: string): CheckEnd => ({
  state: "skipped",
  findings: [{ message: reason }],
});

const skipCheck = (run: Run, id: CheckId, reason: string) =>
  finishCheck(run, id, skippedFor(reason));

const failedWith = (message: string): CheckEnd => ({
  state: "failed",
  findings: [{ message }],
});

/** A check that could not run at all is a failed check, so the others still run. */
const runOne = <R>(run: Run, id: CheckId, work: Effect.Effect<CheckEnd, MergeFailure, R>) =>
  startCheck(run, id).pipe(
    Effect.andThen(work),
    Effect.catchTags({
      MergeFailure: (error) => Effect.succeed(failedWith(error.message)),
    }),
    Effect.tap((end) => finishCheck(run, id, end)),
  );

const installDependencies = (run: Run) =>
  ensureInstalled(run).pipe(
    Effect.map((result): CheckEnd =>
      result.state === "failed" ? result : { state: "passed", findings: [] },
    ),
  );

const stageArguments = (run: Run, stage: Stage) => [
  "--cwd",
  run.worktreePath,
  "--tag",
  run.tag,
  "--base-sha",
  run.pins.baseSha,
  "--upstream-sha",
  run.pins.upstreamSha,
  "--stage",
  stage,
];

const stageCheck = (stage: Stage, id: string | undefined) =>
  STAGE_CHECKS[stage].find((candidate) => candidate === id);

/** Runs one stage of the script and answers whether all its checks passed. */
const runStage = Effect.fn("ChecksModule.runStage")(function* (
  run: Run,
  stage: Stage,
  notInstalled = NO_CHECKS,
) {
  const waiting = new Set(STAGE_CHECKS[stage]);
  let passed = true;
  let last: Reported | undefined;
  const report = (id: CheckId, reported: Ended) => {
    const end = notInstalled.has(id) ? skippedFor(INSTALL_FAILED) : reported;
    waiting.delete(id);
    passed &&= end.state === "passed";
    last = { id, end };
    return finishCheck(run, id, end);
  };
  const startLabelled = (label: string) => {
    const id = stageCheck(stage, queuedChecks().find((check) => check.label === label)?.id);
    return id === undefined ? Effect.void : startCheck(run, id);
  };
  const onEvent = Effect.fnUntraced(function* (event: ScriptEvent) {
    if (event._tag === "progress") return yield* startLabelled(event.label);
    if (event._tag !== "check") return;
    const id = stageCheck(stage, event.check.id);
    const { state } = event.check;
    if (id === undefined || state === "queued" || state === "running") return;
    yield* report(id, { ...event.check, state });
  });
  const limit = STAGE_LIMITS[stage];
  const failure = yield* runTrackedScript({
    runId: run.runId,
    label: `verify ${stage}`,
    command: "verify",
    args: stageArguments(run, stage),
    onEvent,
  }).pipe(
    Effect.timeoutOrElse({
      duration: limit,
      orElse: () =>
        Effect.fail(
          new ScriptFailed({
            code: "timeout",
            lines: [`The script took longer than ${Duration.format(limit)}.`],
          }),
        ),
    }),
    Effect.as(Option.none<ReadonlyArray<string>>()),
    Effect.catchTags({ ScriptFailed: (failed) => Effect.succeedSome(failed.lines) }),
  );
  const message = Option.getOrElse(failure, () => []).join("\n") || NO_RESULT;
  // A script that breaks after its last result must not leave the stage green.
  if (Option.isSome(failure) && waiting.size === 0 && last !== undefined) {
    passed = false;
    yield* failEnded(run, last, message);
  }
  yield* Effect.forEach([...waiting], (id) => report(id, failedWith(message)), {
    discard: true,
  });
  return passed;
});

/** Answers whether it changed the tree, which the state stage then has to see. */
const regenerate = Effect.fn("ChecksModule.regenerate")(function* (run: Run) {
  yield* startCheck(run, "i18n-regenerate");
  const end = yield* regenerateTranslations(run).pipe(
    Effect.catchTags({
      MergeFailure: (error) => Effect.succeed({ ...failedWith(error.message), changed: false }),
    }),
  );
  yield* finishCheck(run, "i18n-regenerate", end);
  return end.changed;
});

interface MergeState {
  readonly merged: boolean;
  /** Set when nothing but a rebuild can give the merge its missing files back. */
  readonly stopped?: Stop;
}

interface Prepared extends MergeState {
  readonly installed: boolean;
}

const checkMergeState = Effect.fn("ChecksModule.checkMergeState")(function* (run: Run) {
  if (yield* runStage(run, "state")) return { merged: true } satisfies MergeState;
  const store = yield* RunStore;
  const { checks } = yield* store.get(run.runId);
  const lines = checks.results
    .filter(({ id, state }) => id === "merge-state" && state === "failed")
    .flatMap(({ findings }) => findings.map(({ message }) => message))
    .filter((message) => message.endsWith(REBUILD_ADVICE));
  if (lines.length === 0) return { merged: false } satisfies MergeState;
  const stopped: Stop = {
    step: "checks",
    code: "git",
    lines,
    action: "rebuild",
    hasOutput: true,
  };
  return { merged: false, stopped } satisfies MergeState;
});

/** Everything that may write in the folder, one after the other. */
const prepare = Effect.fn("ChecksModule.prepare")(function* (run: Run) {
  const install = yield* runOne(run, "install", installDependencies(run));
  const installed = install.state === "passed";
  const state = yield* checkMergeState(run);
  const prepared: Prepared = { installed, ...state };
  if (state.stopped !== undefined) return prepared;
  if (!installed) {
    yield* skipCheck(run, "i18n-regenerate", INSTALL_FAILED);
    return prepared;
  }
  if (!(yield* regenerate(run))) return prepared;
  return { installed, ...(yield* checkMergeState(run)) } satisfies Prepared;
});

const gates = (run: Run, { installed, merged }: Prepared) => {
  const notInstalled = installed ? NO_CHECKS : GATES_NEEDING_INSTALL;
  if (merged) return Effect.asVoid(runStage(run, "gates", notInstalled));
  return Effect.forEach(STAGE_CHECKS.gates, (id) => skipCheck(run, id, STATE_FAILED), {
    discard: true,
  });
};

interface Judged {
  readonly subject: Subject;
  readonly prepared: Prepared;
}

/** The checks that only read the folder, at most `MAX_PARALLEL_CHECKS` and one heavy one at once. */
const judge = Effect.fn("ChecksModule.judge")(function* (run: Run, judged: Judged) {
  const commands = commandChecks(run, judged.subject);
  const judgeOne = ({ id, run: work }: CommandCheck) =>
    !judged.prepared.installed && NEEDS_INSTALL.has(id)
      ? skipCheck(run, id, INSTALL_FAILED)
      : runOne(run, id, work);
  const heavy = HEAVY_CHECKS.flatMap((id) => commands.filter((command) => command.id === id));
  const light = commands.filter(({ id }) => !HEAVY_CHECKS.includes(id));
  // One member, so that a heavy check that waits takes no place from a light one.
  const heavyLane = Effect.forEach(heavy, judgeOne, { discard: true });
  yield* Effect.all([gates(run, judged.prepared), heavyLane, ...light.map(judgeOne)], {
    concurrency: MAX_PARALLEL_CHECKS,
    discard: true,
  });
});

const countFixed = (
  before: Run["checks"],
  results: ReadonlyArray<Check>,
  fixedBy: "you" | "ai" | undefined,
): Checks["fixed"] => {
  if (fixedBy === undefined) return before.fixed;
  const failedBefore = new Set(
    before.results.filter((check) => check.state === "failed").map((check) => check.id),
  );
  const fixed = results.filter(
    (check) => check.state === "passed" && failedBefore.has(check.id),
  ).length;
  const counts = before.fixed ?? { you: 0, ai: 0 };
  return { ...counts, [fixedBy]: counts[fixedBy] + fixed };
};

const savePass = Effect.fn("ChecksModule.savePass")(function* (run: Run) {
  const store = yield* RunStore;
  const results = queuedChecks();
  yield* store.change(run.runId, CHECKING, (current) => ({
    ...current,
    progress: progressOf(results),
    checks: { ...current.checks, state: "running", results },
  }));
});

/** A cancelled pass must not look like one that still runs. */
const putBack = Effect.fn("ChecksModule.putBack")(function* (run: Run) {
  const store = yield* RunStore;
  yield* store
    .change(run.runId, CHECKING, (current) => ({
      ...current,
      checks: {
        ...current.checks,
        state: "not-run",
        results: current.checks.results.map(requeued),
      },
    }))
    .pipe(
      Effect.catch((error) => Effect.logWarning("Upstream merge could not reset checks", error)),
    );
});

const runPass = Effect.fn("ChecksModule.runPass")(function* (run: Run, subject: Subject) {
  yield* savePass(run);
  const prepared = yield* prepare(run);
  if (prepared.stopped !== undefined) return prepared.stopped;
  yield* judge(run, { subject, prepared });
});

const runChecks = Effect.fn("ChecksModule.run")(function* (
  run: Run,
  fixedBy: "you" | "ai" | undefined,
) {
  const store = yield* RunStore;
  const decisions = yield* DecisionsModule;
  const refusal = yield* readUserCommit(run);
  if (refusal !== null) return refusal;
  const settled = yield* decisions.settleFromFolder(run);
  const locked = yield* decisions.lock(settled, "all");
  const subject = yield* readSubject(locked);
  if (typeof subject !== "string") return subject;

  const stopped = yield* runPass(locked, subject).pipe(Effect.onError(() => putBack(locked)));
  if (stopped !== undefined) return { stopped } satisfies Outcome;

  const { checks } = yield* store.get(run.runId);
  const passed = checks.results.every(
    (check) => check.state === "passed" || check.state === "skipped",
  );
  const fixed = countFixed(run.checks, checks.results, fixedBy);
  return {
    next: "checks",
    status: "waiting",
    patch: {
      checks: {
        state: passed ? "passed" : "failed",
        results: checks.results,
        ...(fixed === undefined ? {} : { fixed }),
      },
    },
  } satisfies Outcome;
});

const install = Effect.fn("ChecksModule.install")(function* (run: Run) {
  if (!isInstallSettled(run)) return run;
  const store = yield* RunStore;
  const result = yield* ensureInstalled(run);
  if (result.state === "failed") yield* appendFindings(run, "Install", result.findings);
  return yield* store.get(run.runId);
});

const refused = (file: string, reason: string) =>
  new MergeFailure({ code: "invalid_state", message: `${file} ${reason}` });

const knownPaths = ({ items, checks, ship }: Run): ReadonlySet<string> => {
  const reported = [...checks.results, ...(ship?.requiredChecks ?? [])];
  const found = reported.flatMap(({ findings }) => findings.flatMap(({ path }) => path ?? []));
  return new Set([...items.map((item) => item.path), ...found]);
};

/** A colon names a drive or a stream, and Windows drops trailing dots and spaces. */
const isPlainPath = (file: string) =>
  !file.includes(":") &&
  file.split(/[\\/]/).every((segment) => {
    const name = segment.replace(/[. ]+$/, "").toLowerCase();
    return name !== "" && name !== ".git" && name !== "git~1";
  });

const exists = Effect.fn("ChecksModule.exists")(function* (target: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.stat(target).pipe(
    Effect.asSome,
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeedNone,
    ),
    Effect.mapError(operationFailed),
  );
});

// Reading a link fails for everything that is not one, also when the link leads nowhere.
const isLink = Effect.fn("ChecksModule.isLink")(function* (target: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readLink(target).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
});

const nearestExisting = Effect.fn("ChecksModule.nearestExisting")(function* (folder: string) {
  const path = yield* Path.Path;
  let candidate = folder;
  // A link that leads nowhere counts as there, so resolving it fails before anything is written.
  while (Option.isNone(yield* exists(candidate)) && !(yield* isLink(candidate))) {
    candidate = path.dirname(candidate);
  }
  return candidate;
});

/** Links are followed, so a parent that leads out of the folder is caught. */
const requireInside = Effect.fn("ChecksModule.requireInside")(function* (run: Run, file: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const parent = yield* nearestExisting(path.dirname(path.join(run.worktreePath, file)));
  const real = yield* fs
    .realPath(parent)
    .pipe(Effect.mapError(() => refused(file, "leads through a broken link.")));
  const root = yield* fs.realPath(run.worktreePath).pipe(Effect.mapError(operationFailed));
  const relative = path.relative(root, real);
  if (path.isAbsolute(relative) || !(relative === "" || isPlainPath(relative))) {
    return yield* refused(file, "leads outside the merge folder.");
  }
  if (isDependencyPath(relative)) return yield* refused(file, "leads into installed packages.");
  const info = yield* exists(parent);
  if (Option.exists(info, ({ type }) => type !== "Directory")) {
    return yield* refused(file, "is below something that is not a folder.");
  }
});

/** Writing must reach no other name of the file, as in pnpm's store. */
const requireOwnFile = Effect.fn("ChecksModule.requireOwnFile")(function* (run: Run, file: string) {
  const path = yield* Path.Path;
  const target = path.join(run.worktreePath, file);
  if (yield* isLink(target)) return yield* refused(file, "is a link.");
  const info = yield* exists(target);
  if (Option.isNone(info)) return;
  if (info.value.type !== "File") return yield* refused(file, "is not a file.");
  if (Option.exists(info.value.nlink, (names) => names > 1)) {
    return yield* refused(file, "shares its content with another file.");
  }
});

/** Whether git ignores the path. A tracked file never counts. */
const isIgnored = Effect.fn("ChecksModule.isIgnored")(function* (run: Run, file: string) {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const ask = (args: ReadonlyArray<string>) =>
    driver
      .execute({
        operation: "ChecksModule.isIgnored",
        cwd: run.worktreePath,
        args,
        allowNonZeroExit: true,
      })
      .pipe(Effect.mapError(operationFailed));
  const tracked = yield* ask(["--literal-pathspecs", "ls-files", "-z", "--", file]);
  if (tracked.stdout !== "") return false;
  // `check-ignore` cannot take paths literally, and reads `[id].ts` as a pattern over the index.
  const { exitCode, stderr } = yield* ask(["check-ignore", "--no-index", "-q", "--", file]);
  if (exitCode === 0) return true;
  if (exitCode === 1) return false;
  return yield* operationFailed({ message: stderr.trim() });
});

const requireWritable = Effect.fn("ChecksModule.requireWritable")(function* (
  run: Run,
  file: string,
) {
  if (!knownPaths(run).has(file)) return yield* refused(file, "is not a file of this merge.");
  if (!isPlainPath(file)) return yield* refused(file, "is not a path inside the merge folder.");
  if (isDependencyPath(file)) return yield* refused(file, "is a file of an installed package.");
  yield* requireInside(run, file);
  yield* requireOwnFile(run, file);
  if (yield* isIgnored(run, file)) return yield* refused(file, "is ignored by git.");
});

/** Staging a path settles its conflict, so saving it as it was may not. */
const requireSettled = Effect.fn("ChecksModule.requireSettled")(function* (
  run: Run,
  files: ReadonlyArray<FixedFile>,
) {
  const listed = yield* runGit({
    cwd: run.worktreePath,
    args: ["diff", "--name-only", "--diff-filter=U", "-z"],
  });
  const unmerged = new Set(listed.stdout.split("\0"));
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const file of files.filter((fix) => unmerged.has(fix.path))) {
    const target = path.join(run.worktreePath, file.path);
    if (Option.isNone(yield* exists(target))) continue;
    const text = yield* fs.readFileString(target).pipe(Effect.mapError(operationFailed));
    if (text !== file.text) continue;
    return yield* refused(
      file.path,
      "is still in conflict and was not changed. Change it, or run git add on it in the merge folder to keep it as it is.",
    );
  }
});

const requireUtf8 = Effect.fn("ChecksModule.requireUtf8")(function* (run: Run, fix: FixedFile) {
  const encoded = new TextEncoder().encode(fix.text);
  const decoded = new TextDecoder("utf-8", { ignoreBOM: true }).decode(encoded);
  if (decoded !== fix.text) {
    return yield* refused(fix.path, "contains text that UTF-8 cannot carry.");
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const target = path.join(run.worktreePath, fix.path);
  if (Option.isNone(yield* exists(target))) return;
  const bytes = yield* fs.readFile(target).pipe(Effect.mapError(operationFailed));
  if (!NodeBuffer.isUtf8(bytes)) {
    return yield* refused(fix.path, "is not valid UTF-8; edit it outside the app.");
  }
});

const writeFix = Effect.fn("ChecksModule.writeFix")(function* (run: Run, fix: FixedFile) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const target = path.join(run.worktreePath, fix.path);
  // One fixed name, so repeating a fix that was cut off removes what it left.
  const temporary = `${target}${TEMPORARY_SUFFIX}`;
  const info = yield* exists(target);
  const remove = fs.remove(temporary, { force: true });
  // Renaming over the target changes no file another name may still point to.
  const replace = Effect.gen(function* () {
    yield* fs.makeDirectory(path.dirname(target), { recursive: true });
    yield* remove;
    yield* fs.writeFileString(temporary, fix.text, { flag: "wx" });
    if (Option.isSome(info)) yield* fs.chmod(temporary, info.value.mode & 0o777);
    yield* fs.rename(temporary, target);
  });
  yield* replace.pipe(
    Effect.onError(() => Effect.ignore(remove)),
    Effect.mapError(operationFailed),
  );
});

const stage = (run: Run, paths: ReadonlyArray<string>) =>
  runGit({
    cwd: run.worktreePath,
    // `--force` for a tracked file in an ignored folder; ignored files are refused before this.
    args: ["--literal-pathspecs", "add", "--force", "--", ...paths],
  });

/** What the run holds wins over the folder later, so a fix has to become every decided item's result. */
const storeResults = Effect.fn("ChecksModule.storeResults")(function* (
  run: Run,
  files: ReadonlyArray<FixedFile>,
) {
  const store = yield* RunStore;
  const texts = new Map(files.map((fix) => [fix.path, fix.text]));
  const decided = run.items.filter((item) => item.decision !== undefined && texts.has(item.path));
  const results = new Map<string, Pick<ItemDecision, "result" | "skipped">>();
  for (const loaded of yield* loadItems(run, decided)) {
    const { path } = loaded.item;
    const bytes = new TextEncoder().encode(texts.get(path));
    const result = yield* store.putBlob(run.runId, bytes);
    const skipped = skippedIn(loaded, bytes);
    results.set(path, { result, ...(skipped === undefined ? {} : { skipped }) });
  }
  return results;
});

const saveFix = Effect.fn("ChecksModule.saveFix")(function* (
  run: Run,
  files: ReadonlyArray<FixedFile>,
) {
  if (files.length === 0) return run;
  const refusal = yield* readUserCommit(run);
  if (refusal !== null) {
    const message = refusal.stopped.lines.join(" ");
    return yield* new MergeFailure({ code: "stale", message });
  }
  for (const file of files) {
    yield* requireWritable(run, file.path);
    yield* requireUtf8(run, file);
  }
  yield* requireSettled(run, files);
  // Before the save too: after a cut, the next lock writes the fix over the edit.
  yield* keepEditsUnderFix(run, files);
  const results = yield* storeResults(run, files);
  const at = yield* currentTime;
  const store = yield* RunStore;
  const allowed = { step: [run.step], status: [run.status] };
  const due = files.some((file) => isManifest(file.path))
    ? withDueLockfile
    : (items: Run["items"]) => items;
  // Saved before anything is written: after a cut, the next lock writes these results back.
  const saved = yield* store.change(run.runId, allowed, (current) => ({
    ...current,
    // Passed checks judged the tree before this fix, which may stay if the writing is cut off.
    // Failed ones stay failed, because only that lets the user save the fix again.
    checks: {
      ...current.checks,
      state: current.checks.state === "passed" ? "not-run" : current.checks.state,
    },
    items: due(
      current.items.map((item) => {
        const fixed = results.get(item.path);
        if (fixed === undefined) return item;
        const decision: ItemDecision = { by: "you", choice: "custom", at, ...fixed };
        const kept = item.assigned === "ai" ? Struct.omit(item, ["assigned"]) : item;
        return { ...kept, decision, revision: item.revision + 1 };
      }),
    ),
  }));
  for (const file of files) yield* writeFix(run, file);
  yield* stage(
    run,
    files.map((file) => file.path),
  );
  return saved;
});

const commit = Effect.fn("ChecksModule.commit")(function* (run: Run) {
  // `commitMerge` guards a recorded commit. One it has yet to record may be AI's.
  const stopped = run.commit === undefined ? yield* headChangesStop(run) : null;
  if (stopped !== null) return { stopped } satisfies Outcome;
  return yield* commitMerge(run);
});

const make = Effect.gen(function* () {
  const services = yield* Effect.context<ChecksServices>();
  return ChecksModule.of({
    install: flow(install, Effect.provideContext(services)),
    run: flow(runChecks, Effect.provideContext(services)),
    saveFix: flow(saveFix, Effect.provideContext(services)),
    commit: flow(commit, Effect.provideContext(services)),
  });
});

export const layer = Layer.effect(ChecksModule, make);
