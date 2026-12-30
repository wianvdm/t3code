// oxlint-disable effecttsgo/node-builtin-import -- Windows folder identity requires bigint file ids.
import * as NodeFS from "node:fs";

import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  MergeFailure,
  type RemovalReason,
  type Run,
  type Stop,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import { activityText } from "@t3tools/plusplus/upstreamMergeActivity";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as SynchronizedRef from "effect/SynchronizedRef";

import { ProjectService } from "../facade.ts";
import { GitVcsDriver, ProcessRunner } from "../facade.server.ts";
import * as KeptWork from "./keptWork.ts";
import * as Leftovers from "./leftovers.ts";
import { MergeConfig } from "./mergeConfig.ts";
import { findOwnFolder } from "./folder.ts";
import { DELETE_SET_ASIDE_FOLDER } from "./folderDelete.ts";
import { holdReadsDuring } from "./folderReads.ts";
import { foreignNamesStop, readMergeNames } from "./setup.ts";
import { CleanupModule, type Leftover, type Loss, type Outcome, RunStore } from "./modules.ts";

const TURN_LIMIT_MS = 60_000;
const STATUS_OUTPUT_MAX_BYTES = 64 * 1024 * 1024;
const FOREGROUND_WORKER_TIMEOUT = Duration.minutes(15);
const RENAME_RETRY = Schedule.spaced("50 millis").pipe(Schedule.upTo({ duration: "5 seconds" }));
/** For an attempt that checks or saves the whole folder first, which is heavy. */
const CHECKED_RETRY = Schedule.spaced("1 second").pipe(Schedule.upTo({ duration: "5 seconds" }));
/** What Windows answers while a program runs in the folder or has a file of it open. */
const HELD_CODES: ReadonlySet<string> = new Set(["EBUSY", "EPERM", "EACCES"]);
/** How long a rename waits for whoever holds the folder. Two of the app's own long reads fit in. */
export const HeldFolderLimit = Context.Reference<Duration.Input>(
  "t3/plusplus/upstreamMerge/cleanup/HeldFolderLimit",
  { defaultValue: () => "60 seconds" },
);
const BARE_WORKER_ASIDE = /^\.removing-[a-zA-Z0-9]{6}$/u;
const RUN_ASIDE = /^\.removing-[a-zA-Z0-9_-]+$/u;
const CONDEMNED_ASIDE = /^\.removing-[a-zA-Z0-9_-]+(?:\.removing-[a-zA-Z0-9]{6})+$/u;
/** The same run under every name that earlier builds gave its folder. */
const NESTED_ASIDE = /(\.removing-[a-zA-Z0-9_-]+)(?:\.removing-[a-zA-Z0-9]{6})+$/u;
const UNDELETED_CHECK_INTERVAL = "5 seconds";
const FOLDER_IDENTITY_FILE = "upstream-merge-folder-identity";
/** Names the folder a rebuild is about to rename. In the git dir of that folder. */
const REBUILD_FILE = "upstream-merge-rebuild";
/** A folder with this name still has to be compared, so no clean-up may match it. */
const REBUILDING = ".rebuilding-";
/** The same for a close, until it has looked at the renamed folder. */
const CLOSING = ".closing-";

/** Where a check looks: a renamed folder is a `Place`, so that git finds its worktree. */
type WorkPlace = KeptWork.Place | string;
const pathOf = (place: WorkPlace) => (typeof place === "string" ? place : place.workTree);
const gitEnvOf = (place: WorkPlace): Readonly<Record<string, string>> =>
  typeof place === "string" ? {} : { GIT_DIR: place.gitDir, GIT_WORK_TREE: place.workTree };

const FolderIdentity = Schema.Struct({
  device: Schema.String,
  fileId: Schema.String.check(Schema.isPattern(/^[1-9]\d*$/u)),
  createdAtNs: Schema.String.check(Schema.isPattern(/^-?\d+$/u)),
});
type FolderIdentity = typeof FolderIdentity.Type;
const FolderIdentityJson = Schema.fromJsonString(FolderIdentity);
const RebuildRecord = Schema.fromJsonString(
  Schema.Struct({ name: Schema.String, folder: FolderIdentity }),
);
const encodeRebuildRecord = Schema.encodeSync(RebuildRecord);
const decodeRebuildRecord = Schema.decodeUnknownOption(RebuildRecord);
const encodeFolderIdentity = Schema.encodeSync(FolderIdentityJson);
const decodeFolderIdentity = Schema.decodeUnknownOption(FolderIdentityJson);

const isMissing = (cause: unknown) =>
  typeof cause === "object" &&
  cause !== null &&
  "code" in cause &&
  (cause.code === "ENOENT" || cause.code === "ENOTDIR");

const missingAsNull = <A>(read: () => A): A | null => {
  try {
    return read();
  } catch (cause) {
    if (isMissing(cause)) return null;
    throw cause;
  }
};

const isHeld = (error: PlatformError.PlatformError) => {
  const code = (error.reason.cause as NodeJS.ErrnoException | undefined)?.code;
  return code !== undefined && HELD_CODES.has(code);
};

const lstat = (target: string) => missingAsNull(() => NodeFS.lstatSync(target));

const folderIdentity = (
  target: string,
  readStat: (target: string) => NodeFS.BigIntStats,
): FolderIdentity | null => {
  if (lstat(target)?.isSymbolicLink() === true) return null;
  const stats = missingAsNull(() => readStat(target));
  if (stats === null || !stats.isDirectory() || stats.ino === 0n) return null;
  return {
    device: stats.dev.toString(),
    fileId: stats.ino.toString(),
    createdAtNs: stats.birthtimeNs.toString(),
  };
};

export const readFolderIdentity = (
  target: string,
  readStat: (target: string) => NodeFS.BigIntStats = (value) =>
    NodeFS.statSync(value, { bigint: true }),
): FolderIdentity | null => {
  try {
    return folderIdentity(target, readStat);
  } catch {
    return null;
  }
};

const readRecordedIdentity = (target: string): FolderIdentity | null => {
  const text = missingAsNull(() => NodeFS.readFileSync(target, "utf8"));
  if (text === null) return null;
  const decoded = decodeFolderIdentity(text);
  return Option.isSome(decoded) ? decoded.value : null;
};

const workerAsideNames = (parent: string, base: string) => {
  const prefix = `${base}.removing-`;
  return missingAsNull(() =>
    NodeFS.readdirSync(parent).filter(
      (name) => name.startsWith(prefix) && BARE_WORKER_ASIDE.test(name.slice(base.length)),
    ),
  );
};

const readGitDirTarget = (source: string) => {
  const contents = missingAsNull(() => NodeFS.readFileSync(source, "utf8"));
  if (contents === null || !contents.startsWith("gitdir: ")) return null;
  return contents.slice("gitdir: ".length).replace(/[\r\n]+$/u, "") || null;
};

const sameIdentity = (left: FolderIdentity, right: FolderIdentity) =>
  left.device === right.device &&
  left.fileId === right.fileId &&
  left.createdAtNs === right.createdAtNs;

class StageFailure extends Schema.TaggedError<StageFailure>()("StageFailure", {
  code: Schema.Literals(["folder", "git", "ai", "timeout"]),
  lines: Schema.Array(Schema.String),
  lockedPath: Schema.optionalKey(Schema.String),
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

const stageFailure = (
  code: StageFailure["code"],
  lines: ReadonlyArray<string>,
  lockedPath?: string,
) => new StageFailure({ code, lines, ...(lockedPath === undefined ? {} : { lockedPath }) });

const causedFailure = (cause: unknown, failure: StageFailure) =>
  new StageFailure({
    code: failure.code,
    lines: failure.lines,
    ...(failure.lockedPath === undefined ? {} : { lockedPath: failure.lockedPath }),
    cause,
  });

const explained = (failure: StageFailure, lines: ReadonlyArray<string>) =>
  causedFailure(
    failure,
    stageFailure(failure.code, [...failure.lines, ...lines], failure.lockedPath),
  );

const operationFailed = (message: string) =>
  new MergeFailure({ code: "operation_failed", message });

const sameStrings = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  left.length === right.length && left.every((value, index) => value === right[index]);

const sameLoss = (left: Loss, right: Loss) =>
  left.realFiles.count === right.realFiles.count &&
  sameStrings(left.realFiles.paths, right.realFiles.paths) &&
  sameStrings(left.commits, right.commits);

const canRemove = (loss: Loss, confirmed: Loss | undefined) =>
  (loss.realFiles.count === 0 && loss.commits.length === 0) ||
  (confirmed !== undefined && sameLoss(loss, confirmed));

const stopAt = (run: Run, failure: StageFailure): Outcome => ({
  stopped: {
    step: run.step,
    code: failure.code,
    lines: [...failure.lines],
    action: "retry",
    hasOutput: false,
  } satisfies Stop,
});

const errorLines = (cause: unknown) => {
  const lines: string[] = [];
  let current = cause;
  for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth++) {
    const message =
      typeof current === "object" && "message" in current
        ? String(current.message)
        : String(current);
    lines.push(
      ...message
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter((line) => line !== "" && !line.startsWith("at ")),
    );
    current =
      typeof current === "object" && "cause" in current ? (current.cause as unknown) : undefined;
  }
  return [...new Set(lines)];
};

const errorText = (cause: unknown) => errorLines(cause).join("\n") || String(cause);

const outputLines = (output: { readonly stdout: string; readonly stderr: string }) => {
  const lines = `${output.stderr}\n${output.stdout}`
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const diagnostics = lines.filter((line) => /^(?:fatal:|error:|[a-zA-Z]*Error:)/u.test(line));
  if (diagnostics.length > 0) return diagnostics;
  return lines.length > 0 ? lines : ["Git did not complete successfully."];
};

const SYSTEM_ERROR_PATH = /\b(?:EBUSY|EPERM|EACCES)\b[^\r\n]*?'((?:[a-zA-Z]:[\\/]|\\\\|\/)[^']*)'/u;
const QUOTED_ABSOLUTE_PATH = /'((?:[a-zA-Z]:[\\/]|\\\\|\/)[^']*)'/gu;

const quotedPath = (text: string) => {
  const systemPath = SYSTEM_ERROR_PATH.exec(text)?.[1];
  if (systemPath !== undefined) return systemPath;
  return [...text.matchAll(QUOTED_ABSOLUTE_PATH)][0]?.[1];
};

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const runner = yield* ProcessRunner.ProcessRunner;
  const store = yield* RunStore;
  const config = yield* MergeConfig;
  const projects = yield* ProjectService.ProjectService;
  const executablePath = yield* HostProcess.ExecutablePath;
  const isExecutable = yield* HostProcess.IsExecutable;
  const environment = yield* HostProcess.Environment;
  const leftovers = yield* Leftovers.make;
  const context = yield* Effect.context<
    GitVcsDriver.GitVcsDriver | FileSystem.FileSystem | Path.Path | RunStore
  >();
  const scope = yield* Effect.scope;
  const heldFolderLimit = yield* HeldFolderLimit;
  const deletionPermit = yield* Semaphore.make(1);
  const deleting = yield* Ref.make<ReadonlySet<string>>(new Set());
  const undeleted = yield* SynchronizedRef.make<ReadonlyMap<string, string>>(new Map());
  const entry = yield* path
    .fromFileUrl(
      new URL(import.meta.url.endsWith(".ts") ? "../../bin.ts" : "./bin.mjs", import.meta.url),
    )
    .pipe(Effect.orDie);

  const samePath = (left: string, right: string) => {
    const normalizedLeft = path.resolve(left);
    const normalizedRight = path.resolve(right);
    return path.sep === "\\"
      ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
      : normalizedLeft === normalizedRight;
  };

  // Inline helpers share the spans of inspect, remove, clear and resumeDeletes.
  const pathExists = Effect.fnUntraced(
    function* (target: string) {
      if (yield* fileSystem.exists(target)) return true;
      return Option.isSome(yield* fileSystem.readLink(target).pipe(Effect.option));
    },
    Effect.mapError((cause: unknown) =>
      causedFailure(
        cause,
        stageFailure("folder", [`Could not inspect a merge path: ${errorText(cause)}`]),
      ),
    ),
  );

  const execute = Effect.fnUntraced(function* (
    folder: Leftovers.MergeFolder,
    args: ReadonlyArray<string>,
    writesSharedConfig = false,
  ): Effect.fn.Return<GitVcsDriver.ExecuteGitResult, StageFailure> {
    return yield* git
      .execute({
        operation: "CleanupModule.remove",
        cwd: folder.checkout,
        args,
        allowNonZeroExit: true,
        writesSharedConfig,
      })
      .pipe(
        Effect.mapError((cause) => causedFailure(cause, stageFailure("git", errorLines(cause)))),
      );
  });

  const refExists = Effect.fnUntraced(function* (
    folder: Leftovers.MergeFolder,
    ref: string,
  ): Effect.fn.Return<boolean, StageFailure> {
    const result = yield* execute(folder, ["show-ref", "--verify", "--quiet", ref]);
    if (result.exitCode === 0) return true;
    if (result.exitCode === 1) return false;
    return yield* stageFailure("git", outputLines(result));
  });

  const runWorker = Effect.fn("CleanupModule.runWorker")(function* (
    command: string,
    target: string,
    timeout: Duration.Duration,
  ): Effect.fn.Return<void, StageFailure> {
    const result = yield* runner
      .run({
        command: executablePath,
        args: [...(isExecutable ? [] : [entry]), command, target],
        cwd: path.dirname(target),
        env: { ...environment, ELECTRON_RUN_AS_NODE: "1" },
        timeout,
        maxOutputBytes: 64 * 1024,
        outputMode: "truncate",
      })
      .pipe(
        Effect.mapError((cause) =>
          causedFailure(
            cause,
            stageFailure(
              cause._tag === "ProcessTimeoutError" ? "timeout" : "folder",
              cause._tag === "ProcessTimeoutError"
                ? [`Removing '${target}' timed out after 15 minutes. Retry to finish it.`]
                : errorLines(cause),
              cause._tag === "ProcessTimeoutError"
                ? target
                : (quotedPath(errorText(cause)) ?? target),
            ),
          ),
        ),
      );
    if (result.code === 0) return;
    const lines =
      `${result.stderr}${result.stdout}`.trim() === ""
        ? [`The process that deletes '${target}' ended with code ${result.code}.`]
        : outputLines(result);
    return yield* stageFailure("folder", lines, quotedPath(lines.join("\n")) ?? target);
  });

  /** Puts everything back when it cannot finish, which a live worktree needs. */
  const removeWithWorker = (target: string, timeout: Duration.Duration) =>
    runWorker("__remove-worktree-contents", target, timeout);

  const removeWithWorkerAndWait = (target: string, timeout: Duration.Duration) =>
    Effect.uninterruptible(
      removeWithWorker(target, timeout).pipe(
        Effect.forkIn(scope, { startImmediately: true }),
        Effect.flatMap((fiber) => Fiber.join(fiber)),
      ),
    );

  const deletionKey = (target: string) => {
    const resolved = path.resolve(target);
    return path.sep === "\\" ? resolved.toLowerCase() : resolved;
  };

  /** Tells the user which folders are still there, once for each run. */
  const setUndeleted = (aside: string, reason: string | null) =>
    SynchronizedRef.updateEffect(undeleted, (known) => {
      const next = new Map(known);
      if (reason === null) next.delete(aside);
      else next.set(aside, reason);
      const byRun = new Map(
        [...next].map(([folder, error]) => [
          folder.replace(NESTED_ASIDE, "$1"),
          {
            path: folder,
            error: `An old merge folder could not be deleted. ${error} T3 Code tries again at the next start.`,
          },
        ]),
      );
      return store.showUndeleted([...byRun.values()]).pipe(Effect.as(next));
    });

  /** The user may delete the folder by hand. */
  const forgetOnceGone = (aside: string) =>
    pathExists(aside).pipe(
      Effect.orElseSucceed(() => true),
      Effect.repeat({
        schedule: Schedule.spaced(UNDELETED_CHECK_INTERVAL),
        while: (exists) => exists,
      }),
      Effect.andThen(setUndeleted(aside, null)),
      Effect.forkIn(scope),
    );

  const reportUndeleted = Effect.fnUntraced(function* (aside: string, failure: StageFailure) {
    const reason = failure.lines.map((line) => line.replace(/^error: /u, "")).join(" ");
    yield* Effect.logError(`Could not delete the old merge folder '${aside}': ${reason}`);
    const isWatched = (yield* SynchronizedRef.get(undeleted)).has(aside);
    yield* setUndeleted(aside, /[.!?]$/u.test(reason) ? reason : `${reason}.`);
    if (!isWatched) yield* forgetOnceGone(aside);
  });

  const deleteAside = Effect.fnUntraced(function* (aside: string) {
    if (!(yield* pathExists(aside))) return;
    if (Option.isSome(yield* fileSystem.readLink(aside).pipe(Effect.option))) return;
    yield* runWorker(DELETE_SET_ASIDE_FOLDER, aside, Duration.infinity);
  });

  const startDelete = Effect.fnUntraced(function* (aside: string): Effect.fn.Return<void> {
    const key = deletionKey(aside);
    const claimed = yield* Ref.modify(deleting, (active) =>
      active.has(key) ? [false, active] : [true, new Set(active).add(key) as ReadonlySet<string>],
    );
    if (!claimed) return;
    yield* deletionPermit.withPermit(deleteAside(aside)).pipe(
      Effect.andThen(setUndeleted(aside, null)),
      Effect.catchTags({ StageFailure: (failure) => reportUndeleted(aside, failure) }),
      Effect.catchCause((cause) =>
        Effect.logError(`Background upstream-merge deletion failed for '${aside}'`, cause),
      ),
      Effect.ensuring(
        Ref.update(deleting, (active) => {
          const next = new Set(active);
          next.delete(key);
          return next;
        }),
      ),
      Effect.forkIn(scope, { startImmediately: true }),
      Effect.asVoid,
    );
  });

  const unlock = Effect.fnUntraced(function* (
    folder: Leftovers.MergeFolder,
    registration: Leftovers.Registration,
  ): Effect.fn.Return<void, StageFailure> {
    if (registration !== "locked") return;
    const result = yield* execute(folder, ["worktree", "unlock", "--", folder.path]);
    if (result.exitCode !== 0) {
      return yield* stageFailure("folder", outputLines(result), folder.path);
    }
  });

  const dropRegistration = Effect.fnUntraced(function* (
    folder: Leftovers.MergeFolder,
    registration: Leftovers.Registration,
  ): Effect.fn.Return<void, StageFailure> {
    if (registration === "none") return;
    yield* unlock(folder, registration);
    yield* git
      .removeWorktree({ cwd: folder.checkout, path: folder.path, force: true })
      .pipe(
        Effect.mapError((cause) =>
          causedFailure(
            cause,
            stageFailure("folder", errorLines(cause), quotedPath(errorText(cause)) ?? folder.path),
          ),
        ),
      );
  });

  const currentRegistration = Effect.fnUntraced(function* (
    folder: Leftovers.MergeFolder,
  ): Effect.fn.Return<Leftovers.Registration, StageFailure> {
    return yield* leftovers
      .registration(folder)
      .pipe(
        Effect.mapError((cause) =>
          causedFailure(cause, stageFailure("folder", errorLines(cause), folder.path)),
        ),
      );
  });

  const firstFreeName = Effect.fnUntraced(function* (
    base: string,
  ): Effect.fn.Return<string, StageFailure> {
    for (let index = 0; ; index++) {
      const candidate = index === 0 ? base : `${base}-${index}`;
      const active = yield* Ref.get(deleting);
      if (!(yield* pathExists(candidate)) && !active.has(deletionKey(candidate))) return candidate;
    }
  });

  const waitForHolder = <E extends PlatformError.PlatformError | StageFailure>(
    run: Run,
    attempt: Effect.Effect<void, E>,
  ) =>
    store
      .report(run.runId, {
        label: "Something still uses the merge folder. T3 Code keeps trying to move it.",
      })
      .pipe(
        Effect.andThen(attempt),
        Effect.retry({
          schedule: Schedule.spaced("1 second").pipe(Schedule.upTo({ duration: heldFolderLimit })),
          while: (error) => error._tag === "PlatformError" && isHeld(error),
        }),
      );

  const renameFailure = (from: string) => (cause: PlatformError.PlatformError) =>
    causedFailure(
      cause,
      stageFailure(
        "folder",
        [`Could not rename '${from}': ${errorText(cause)}`],
        quotedPath(errorText(cause)) ?? from,
      ),
    );

  /** `afterwards` runs even when the caller is interrupted, but the wait for the rename ends then. */
  const renameFolder = (
    run: Run,
    { from, to }: { readonly from: string; readonly to: string },
    afterwards: Effect.Effect<void> = Effect.void,
  ) => {
    const attempt = fileSystem
      .rename(from, to)
      .pipe(Effect.andThen(afterwards), Effect.uninterruptible, Effect.retry(RENAME_RETRY));
    return attempt.pipe(
      Effect.catchIf(isHeld, () => waitForHolder(run, attempt)),
      (move) => holdReadsDuring(from, move),
      Effect.mapError(renameFailure(from)),
    );
  };

  /** Checks before each attempt, because work can be saved while a rename is refused. */
  const deleteAfter = (
    check: Effect.Effect<void, StageFailure>,
    { from, to }: { readonly from: string; readonly to: string },
  ) => {
    const release = fileSystem
      .rename(from, to)
      .pipe(Effect.andThen(startDelete(to)), Effect.uninterruptible);
    return check.pipe(
      Effect.andThen(holdReadsDuring(from, release)),
      Effect.retry({ schedule: CHECKED_RETRY, while: ({ _tag }) => _tag === "PlatformError" }),
    );
  };

  const renameAside = Effect.fnUntraced(function* (
    run: Run,
    folder: Leftovers.MergeFolder,
  ): Effect.fn.Return<Result.Result<void, StageFailure>, StageFailure> {
    const aside = yield* firstFreeName(`${folder.path}.removing-${run.runId}`);
    return yield* renameFolder(run, { from: folder.path, to: aside }, startDelete(aside)).pipe(
      Effect.result,
    );
  });

  const closingPath = (run: Run, folder: Leftovers.MergeFolder) =>
    `${folder.path}${CLOSING}${run.runId}`;

  /** Without GIT_DIR git would write the new place of the folder into its registration. */
  const closingPlace = (closing: string) =>
    Effect.try({
      try: (): WorkPlace => {
        const target = readGitDirTarget(path.join(closing, ".git"));
        if (target === null) return closing;
        return { gitDir: path.resolve(closing, target), workTree: closing };
      },
      catch: (cause) => causedFailure(cause, stageFailure("folder", errorLines(cause), closing)),
    });

  /** Gives a folder that a close renamed its own name back. */
  const putBack = Effect.fnUntraced(function* (
    run: Run,
    folder: Leftovers.MergeFolder,
  ): Effect.fn.Return<void, StageFailure> {
    const closing = closingPath(run, folder);
    if (!(yield* pathExists(closing))) return;
    if (yield* pathExists(folder.path)) {
      return yield* stageFailure("folder", [
        `The merge folder is now at '${closing}', because something else is at '${folder.path}'. Nothing in it was removed. Move '${folder.path}' away, then try again.`,
      ]);
    }
    yield* renameFolder(run, { from: closing, to: folder.path }).pipe(
      Effect.mapError((failure) =>
        explained(failure, [
          `The merge folder is now at '${closing}'. Nothing in it was removed. Close the program that uses it, then try again.`,
        ]),
      ),
    );
  });

  const deleteUnchanged = Effect.fnUntraced(function* (run: Run, folder: Leftovers.MergeFolder) {
    const closing = closingPath(run, folder);
    const aside = yield* firstFreeName(`${folder.path}.removing-${run.runId}`);
    const look = Effect.flatMap(closingPlace(closing), (place) => requireClose(folder, place));
    yield* deleteAfter(look, { from: closing, to: aside }).pipe(
      Effect.catchTags({ PlatformError: (cause) => Effect.fail(renameFailure(closing)(cause)) }),
    );
  });

  /** Nobody agreed to lose work here, and the first rename can wait long enough for a new edit. */
  const renameForClose = Effect.fnUntraced(function* (
    run: Run,
    folder: Leftovers.MergeFolder,
  ): Effect.fn.Return<Result.Result<void, StageFailure>, StageFailure> {
    const closing = closingPath(run, folder);
    const renamed = yield* renameFolder(run, { from: folder.path, to: closing }).pipe(
      Effect.result,
    );
    if (Result.isFailure(renamed)) return renamed;
    yield* deleteUnchanged(run, folder).pipe(
      Effect.catch((failure) =>
        putBack(run, folder).pipe(
          Effect.matchEffect({
            onFailure: ({ lines }) => Effect.fail(explained(failure, lines)),
            onSuccess: () =>
              Effect.fail(
                causedFailure(
                  failure,
                  stageFailure(
                    failure.code,
                    failure.lines.map((line) => line.replaceAll(closing, folder.path)),
                    failure.lockedPath?.replaceAll(closing, folder.path),
                  ),
                ),
              ),
          }),
        ),
      ),
    );
    return renamed;
  });

  const recordFolderIdentity = Effect.fnUntraced(function* (run: Run) {
    const own = yield* findOwnFolder(run).pipe(
      Effect.provideService(GitVcsDriver.GitVcsDriver, git),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.mapError((cause) =>
        causedFailure(
          cause,
          stageFailure(
            "folder",
            [`Could not find the merge folder identity: ${errorText(cause)}`],
            run.worktreePath,
          ),
        ),
      ),
    );
    if (own === null) return;
    const identity = readFolderIdentity(run.worktreePath);
    if (identity === null) return;
    yield* fileSystem
      .writeFileString(
        path.join(own.gitDir, FOLDER_IDENTITY_FILE),
        `${encodeFolderIdentity(identity)}\n`,
      )
      .pipe(
        Effect.mapError((cause) =>
          causedFailure(
            cause,
            stageFailure(
              "folder",
              [`Could not record the merge folder identity: ${errorText(cause)}`],
              run.worktreePath,
            ),
          ),
        ),
      );
  });

  const kept = <A>(
    work: Effect.Effect<A, MergeFailure, Effect.Services<ReturnType<typeof KeptWork.save>>>,
  ) =>
    work.pipe(
      Effect.provideContext(context),
      Effect.mapError((cause) =>
        causedFailure(cause, stageFailure("git", cause.message.split("\n"))),
      ),
    );

  const siblings = (name: (sibling: string) => boolean, folderPath: string) =>
    fileSystem.readDirectory(path.dirname(folderPath)).pipe(
      Effect.map((names) =>
        names.filter(name).map((sibling) => path.join(path.dirname(folderPath), sibling)),
      ),
      Effect.mapError((cause) => causedFailure(cause, stageFailure("folder", errorLines(cause)))),
    );

  const renamedFolders = (folderPath: string) => {
    const prefix = `${path.basename(folderPath)}${REBUILDING}`;
    return siblings((name) => name.startsWith(prefix), folderPath);
  };

  const nameRenamed = (run: Run, folders: ReadonlyArray<string>) =>
    kept(
      KeptWork.note(
        run,
        folders.map((folder) => activityText.folderLeft(folder)),
      ),
    );

  /** Null unless the git dir names this very folder. A new merge folder can reuse that git dir. */
  const renamedPlace = (aside: string) =>
    Effect.try({
      try: (): KeptWork.Place | null => {
        const target = readGitDirTarget(path.join(aside, ".git"));
        if (target === null) return null;
        const gitDir = path.resolve(aside, target);
        const text = missingAsNull(() => NodeFS.readFileSync(path.join(gitDir, REBUILD_FILE)));
        const record = decodeRebuildRecord(text?.toString("utf8"));
        const identity = folderIdentity(aside, (value) => NodeFS.statSync(value, { bigint: true }));
        const isNamed =
          Option.isSome(record) &&
          identity !== null &&
          record.value.name === path.basename(aside) &&
          sameIdentity(record.value.folder, identity);
        return isNamed ? { gitDir, workTree: aside } : null;
      },
      catch: (cause) => causedFailure(cause, stageFailure("folder", errorLines(cause), aside)),
    });

  /** Only after this may anything delete the folder: all it holds is on a branch. */
  const releaseRenamed = Effect.fnUntraced(
    function* (run: Run, folder: Leftovers.MergeFolder, place: KeptWork.Place) {
      const aside = yield* firstFreeName(`${folder.path}.removing-${run.runId}`);
      // The note comes before the rename, so that a failure still finds the folder where it says.
      const saveAll = kept(KeptWork.save(run, place)).pipe(
        Effect.flatMap(({ left }) => kept(KeptWork.note(run, left))),
      );
      const attempt = deleteAfter(saveAll, { from: place.workTree, to: aside });
      yield* attempt.pipe(
        Effect.catchTags({
          PlatformError: (error) =>
            isHeld(error) ? waitForHolder(run, attempt) : Effect.fail(error),
        }),
        Effect.catchTags({
          PlatformError: (cause) => Effect.fail(renameFailure(place.workTree)(cause)),
        }),
      );
    },
    (effect, _run, _folder, place) =>
      effect.pipe(
        Effect.mapError((failure) =>
          explained(failure, [
            `The old merge folder is now at '${place.workTree}'. Nothing in it was removed. Try again.`,
          ]),
        ),
      ),
  );

  /** Folders of a rebuild that was cut off after it renamed them. */
  const settleRenamed = Effect.fnUntraced(function* (run: Run, folder: Leftovers.MergeFolder) {
    for (const aside of yield* renamedFolders(folder.path)) {
      const place = yield* renamedPlace(aside);
      if (place === null) yield* nameRenamed(run, [aside]);
      else yield* releaseRenamed(run, folder, place);
    }
  });

  /** Discard and Close move files out while they delete in place, so they are missing here. */
  const requireWholeFolder = Effect.fnUntraced(function* (folder: Leftovers.MergeFolder) {
    const base = path.basename(folder.path);
    const [aside] = yield* siblings(
      (name) => name.startsWith(base) && BARE_WORKER_ASIDE.test(name.slice(base.length)),
      folder.path,
    );
    if (aside === undefined) return;
    return yield* stageFailure(
      "folder",
      [
        `An earlier removal of '${folder.path}' was cut off, and some of its files are in '${aside}'.`,
        "Move both folders away, then rebuild the merge.",
      ],
      aside,
    );
  });

  const renameForRebuild = Effect.fnUntraced(function* (run: Run, folder: Leftovers.MergeFolder) {
    yield* requireWholeFolder(folder);
    const own = yield* kept(findOwnFolder(run));
    if (own === null) {
      return yield* stageFailure("folder", [`Git could not read '${folder.path}'.`], folder.path);
    }
    const { gitDir } = own;
    const { branch } = yield* kept(KeptWork.save(run, { gitDir, workTree: folder.path }));
    const aside = yield* firstFreeName(`${folder.path}${REBUILDING}${run.runId}`);
    const identity = readFolderIdentity(folder.path);
    // Without file ids a cut-off rebuild leaves the renamed folder for the user.
    if (identity !== null) {
      const record = encodeRebuildRecord({ name: path.basename(aside), folder: identity });
      yield* fileSystem
        .writeFileString(path.join(gitDir, REBUILD_FILE), `${record}\n`)
        .pipe(
          Effect.mapError((cause) =>
            causedFailure(cause, stageFailure("folder", errorLines(cause), folder.path)),
          ),
        );
    }
    yield* renameFolder(run, { from: folder.path, to: aside }).pipe(
      Effect.mapError((failure) =>
        explained(failure, [
          `Something still has the merge folder '${folder.path}' open: a program such as an editor or a terminal, or T3 Code itself while it reads the changes. Close such a program, then try again. Nothing was removed.`,
          `The folder is saved on branch ${branch}.`,
        ]),
      ),
    );
    yield* releaseRenamed(run, folder, { gitDir, workTree: aside });
  });

  /** Renames only. Whatever fails here leaves every file where it is or on a branch. */
  const rebuildFolderStage = Effect.fnUntraced(function* (
    run: Run,
    folder: Leftovers.MergeFolder,
  ): Effect.fn.Return<void, StageFailure> {
    const registration = yield* currentRegistration(folder);
    yield* requireRebuildCommits(run, folder);
    yield* settleRenamed(run, folder);
    if (yield* pathExists(folder.path)) yield* renameForRebuild(run, folder);
    // An editor can write its file back to the old path. Removing the registration would delete it.
    if (yield* pathExists(folder.path)) {
      return yield* stageFailure(
        "folder",
        [`Something wrote to '${folder.path}' again. Move that folder away, then try again.`],
        folder.path,
      );
    }
    yield* requireRebuildCommits(run, folder);
    yield* dropRegistration(folder, registration);
  });

  const folderStage = Effect.fnUntraced(function* (
    run: Run,
    folder: Leftovers.MergeFolder,
    reason: RemovalReason,
  ): Effect.fn.Return<void, StageFailure> {
    if (reason === "rebuild") return yield* rebuildFolderStage(run, folder);
    const registration = yield* currentRegistration(folder);
    if (reason === "close") yield* requireClose(folder);
    const wasMissing = !(yield* pathExists(folder.path));
    let renameFailed = false;
    if (!wasMissing) {
      const renamed = yield* reason === "close"
        ? renameForClose(run, folder)
        : renameAside(run, folder);
      renameFailed = Result.isFailure(renamed);
    }
    if (renameFailed) {
      if (reason === "close") yield* requireClose(folder);
      if (yield* pathExists(folder.path)) {
        yield* recordFolderIdentity(run);
        yield* removeWithWorker(folder.path, FOREGROUND_WORKER_TIMEOUT);
      }
    }
    if (yield* pathExists(folder.path)) {
      return yield* stageFailure(
        "folder",
        [`The merge folder is still present at '${folder.path}'.`],
        folder.path,
      );
    }
    if (reason === "close") yield* requireCloseCommits(folder);
    if (reason === "discard" && wasMissing) yield* keepLostCommit(run, folder);
    yield* dropRegistration(folder, registration);
  });

  const deleteTag = Effect.fnUntraced(function* (
    folder: Leftovers.MergeFolder,
  ): Effect.fn.Return<void, StageFailure> {
    const tag = yield* execute(folder, ["update-ref", "-d", "--no-deref", folder.tagRef]);
    if (tag.exitCode !== 0 && (yield* refExists(folder, folder.tagRef))) {
      return yield* stageFailure("git", outputLines(tag));
    }
  });

  const removeBranchConfig = Effect.fnUntraced(function* (folder: Leftovers.MergeFolder) {
    const section = `branch.${folder.branch}`;
    yield* execute(folder, ["config", "--remove-section", section], true).pipe(
      Effect.flatMap((sectionRemoval) =>
        sectionRemoval.exitCode === 0
          ? Effect.void
          : sectionRemoval.stderr.toLowerCase().includes("no such section")
            ? Effect.logDebug(`Config section '${section}' was already absent.`)
            : Effect.logWarning(
                `Could not remove config section '${section}': ${outputLines(sectionRemoval).join("\n")}`,
              ),
      ),
      Effect.catch((failure: StageFailure) =>
        Effect.logWarning(`Could not remove config section '${section}'`, failure),
      ),
    );
  });

  const branchCheckout = Effect.fnUntraced(function* (folder: Leftovers.MergeFolder) {
    const result = yield* execute(folder, ["worktree", "list", "--porcelain", "-z"]);
    if (result.exitCode !== 0) return yield* stageFailure("git", outputLines(result));
    for (const record of result.stdout.split("\0\0")) {
      const fields = record.split("\0");
      if (!fields.includes(`branch refs/heads/${folder.branch}`)) continue;
      const worktree = fields.find((field) => field.startsWith("worktree "));
      if (worktree !== undefined) return worktree.slice(9);
    }
    return null;
  });

  const deleteRefs = Effect.fnUntraced(function* (
    folder: Leftovers.MergeFolder,
    expected?: { readonly tip: string | null },
  ): Effect.fn.Return<void, StageFailure> {
    const branchRef = `refs/heads/${folder.branch}`;
    if (expected !== undefined && expected.tip !== null) {
      const checkout = yield* branchCheckout(folder);
      if (checkout !== null) {
        return yield* stageFailure("git", [
          `The branch is checked out at '${checkout}'; switch branch there and try again. If it is locked, first run: git worktree unlock "${checkout}". Or, if that folder no longer exists, run: git worktree remove "${checkout}".`,
        ]);
      }
    }
    const branch =
      expected === undefined
        ? yield* execute(folder, ["branch", "-D", "--", folder.branch], true)
        : expected.tip === null
          ? null
          : yield* execute(
              folder,
              ["update-ref", "-d", "--no-deref", branchRef, expected.tip],
              true,
            );
    if (branch !== null && (yield* refExists(folder, branchRef))) {
      const current = yield* branchTip(folder);
      return yield* stageFailure("git", [
        ...outputLines(branch),
        ...(current === null ? [] : [`The branch now holds commit '${current}'.`]),
      ]);
    }
    yield* deleteTag(folder);
    if (expected !== undefined) yield* removeBranchConfig(folder);
  });

  const closeBranch = Effect.fnUntraced(function* (
    folder: Leftovers.MergeFolder,
  ): Effect.fn.Return<void, StageFailure> {
    yield* deleteRefs(folder, { tip: yield* requireCloseCommits(folder) });
  });

  const rebuildBranch = Effect.fnUntraced(function* (
    run: Run,
    folder: Leftovers.MergeFolder,
  ): Effect.fn.Return<void, StageFailure> {
    yield* deleteRefs(folder, { tip: yield* requireRebuildCommits(run, folder) });
  });

  const deleteBranch = (
    run: Run,
    folder: Leftovers.MergeFolder,
    reason: RemovalReason,
  ): Effect.Effect<void, StageFailure> => {
    if (reason === "close") return closeBranch(folder);
    if (reason === "rebuild") return rebuildBranch(run, folder);
    return deleteRefs(folder);
  };

  const verify = Effect.fnUntraced(function* (
    folder: Leftovers.MergeFolder,
  ): Effect.fn.Return<void, StageFailure> {
    if (yield* pathExists(folder.path)) {
      return yield* stageFailure("folder", [`'${folder.path}' still exists.`], folder.path);
    }
    if ((yield* currentRegistration(folder)) !== "none") {
      return yield* stageFailure("folder", [`'${folder.path}' is still registered.`], folder.path);
    }
    if (yield* refExists(folder, `refs/heads/${folder.branch}`)) {
      return yield* stageFailure("git", [`'${folder.branch}' still exists.`]);
    }
    if (yield* refExists(folder, folder.tagRef)) {
      return yield* stageFailure("git", [`'${folder.tagRef}' still exists.`]);
    }
  });

  const saveStage = Effect.fnUntraced(function* (
    run: Run,
    stage: NonNullable<Run["removal"]>["stage"],
  ): Effect.fn.Return<Run, MergeFailure> {
    return yield* store.change(run.runId, { status: ["removing"] }, (current) => {
      if (current.removal === undefined) return current;
      const { lockedPath: _lockedPath, ...withoutOldLock } = current.removal;
      return {
        ...current,
        removal: {
          ...(stage === "stop-work" ? withoutOldLock : current.removal),
          stage,
        },
      };
    });
  });

  const saveLockedPath = Effect.fnUntraced(function* (
    run: Run,
    lockedPath: string,
  ): Effect.fn.Return<void, MergeFailure> {
    yield* store.change(run.runId, { status: ["removing"] }, (current) =>
      current.removal === undefined
        ? current
        : { ...current, removal: { ...current.removal, lockedPath } },
    );
  });

  const waitForTurn = Effect.fnUntraced(function* (
    run: Run,
  ): Effect.fn.Return<void, StageFailure | MergeFailure> {
    const started = yield* Clock.currentTimeMillis;
    let current = run;
    while (current.ai?.state === "working") {
      if ((yield* Clock.currentTimeMillis) - started >= TURN_LIMIT_MS) {
        return yield* stageFailure("timeout", [
          `AI thread '${current.ai.threadId}' is still working after 60 seconds.`,
        ]);
      }
      yield* Effect.sleep("1 second");
      current = yield* store.get(run.runId);
    }
  });

  const refsHolding = Effect.fnUntraced(function* (
    folder: Leftovers.MergeFolder,
    sha: string,
  ): Effect.fn.Return<ReadonlyArray<string>, StageFailure> {
    const result = yield* execute(folder, [
      "for-each-ref",
      "--contains",
      sha,
      "--format=%(refname)",
      "refs/heads",
      "refs/tags",
      "refs/remotes",
    ]);
    if (result.exitCode !== 0) return yield* stageFailure("git", outputLines(result));
    return result.stdout
      .split(/\r?\n/u)
      .map((ref) => ref.trim())
      .filter((ref) => ref !== "");
  });

  const containedElsewhere = Effect.fnUntraced(function* (
    folder: Leftovers.MergeFolder,
    sha: string,
    excludedRef?: string,
  ): Effect.fn.Return<boolean, StageFailure> {
    const excluded = new Set([`refs/heads/${folder.branch}`, folder.tagRef]);
    if (excludedRef !== undefined) excluded.add(excludedRef);
    return (yield* refsHolding(folder, sha)).some((ref) => !excluded.has(ref));
  });

  const belowLink = Effect.fnUntraced(function* (root: string, relative: string) {
    let current = root;
    for (const part of relative.split("/")) {
      current = path.join(current, part);
      if (Option.isSome(yield* fileSystem.readLink(current).pipe(Effect.option))) return true;
    }
    return false;
  });

  const unreadableWork = Effect.fnUntraced(function* (
    place: WorkPlace,
  ): Effect.fn.Return<null, StageFailure> {
    const hasFiles = yield* KeptWork.holdsFiles(pathOf(place)).pipe(
      Effect.provideContext(context),
      Effect.mapError((cause) => causedFailure(cause, stageFailure("folder", errorLines(cause)))),
    );
    if (hasFiles) {
      return yield* stageFailure("folder", [
        `Git cannot read '${pathOf(place)}' and it contains real files; move that folder away and try again.`,
      ]);
    }
    return null;
  });

  const uncommittedWork = Effect.fnUntraced(function* (place: WorkPlace): Effect.fn.Return<
    {
      readonly paths: ReadonlyArray<string>;
      readonly count: number;
      readonly truncated: boolean;
      readonly hidden: ReadonlyArray<string>;
    } | null,
    StageFailure
  > {
    const root = pathOf(place);
    const env = gitEnvOf(place);
    const top = yield* git
      .execute({
        operation: "CleanupModule.closeStatus",
        cwd: root,
        env,
        args: ["rev-parse", "--show-prefix"],
        allowNonZeroExit: true,
      })
      .pipe(
        Effect.mapError((cause) => causedFailure(cause, stageFailure("git", errorLines(cause)))),
      );
    if (top.exitCode !== 0 || top.stdout.trim() !== "") {
      return yield* unreadableWork(place);
    }
    const missingIgnores = yield* git
      .execute({
        operation: "CleanupModule.closeRestoreIgnores",
        cwd: root,
        env,
        args: ["ls-files", "-d", "-z", "--", ":(glob)**/.gitignore"],
        allowNonZeroExit: true,
        maxOutputBytes: STATUS_OUTPUT_MAX_BYTES,
      })
      .pipe(
        Effect.mapError((cause) => causedFailure(cause, stageFailure("git", errorLines(cause)))),
      );
    const restorePaths: string[] = [];
    for (const name of missingIgnores.stdout.split("\0")) {
      if (name !== "" && !(yield* belowLink(root, name))) restorePaths.push(name);
    }
    if (missingIgnores.exitCode === 0 && restorePaths.length > 0) {
      yield* git
        .execute({
          operation: "CleanupModule.closeRestoreIgnores",
          cwd: root,
          env,
          args: ["checkout-index", "-z", "--stdin"],
          stdin: restorePaths.join("\0"),
          allowNonZeroExit: true,
        })
        .pipe(
          Effect.mapError((cause) => causedFailure(cause, stageFailure("git", errorLines(cause)))),
        );
    }
    const status = yield* git
      .execute({
        operation: "CleanupModule.closeStatus",
        cwd: root,
        env,
        appendTruncationMarker: true,
        maxOutputBytes: STATUS_OUTPUT_MAX_BYTES,
        args: ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"],
        allowNonZeroExit: true,
      })
      .pipe(
        Effect.mapError((cause) => causedFailure(cause, stageFailure("git", errorLines(cause)))),
      );
    if (status.exitCode !== 0) return yield* unreadableWork(place);
    const fields = status.stdout.split("\0");
    if (status.stdoutTruncated) fields.pop();
    const paths: string[] = [];
    for (let index = 0; index < fields.length; index++) {
      const entry = fields[index]!;
      if (entry.length < 4) continue;
      const state = entry.slice(0, 2);
      const name = entry.slice(3);
      if (state.includes("R") || state.includes("C")) index++;
      if (state === " D" || state === "D " || state === "DD") continue;
      if (!(yield* belowLink(root, name))) paths.push(name);
    }
    const hidden = yield* kept(KeptWork.hiddenLines(place));
    const truncated = status.stdoutTruncated;
    return paths.length === 0 && !truncated && hidden.length === 0
      ? null
      : { paths: paths.slice(0, 10), count: paths.length, truncated, hidden };
  });

  const requireClose = Effect.fnUntraced(function* (
    folder: Leftovers.MergeFolder,
    place: WorkPlace = folder.path,
  ): Effect.fn.Return<void, StageFailure> {
    yield* requireCloseCommits(folder);
    if (!(yield* pathExists(pathOf(place)))) return;
    const work = yield* uncommittedWork(place);
    if (work === null) return;
    if (work.count === 0 && !work.truncated) return yield* stageFailure("folder", work.hidden);
    const count = work.truncated ? `at least ${work.count}` : `${work.count}`;
    const description =
      work.paths.length === 0
        ? "The merge folder has too many changes to list."
        : `The merge folder has uncommitted work in ${count} path(s): ${work.paths.join(", ")}.`;
    return yield* stageFailure("folder", [
      `${description} Commit it to another branch or move it out, or delete the folder '${pathOf(place)}' yourself if you do not need it, then try again.`,
      ...work.hidden,
    ]);
  });

  const restoreInterruptedGit = Effect.fnUntraced(function* (run: Run) {
    const candidate = yield* Effect.try({
      try: () => {
        const identity = folderIdentity(run.worktreePath, (target) =>
          NodeFS.statSync(target, { bigint: true }),
        );
        if (identity === null) return null;
        const target = path.join(run.worktreePath, ".git");
        if (lstat(target) !== null) return null;
        const parent = path.dirname(run.worktreePath);
        const base = path.basename(run.worktreePath);
        const names = workerAsideNames(parent, base);
        if (names === null) return null;
        const candidates: Array<{ readonly aside: string; readonly source: string }> = [];
        for (const name of names) {
          const aside = path.join(parent, name);
          const asideInfo = lstat(aside);
          if (asideInfo === null || asideInfo.isSymbolicLink()) return null;
          if (!asideInfo.isDirectory()) continue;
          const source = path.join(aside, ".git");
          const sourceInfo = lstat(source);
          if (sourceInfo === null) continue;
          if (!sourceInfo.isFile() || sourceInfo.isSymbolicLink()) return null;
          candidates.push({ aside, source });
        }
        if (candidates.length !== 1) return null;
        const found = candidates[0]!;
        const targetDir = readGitDirTarget(found.source);
        if (targetDir === null) return null;
        const gitDir = path.resolve(found.aside, targetDir);
        const recorded = readRecordedIdentity(path.join(gitDir, FOLDER_IDENTITY_FILE));
        return recorded !== null && sameIdentity(recorded, identity) ? { ...found, target } : null;
      },
      catch: (cause) =>
        causedFailure(
          cause,
          stageFailure(
            "folder",
            [`Could not inspect the interrupted merge state: ${errorText(cause)}`],
            quotedPath(errorText(cause)) ?? run.worktreePath,
          ),
        ),
    });
    if (candidate === null) return null;
    yield* fileSystem
      .rename(candidate.source, candidate.target)
      .pipe(
        Effect.mapError((cause) =>
          causedFailure(
            cause,
            stageFailure(
              "folder",
              [
                `Could not restore '${candidate.source}' to '${candidate.target}': ${errorText(cause)}`,
              ],
              candidate.source,
            ),
          ),
        ),
      );
    return candidate;
  });

  const undoRestoredGit = (restored: { readonly source: string; readonly target: string }) =>
    fileSystem
      .rename(restored.target, restored.source)
      .pipe(
        Effect.mapError((cause) =>
          causedFailure(
            cause,
            stageFailure("folder", [
              `Could not restore the interrupted merge state: ${errorText(cause)}`,
            ]),
          ),
        ),
      );

  const guard = Effect.fnUntraced(function* (
    run: Run,
    reason: RemovalReason,
  ): Effect.fn.Return<Leftovers.MergeFolder | { outcome: Outcome }, StageFailure> {
    const folder = yield* leftovers
      .mergeFolder(run.worktreePath)
      .pipe(
        Effect.mapError((cause) =>
          causedFailure(cause, stageFailure("folder", errorLines(cause), run.worktreePath)),
        ),
      );
    if (
      folder === null ||
      !samePath(folder.checkout, run.forkCheckoutPath) ||
      folder.tag !== run.tag ||
      folder.branch !== run.branch
    ) {
      return yield* stageFailure("folder", [
        `The merge folder '${run.worktreePath}' is not owned by this run.`,
      ]);
    }
    if (
      reason === "discard" &&
      run.ship?.pushedSha !== undefined &&
      run.ship.stage !== "pr-closed"
    ) {
      return yield* stageFailure("git", [
        "The branch is already pushed. Close its pull request before discarding the merge.",
      ]);
    }
    if (reason === "close") yield* putBack(run, folder);
    const restored = reason === "rebuild" ? null : yield* restoreInterruptedGit(run);
    const names = yield* readMergeNames(run).pipe(
      Effect.provideService(GitVcsDriver.GitVcsDriver, git),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.mapError((cause) => causedFailure(cause, stageFailure("folder", [cause.message]))),
      Effect.tapError(() => (restored === null ? Effect.void : undoRestoredGit(restored))),
    );
    if (restored !== null && names.folder === "foreign") yield* undoRestoredGit(restored);
    if (names.folder === "foreign" || names.branch === "foreign") {
      if (reason === "rebuild") {
        return { outcome: { stopped: foreignNamesStop(run, names)! } };
      }
      const left = [
        ...(names.folder === "foreign" ? [`folder '${run.worktreePath}'`] : []),
        ...(names.branch === "foreign" ? [`branch '${run.branch}'`] : []),
      ];
      yield* Effect.logWarning(`Left foreign merge ${left.join(" and ")} unchanged.`);
      return {
        outcome: {
          next: run.step,
          status: reason === "close" ? "closed" : "discarded",
        },
      };
    }
    if (reason !== "close") return folder;
    const sha = run.outside === true ? run.pins.upstreamSha : run.commit?.sha;
    if (sha === undefined) {
      return yield* stageFailure("git", ["The merge has no commit to close."]);
    }
    const baseRef = `refs/remotes/origin/${config.baseBranch}`;
    const reachable = yield* execute(folder, ["merge-base", "--is-ancestor", sha, baseRef]);
    if (reachable.exitCode === 0) {
      yield* requireClose(folder);
      return folder;
    }
    if (reachable.exitCode === 1) {
      return yield* stageFailure("git", [
        `Commit '${sha}' is not reachable from 'origin/${config.baseBranch}'.`,
      ]);
    }
    return yield* stageFailure("git", outputLines(reachable));
  });

  const runStage = (
    run: Run,
    stage: NonNullable<Run["removal"]>["stage"],
    work: Effect.Effect<void, StageFailure | MergeFailure>,
  ): Effect.Effect<Outcome | null, MergeFailure> =>
    Effect.flatMap(saveStage(run, stage), (saved) =>
      work.pipe(
        Effect.as<Outcome | null>(null),
        Effect.catchTags({
          StageFailure: (failure) =>
            (failure.lockedPath === undefined
              ? Effect.void
              : saveLockedPath(saved, failure.lockedPath)
            ).pipe(Effect.as(stopAt(saved, failure))),
        }),
      ),
    );

  const remove = Effect.fn("CleanupModule.remove")(function* (
    input: Run,
    reason: RemovalReason,
  ): Effect.fn.Return<Outcome, MergeFailure> {
    const fresh = yield* store.get(input.runId);
    const guarded = yield* Effect.result(guard(fresh, reason));
    if (Result.isFailure(guarded)) {
      const { failure } = guarded;
      if (failure.lockedPath !== undefined) yield* saveLockedPath(fresh, failure.lockedPath);
      return stopAt(fresh, failure);
    }
    if (reason !== "rebuild") {
      yield* renamedFolders(fresh.worktreePath).pipe(
        Effect.flatMap((folders) => nameRenamed(fresh, folders)),
        Effect.catch((failure) =>
          Effect.logWarning("Could not name the old merge folders of a rebuild", failure),
        ),
      );
    }
    if ("outcome" in guarded.success) return guarded.success.outcome;
    const folder = guarded.success;

    let current = yield* saveStage(fresh, "stop-work");
    const stoppedWorking = yield* waitForTurn(current).pipe(
      Effect.as<Outcome | null>(null),
      Effect.catchTags({ StageFailure: (failure) => Effect.succeed(stopAt(current, failure)) }),
    );
    if (stoppedWorking !== null) return stoppedWorking;

    const folderResult = yield* runStage(current, "folder", folderStage(current, folder, reason));
    if (folderResult !== null) return folderResult;
    current = yield* store.get(current.runId);
    const branchResult = yield* runStage(current, "branch", deleteBranch(current, folder, reason));
    if (branchResult !== null) return branchResult;
    current = yield* store.get(current.runId);
    const verified = yield* runStage(current, "verify", verify(folder));
    if (verified !== null) return verified;
    if (reason === "rebuild") {
      yield* store.change(current.runId, { status: ["removing"] }, (saved) => {
        const { commit: _commit, ...withoutCommit } = saved;
        return withoutCommit;
      });
    }
    yield* scanForDeletes(folder.checkout);
    return reason === "rebuild"
      ? { next: "rules", status: "removing" }
      : { next: current.step, status: reason === "close" ? "closed" : "discarded" };
  });

  const branchTip = Effect.fnUntraced(function* (
    folder: Leftovers.MergeFolder,
  ): Effect.fn.Return<string | null, StageFailure> {
    const ref = `refs/heads/${folder.branch}`;
    if (!(yield* refExists(folder, ref))) return null;
    const result = yield* execute(folder, ["show-ref", "--verify", "--hash", ref]);
    if (result.exitCode !== 0) return yield* stageFailure("git", outputLines(result));
    const sha = result.stdout.trim();
    return sha === "" ? null : sha;
  });

  const unreachableCommit = Effect.fnUntraced(function* (
    folder: Leftovers.MergeFolder,
    sha: string,
    unreadable: "list" | "fail" = "list",
  ): Effect.fn.Return<string | null, StageFailure> {
    const baseRef = `refs/remotes/origin/${config.baseBranch}`;
    const reachable = yield* execute(folder, ["merge-base", "--is-ancestor", sha, baseRef]);
    if (reachable.exitCode === 0) return null;
    if (reachable.exitCode === 1) return sha;
    if (reachable.exitCode === 128) {
      if (unreadable === "list") return sha;
      if (yield* refExists(folder, baseRef)) {
        return yield* stageFailure("git", outputLines(reachable));
      }
      const readable = yield* execute(folder, ["cat-file", "-e", `${sha}^{commit}`]);
      if (readable.exitCode !== 0) return yield* stageFailure("git", outputLines(readable));
      return sha;
    }
    return yield* stageFailure("git", outputLines(reachable));
  });

  const worktreeState = Effect.fnUntraced(function* (folder: Leftovers.MergeFolder) {
    const realParent = yield* fileSystem
      .realPath(path.dirname(folder.path))
      .pipe(
        Effect.mapError((cause) =>
          causedFailure(cause, stageFailure("folder", errorLines(cause), folder.path)),
        ),
      );
    const alternate = path.join(realParent, path.basename(folder.path));
    const result = yield* execute(folder, ["worktree", "list", "--porcelain", "-z"]);
    if (result.exitCode !== 0) return yield* stageFailure("git", outputLines(result));
    for (const record of result.stdout.split("\0\0")) {
      const fields = record.split("\0");
      const worktree = fields.find((field) => field.startsWith("worktree "));
      if (worktree === undefined) continue;
      const listed = worktree.slice(9);
      if (!samePath(folder.path, listed) && !samePath(alternate, listed)) continue;
      return {
        head: fields.find((field) => field.startsWith("HEAD "))?.slice(5) ?? null,
        branch: fields.find((field) => field.startsWith("branch "))?.slice(7) ?? null,
      };
    }
    return null;
  });

  const looseCommits = Effect.fnUntraced(function* (
    folder: Leftovers.MergeFolder,
    unreadable: "list" | "fail" = "list",
  ): Effect.fn.Return<
    { readonly branch: string | null; readonly tip: string | null; readonly head: string | null },
    StageFailure
  > {
    const branch = yield* branchTip(folder);
    const tip =
      branch !== null && (yield* unreachableCommit(folder, branch, unreadable)) !== null
        ? branch
        : null;
    const state = yield* worktreeState(folder);
    const head = state?.head ?? null;
    if (unreadable === "fail") {
      const unreadableHead = () =>
        stageFailure("git", [
          `HEAD of '${folder.path}' cannot be read, so commits only it holds cannot be listed.`,
          `git worktree repair "${folder.path}" may restore it.`,
        ]);
      if ((yield* currentRegistration(folder)) === "none") {
        const orphanedAdmin = yield* Effect.try({
          try: () => {
            const target = readGitDirTarget(path.join(folder.path, ".git"));
            return (
              target !== null && lstat(path.resolve(folder.path, target))?.isDirectory() === true
            );
          },
          catch: (cause) => causedFailure(cause, unreadableHead()),
        });
        if (orphanedAdmin) return yield* unreadableHead();
        return { branch, tip, head: null };
      }
      if (head === null || /^0+$/u.test(head)) {
        if (state?.branch !== null && state?.branch !== undefined) {
          if (!(yield* refExists(folder, state.branch))) return { branch, tip, head: null };
        }
        return yield* unreadableHead();
      }
    }
    if (head === null || /^0+$/u.test(head)) return { branch, tip, head: null };
    if (head === branch || (yield* unreachableCommit(folder, head, unreadable)) === null) {
      return { branch, tip, head: null };
    }
    return { branch, tip, head };
  });

  const closeLooseCommits = Effect.fnUntraced(function* (
    folder: Leftovers.MergeFolder,
    options: {
      readonly expendable?: ReadonlySet<string>;
      readonly excludedRef?: string;
      readonly unreadable?: "list" | "fail";
    } = {},
  ) {
    const loose = yield* looseCommits(folder, options.unreadable);
    const commits: string[] = [];
    for (const sha of [loose.tip, loose.head]) {
      if (
        sha !== null &&
        !(options.expendable ?? new Set()).has(sha) &&
        !(yield* containedElsewhere(folder, sha, options.excludedRef))
      ) {
        commits.push(sha);
      }
    }
    return { commits, branch: loose.branch };
  });

  const requireCloseCommits = Effect.fnUntraced(function* (
    folder: Leftovers.MergeFolder,
    expendable: ReadonlySet<string> = new Set(),
    excludedRef?: string,
  ): Effect.fn.Return<string | null, StageFailure> {
    const { commits, branch } = yield* closeLooseCommits(folder, {
      expendable,
      ...(excludedRef === undefined ? {} : { excludedRef }),
    });
    if (commits.length === 0) return branch;
    return yield* stageFailure(
      "git",
      commits.map(
        (sha) =>
          `Commit '${sha}' would be lost. Put it on another branch with 'git branch keep-${sha.slice(0, 7)} ${sha}', then try again.`,
      ),
    );
  });

  /** What the app can make or fetch again. */
  const expendableCommits = (run: Run) =>
    new Set(
      [
        run.commit?.byUser === true ? undefined : run.commit?.sha,
        run.pins.baseSha,
        run.pins.upstreamSha,
      ].filter((sha): sha is string => sha !== undefined),
    );

  const requireRebuildCommits = (run: Run, folder: Leftovers.MergeFolder) =>
    requireCloseCommits(folder, expendableCommits(run), `refs/remotes/origin/${folder.branch}`);

  const inspectClear = Effect.fnUntraced(function* (leftover: Leftover, afterWorker = false) {
    const fresh = yield* leftovers.inspect(leftover.path);
    if (fresh.ownedBy === null) {
      return yield* operationFailed("Ownership of this folder could not be proven.");
    }
    if (fresh.ownedBy === "run") {
      return yield* new MergeFailure({
        code: "run_active",
        message: "The merge that owns this folder is still active.",
      });
    }
    const folder = yield* leftovers.mergeFolder(fresh.path);
    if (folder === null) {
      return yield* operationFailed(`'${fresh.path}' is not an owned upstream merge folder.`);
    }
    const loose = yield* closeLooseCommits(folder, { unreadable: "fail" }).pipe(
      Effect.mapError((failure) => {
        if (afterWorker) return failure;
        const repair = failure.lines.filter((line) => line.startsWith("git worktree repair "));
        return stageFailure(failure.code, [
          ...failure.lines.filter((line) => !repair.includes(line)),
          `'${folder.path}' was not removed, because what it holds cannot be listed.`,
          ...repair,
        ]);
      }),
    );
    return {
      fresh,
      folder,
      branch: loose.branch,
      loss: { realFiles: fresh.realFiles, commits: loose.commits } satisfies Loss,
    };
  });

  const keepCommit = Effect.fnUntraced(function* (folder: Leftovers.MergeFolder, sha: string) {
    const name = yield* kept(KeptWork.keepBranch(folder.checkout, sha));
    yield* Effect.logInfo(`Kept commit '${sha}' on branch '${name}'.`);
    return name;
  });

  /** Only the entry of a folder deleted by hand may still hold a commit nobody was told about. */
  const keepLostCommit = Effect.fnUntraced(function* (
    run: Run,
    folder: Leftovers.MergeFolder,
  ): Effect.fn.Return<void, StageFailure> {
    const state = yield* worktreeState(folder);
    if (state === null || state.branch !== null || state.head === null) return;
    const { head } = state;
    if (/^0+$/u.test(head) || expendableCommits(run).has(head)) return;
    const readable = yield* execute(folder, ["cat-file", "-e", `${head}^{commit}`]);
    if (readable.exitCode !== 0) return;
    // Its own branch counts as none: a discard cut off after making it has not told the user yet.
    const own = `refs/heads/keep-${head.slice(0, 7)}`;
    if ((yield* refsHolding(folder, head)).some((ref) => !ref.startsWith(own))) return;
    const branch = yield* keepCommit(folder, head);
    yield* kept(KeptWork.note(run, [activityText.commitKept(branch, run.forkCheckoutPath)]));
  });

  const clearWork = Effect.fnUntraced(function* (
    leftover: Leftover,
    confirmed: Loss | undefined,
  ): Effect.fn.Return<
    Loss | { readonly kept: ReadonlyArray<string> } | null,
    StageFailure | MergeFailure
  > {
    const current = yield* inspectClear(leftover);
    if (!canRemove(current.loss, confirmed)) return current.loss;
    const registration = yield* currentRegistration(current.folder);
    const workerRan = yield* pathExists(current.folder.path);
    if (workerRan) yield* removeWithWorkerAndWait(current.folder.path, FOREGROUND_WORKER_TIMEOUT);
    const folderGone = !(yield* pathExists(current.folder.path));
    const kept: string[] = [];
    const finish = Effect.gen(function* () {
      const afterWorker = yield* inspectClear(leftover, true);
      for (const sha of afterWorker.loss.commits) {
        if (!current.loss.commits.includes(sha)) kept.push(yield* keepCommit(current.folder, sha));
      }
      yield* dropRegistration(current.folder, registration);
      if (afterWorker.branch !== null) {
        yield* Effect.logInfo(
          `Deleting branch '${current.folder.branch}' at '${afterWorker.branch}'.`,
        );
      }
      yield* deleteRefs(current.folder, { tip: afterWorker.branch });
      yield* verify(current.folder);
      yield* scanForDeletes(current.folder.checkout);
      return kept.length === 0 ? null : { kept };
    });
    return yield* finish.pipe(
      Effect.mapError((failure: StageFailure | MergeFailure) => {
        if (failure._tag !== "StageFailure") return failure;
        const keptLines = kept.map(
          (branch) =>
            `A commit was made while '${path.basename(current.folder.path)}' was being removed. It is now on branch '${branch}'.${folderGone ? " The folder is gone; check again." : ""}`,
        );
        const partial = `'${current.folder.path}' was not fully removed.`;
        return stageFailure(failure.code, [
          ...keptLines,
          ...failure.lines,
          ...(workerRan && !failure.lines.includes(partial) ? [partial] : []),
        ]);
      }),
    );
  });

  const clear = Effect.fn("CleanupModule.clear")(
    function* (
      leftover: Leftover,
      confirmed: Loss | undefined,
    ): Effect.fn.Return<
      Loss | { readonly kept: ReadonlyArray<string> } | null,
      StageFailure | MergeFailure
    > {
      const current = yield* inspectClear(leftover);
      if (!canRemove(current.loss, confirmed)) return current.loss;
      return yield* clearWork(leftover, confirmed);
    },
    Effect.catchTags({
      StageFailure: (failure) =>
        Effect.fail(operationFailed(failure.lines.join("\n") || failure.message)),
    }),
  );

  const scanForDeletes = Effect.fnUntraced(function* (
    workspaceRoot: string,
  ): Effect.fn.Return<void> {
    const parent = path.dirname(workspaceRoot);
    const entries = yield* fileSystem.readDirectoryEntries(parent).pipe(
      Effect.tapError((cause) =>
        Effect.logError(`Could not scan '${parent}' for upstream-merge leftovers`, cause),
      ),
      Effect.option,
    );
    if (Option.isNone(entries)) return;
    for (const entry of entries.value) {
      const match = /^(.+)-upstream-sync-(v\d+\.\d+\.\d+)(\.removing-.+)$/u.exec(entry.name);
      if (match === null || entry.type !== "Directory") continue;
      const checkout = match[1]!;
      if (checkout !== path.basename(workspaceRoot)) continue;
      const base = `${checkout}-upstream-sync-${match[2]!}`;
      const suffix = match[3]!;
      const bareWorker = BARE_WORKER_ASIDE.test(suffix);
      if (!bareWorker && !RUN_ASIDE.test(suffix) && !CONDEMNED_ASIDE.test(suffix)) continue;
      const original = path.join(parent, base);
      if (bareWorker && (yield* pathExists(original).pipe(Effect.orElseSucceed(() => true)))) {
        continue;
      }
      const aside = path.join(parent, entry.name);
      if (Option.isSome(yield* fileSystem.readLink(aside).pipe(Effect.option))) continue;
      // Recovered asides were not created by this process; inspect them before deleting them.
      const inspected = yield* fileSystem.readDirectory(aside).pipe(Effect.option);
      if (Option.isSome(inspected)) yield* startDelete(aside);
    }
  });

  const resumeDeletes = Effect.fn("CleanupModule.resumeDeletes")(
    function* (): Effect.fn.Return<void> {
      const shells = yield* projects.listShells().pipe(
        Effect.tapError((cause) =>
          Effect.logError("Could not list projects for upstream-merge leftover deletion", cause),
        ),
        Effect.option,
      );
      if (Option.isNone(shells)) return;
      for (const project of shells.value) yield* scanForDeletes(project.workspaceRoot);
    },
  );

  return CleanupModule.of({
    inspect: leftovers.inspect,
    remove,
    clear,
    resumeDeletes,
  });
});

export const layer = Layer.effect(CleanupModule, make);
