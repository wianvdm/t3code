import * as NodeBuffer from "node:buffer";

import type { ProjectId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import {
  type Access,
  applyChanged,
  type Changed,
  MergeFailure,
  type Progress,
  type Release,
  Release as ReleaseSchema,
  type Run,
  Run as RunSchema,
  type RunId,
  RunId as RunIdSchema,
  type Snapshot,
  type Step,
  Step as StepSchema,
  type StopOutput,
  type SubscriptionEvent,
  type UnreadableFile,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../facade.ts";
import { LegacyRuns } from "./legacyRuns.ts";
import { type Allowed, RunStore, type TrackedChild } from "./modules.ts";
import { applyRestart } from "./runMachine.ts";
import { savedRunEvent, snapshotOf, unsavedEvent } from "./view.ts";

/** How the store looks at and ends processes it did not start, such as those from before a restart. */
export class ChildProcesses extends Context.Service<
  ChildProcesses,
  {
    readonly isAlive: (pid: number) => Effect.Effect<boolean>;
    /** The operating system's creation time in Unix ms, null when it cannot be read. */
    readonly processStartedAt: (pid: number) => Effect.Effect<number | null>;
    /** Ends the process and its children, and returns once it is gone. */
    readonly end: (pid: number) => Effect.Effect<void, MergeFailure>;
  }
>()("t3/plusplus/upstreamMerge/runStore/ChildProcesses") {}

/** The saved state that only the service uses. Modules get `RunStore`. */
export class MergeState extends Context.Service<
  MergeState,
  {
    /** Every readable run that is not closed. */
    readonly runs: Effect.Effect<ReadonlyArray<Run>>;
    readonly release: Effect.Effect<Release>;
    /** Saves, then publishes to every project. `f` gets the saved release. */
    readonly changeRelease: (
      f: (release: Release) => Release,
    ) => Effect.Effect<Release, MergeFailure>;
    /**
     * Published to every project and not saved. Progress goes out at most twice a second, its last
     * one always unless another state follows it. Every other state goes out at once.
     */
    readonly showRelease: (release: Release) => Effect.Effect<void>;
    readonly showAccess: (access: Access) => Effect.Effect<void>;
    /** The snapshot, then every later event of the project, with none lost or repeated between. */
    readonly subscribe: (projectId: ProjectId, access: Access) => Stream.Stream<SubscriptionEvent>;
    /** Bad files of both flows. */
    readonly unreadable: Effect.Effect<ReadonlyArray<UnreadableFile>>;
    readonly readOutput: (runId: RunId, step: Step) => Effect.Effect<StopOutput, MergeFailure>;
    /** Before a step runs again, so its output does not hold an earlier attempt. */
    readonly clearOutput: (runId: RunId, step: Step) => Effect.Effect<void>;
    /**
     * Ends every recorded child that still runs with the same start time. Fails with
     * `invalid_state` when one is alive and its start time cannot be read, or does not end.
     */
    readonly endChildren: (runId: RunId) => Effect.Effect<void, MergeFailure>;
  }
>()("t3/plusplus/upstreamMerge/runStore/MergeState") {}

const OUTPUT_LIMIT = 1_048_576;
const PROGRESS_INTERVAL_MS = 500;
const CHILD_START_TIME_TOLERANCE_MS = 2_000;
const DEFAULT_RELEASE: Release = { state: "none", attention: "new", skipped: [] };
const Child = Schema.Struct({ pid: Schema.Int, startedAt: Schema.Number, label: Schema.String });
const ChildrenJson = Schema.fromJsonString(Schema.Array(Child));
const RunJson = Schema.fromJsonString(RunSchema);
const ReleaseJson = Schema.fromJsonString(ReleaseSchema);
const UnknownJson = Schema.fromJsonString(Schema.Unknown);
const decodeChildren = Schema.decodeEffect(ChildrenJson);
const encodeChildren = Schema.encodeEffect(ChildrenJson);
const decodeRun = Schema.decodeEffect(RunJson);
const encodeRun = Schema.encodeEffect(RunJson);
const decodeRelease = Schema.decodeEffect(ReleaseJson);
const encodeRelease = Schema.encodeEffect(ReleaseJson);
const encodeUnknown = Schema.encodeEffect(UnknownJson);
const isRunId = Schema.is(RunIdSchema);
const isStep = Schema.is(StepSchema);

interface UnreadableRun extends UnreadableFile {
  readonly forkCheckoutPath?: string;
  readonly worktreePath?: string;
}

interface Subscriber {
  readonly projectId: ProjectId;
  readonly queue: Queue.Queue<SubscriptionEvent>;
  snapshot: Snapshot;
}

type Publication =
  | {
      readonly _tag: "event";
      readonly projectId: ProjectId | null;
      readonly event: (run: Run | null) => Changed;
    }
  | {
      readonly _tag: "subscribe";
      readonly projectId: ProjectId;
      readonly snapshot: Snapshot;
      readonly includeSnapshot: boolean;
      readonly queue: Queue.Queue<SubscriptionEvent>;
    }
  | {
      readonly _tag: "unreadable";
      readonly unreadable: ReadonlyArray<UnreadableFile>;
    }
  | {
      readonly _tag: "unsubscribe";
      readonly queue: Queue.Queue<SubscriptionEvent>;
    };

const failure = (code: MergeFailure["code"], message: string) =>
  new MergeFailure({ code, message });

const errorText = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).slice(0, 1_000);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const restoreUnknown = (raw: unknown, known: unknown): unknown => {
  if (Array.isArray(known)) {
    const previous = Array.isArray(raw) ? raw : [];
    return known.map((entry, index) => restoreUnknown(previous[index], entry));
  }
  if (!isRecord(known)) return known;
  const previous = isRecord(raw) ? raw : {};
  const restored = { ...previous };
  for (const [key, value] of Object.entries(known)) {
    restored[key] = restoreUnknown(previous[key], value);
  }
  return restored;
};

const withUnknown = <A>(text: string, known: A): A => restoreUnknown(JSON.parse(text), known) as A;

const outputTail = (bytes: Uint8Array) => {
  let start = Math.max(0, bytes.length - OUTPUT_LIMIT);
  while (start > 0 && start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start += 1;
  return bytes.subarray(start);
};

const isWindowsRenameLock = (platform: NodeJS.Platform, error: PlatformError.PlatformError) => {
  if (platform !== "win32") return false;
  const code = (error.reason.cause as NodeJS.ErrnoException | undefined)?.code;
  return code === "EBUSY" || code === "EPERM" || code === "EACCES";
};

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const digest = yield* Digest.Digest;
  const config = yield* ServerConfig.ServerConfig;
  const childProcesses = yield* ChildProcesses;
  const legacy = yield* LegacyRuns;

  const root = path.join(config.stateDir, "plusplus", "upstream-merge");
  const runsRoot = path.join(root, "runs");
  const releasePath = path.join(root, "release.json");
  let temporarySequence = 0;

  const normalizePath = (value: string) => {
    const resolved = path.resolve(value);
    return platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const checkoutKey = (run: Run) => normalizePath(run.forkCheckoutPath);
  const runDirectory = (runId: RunId) => {
    if (!isRunId(runId)) throw new Error("Invalid upstream merge run id.");
    return path.join(runsRoot, runId);
  };
  const runPath = (runId: RunId) => path.join(runDirectory(runId), "run.json");
  const childrenPath = (runId: RunId) => path.join(runDirectory(runId), "children.json");
  const outputPaths = (runId: RunId, step: Step) => {
    if (!isStep(step)) throw new Error("Invalid upstream merge step.");
    const base = path.join(runDirectory(runId), "output", step);
    return { output: `${base}.log`, truncated: `${base}.truncated` };
  };

  const rename = (source: string, target: string) =>
    fs.rename(source, target).pipe(
      Effect.retry({
        times: 20,
        schedule: Schedule.spaced("100 millis"),
        while: (error) => isWindowsRenameLock(platform, error),
      }),
    );

  const writeAtomically = (
    target: string,
    write: (temporary: string) => Effect.Effect<void, PlatformError.PlatformError>,
  ) =>
    Effect.suspend(() => {
      const temporary = `${target}.${temporarySequence++}.tmp`;
      return Effect.gen(function* () {
        yield* fs.makeDirectory(path.dirname(target), { recursive: true });
        yield* write(temporary);
        yield* rename(temporary, target);
      }).pipe(Effect.ensuring(fs.remove(temporary, { force: true }).pipe(Effect.ignore)));
    });

  const writeTextAtomically = (target: string, text: string) =>
    writeAtomically(target, (temporary) => fs.writeFileString(temporary, text));
  // Every current field has the same runtime and encoded form; writing the value retains future fields.
  const saveRun = Effect.fn("RunStore.saveRun")(
    function* (run: Run) {
      yield* encodeRun(run);
      const persistedText = yield* encodeUnknown(run);
      yield* writeTextAtomically(runPath(run.runId), persistedText);
    },
    Effect.mapError(() => failure("save_failed", "Could not save the upstream merge run.")),
  );
  // Every current field has the same runtime and encoded form; writing the value retains future fields.
  const saveRelease = Effect.fn("RunStore.saveRelease")(
    function* (release: Release) {
      yield* encodeRelease(release);
      const persistedText = yield* encodeUnknown(release);
      yield* writeTextAtomically(releasePath, persistedText);
    },
    Effect.mapError(() => failure("save_failed", "Could not save the upstream merge release.")),
  );

  const looseRunPaths = (text: string | undefined) => {
    if (text === undefined) return {};
    try {
      const value: unknown = JSON.parse(text);
      if (typeof value !== "object" || value === null) return {};
      const forkCheckoutPath =
        "forkCheckoutPath" in value && typeof value.forkCheckoutPath === "string"
          ? value.forkCheckoutPath
          : undefined;
      const worktreePath =
        "worktreePath" in value && typeof value.worktreePath === "string"
          ? value.worktreePath
          : undefined;
      return {
        ...(forkCheckoutPath !== undefined && { forkCheckoutPath }),
        ...(worktreePath !== undefined && { worktreePath }),
      };
    } catch {
      return {};
    }
  };

  const loaded = yield* Effect.gen(function* () {
    if (!(yield* fs.exists(runsRoot))) {
      return { runs: new Map<RunId, Run>(), unreadable: [] };
    }
    const names = (yield* fs.readDirectory(runsRoot)).sort();
    const runs = new Map<RunId, Run>();
    const unreadable: UnreadableRun[] = [];
    for (const name of names) {
      const filePath = path.join(runsRoot, name, "run.json");
      if (!(yield* fs.exists(filePath))) continue;
      const read = yield* Effect.result(fs.readFileString(filePath));
      if (Result.isFailure(read)) {
        unreadable.push({ path: filePath, error: errorText(read.failure) });
        continue;
      }
      const text = read.success;
      const decoded = yield* Effect.result(decodeRun(text));
      const loosePaths = looseRunPaths(text);
      if (Result.isFailure(decoded)) {
        unreadable.push({
          path: filePath,
          error: errorText(decoded.failure),
          ...loosePaths,
        });
        continue;
      }
      const run = decoded.success;
      if (run.runId !== name) {
        unreadable.push({
          path: filePath,
          error: "The run id does not match its folder.",
          ...loosePaths,
        });
        continue;
      }
      runs.set(run.runId, withUnknown(text, run));
    }
    return { runs, unreadable };
  }).pipe(
    Effect.catch((error) =>
      Effect.succeed({
        runs: new Map<RunId, Run>(),
        unreadable: [{ path: runsRoot, error: errorText(error) }],
      }),
    ),
  );

  const initialRelease = yield* Effect.gen(function* () {
    if (!(yield* fs.exists(releasePath))) {
      return { release: DEFAULT_RELEASE, unreadable: [] };
    }
    const text = yield* fs.readFileString(releasePath);
    const release = yield* decodeRelease(text);
    return { release: withUnknown(text, release), unreadable: [] };
  }).pipe(
    Effect.catch((error) =>
      Effect.succeed({
        release: DEFAULT_RELEASE,
        unreadable: [{ path: releasePath, error: errorText(error) }],
      }),
    ),
  );

  const runsRef = yield* Ref.make(loaded.runs);
  const unreadableRef = yield* Ref.make<ReadonlyArray<UnreadableRun>>([
    ...loaded.unreadable,
    ...initialRelease.unreadable,
  ]);
  // Apart from `unreadableRef`, whose entries keep a new run from starting.
  const undeletedRef = yield* Ref.make<ReadonlyArray<UnreadableFile>>([]);
  const releaseRef = yield* Ref.make(initialRelease.release);
  const lastReports = yield* Ref.make(new Map<RunId, number>());
  let progressShownAt: number | null = null;
  /** The newest progress of a release that came too soon after the one before it. */
  let waitingProgress: Release | null = null;
  const scope = yield* Effect.scope;
  const lock = yield* Semaphore.make(1);
  const outputLocks = yield* KeyedLock.make<RunId>();
  const childLocks = yield* KeyedLock.make<RunId>();
  const publications = yield* Queue.unbounded<Publication>();
  const subscribers = new Set<Subscriber>();

  const currentFrom = (runs: ReadonlyMap<RunId, Run>, projectId: ProjectId) => {
    let current: Run | null = null;
    for (const run of runs.values()) {
      if (run.projectId !== projectId || run.status === "closed") continue;
      if (current === null) {
        current = run;
        continue;
      }
      const holdsSlot = run.status !== "discarded";
      const currentHoldsSlot = current.status !== "discarded";
      if (
        (holdsSlot && !currentHoldsSlot) ||
        (holdsSlot === currentHoldsSlot && run.startedAt >= current.startedAt)
      ) {
        current = run;
      }
    }
    return current;
  };
  const publish = (projectId: ProjectId | null, event: (run: Run | null) => Changed) =>
    Queue.offer(publications, { _tag: "event", projectId, event }).pipe(Effect.asVoid);

  const handlePublication = Effect.fnUntraced(function* (publication: Publication) {
    switch (publication._tag) {
      case "event": {
        for (const subscriber of subscribers) {
          if (publication.projectId !== null && subscriber.projectId !== publication.projectId) {
            continue;
          }
          const event = publication.event(subscriber.snapshot.run);
          const next = applyChanged(subscriber.snapshot, event);
          if (next !== null) subscriber.snapshot = next;
          yield* Queue.offer(subscriber.queue, event);
        }
        return;
      }
      case "subscribe": {
        subscribers.add({
          projectId: publication.projectId,
          queue: publication.queue,
          snapshot: publication.snapshot,
        });
        if (publication.includeSnapshot) {
          yield* Queue.offer(publication.queue, publication.snapshot);
        }
        return;
      }
      case "unreadable": {
        for (const subscriber of subscribers) {
          subscriber.snapshot = snapshotOf({
            ...subscriber.snapshot,
            unreadable: publication.unreadable,
          });
          yield* Queue.offer(subscriber.queue, subscriber.snapshot);
        }
        return;
      }
      case "unsubscribe": {
        for (const subscriber of subscribers) {
          if (subscriber.queue !== publication.queue) continue;
          subscribers.delete(subscriber);
          yield* Queue.shutdown(subscriber.queue);
          return;
        }
      }
    }
  });

  yield* Effect.forever(
    Queue.take(publications).pipe(
      Effect.flatMap(handlePublication),
      Effect.catchCause((cause) => Effect.logError("Upstream merge publication failed", cause)),
    ),
  ).pipe(Effect.forkScoped({ startImmediately: true }));
  yield* Effect.addFinalizer(() =>
    Effect.forEach([...subscribers], (subscriber) => Queue.shutdown(subscriber.queue), {
      discard: true,
    }),
  );

  const get = Effect.fn("RunStore.get")(function* (runId: RunId) {
    const run = (yield* Ref.get(runsRef)).get(runId);
    if (run === undefined) {
      return yield* failure("run_not_found", "No upstream merge run has that id.");
    }
    return run;
  });

  const current = Effect.fn("RunStore.current")(function* (projectId: ProjectId) {
    return currentFrom(yield* Ref.get(runsRef), projectId);
  });

  const create = Effect.fn("RunStore.create")(function* (run: Run) {
    return yield* lock.withPermits(1)(
      Effect.uninterruptible(
        Effect.gen(function* () {
          const slot = checkoutKey(run);
          const unreadable = yield* Ref.get(unreadableRef);
          const blocked = unreadable.find(
            (entry) =>
              entry.path !== releasePath &&
              (entry.forkCheckoutPath === undefined ||
                normalizePath(entry.forkCheckoutPath) === slot),
          );
          if (blocked !== undefined) {
            return yield* failure(
              "run_active",
              `Unreadable run file ${blocked.path} may still own this checkout.`,
            );
          }
          const runs = yield* Ref.get(runsRef);
          if (runs.has(run.runId)) {
            return yield* failure("run_active", "That upstream merge run id already exists.");
          }
          const active = [...runs.values()].some(
            (candidate) =>
              candidate.status !== "discarded" &&
              candidate.status !== "closed" &&
              checkoutKey(candidate) === slot,
          );
          if (active) {
            return yield* failure(
              "run_active",
              "This checkout already has an active upstream merge.",
            );
          }
          yield* saveRun(run);
          yield* Ref.set(runsRef, new Map(runs).set(run.runId, run));
          yield* publish(run.projectId, () => savedRunEvent(null, run));
          return run;
        }),
      ),
    );
  });

  const change = Effect.fn("RunStore.change")(function* (
    runId: RunId,
    allowed: Allowed,
    f: (run: Run) => Run,
  ) {
    return yield* lock.withPermits(1)(
      Effect.uninterruptible(
        Effect.gen(function* () {
          const runs = yield* Ref.get(runsRef);
          const before = runs.get(runId);
          if (before === undefined) {
            return yield* failure("run_not_found", "No upstream merge run has that id.");
          }
          if (
            (allowed.step !== undefined && !allowed.step.includes(before.step)) ||
            (allowed.status !== undefined && !allowed.status.includes(before.status))
          ) {
            return yield* failure(
              "invalid_state",
              "The upstream merge run is not in an allowed state.",
            );
          }
          const now = DateTime.formatIso(yield* DateTime.now);
          const after = { ...f(before), revision: before.revision + 1, updatedAt: now };
          yield* saveRun(after);
          yield* Ref.set(runsRef, new Map(runs).set(runId, after));
          yield* publish(before.projectId, () => savedRunEvent(before, after));
          return after;
        }),
      ),
    );
  });

  const report = Effect.fn("RunStore.report")(function* (runId: RunId, progress: Progress) {
    yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const run = (yield* Ref.get(runsRef)).get(runId);
        if (run === undefined || run.status === "closed") return;
        const now = yield* Clock.currentTimeMillis;
        const reports = yield* Ref.get(lastReports);
        const previous = reports.get(runId);
        if (previous !== undefined && now - previous < PROGRESS_INTERVAL_MS) return;
        yield* Ref.set(lastReports, new Map(reports).set(runId, now));
        yield* publish(run.projectId, (current) => unsavedEvent(current, { run: { progress } }));
      }),
    );
  });

  const putBlob = Effect.fn("RunStore.putBlob")(function* (runId: RunId, bytes: Uint8Array) {
    const sha = yield* digest.digestHex(Digest.sha256, bytes);
    const target = path.join(runDirectory(runId), "blobs", sha);
    yield* writeAtomically(target, (temporary) => fs.writeFile(temporary, bytes)).pipe(
      Effect.orDie,
    );
    return sha;
  });

  const getBlob = Effect.fn("RunStore.getBlob")(function* (runId: RunId, sha: string) {
    if (!/^[a-f0-9]{64}$/.test(sha)) throw new Error("Invalid upstream merge blob id.");
    return yield* fs.readFile(path.join(runDirectory(runId), "blobs", sha)).pipe(Effect.orDie);
  });

  const appendOutput = Effect.fn("RunStore.appendOutput")(function* (
    runId: RunId,
    step: Step,
    text: string,
  ) {
    yield* outputLocks
      .withLock(
        runId,
        Effect.gen(function* () {
          const paths = outputPaths(runId, step);
          yield* fs.makeDirectory(path.dirname(paths.output), { recursive: true });
          const previousSize = (yield* fs.exists(paths.output))
            ? Number((yield* fs.stat(paths.output)).size)
            : 0;
          const appended = NodeBuffer.Buffer.from(text, "utf8");
          yield* fs.writeFile(paths.output, appended, { flag: "a" });
          const size = previousSize + appended.length;
          if (size > OUTPUT_LIMIT && !(yield* fs.exists(paths.truncated))) {
            yield* writeTextAtomically(paths.truncated, "");
          }
          if (size <= OUTPUT_LIMIT * 2) return;
          const contents = yield* fs.readFile(paths.output);
          yield* writeAtomically(paths.output, (temporary) =>
            fs.writeFile(temporary, outputTail(contents)),
          );
        }),
      )
      .pipe(Effect.orDie);
  });

  const readChildren = Effect.fn("RunStore.readChildren")(
    function* (runId: RunId) {
      const filePath = childrenPath(runId);
      if (!(yield* fs.exists(filePath))) return [] as ReadonlyArray<TrackedChild>;
      return yield* decodeChildren(yield* fs.readFileString(filePath));
    },
    Effect.mapError(() => failure("operation_failed", "Could not read tracked child processes.")),
  );
  const writeChildren = Effect.fn("RunStore.writeChildren")(
    function* (runId: RunId, children: ReadonlyArray<TrackedChild>) {
      const text = yield* encodeChildren(children);
      yield* writeTextAtomically(childrenPath(runId), text);
    },
    Effect.mapError(() => failure("operation_failed", "Could not save tracked child processes.")),
  );

  const trackChild = Effect.fn("RunStore.trackChild")(function* (
    runId: RunId,
    child: TrackedChild,
  ) {
    return yield* Effect.acquireRelease(
      childLocks.withLock(
        runId,
        Effect.gen(function* () {
          const children = yield* readChildren(runId);
          yield* writeChildren(runId, [...children, child]);
        }),
      ),
      () =>
        childLocks
          .withLock(
            runId,
            Effect.gen(function* () {
              const children = yield* readChildren(runId);
              const index = children.findIndex(
                (candidate) =>
                  candidate.pid === child.pid &&
                  candidate.startedAt === child.startedAt &&
                  candidate.label === child.label,
              );
              if (index === -1) return;
              yield* writeChildren(
                runId,
                children.filter((_, candidate) => candidate !== index),
              );
            }),
          )
          .pipe(Effect.ignore),
    ).pipe(Effect.orDie);
  });

  const changes = (projectId: ProjectId): Stream.Stream<Changed> =>
    subscribe(projectId, "unknown", false).pipe(
      Stream.filter((event): event is Changed => event._tag === "changed"),
    );

  const byWorktree = Effect.fn("RunStore.byWorktree")(function* (worktreePath: string) {
    const normalized = normalizePath(worktreePath);
    const active = [...(yield* Ref.get(runsRef)).values()].find(
      (run) =>
        run.status !== "discarded" &&
        run.status !== "closed" &&
        normalizePath(run.worktreePath) === normalized,
    );
    if (active !== undefined) return active;
    const unreadable = yield* Ref.get(unreadableRef);
    const uncertain = unreadable.some(
      (entry) =>
        entry.path !== releasePath &&
        (entry.worktreePath === undefined || normalizePath(entry.worktreePath) === normalized),
    );
    if (uncertain) {
      return yield* failure(
        "operation_failed",
        "An unreadable run file may own this merge worktree.",
      );
    }
    return null;
  });

  const refreshUnreadable = Effect.fnUntraced(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const entries = yield* Ref.get(unreadableRef);
    let runs = yield* Ref.get(runsRef);
    let release = yield* Ref.get(releaseRef);
    const revivedRuns: Run[] = [];
    let revivedRelease: Release | null = null;
    const kept: UnreadableRun[] = [];
    for (const entry of entries) {
      const exists = yield* Effect.result(fs.exists(entry.path));
      if (Result.isFailure(exists)) {
        kept.push({ ...entry, error: errorText(exists.failure) });
        continue;
      }
      if (!exists.success) continue;
      if (entry.path === runsRoot) {
        kept.push(entry);
        continue;
      }
      const read = yield* Effect.result(fs.readFileString(entry.path));
      if (Result.isFailure(read)) {
        kept.push({ ...entry, error: errorText(read.failure) });
        continue;
      }
      const text = read.success;
      if (entry.path === releasePath) {
        const decoded = yield* Effect.result(decodeRelease(text));
        if (Result.isFailure(decoded)) {
          kept.push({ ...entry, error: errorText(decoded.failure) });
          continue;
        }
        release = withUnknown(text, decoded.success);
        revivedRelease = release;
        continue;
      }
      const decoded = yield* Effect.result(decodeRun(text));
      if (Result.isFailure(decoded)) {
        kept.push({
          ...entry,
          error: errorText(decoded.failure),
          ...looseRunPaths(text),
        });
        continue;
      }
      const run = decoded.success;
      if (run.runId !== path.basename(path.dirname(entry.path))) {
        kept.push({
          ...entry,
          error: "The run id does not match its folder.",
          ...looseRunPaths(text),
        });
        continue;
      }
      let revived = applyRestart(withUnknown(text, run), now);
      if (
        revived.status === "removing" &&
        revived.removal !== undefined &&
        revived.removal.error === undefined
      ) {
        revived = {
          ...revived,
          removal: {
            ...revived.removal,
            error: "The app could not read this merge before. Try again.",
          },
        };
      }
      revivedRuns.push(revived);
      runs = new Map(runs).set(run.runId, revived);
    }
    yield* Ref.set(unreadableRef, kept);
    yield* Ref.set(runsRef, runs);
    yield* Ref.set(releaseRef, release);
    for (const revived of revivedRuns) {
      // A client would take an older run for its current one.
      if (currentFrom(runs, revived.projectId)?.runId !== revived.runId) continue;
      yield* publish(revived.projectId, () => savedRunEvent(null, revived));
    }
    if (revivedRelease !== null) {
      yield* publish(null, (run) => unsavedEvent(run, { release: revivedRelease }));
    }
  });

  const subscribe = (
    projectId: ProjectId,
    access: Access,
    includeSnapshot = true,
  ): Stream.Stream<SubscriptionEvent> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const old = includeSnapshot ? yield* legacy.read : { runs: [], unreadable: [] };
        const queue = yield* Queue.unbounded<SubscriptionEvent>();
        yield* Effect.addFinalizer(() =>
          Queue.offer(publications, { _tag: "unsubscribe", queue }).pipe(Effect.asVoid),
        );
        yield* lock.withPermits(1)(
          Effect.gen(function* () {
            yield* refreshUnreadable();
            const snapshot = snapshotOf({
              access,
              release: yield* Ref.get(releaseRef),
              run: currentFrom(yield* Ref.get(runsRef), projectId),
              unreadable: [
                ...(yield* Ref.get(unreadableRef)),
                ...old.unreadable,
                ...(yield* Ref.get(undeletedRef)),
              ],
            });
            yield* Queue.offer(publications, {
              _tag: "subscribe",
              projectId,
              snapshot,
              includeSnapshot,
              queue,
            });
          }),
        );
        return Stream.fromQueue(queue);
      }),
    );

  const showUndeleted = Effect.fn("RunStore.showUndeleted")(function* (
    folders: ReadonlyArray<UnreadableFile>,
  ) {
    if (Equal.equals(yield* Ref.get(undeletedRef), folders)) return;
    const old = yield* legacy.read;
    yield* lock.withPermits(1)(
      Effect.gen(function* () {
        yield* Ref.set(undeletedRef, folders);
        yield* Queue.offer(publications, {
          _tag: "unreadable",
          unreadable: [...(yield* Ref.get(unreadableRef)), ...old.unreadable, ...folders],
        });
      }),
    );
  });

  const publishRelease = (release: Release) =>
    publish(null, (run) => unsavedEvent(run, { release }));

  const publishProgress = Effect.fnUntraced(function* (release: Release) {
    progressShownAt = yield* Clock.currentTimeMillis;
    yield* publishRelease(release);
  });

  const publishWaitingProgress = lock.withPermits(1)(
    Effect.suspend(() => {
      const release = waitingProgress;
      waitingProgress = null;
      return release === null ? Effect.void : publishProgress(release);
    }),
  );

  const showProgress = Effect.fnUntraced(function* (release: Release) {
    const now = yield* Clock.currentTimeMillis;
    const pause = progressShownAt === null ? 0 : progressShownAt + PROGRESS_INTERVAL_MS - now;
    if (pause <= 0) return yield* publishProgress(release);
    const isScheduled = waitingProgress !== null;
    waitingProgress = release;
    if (isScheduled) return;
    yield* Effect.sleep(pause).pipe(
      Effect.andThen(publishWaitingProgress),
      Effect.forkIn(scope, { startImmediately: true }),
    );
  });

  const state = MergeState.of({
    runs: Ref.get(runsRef).pipe(
      Effect.map((runs) => [...runs.values()].filter((run) => run.status !== "closed")),
    ),
    release: Ref.get(releaseRef),
    changeRelease: Effect.fn("MergeState.changeRelease")(function* (f) {
      return yield* lock.withPermits(1)(
        Effect.uninterruptible(
          Effect.gen(function* () {
            const unreadable = (yield* Ref.get(unreadableRef)).find(
              (entry) => entry.path === releasePath,
            );
            if (unreadable !== undefined) {
              return yield* failure(
                "save_failed",
                `Unreadable release file ${releasePath}. Repair or remove it before changing the offer.`,
              );
            }
            const before = yield* Ref.get(releaseRef);
            const after = f(before);
            yield* saveRelease(after);
            yield* Ref.set(releaseRef, after);
            waitingProgress = null;
            yield* publishRelease(after);
            return after;
          }),
        ),
      );
    }),
    showRelease: Effect.fn("MergeState.showRelease")(function* (release) {
      yield* lock.withPermits(1)(
        Effect.suspend(() => {
          if (release.blocker?.progress !== undefined) return showProgress(release);
          waitingProgress = null;
          return publishRelease(release);
        }),
      );
    }),
    showAccess: Effect.fn("MergeState.showAccess")(function* (access) {
      yield* publish(null, (run) => unsavedEvent(run, { access }));
    }),
    subscribe: (projectId, access) => subscribe(projectId, access),
    unreadable: Effect.gen(function* () {
      const old = yield* legacy.read;
      return [...(yield* Ref.get(unreadableRef)), ...old.unreadable];
    }),
    readOutput: Effect.fn("MergeState.readOutput")(function* (runId, step) {
      yield* get(runId);
      return yield* outputLocks
        .withLock(
          runId,
          Effect.gen(function* () {
            const paths = outputPaths(runId, step);
            if (!(yield* fs.exists(paths.output))) return { text: "", truncated: false };
            const bytes = yield* fs.readFile(paths.output);
            return {
              text: NodeBuffer.Buffer.from(outputTail(bytes)).toString("utf8"),
              truncated: bytes.length > OUTPUT_LIMIT || (yield* fs.exists(paths.truncated)),
            };
          }),
        )
        .pipe(Effect.mapError(() => failure("operation_failed", "Could not read merge output.")));
    }),
    clearOutput: Effect.fn("MergeState.clearOutput")(function* (runId, step) {
      const paths = outputPaths(runId, step);
      yield* outputLocks
        .withLock(
          runId,
          Effect.gen(function* () {
            yield* fs.remove(paths.output, { force: true });
            yield* fs.remove(paths.truncated, { force: true });
          }),
        )
        .pipe(Effect.orDie);
    }),
    endChildren: Effect.fn("MergeState.endChildren")(function* (runId) {
      yield* childLocks.withLock(
        runId,
        Effect.gen(function* () {
          let remaining = yield* readChildren(runId);
          const seen = new Set<string>();
          for (const child of remaining) {
            const key = `${child.pid}:${child.startedAt}`;
            if (seen.has(key)) continue;
            seen.add(key);
            if (!(yield* childProcesses.isAlive(child.pid))) {
              remaining = remaining.filter(
                (candidate) => `${candidate.pid}:${candidate.startedAt}` !== key,
              );
              yield* writeChildren(runId, remaining);
              continue;
            }
            const startedAt = yield* childProcesses.processStartedAt(child.pid);
            if (startedAt === null) {
              return yield* failure(
                "invalid_state",
                `Cannot verify the start time of live child process ${child.pid}.`,
              );
            }
            if (Math.abs(startedAt - child.startedAt) <= CHILD_START_TIME_TOLERANCE_MS) {
              yield* childProcesses.end(child.pid);
              if (yield* childProcesses.isAlive(child.pid)) {
                return yield* failure(
                  "invalid_state",
                  `Child process ${child.pid} is still alive.`,
                );
              }
            }
            remaining = remaining.filter(
              (candidate) => `${candidate.pid}:${candidate.startedAt}` !== key,
            );
            yield* writeChildren(runId, remaining);
          }
        }),
      );
    }),
  });

  const store = RunStore.of({
    get,
    current,
    create,
    change,
    report,
    putBlob,
    getBlob,
    appendOutput,
    trackChild,
    changes,
    byWorktree,
    showUndeleted,
  });
  return Context.make(RunStore, store).pipe(Context.add(MergeState, state));
});

/** One instance backs both services. */
export const layer = Layer.effectContext(make);
