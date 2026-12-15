// oxlint-disable t3code/no-mock-soup-in-tests -- ++ test predates upstream's mock ban; migrate to fakes separately.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  type OrchestrationV2ThreadShellSnapshot,
  type Project,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import {
  UpstreamSyncEvent,
  UpstreamSyncRun,
  type UpstreamSyncRunStatus,
} from "@t3tools/contracts/plusplus/upstreamSync";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as UpstreamMergeAccess from "../UpstreamMergeAccess.ts";
import { AGENT_ACTION, userAction } from "./actions.ts";
import * as ProcessRunner from "./processRunner.ts";
import { readRunStates, runStateDirectory, writeRunState } from "./runState.ts";
import * as UpstreamSyncService from "./UpstreamSyncService.ts";

const PROJECT_ID = ProjectId.make("project-fork");
const TAG = "v1.2.3";
const HANDOFF_THREAD_ID = ThreadId.make("thread-handoff");
const BRANCH = `sync/upstream-${TAG}`;
const SYNC_SCRIPT = "scripts/upstream-sync.ts";
const KILLED_RESPONSE = { exitCode: 1, stdout: "", stderr: "killed" } as const;

/** An array answers each call in turn, then keeps repeating its last entry. */
type Response =
  | ProcessRunner.ProcessResult
  | "block"
  | "spawn-error"
  | "die"
  | Array<ProcessRunner.ProcessResult>;
type Overrides = Record<string, Response>;

const ok = (stdout = ""): ProcessRunner.ProcessResult => ({ exitCode: 0, stdout, stderr: "" });
const failed = (stderr: string): ProcessRunner.ProcessResult => ({
  exitCode: 1,
  stdout: "",
  stderr,
});

const keyOf = (command: Pick<ProcessRunner.ProcessCommand, "command" | "args">) =>
  [command.command, ...command.args].join(" ");
const syncKey = (subcommand: "prepare" | "resolve" | "verify" | "finish") =>
  `node ${SYNC_SCRIPT} ${subcommand} --tag ${TAG} --cwd . --events jsonl`;
const BRANCH_KEY = `git rev-parse --verify --quiet refs/heads/${BRANCH}`;
const MERGE_HEAD_KEY = "git rev-parse --verify --quiet MERGE_HEAD";
const UPSTREAM_URL = "https://github.com/pingdotgg/t3code.git";
const TAG_PROBE_KEY = `git ls-remote --exit-code ${UPSTREAM_URL} refs/tags/${TAG}`;
const INSTALL_KEY = "vp i --ignore-scripts";
const REBUILD_KEY = "vp pm rebuild esbuild node-pty sharp";
const ORIGIN_KEY = "git remote get-url origin";
const FMT_KEY = "vp run fmt:check";
const BOUNDARIES_KEY = "vp exec node scripts/check-fork-boundaries.ts HEAD";
const CHECK_KEY = "vp run check";
const FINISH_CHECK_KEYS = [FMT_KEY, BOUNDARIES_KEY, CHECK_KEY];
const FETCH_KEY = "git fetch --no-tags origin";
const OVERLAY_LOCALES = ["en", "de", "es", "fr", "ja", "ko", "pl", "pt-BR", "ru", "sv", "zh"];
const OVERLAY_CATALOGS = ["apps/web", "apps/mobile"].flatMap((app) =>
  OVERLAY_LOCALES.map((locale) => `${app}/src/plusplus/i18n/translations/${locale}.json`),
);
const I18N_GENERATE_KEY = "vp run i18n:plusplus:generate";
const I18N_STAGE_KEY = `git add -- ${OVERLAY_CATALOGS.join(" ")}`;

const encodeSyncEvent = Schema.encodeSync(Schema.fromJsonString(UpstreamSyncEvent));
const syncOutput = (events: ReadonlyArray<UpstreamSyncEvent>) =>
  `${events.map((event) => encodeSyncEvent(event)).join("\n")}\n`;
const syncSucceeded = (events: ReadonlyArray<UpstreamSyncEvent> = []) =>
  ok(syncOutput([...events, { _tag: "syncReady" }]));
const syncHalted = (
  stops: Extract<UpstreamSyncEvent, { _tag: "syncHalted" }>["stops"],
  events: ReadonlyArray<UpstreamSyncEvent> = [],
): ProcessRunner.ProcessResult => ({
  exitCode: 1,
  stdout: syncOutput([...events, { _tag: "syncHalted", stops }]),
  stderr: "resolver halted",
});

/** What the real script's verify prints when a gate fails: the gate event, no syncHalted, exit 1. */
const verifyGateFailed = (detail: string): ProcessRunner.ProcessResult => ({
  exitCode: 1,
  stdout: syncOutput([{ _tag: "gateResult", gate: "identity-scan", status: "failed", detail }]),
  stderr: "",
});

const CONFLICT_STOPS = [
  { stop: 3, path: "src/a.ts", reason: "Merge conflict" },
  { stop: 3, path: "docs/with space.md", reason: "Merge conflict" },
];
const CONFLICT_OVERRIDES: Overrides = {
  [syncKey("prepare")]: syncHalted(CONFLICT_STOPS, [
    {
      _tag: "syncStarted",
      tag: TAG,
      upstreamRef: `refs/upstream-sync/${TAG}`,
      pathCount: 2,
    },
  ]),
};

const healthyResponses: Overrides = {
  "node --version": ok("v24.0.0\n"),
  "vp --version": ok("1.8.0\n"),
  [ORIGIN_KEY]: ok("https://github.com/WianVDM/t3code.git\n"),
  [TAG_PROBE_KEY]: ok(`0123456789abcdef\trefs/tags/${TAG}\n`),
  [BRANCH_KEY]: failed(""),
  [MERGE_HEAD_KEY]: failed(""),
  [FETCH_KEY]: ok(),
  [INSTALL_KEY]: ok(),
  [REBUILD_KEY]: ok(),
  [syncKey("prepare")]: syncSucceeded([
    {
      _tag: "syncStarted",
      tag: TAG,
      upstreamRef: `refs/upstream-sync/${TAG}`,
      pathCount: 3,
    },
  ]),
  [syncKey("resolve")]: syncSucceeded(),
  [syncKey("verify")]: syncSucceeded(),
  [syncKey("finish")]: ok(),
  [FMT_KEY]: ok(),
  [BOUNDARIES_KEY]: ok(),
  [CHECK_KEY]: ok(),
  [I18N_GENERATE_KEY]: ok(),
  [I18N_STAGE_KEY]: ok(),
  [`git branch -D ${BRANCH}`]: ok(),
};

const makeFakeRunner = (overrides: Ref.Ref<Overrides>) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const calls = yield* Ref.make<ReadonlyArray<ProcessRunner.ProcessCommand>>([]);
    const killed = yield* Ref.make<ReadonlyArray<number>>([]);
    const blockedPids = yield* Queue.unbounded<number>();
    const blockers = yield* Ref.make<
      ReadonlyMap<number, Deferred.Deferred<ProcessRunner.ProcessResult>>
    >(new Map());
    const lastPid = yield* Ref.make(1000);

    const killPid = Effect.fn("fake.kill")(function* (pid: number) {
      yield* Ref.update(killed, (current) => [...current, pid]);
      const blocker = (yield* Ref.get(blockers)).get(pid);
      if (blocker !== undefined) yield* Deferred.succeed(blocker, KILLED_RESPONSE);
    });

    const respond = Effect.fn("fake.respond")(function* (command: ProcessRunner.ProcessCommand) {
      const [subcommand, action, , worktreePath] = command.args;
      if (command.command === "git" && subcommand === "worktree" && action === "add") {
        if (worktreePath !== undefined)
          yield* fileSystem.makeDirectory(worktreePath).pipe(Effect.orDie);
        return ok();
      }
      const key = keyOf(command);
      const scripted = (yield* Ref.get(overrides))[key];
      const removesWorktree =
        command.command === "git" && subcommand === "worktree" && action === "remove";
      const response = scripted ?? (removesWorktree ? ok() : healthyResponses[key]);
      if (response === undefined) return failed(`unscripted command: ${key}`);
      if (!Array.isArray(response)) return response;
      const priorCalls = (yield* Ref.get(calls)).filter((call) => keyOf(call) === key).length - 1;
      return (
        response[Math.min(priorCalls, response.length - 1)] ?? failed(`empty sequence: ${key}`)
      );
    });

    const runner = ProcessRunner.ProcessRunner.of({
      spawn: Effect.fn("fake.spawn")(function* (command) {
        yield* Ref.update(calls, (current) => [...current, command]);
        const pid = yield* Ref.updateAndGet(lastPid, (current) => current + 1);
        const response = yield* respond(command);
        if (response === "die") return yield* Effect.die(new Error("unexpected defect"));
        if (response === "spawn-error") {
          return yield* new ProcessRunner.ProcessSpawnError({
            command: command.command,
            cause: new Error("spawn ENOENT"),
          });
        }
        if (response !== "block") return { pid, result: Effect.succeed(response) };
        const blocker = yield* Deferred.make<ProcessRunner.ProcessResult>();
        yield* Ref.update(blockers, (current) => new Map(current).set(pid, blocker));
        yield* Queue.offer(blockedPids, pid);
        // Mirrors the real runner: closing the scope early kills the child.
        yield* Effect.addFinalizer(() =>
          Deferred.isDone(blocker).pipe(
            Effect.flatMap((done) => (done ? Effect.void : killPid(pid))),
          ),
        );
        return { pid, result: Deferred.await(blocker) };
      }),
    });

    const countOf = (key: string) =>
      Ref.get(calls).pipe(
        Effect.map((all) => all.filter((command) => keyOf(command) === key).length),
      );
    return { runner, calls, killed, blockedPids, countOf };
  });

const threadSnapshot = (activeRunIds: ReadonlyArray<string | null>) =>
  ({
    schemaVersion: 1,
    snapshotSequence: 0,
    threads: activeRunIds.map((activeRunId) => ({ activeRunId })),
    archivedThreads: [],
  }) as unknown as OrchestrationV2ThreadShellSnapshot;

interface HarnessOptions {
  readonly access?: boolean;
  readonly projectExists?: boolean;
  readonly overrides?: Overrides;
  readonly seed?: (paths: {
    readonly checkout: string;
    readonly worktree: string;
  }) => ReadonlyArray<unknown>;
}

const decodeRun = Schema.decodeUnknownEffect(UpstreamSyncRun);

const harness = <A, E>(
  options: HarnessOptions,
  body: (context: {
    readonly service: UpstreamSyncService.UpstreamSyncService["Service"];
    readonly fake: Effect.Success<ReturnType<typeof makeFakeRunner>>;
    readonly overrides: Ref.Ref<Overrides>;
    readonly activeThread: Ref.Ref<boolean>;
    readonly checkout: string;
    readonly worktree: string;
    readonly stateDirectory: string;
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "upstream-sync-service-" });
      const checkout = path.join(root, "t3code");
      const worktree = path.join(root, `t3code-upstream-sync-${TAG}`);
      yield* fileSystem.makeDirectory(checkout);
      const configLayer = ServerConfig.layerTest(root, root);
      const config = yield* ServerConfig.ServerConfig.pipe(Effect.provide(configLayer));
      const stateDirectory = yield* runStateDirectory(config.stateDir);
      for (const seeded of options.seed?.({ checkout, worktree }) ?? []) {
        const run = yield* decodeRun(seeded).pipe(Effect.orDie);
        yield* writeRunState(stateDirectory, run);
      }

      const overrides = yield* Ref.make<Overrides>(options.overrides ?? {});
      const activeThread = yield* Ref.make(false);
      const fake = yield* makeFakeRunner(overrides);
      const project: Project = {
        id: PROJECT_ID,
        title: "t3code",
        workspaceRoot: checkout,
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-12-02T10:00:00.000Z",
        updatedAt: "2026-12-02T10:00:00.000Z",
        deletedAt: null,
      };
      const dependencies = Layer.mergeAll(
        configLayer,
        Layer.mock(ProjectService.ProjectService)({
          getById: (projectId) =>
            Effect.succeed(
              projectId === PROJECT_ID && options.projectExists !== false
                ? Option.some(project)
                : Option.none(),
            ),
        }),
        Layer.succeed(UpstreamMergeAccess.UpstreamMergeAccess, {
          check: Effect.succeed(options.access !== false),
        }),
        Layer.mock(ProjectionStoreV2)({
          getShellSnapshot: () =>
            Ref.get(activeThread).pipe(
              Effect.map((active) => threadSnapshot(active ? ["run-1"] : [null])),
            ),
        }),
        Layer.succeed(ProcessRunner.ProcessRunner, fake.runner),
        SecureRandom.layerWebCrypto,
      );
      const layer = Layer.effect(
        UpstreamSyncService.UpstreamSyncService,
        UpstreamSyncService.make,
      ).pipe(Layer.provide(dependencies));
      return yield* Effect.gen(function* () {
        const service = yield* UpstreamSyncService.UpstreamSyncService;
        return yield* body({
          service,
          fake,
          overrides,
          activeThread,
          checkout,
          worktree,
          stateDirectory,
        });
      }).pipe(Effect.provide(layer));
    }),
  ).pipe(Effect.provide(NodeServices.layer));

const awaitStatus = (
  service: UpstreamSyncService.UpstreamSyncService["Service"],
  runId: string,
  status: UpstreamSyncRunStatus,
) =>
  service.subscribe(runId).pipe(
    Stream.filter((item) => (item._tag === "snapshot" ? item.run.status : item.status) === status),
    Stream.runHead,
    Effect.andThen(service.status(runId)),
  );

/** Fails fast with the run's actual status when a run settles somewhere other than the expected one. */
const awaitSettled = (service: UpstreamSyncService.UpstreamSyncService["Service"], runId: string) =>
  service.subscribe(runId).pipe(
    Stream.filter(
      (item) => (item._tag === "snapshot" ? item.run.status : item.status) !== "running",
    ),
    Stream.runHead,
    Effect.andThen(service.status(runId)),
  );

const failedPhaseGate = (
  gate: string,
  detail: string | undefined,
  next: "resume" | "discard" = "resume",
): UpstreamSyncEvent => ({
  _tag: "gateResult",
  gate,
  status: "failed",
  ...(detail === undefined ? {} : { detail }),
  action: userAction({ next }),
});

const callsOf = (calls: ReadonlyArray<ProcessRunner.ProcessCommand>, key: string) =>
  calls.filter((command) => keyOf(command) === key);

const phaseEventsOf = (run: UpstreamSyncRun) =>
  run.events.flatMap((event) =>
    event._tag === "phaseChanged" ? [`${event.phase}:${event.status}`] : [],
  );

const hasFailedGateOrHalt = (run: UpstreamSyncRun) =>
  run.events.some(
    (event) =>
      event._tag === "syncHalted" || (event._tag === "gateResult" && event.status === "failed"),
  );

it.effect(
  "runs preflight, setup, prepare, resolve and verify in a worktree beside the checkout",
  () =>
    harness({}, ({ service, fake, checkout, worktree, stateDirectory }) =>
      Effect.gen(function* () {
        const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
        expect(started.worktreePath).toBe(worktree);
        expect(started.branch).toBe(BRANCH);
        const ready = yield* awaitStatus(service, started.runId, "ready");

        expect(ready.lastCompletedPhase).toBe("verify");
        expect(phaseEventsOf(ready)).toEqual([
          "preflight:started",
          "preflight:completed",
          "setup:started",
          "setup:completed",
          "prepare:started",
          "prepare:completed",
          "resolve:started",
          "resolve:completed",
          "verify:started",
          "verify:completed",
        ]);
        expect(ready.events.map((event) => event._tag)).toContain("syncStarted");
        expect(ready.events[0]).toEqual({
          _tag: "phaseChanged",
          phase: "preflight",
          status: "started",
        });
        expect(ready.events.find((event) => event._tag === "syncStarted")).toEqual({
          _tag: "syncStarted",
          tag: TAG,
          upstreamRef: `refs/upstream-sync/${TAG}`,
          pathCount: 3,
        });
        expect(ready.events.at(-1)).toEqual({ _tag: "syncReady" });

        const calls = yield* Ref.get(fake.calls);
        const fetchIndex = calls.findIndex((command) => keyOf(command) === FETCH_KEY);
        const addIndex = calls.findIndex((command) => command.args[0] === "worktree");
        expect(fetchIndex).toBeGreaterThanOrEqual(0);
        expect(fetchIndex).toBeLessThan(addIndex);
        expect(calls[fetchIndex]?.cwd).toBe(checkout);
        expect(calls.find((command) => command.args[0] === "worktree")).toEqual({
          command: "git",
          args: ["worktree", "add", "--detach", worktree, "origin/main"],
          cwd: checkout,
        });
        expect(callsOf(calls, INSTALL_KEY).map((command) => command.cwd)).toEqual([worktree]);
        expect(callsOf(calls, REBUILD_KEY).map((command) => command.cwd)).toEqual([worktree]);
        expect(callsOf(calls, TAG_PROBE_KEY).map((command) => command.cwd)).toEqual([checkout]);
        expect(callsOf(calls, syncKey("prepare")).map((command) => command.cwd)).toEqual([
          worktree,
        ]);
        expect(callsOf(calls, syncKey("resolve")).map((command) => command.cwd)).toEqual([
          worktree,
        ]);
        expect(yield* readRunStates(stateDirectory)).toEqual([ready]);
      }),
    ),
);

it.effect("rejects a tag that is not a stable vX.Y.Z", () =>
  harness({}, ({ service, fake }) =>
    Effect.gen(function* () {
      for (const tag of ["1.2.3", "v1.2", "v1.2.3-nightly.20260101.1", "v1.2.3; rm -rf /", ""]) {
        const error = yield* service.start({ projectId: PROJECT_ID, tag }).pipe(Effect.flip);
        expect(error.code).toBe("invalid_tag");
      }
      expect(yield* Ref.get(fake.calls)).toEqual([]);
    }),
  ),
);

it.effect("rejects an unknown project and a project whose origin is not the fork", () =>
  harness(
    { overrides: { [ORIGIN_KEY]: ok("https://github.com/pingdotgg/t3code.git") } },
    ({ service, fake }) =>
      Effect.gen(function* () {
        const notFork = yield* service.start({ projectId: PROJECT_ID, tag: TAG }).pipe(Effect.flip);
        expect(notFork.code).toBe("origin_not_fork");
        const unknown = yield* service
          .start({ projectId: ProjectId.make("project-missing"), tag: TAG })
          .pipe(Effect.flip);
        expect(unknown.code).toBe("project_not_found");
        expect(yield* service.current({ projectId: PROJECT_ID })).toBeNull();
        expect(
          (yield* Ref.get(fake.calls)).filter((command) => command.args[0] === "worktree"),
        ).toEqual([]);
      }),
  ),
);

it.effect("fails every operate method without push access, but still reads", () =>
  harness({ access: false }, ({ service }) =>
    Effect.gen(function* () {
      const denied = [
        service.start({ projectId: PROJECT_ID, tag: TAG }),
        service.cancel("run-1"),
        service.resume("run-1"),
        service.rerun("run-1"),
        service.finish("run-1"),
        service.discard("run-1"),
        service.recordHandoff("run-1", HANDOFF_THREAD_ID),
      ];
      for (const attempt of denied) {
        expect((yield* Effect.flip(attempt)).code).toBe("access_denied");
      }
      expect(yield* service.current({ projectId: PROJECT_ID })).toBeNull();
      expect((yield* Effect.flip(service.status("run-1"))).code).toBe("run_not_found");
    }),
  ),
);

it.effect("returns one run for concurrent and repeated starts", () =>
  harness({}, ({ service, fake }) =>
    Effect.gen(function* () {
      const [first, second] = yield* Effect.all(
        [
          service.start({ projectId: PROJECT_ID, tag: TAG }),
          service.start({ projectId: PROJECT_ID, tag: TAG }),
        ],
        { concurrency: "unbounded" },
      );
      expect(second.runId).toBe(first.runId);
      yield* awaitStatus(service, first.runId, "ready");
      const again = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      expect(again.runId).toBe(first.runId);
      expect((yield* service.current({ projectId: PROJECT_ID }))?.runId).toBe(first.runId);
      expect(
        (yield* Ref.get(fake.calls)).filter((command) => command.args[0] === "worktree"),
      ).toHaveLength(1);
    }),
  ),
);

it.effect("refuses to start another tag while a sync is unfinished, naming it", () =>
  harness({}, ({ service, fake }) =>
    Effect.gen(function* () {
      const first = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      yield* awaitStatus(service, first.runId, "ready");
      const error = yield* service
        .start({ projectId: PROJECT_ID, tag: "v9.9.9" })
        .pipe(Effect.flip);
      expect(error.code).toBe("invalid_state");
      expect(error.message).toContain(TAG);
      expect(error.message).toContain("ready");
      expect((yield* service.current({ projectId: PROJECT_ID }))?.runId).toBe(first.runId);
      expect(yield* fake.countOf(syncKey("prepare"))).toBe(1);
    }),
  ),
);

it.effect("reports a git that cannot start as operation_failed, not origin_not_fork", () =>
  harness({ overrides: { [ORIGIN_KEY]: "spawn-error" } }, ({ service }) =>
    Effect.gen(function* () {
      const error = yield* service.start({ projectId: PROJECT_ID, tag: TAG }).pipe(Effect.flip);
      expect(error.code).toBe("operation_failed");
      expect(error.message).toBe("Could not run git.");
      expect(yield* service.current({ projectId: PROJECT_ID })).toBeNull();
    }),
  ),
);

it.effect("fails the setup phase without adding a worktree when the fetch fails", () =>
  harness(
    { overrides: { [FETCH_KEY]: failed("fatal: unable to access origin") } },
    ({ service, fake }) =>
      Effect.gen(function* () {
        const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
        const failedRun = yield* awaitStatus(service, started.runId, "failed");
        expect(failedRun.haltReason).toBe("git fetch failed: fatal: unable to access origin");
        expect(failedRun.events).toContainEqual(failedPhaseGate("setup", failedRun.haltReason));
        expect((yield* Ref.get(fake.calls)).some((call) => call.args[0] === "worktree")).toBe(
          false,
        );
      }),
  ),
);

it.effect("fails the setup phase with a named reason when vp cannot start", () =>
  harness({ overrides: { [INSTALL_KEY]: "spawn-error" } }, ({ service }) =>
    Effect.gen(function* () {
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      const failedRun = yield* awaitStatus(service, started.runId, "failed");
      expect(failedRun.haltReason).toBe("Failed to start vp. spawn ENOENT");
      expect(failedRun.events.slice(-2)).toEqual([
        failedPhaseGate("setup", failedRun.haltReason),
        { _tag: "phaseChanged", phase: "setup", status: "failed" },
      ]);
    }),
  ),
);

it.effect("starts on a checkout without an upstream remote", () =>
  harness(
    { overrides: { "git remote get-url upstream": failed("error: No such remote 'upstream'") } },
    ({ service, fake, checkout, worktree }) =>
      Effect.gen(function* () {
        const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
        yield* awaitStatus(service, started.runId, "ready");
        const calls = yield* Ref.get(fake.calls);
        expect(calls.find((command) => command.args[0] === "worktree")).toEqual({
          command: "git",
          args: ["worktree", "add", "--detach", worktree, "origin/main"],
          cwd: checkout,
        });
        expect(callsOf(calls, "git remote get-url upstream")).toEqual([]);
      }),
  ),
);

it.effect("halts on a missing upstream tag before creating the worktree", () =>
  harness(
    { overrides: { [TAG_PROBE_KEY]: { exitCode: 2, stdout: "", stderr: "" } } },
    ({ service, fake, overrides }) =>
      Effect.gen(function* () {
        const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
        const halted = yield* awaitStatus(service, started.runId, "halted");
        expect(halted.haltReason).toBe(
          `Upstream tag ${TAG} was not found at ${UPSTREAM_URL}. Discard this run, then start again with an existing release tag.`,
        );
        expect(halted.phase).toBe("preflight");
        expect(halted.lastCompletedPhase).toBeUndefined();
        expect(halted.events).toContainEqual({
          _tag: "gateResult",
          gate: "preflight",
          status: "failed",
          detail: halted.haltReason,
          action: userAction({ next: "discard" }),
        });
        const calls = yield* Ref.get(fake.calls);
        expect(calls.filter((call) => call.args[0] === "worktree")).toEqual([]);
        for (const key of [FETCH_KEY, INSTALL_KEY, REBUILD_KEY]) {
          expect(callsOf(calls, key)).toEqual([]);
        }

        yield* service.discard(started.runId);
        const otherTag = "v1.2.4";
        yield* Ref.set(overrides, {
          [`git ls-remote --exit-code ${UPSTREAM_URL} refs/tags/${otherTag}`]: ok(),
          [`git rev-parse --verify --quiet refs/heads/sync/upstream-${otherTag}`]: failed(""),
        });
        const next = yield* service.start({ projectId: PROJECT_ID, tag: otherTag });
        expect(next.runId).not.toBe(started.runId);
        expect(next.tag).toBe(otherTag);
        expect((yield* service.current({ projectId: PROJECT_ID }))?.runId).toBe(next.runId);
      }),
  ),
);

it.effect("halts on a failed tag lookup, then resumes into setup once the network is back", () =>
  harness(
    { overrides: { [TAG_PROBE_KEY]: failed("fatal: Could not resolve host: github.com") } },
    ({ service, fake, overrides, stateDirectory }) =>
      Effect.gen(function* () {
        const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
        const halted = yield* awaitStatus(service, started.runId, "halted");
        expect(halted.haltReason).toBe(
          `Could not check upstream tag ${TAG} at ${UPSTREAM_URL}: fatal: Could not resolve host: github.com. Check the network connection and GitHub access, then resume.`,
        );
        const staleGate = failedPhaseGate("preflight", halted.haltReason);
        expect(halted.events).toContainEqual(staleGate);
        expect((yield* Ref.get(fake.calls)).filter((call) => call.args[0] === "worktree")).toEqual(
          [],
        );

        yield* Ref.set(overrides, {});
        const resumed = yield* service.resume(started.runId);
        expect(resumed.status).toBe("running");
        expect(hasFailedGateOrHalt(resumed)).toBe(false);
        const ready = yield* awaitStatus(service, started.runId, "ready");
        expect(ready.haltReason).toBeUndefined();
        expect(ready.events).not.toContainEqual(staleGate);
        expect(phaseEventsOf(ready).filter((event) => event === "setup:started")).toHaveLength(1);
        const snapshot = yield* service.subscribe(started.runId).pipe(Stream.runHead);
        expect(Option.getOrUndefined(snapshot)).toEqual({ _tag: "snapshot", run: ready });
        expect((yield* readRunStates(stateDirectory))[0]?.events).toContainEqual(staleGate);
        expect(yield* fake.countOf("node --version")).toBe(2);
      }),
  ),
);

it.effect("installs without lifecycle scripts, then rebuilds only the native dependencies", () =>
  harness({}, ({ service, fake, worktree }) =>
    Effect.gen(function* () {
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      yield* awaitStatus(service, started.runId, "ready");
      const setupCommands = (yield* Ref.get(fake.calls))
        .filter((command) => command.command === "vp" && command.cwd === worktree)
        .map(keyOf);
      expect(setupCommands).toEqual([INSTALL_KEY, REBUILD_KEY]);
    }),
  ),
);

it.effect("fails the setup phase with a named reason when the native rebuild fails", () =>
  harness({ overrides: { [REBUILD_KEY]: failed("sharp: build failed") } }, ({ service }) =>
    Effect.gen(function* () {
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      const failedRun = yield* awaitStatus(service, started.runId, "failed");
      expect(failedRun.haltReason).toBe("vp pm rebuild failed: sharp: build failed");
      expect(failedRun.events).toContainEqual(failedPhaseGate("setup", failedRun.haltReason));
    }),
  ),
);

it.effect("halts preflight when the sync branch already exists", () =>
  harness({ overrides: { [BRANCH_KEY]: ok() } }, ({ service, checkout }) =>
    Effect.gen(function* () {
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      const halted = yield* awaitStatus(service, started.runId, "halted");
      expect(halted.haltReason).toBe(
        `Branch ${BRANCH} already exists. Run: git branch -D ${BRANCH}`,
      );
      expect(halted.events).toContainEqual({
        _tag: "gateResult",
        gate: "preflight",
        status: "failed",
        detail: halted.haltReason,
        action: userAction({
          next: "resume",
          commands: [`git branch -D ${BRANCH}`],
          cwd: checkout,
        }),
      });
    }),
  ),
);

it.effect("records resolver path classes, seam outcomes, gates, and stops 1 through 6", () =>
  harness(
    {
      overrides: {
        [syncKey("prepare")]: syncHalted(
          [
            { stop: 1, path: "src/a.ts", reason: "anchor lost" },
            { stop: 2, path: "src/a.ts", reason: "genuine overlap" },
            { stop: 3, path: "src/b.ts", reason: "no ops to replay" },
            { stop: 4, reason: "lockfile gate failed" },
          ],
          [
            {
              _tag: "syncStarted",
              tag: TAG,
              upstreamRef: `refs/upstream-sync/${TAG}`,
              pathCount: 2,
            },
            {
              _tag: "pathResolved",
              path: "src/a.ts",
              class: "seamed",
              rule: "replay",
              flags: [5],
            },
            {
              _tag: "seamOutcome",
              path: "src/a.ts",
              seamId: "demo.a",
              outcome: "halted",
              stop: 1,
              reason: "anchor lost",
            },
            {
              _tag: "pathResolved",
              path: "src/b.ts",
              class: "add-add",
              rule: "keep ours",
              flags: [6],
            },
            {
              _tag: "gateResult",
              gate: "lockfile-scope",
              status: "failed",
              detail: "lockfile gate failed",
            },
          ],
        ),
      },
    },
    ({ service }) =>
      Effect.gen(function* () {
        const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
        const halted = yield* awaitStatus(service, started.runId, "halted");
        expect(halted.stops.map((stop) => stop.stop)).toEqual([1, 2, 3, 4]);
        expect(halted.stops.map((stop) => stop.action)).toEqual(Array(4).fill(AGENT_ACTION));
        expect(
          halted.events.flatMap((event) =>
            event._tag === "pathResolved" ? (event.flags ?? []) : [],
          ),
        ).toEqual([5, 6]);
        expect(halted.events.map((event) => event._tag)).toContain("seamOutcome");
        expect(halted.events).toContainEqual({
          _tag: "gateResult",
          gate: "lockfile-scope",
          status: "failed",
          detail: "lockfile gate failed",
          action: AGENT_ACTION,
        });
        expect(halted.events.filter((event) => event._tag !== "phaseChanged")).toEqual([
          {
            _tag: "syncStarted",
            tag: TAG,
            upstreamRef: `refs/upstream-sync/${TAG}`,
            pathCount: 2,
          },
          {
            _tag: "pathResolved",
            path: "src/a.ts",
            class: "seamed",
            rule: "replay",
            flags: [5],
          },
          {
            _tag: "seamOutcome",
            path: "src/a.ts",
            seamId: "demo.a",
            outcome: "halted",
            stop: 1,
            reason: "anchor lost",
          },
          {
            _tag: "pathResolved",
            path: "src/b.ts",
            class: "add-add",
            rule: "keep ours",
            flags: [6],
          },
          {
            _tag: "gateResult",
            gate: "lockfile-scope",
            status: "failed",
            detail: "lockfile gate failed",
            action: AGENT_ACTION,
          },
          { _tag: "syncHalted", stops: halted.stops },
        ]);
        expect(halted.lastCompletedPhase).toBe("prepare");
      }),
  ),
);

it.effect("finishes without verifying when prepare reports an integrated tag", () =>
  harness(
    {
      overrides: {
        [syncKey("prepare")]: ok(
          syncOutput([{ _tag: "syncAlreadyIntegrated", tag: TAG, baseRef: "origin/main" }]),
        ),
      },
    },
    ({ service, fake }) =>
      Effect.gen(function* () {
        const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
        const finished = yield* awaitStatus(service, started.runId, "finished");
        expect(finished.haltReason).toBe(
          `${TAG} is already integrated into origin/main; no merge is needed.`,
        );
        expect(finished.events.at(-1)).toEqual({
          _tag: "syncAlreadyIntegrated",
          tag: TAG,
          baseRef: "origin/main",
        });
        expect(yield* fake.countOf(syncKey("verify"))).toBe(0);
      }),
  ),
);

it.effect("fails the run when a resolver stdout line does not decode", () =>
  harness({ overrides: { [syncKey("prepare")]: ok("not-json\n") } }, ({ service }) =>
    Effect.gen(function* () {
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      const failedRun = yield* awaitStatus(service, started.runId, "failed");
      expect(failedRun.haltReason).toBe("prepare emitted an invalid event on stdout line 1.");
      expect(failedRun.events.slice(-2)).toEqual([
        failedPhaseGate("prepare", failedRun.haltReason),
        { _tag: "phaseChanged", phase: "prepare", status: "failed" },
      ]);
    }),
  ),
);

it.effect("fails the run when a resolver exits without a terminal event", () =>
  harness(
    {
      overrides: {
        [syncKey("prepare")]: ok(
          syncOutput([
            {
              _tag: "syncStarted",
              tag: TAG,
              upstreamRef: `refs/upstream-sync/${TAG}`,
              pathCount: 1,
            },
          ]),
        ),
      },
    },
    ({ service }) =>
      Effect.gen(function* () {
        const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
        const failedRun = yield* awaitStatus(service, started.runId, "failed");
        expect(failedRun.haltReason).toContain("without a terminal event");
        expect(failedRun.events).toContainEqual(failedPhaseGate("prepare", failedRun.haltReason));
      }),
  ),
);

it.effect("halts at stop 4 when verify reports a failed gate without a terminal event", () =>
  harness(
    { overrides: { [syncKey("verify")]: verifyGateFailed("lint broke") } },
    ({ service, overrides }) =>
      Effect.gen(function* () {
        const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
        const halted = yield* awaitStatus(service, started.runId, "halted");
        expect(halted.stops).toEqual([{ stop: 4, reason: "lint broke", action: AGENT_ACTION }]);
        expect(halted.haltReason).toBe("lint broke");
        expect(halted.lastCompletedPhase).toBe("resolve");
        expect(halted.events.at(-1)).toEqual({ _tag: "syncHalted", stops: halted.stops });
        const staleHalt = halted.events.at(-1);

        yield* Ref.set(overrides, {});
        yield* service.rerun(started.runId);
        const ready = yield* awaitStatus(service, started.runId, "ready");
        expect(ready.stops).toEqual([]);
        expect(ready.events).not.toContainEqual(staleHalt);
      }),
  ),
);

it.effect("reruns from resolve after verify halts", () =>
  harness(
    { overrides: { [syncKey("verify")]: verifyGateFailed("lint broke") } },
    ({ service, fake, overrides }) =>
      Effect.gen(function* () {
        const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
        const halted = yield* awaitSettled(service, started.runId);
        expect(halted.status).toBe("halted");
        expect(halted.lastCompletedPhase).toBe("resolve");

        yield* Ref.set(overrides, {});
        const restarted = yield* service.rerun(started.runId);
        expect(restarted.phase).toBe("resolve");
        expect(restarted.lastCompletedPhase).toBe("prepare");
        expect(hasFailedGateOrHalt(restarted)).toBe(false);
        const ready = yield* awaitSettled(service, started.runId);

        expect(ready.status).toBe("ready");
        expect(ready.lastCompletedPhase).toBe("verify");
        expect(phaseEventsOf(ready).slice(-4)).toEqual([
          "resolve:started",
          "resolve:completed",
          "verify:started",
          "verify:completed",
        ]);
        expect(yield* fake.countOf(syncKey("prepare"))).toBe(1);
        expect(yield* fake.countOf(syncKey("resolve"))).toBe(2);
        expect(yield* fake.countOf(syncKey("verify"))).toBe(2);
      }),
  ),
);

it.effect("keeps prepare as the last completed phase when resolve halts", () =>
  harness(
    {
      overrides: {
        [syncKey("resolve")]: syncHalted([{ stop: 3, path: "src/a.ts", reason: "Merge conflict" }]),
      },
    },
    ({ service, fake }) =>
      Effect.gen(function* () {
        const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
        const halted = yield* awaitSettled(service, started.runId);

        expect(halted.status).toBe("halted");
        expect(halted.phase).toBe("resolve");
        expect(halted.lastCompletedPhase).toBe("prepare");
        expect(halted.stops).toEqual([
          { stop: 3, path: "src/a.ts", reason: "Merge conflict", action: AGENT_ACTION },
        ]);
        expect(phaseEventsOf(halted).slice(-2)).toEqual(["resolve:started", "resolve:failed"]);
        expect(yield* fake.countOf(syncKey("verify"))).toBe(0);
      }),
  ),
);

it.effect("halts at stop 4 with the first stderr line when verify exits without any event", () =>
  harness(
    { overrides: { [syncKey("verify")]: failed("merge state is dirty\nmore detail") } },
    ({ service }) =>
      Effect.gen(function* () {
        const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
        const halted = yield* awaitStatus(service, started.runId, "halted");
        expect(halted.stops).toEqual([
          { stop: 4, reason: "merge state is dirty", action: AGENT_ACTION },
        ]);
        expect(halted.haltReason).toBe("merge state is dirty");
      }),
  ),
);

it.effect("verifies again when a rerun is cancelled during verify after resolve completes", () =>
  harness({ overrides: CONFLICT_OVERRIDES }, ({ service, fake, overrides }) =>
    Effect.gen(function* () {
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      yield* awaitStatus(service, started.runId, "halted");

      yield* Ref.set(overrides, { [syncKey("verify")]: "block" });
      yield* service.rerun(started.runId);
      yield* Queue.take(fake.blockedPids);
      const cancelled = yield* service.cancel(started.runId);
      expect(cancelled.lastCompletedPhase).toBe("resolve");

      yield* Ref.set(overrides, {});
      const resumed = yield* service.resume(started.runId);
      expect(resumed.phase).toBe("verify");
      yield* awaitStatus(service, started.runId, "ready");
      expect(yield* fake.countOf(syncKey("resolve"))).toBe(1);
      expect(yield* fake.countOf(syncKey("verify"))).toBe(2);
    }),
  ),
);

it.effect("verifies again when a ready run's rerun is cancelled during verify", () =>
  harness({}, ({ service, fake, overrides }) =>
    Effect.gen(function* () {
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      yield* awaitStatus(service, started.runId, "ready");

      yield* Ref.set(overrides, { [syncKey("verify")]: "block" });
      yield* service.rerun(started.runId);
      yield* Queue.take(fake.blockedPids);
      const cancelled = yield* service.cancel(started.runId);
      expect(cancelled.lastCompletedPhase).toBe("resolve");

      yield* Ref.set(overrides, {});
      yield* service.resume(started.runId);
      yield* awaitStatus(service, started.runId, "ready");
      expect(yield* fake.countOf(syncKey("resolve"))).toBe(2);
      expect(yield* fake.countOf(syncKey("verify"))).toBe(3);
    }),
  ),
);

it.effect("resumes at resolve when a ready run's rerun is cancelled during resolve", () =>
  harness({}, ({ service, fake, overrides }) =>
    Effect.gen(function* () {
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      yield* awaitStatus(service, started.runId, "ready");

      yield* Ref.set(overrides, { [syncKey("resolve")]: "block" });
      yield* service.rerun(started.runId);
      yield* Queue.take(fake.blockedPids);
      const cancelled = yield* service.cancel(started.runId);
      expect(cancelled.lastCompletedPhase).toBe("prepare");

      yield* Ref.set(overrides, {});
      const resumed = yield* service.resume(started.runId);
      expect(resumed.phase).toBe("resolve");
      const ready = yield* awaitSettled(service, started.runId);

      expect(ready.status).toBe("ready");
      expect(yield* fake.countOf(syncKey("prepare"))).toBe(1);
      expect(yield* fake.countOf(syncKey("resolve"))).toBe(3);
      expect(yield* fake.countOf(syncKey("verify"))).toBe(2);
    }),
  ),
);

it.effect("a rerun that halts in resolve cannot resume to ready", () =>
  harness({}, ({ service, fake, overrides }) =>
    Effect.gen(function* () {
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      yield* awaitStatus(service, started.runId, "ready");

      const resolveHalted = {
        [syncKey("resolve")]: syncHalted([{ stop: 3, path: "src/a.ts", reason: "Merge conflict" }]),
      };
      yield* Ref.set(overrides, resolveHalted);
      yield* service.rerun(started.runId);
      const halted = yield* awaitSettled(service, started.runId);
      expect(halted.status).toBe("halted");
      expect(halted.lastCompletedPhase).toBe("prepare");

      const stillHalting = yield* service.resume(started.runId);
      expect(stillHalting.phase).toBe("resolve");
      expect((yield* awaitSettled(service, started.runId)).status).toBe("halted");
      expect(yield* fake.countOf(syncKey("verify"))).toBe(1);

      yield* Ref.set(overrides, {});
      yield* service.resume(started.runId);
      const ready = yield* awaitSettled(service, started.runId);
      expect(ready.status).toBe("ready");
      expect(yield* fake.countOf(syncKey("verify"))).toBe(2);
    }),
  ),
);

it.effect("fails a phase whose resolver output passes the retention cap", () =>
  harness(
    {
      overrides: {
        [syncKey("prepare")]: { exitCode: 0, stdout: "", stderr: "", stdoutTruncated: true },
      },
    },
    ({ service }) =>
      Effect.gen(function* () {
        const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
        const failedRun = yield* awaitStatus(service, started.runId, "failed");
        expect(failedRun.haltReason).toBe(
          `prepare output exceeded ${ProcessRunner.FULL_STDOUT_LIMIT_BYTES} bytes.`,
        );
        expect(failedRun.events).toContainEqual(failedPhaseGate("prepare", failedRun.haltReason));
      }),
  ),
);

it.effect("tells the user to discard when a resumed prepare cannot resolve its merge", () =>
  harness({ overrides: { [syncKey("prepare")]: "block" } }, ({ service, fake, overrides }) =>
    Effect.gen(function* () {
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      yield* Queue.take(fake.blockedPids);
      yield* service.cancel(started.runId);

      yield* Ref.set(overrides, {
        [BRANCH_KEY]: ok(),
        [MERGE_HEAD_KEY]: ok(),
        [syncKey("resolve")]: failed("no recorded resolution"),
      });
      yield* service.resume(started.runId);
      const failedRun = yield* awaitStatus(service, started.runId, "failed");

      expect(failedRun.haltReason).toContain("Discard this run");
      expect(failedRun.haltReason).toContain(BRANCH);
      expect(failedRun.haltReason).toContain("no recorded resolution");
      expect(failedRun.events).toContainEqual(
        failedPhaseGate("prepare", failedRun.haltReason, "discard"),
      );
    }),
  ),
);

it.effect("cancels by the captured pid and keeps the worktree", () =>
  harness({ overrides: { [INSTALL_KEY]: "block" } }, ({ service, fake, worktree }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      const pid = yield* Queue.take(fake.blockedPids);

      const cancelled = yield* service.cancel(started.runId);
      expect(cancelled.status).toBe("cancelled");
      expect(yield* Ref.get(fake.killed)).toEqual([pid]);

      expect((yield* service.status(started.runId)).status).toBe("cancelled");
      expect(yield* fileSystem.exists(worktree)).toBe(true);
      const calls = yield* Ref.get(fake.calls);
      expect(calls.some((command) => command.args.includes("remove"))).toBe(false);
      expect(calls.some((command) => command.args[0] === SYNC_SCRIPT)).toBe(false);
    }),
  ),
);

it.effect(
  "lets a quick resume run beside a cancelled child without the stale fiber interfering",
  () =>
    harness({ overrides: { [INSTALL_KEY]: "block" } }, ({ service, fake, overrides }) =>
      Effect.gen(function* () {
        const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
        const blockedPid = yield* Queue.take(fake.blockedPids);

        yield* service.cancel(started.runId);
        yield* Ref.set(overrides, {});
        yield* service.resume(started.runId);
        const ready = yield* awaitStatus(service, started.runId, "ready");

        expect(yield* Ref.get(fake.killed)).toEqual([blockedPid]);
        expect(
          ready.events.filter(
            (event) => event._tag === "phaseChanged" && event.status === "failed",
          ),
        ).toEqual([]);
        expect(ready.haltReason).toBeUndefined();
        expect(yield* fake.countOf(INSTALL_KEY)).toBe(2);
        expect(yield* fake.countOf(syncKey("verify"))).toBe(1);
      }),
    ),
);

it.effect("refuses to cancel a run that is not running", () =>
  harness({}, ({ service }) =>
    Effect.gen(function* () {
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      yield* awaitStatus(service, started.runId, "ready");
      expect((yield* Effect.flip(service.cancel(started.runId))).code).toBe("invalid_state");
    }),
  ),
);

it.effect("resumes a cancelled run from its last completed phase", () =>
  harness({ overrides: { [syncKey("prepare")]: "block" } }, ({ service, fake, overrides }) =>
    Effect.gen(function* () {
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      yield* Queue.take(fake.blockedPids);
      const cancelled = yield* service.cancel(started.runId);
      expect(cancelled.lastCompletedPhase).toBe("setup");

      yield* Ref.set(overrides, {});
      const resumed = yield* service.resume(started.runId);
      expect(resumed.phase).toBe("prepare");
      const ready = yield* awaitStatus(service, started.runId, "ready");

      expect(ready.lastCompletedPhase).toBe("verify");
      expect(yield* fake.countOf("node --version")).toBe(1);
      expect(yield* fake.countOf(INSTALL_KEY)).toBe(1);
      expect(yield* fake.countOf(syncKey("prepare"))).toBe(2);
      expect(yield* fake.countOf(syncKey("verify"))).toBe(1);
      expect(
        (yield* Ref.get(fake.calls)).filter((call) => call.args[0] === "worktree"),
      ).toHaveLength(1);
    }),
  ),
);

it.effect("resumes a halted prepare through resolve before verify", () =>
  harness({ overrides: CONFLICT_OVERRIDES }, ({ service, fake, overrides }) =>
    Effect.gen(function* () {
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      const halted = yield* awaitStatus(service, started.runId, "halted");
      expect(halted.lastCompletedPhase).toBe("prepare");

      yield* Ref.set(overrides, {});
      const resumed = yield* service.resume(started.runId);
      expect(resumed.phase).toBe("resolve");
      const ready = yield* awaitSettled(service, started.runId);

      expect(ready.status).toBe("ready");
      expect(ready.lastCompletedPhase).toBe("verify");
      expect(phaseEventsOf(ready).slice(-4)).toEqual([
        "resolve:started",
        "resolve:completed",
        "verify:started",
        "verify:completed",
      ]);
      expect(yield* fake.countOf(syncKey("prepare"))).toBe(1);
      expect(yield* fake.countOf(syncKey("resolve"))).toBe(1);
      expect(yield* fake.countOf(syncKey("verify"))).toBe(1);
    }),
  ),
);

it.effect("resolves an existing merge instead of preparing it again", () =>
  harness({ overrides: { [syncKey("prepare")]: "block" } }, ({ service, fake, overrides }) =>
    Effect.gen(function* () {
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      yield* Queue.take(fake.blockedPids);
      yield* service.cancel(started.runId);

      yield* Ref.set(overrides, {
        [BRANCH_KEY]: ok(),
        [MERGE_HEAD_KEY]: ok(),
        [syncKey("resolve")]: syncHalted([{ stop: 3, path: "src/a.ts", reason: "Merge conflict" }]),
      });
      yield* service.resume(started.runId);
      const halted = yield* awaitStatus(service, started.runId, "halted");

      expect(halted.stops).toEqual([
        { stop: 3, path: "src/a.ts", reason: "Merge conflict", action: AGENT_ACTION },
      ]);
      expect(halted.lastCompletedPhase).toBe("prepare");
      expect(yield* fake.countOf(syncKey("prepare"))).toBe(1);
      expect(yield* fake.countOf(syncKey("resolve"))).toBe(1);
    }),
  ),
);

it.effect("halts a resumed prepare that left a branch or merge behind without the other", () =>
  harness({ overrides: { [syncKey("prepare")]: "block" } }, ({ service, fake, overrides }) =>
    Effect.gen(function* () {
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      yield* Queue.take(fake.blockedPids);
      yield* service.cancel(started.runId);

      yield* Ref.set(overrides, { [BRANCH_KEY]: ok() });
      yield* service.resume(started.runId);
      const halted = yield* awaitStatus(service, started.runId, "halted");

      expect(halted.haltReason).toContain("Discard this run");
      expect(halted.haltReason).toContain(BRANCH);
      expect(halted.lastCompletedPhase).toBe("setup");
      expect(halted.events).toContainEqual(
        failedPhaseGate("prepare", halted.haltReason, "discard"),
      );
      expect(yield* fake.countOf(syncKey("prepare"))).toBe(1);
    }),
  ),
);

it.effect("turns a run recorded as running into interrupted on boot, and resumes it", () =>
  harness(
    {
      seed: ({ checkout, worktree }) => [
        {
          runId: "run-crashed",
          projectId: PROJECT_ID,
          tag: TAG,
          forkCheckoutPath: checkout,
          worktreePath: worktree,
          branch: BRANCH,
          phase: "prepare",
          status: "running",
          lastCompletedPhase: "setup",
          stops: [],
          events: [],
          createdAt: "2026-12-02T10:00:00.000Z",
          updatedAt: "2026-12-02T10:01:00.000Z",
        },
        {
          runId: "run-done",
          projectId: PROJECT_ID,
          tag: "v0.9.0",
          forkCheckoutPath: checkout,
          worktreePath: `${worktree}-old`,
          branch: "sync/upstream-v0.9.0",
          phase: "finish",
          status: "finished",
          lastCompletedPhase: "finish",
          stops: [],
          events: [],
          createdAt: "2026-11-02T10:00:00.000Z",
          updatedAt: "2026-11-02T10:01:00.000Z",
        },
      ],
    },
    ({ service, stateDirectory }) =>
      Effect.gen(function* () {
        const recovered = yield* service.status("run-crashed");
        expect(recovered.status).toBe("interrupted");
        expect(recovered.haltReason).toContain("child process");
        expect((yield* service.status("run-done")).status).toBe("finished");
        const stored = yield* readRunStates(stateDirectory);
        expect(stored.find((run) => run.runId === "run-crashed")?.status).toBe("interrupted");
        expect((yield* service.current({ projectId: PROJECT_ID }))?.runId).toBe("run-crashed");

        yield* service.resume("run-crashed");
        const ready = yield* awaitStatus(service, "run-crashed", "ready");
        expect(ready.lastCompletedPhase).toBe("verify");
        expect(ready.haltReason).toBeUndefined();
      }),
  ),
);

it.effect("reruns resolve then verify without preparing again", () =>
  harness(
    {
      overrides: {
        [syncKey("prepare")]: syncHalted([{ stop: 3, path: "src/a.ts", reason: "Merge conflict" }]),
        [syncKey("resolve")]: syncHalted([{ stop: 3, path: "src/a.ts", reason: "Merge conflict" }]),
      },
    },
    ({ service, fake, overrides }) =>
      Effect.gen(function* () {
        const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
        yield* awaitStatus(service, started.runId, "halted");

        yield* service.recordHandoff(started.runId, HANDOFF_THREAD_ID);
        yield* service.rerun(started.runId);
        const stillHalted = yield* awaitStatus(service, started.runId, "halted");
        expect(stillHalted.stops.map((stop) => stop.path)).toEqual(["src/a.ts"]);
        expect(stillHalted.handoffThreadId).toBeUndefined();
        expect(yield* fake.countOf(syncKey("verify"))).toBe(0);

        yield* Ref.set(overrides, {
          [syncKey("prepare")]: syncHalted([
            { stop: 3, path: "src/a.ts", reason: "Merge conflict" },
          ]),
        });
        yield* service.rerun(started.runId);
        const ready = yield* awaitStatus(service, started.runId, "ready");
        expect(ready.stops).toEqual([]);
        expect(yield* fake.countOf(syncKey("prepare"))).toBe(1);
        expect(yield* fake.countOf(syncKey("resolve"))).toBe(2);
        expect(yield* fake.countOf(syncKey("verify"))).toBe(1);
        const rerunCommands = (yield* Ref.get(fake.calls)).filter(
          (call) =>
            [syncKey("resolve"), syncKey("verify")].includes(keyOf(call)) &&
            call.args.includes("--events"),
        );
        expect(rerunCommands.map(keyOf).slice(-2)).toEqual([syncKey("resolve"), syncKey("verify")]);
        expect(ready.events.filter((event) => event._tag === "syncReady")).toHaveLength(1);
        expect(phaseEventsOf(ready).slice(-6)).toEqual([
          "resolve:started",
          "resolve:failed",
          "resolve:started",
          "resolve:completed",
          "verify:started",
          "verify:completed",
        ]);
      }),
  ),
);

it.effect("refuses to rerun before a merge is prepared", () =>
  harness({ overrides: { [BRANCH_KEY]: ok() } }, ({ service }) =>
    Effect.gen(function* () {
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      yield* awaitStatus(service, started.runId, "halted");
      expect((yield* Effect.flip(service.rerun(started.runId))).code).toBe("invalid_state");
    }),
  ),
);

it.effect("hands a halted run's stops to an agent with seam ids and a diff per path", () =>
  harness(
    {
      overrides: {
        [syncKey("prepare")]: syncHalted(
          [
            { stop: 2, path: "src/a.ts", reason: "Merge conflict" },
            {
              stop: 2,
              path: "docs/with space.md",
              paths: ["docs/legacy.md"],
              reason: "Merge conflict",
            },
          ],
          [
            {
              _tag: "syncStarted",
              tag: TAG,
              upstreamRef: `refs/upstream-sync/${TAG}`,
              pathCount: 2,
            },
            {
              _tag: "seamOutcome",
              path: "src/a.ts",
              seamId: "demo.a",
              outcome: "halted",
              stop: 2,
            },
            {
              _tag: "seamOutcome",
              path: "docs/legacy.md",
              seamId: "demo.docs",
              outcome: "halted",
              stop: 2,
            },
          ],
        ),
      },
    },
    ({ service, worktree }) =>
      Effect.gen(function* () {
        const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
        yield* awaitStatus(service, started.runId, "halted");
        const prompt = yield* service.handoffPrompt(started.runId);
        expect(prompt).toContain(`Worktree: ${worktree}`);
        expect(prompt).toContain("src/a.ts (seam demo.a): stop ② (2, genuine overlap)");
        expect(prompt).toContain("docs/with space.md (seam demo.docs): stop ②");
        expect(prompt).toContain(`git -C '${worktree}' diff -- 'src/a.ts'`);
        expect(prompt).toContain(`git -C '${worktree}' diff -- 'docs/with space.md'`);
      }),
  ),
);

it.effect("names the latest unapplied seam outcome for the stop's number and path", () =>
  harness(
    {
      overrides: {
        [syncKey("prepare")]: syncHalted(
          [{ stop: 2, path: "src/a.ts", reason: "Merge conflict" }],
          [
            { _tag: "seamOutcome", path: "src/a.ts", seamId: "old.a", outcome: "halted", stop: 2 },
            { _tag: "seamOutcome", path: "src/a.ts", seamId: "new.a", outcome: "halted", stop: 2 },
            {
              _tag: "seamOutcome",
              path: "src/a.ts",
              seamId: "other.a",
              outcome: "halted",
              stop: 1,
            },
            { _tag: "seamOutcome", path: "src/a.ts", seamId: "done.a", outcome: "applied" },
          ],
        ),
      },
    },
    ({ service }) =>
      Effect.gen(function* () {
        const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
        yield* awaitStatus(service, started.runId, "halted");
        const prompt = yield* service.handoffPrompt(started.runId);
        expect(prompt).toContain("src/a.ts (seam new.a)");
        for (const stale of ["old.a", "other.a", "done.a"]) expect(prompt).not.toContain(stale);
      }),
  ),
);

it.effect("offers no handoff for a halted run without stops or a run that is not halted", () =>
  harness({ overrides: { [BRANCH_KEY]: ok() } }, ({ service }) =>
    Effect.gen(function* () {
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      const halted = yield* awaitStatus(service, started.runId, "halted");
      expect(halted.stops).toEqual([]);
      expect((yield* Effect.flip(service.handoffPrompt(started.runId))).code).toBe("invalid_state");
      expect((yield* Effect.flip(service.handoffPrompt("missing"))).code).toBe("run_not_found");
    }),
  ),
);

it.effect("offers no handoff for a ready run", () =>
  harness({}, ({ service }) =>
    Effect.gen(function* () {
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      yield* awaitStatus(service, started.runId, "ready");
      expect((yield* Effect.flip(service.handoffPrompt(started.runId))).code).toBe("invalid_state");
      expect(
        (yield* Effect.flip(service.recordHandoff(started.runId, HANDOFF_THREAD_ID))).code,
      ).toBe("invalid_state");
    }),
  ),
);

it.effect("records the handoff thread on a halted run, publishes it, and keeps it on disk", () =>
  harness({ overrides: CONFLICT_OVERRIDES }, ({ service, stateDirectory }) =>
    Effect.gen(function* () {
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      yield* awaitStatus(service, started.runId, "halted");
      const published = yield* service
        .subscribe(started.runId)
        .pipe(
          Stream.drop(1),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild({ startImmediately: true }),
        );

      const recorded = yield* service.recordHandoff(started.runId, HANDOFF_THREAD_ID);
      expect(recorded.handoffThreadId).toBe(HANDOFF_THREAD_ID);
      const [item] = yield* Fiber.join(published);
      expect(item).toMatchObject({ _tag: "snapshot", run: { handoffThreadId: HANDOFF_THREAD_ID } });

      const otherThread = ThreadId.make("thread-second");
      yield* service.recordHandoff(started.runId, otherThread);
      const stored = yield* readRunStates(stateDirectory);
      expect(stored.find((run) => run.runId === started.runId)?.handoffThreadId).toBe(otherThread);
    }),
  ),
);

it.effect("keeps the handoff thread after a reload and decodes runs saved without one", () =>
  harness(
    {
      seed: ({ checkout, worktree }) => {
        const halted = {
          projectId: PROJECT_ID,
          tag: TAG,
          forkCheckoutPath: checkout,
          worktreePath: worktree,
          branch: BRANCH,
          phase: "prepare",
          status: "halted",
          lastCompletedPhase: "prepare",
          stops: [{ stop: 3, path: "src/a.ts", reason: "Merge conflict" }],
          events: [],
          createdAt: "2026-12-02T10:00:00.000Z",
          updatedAt: "2026-12-02T10:01:00.000Z",
        } as const;
        return [
          { ...halted, runId: "run-linked", handoffThreadId: HANDOFF_THREAD_ID },
          { ...halted, runId: "run-old", tag: "v0.9.0", forkCheckoutPath: `${checkout}-old` },
        ];
      },
    },
    ({ service }) =>
      Effect.gen(function* () {
        expect((yield* service.status("run-linked")).handoffThreadId).toBe(HANDOFF_THREAD_ID);
        expect((yield* service.status("run-old")).handoffThreadId).toBeUndefined();
      }),
  ),
);

it.effect("finishes only a ready run, after the fast finish checks pass", () =>
  harness({}, ({ service, fake, worktree }) =>
    Effect.gen(function* () {
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      expect((yield* Effect.flip(service.finish(started.runId))).code).toBe("invalid_state");
      yield* awaitStatus(service, started.runId, "ready");

      yield* service.finish(started.runId);
      const finished = yield* awaitStatus(service, started.runId, "finished");
      expect(finished.events.slice(-3)).toEqual([
        { _tag: "gateResult", gate: "check:changed", status: "passed" },
        { _tag: "phaseChanged", phase: "finish", status: "completed" },
        { _tag: "syncFinished", branch: BRANCH, pushCommands: [`git push origin ${BRANCH}`] },
      ]);
      const calls = yield* Ref.get(fake.calls);
      const checks = FINISH_CHECK_KEYS.flatMap((key) => callsOf(calls, key));
      expect(checks.map((command) => command.cwd)).toEqual(
        Array(FINISH_CHECK_KEYS.length).fill(worktree),
      );
      // Only the fork-boundaries step designates the local sync.
      expect(callsOf(calls, BOUNDARIES_KEY).map((command) => command.env)).toEqual([
        { UPSTREAM_SYNC_FINISH_TAG: TAG },
      ]);
      expect(calls.filter((command) => command.env !== undefined)).toHaveLength(1);
    }),
  ),
);

it.effect("installs the merged dependencies, then runs only the fast checks in order", () =>
  harness({}, ({ service, fake, worktree }) =>
    Effect.gen(function* () {
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      yield* awaitStatus(service, started.runId, "ready");
      yield* service.finish(started.runId);
      yield* awaitStatus(service, started.runId, "finished");
      const vpCalls = (yield* Ref.get(fake.calls)).filter((call) => call.command === "vp");
      expect(vpCalls.map(keyOf)).toEqual([
        "vp --version",
        INSTALL_KEY,
        REBUILD_KEY,
        INSTALL_KEY,
        REBUILD_KEY,
        ...FINISH_CHECK_KEYS,
      ]);
      expect(vpCalls.slice(3).map((call) => call.cwd)).toEqual(
        Array(2 + FINISH_CHECK_KEYS.length).fill(worktree),
      );
      expect(
        vpCalls.map(keyOf).some((key) => key.includes("check:changed") || key.includes("test")),
      ).toBe(false);
    }),
  ),
);

it.effect("halts Finish without running the gate when the install fails", () =>
  harness({}, ({ service, fake, overrides }) =>
    Effect.gen(function* () {
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      yield* awaitStatus(service, started.runId, "ready");
      yield* Ref.set(overrides, { [INSTALL_KEY]: failed("ERR_PNPM_FETCH_404") });
      yield* service.finish(started.runId);
      const failedRun = yield* awaitStatus(service, started.runId, "failed");

      expect(failedRun.haltReason).toBe("vp i failed: ERR_PNPM_FETCH_404");
      for (const key of FINISH_CHECK_KEYS) expect(yield* fake.countOf(key)).toBe(0);
      expect(yield* fake.countOf(syncKey("finish"))).toBe(0);
    }),
  ),
);

it.effect("keeps a finish check failure agent-routed, names the step, and resumes cleanly", () =>
  harness({ overrides: { [CHECK_KEY]: failed("check failed") } }, ({ service, fake, overrides }) =>
    Effect.gen(function* () {
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      yield* awaitStatus(service, started.runId, "ready");
      yield* service.finish(started.runId);
      const halted = yield* awaitStatus(service, started.runId, "halted");

      const detail = "check failed:\ncheck failed";
      expect(halted.stops).toEqual([{ stop: 4, reason: detail, action: AGENT_ACTION }]);
      expect(halted.events).toContainEqual({
        _tag: "gateResult",
        gate: "check:changed",
        status: "failed",
        detail,
        action: AGENT_ACTION,
      });
      expect(halted.events.at(-1)?._tag).toBe("syncHalted");
      expect(yield* fake.countOf(syncKey("finish"))).toBe(0);
      expect(
        (yield* Ref.get(fake.calls)).filter((call) => call.command === "vp").map(keyOf),
      ).toEqual([
        "vp --version",
        INSTALL_KEY,
        REBUILD_KEY,
        INSTALL_KEY,
        REBUILD_KEY,
        FMT_KEY,
        BOUNDARIES_KEY,
        CHECK_KEY,
      ]);
      expect(yield* fake.countOf(I18N_GENERATE_KEY)).toBe(0);

      yield* Ref.set(overrides, {});
      const resumed = yield* service.resume(started.runId);
      expect(resumed.status).toBe("ready");
      expect(resumed.stops).toEqual([]);
      expect(hasFailedGateOrHalt(resumed)).toBe(false);
      expect(yield* service.status(started.runId)).toEqual(resumed);
    }),
  ),
);

it.effect("puts the failing step's first error lines in the gate detail and stop reason", () => {
  const noise = Array.from({ length: 30 }, (_, index) => `~/packages/p${index}$ effect-tsgo tsrs`);
  const errors = Array.from(
    { length: 15 },
    (_, index) => `src/file${index}.ts:1:1 - error TS2307: Cannot find module 'x${index}'`,
  );
  const stdout = [...noise, ...errors].join("\n");
  return harness(
    { overrides: { [CHECK_KEY]: { exitCode: 1, stdout, stderr: "" } } },
    ({ service, fake }) =>
      Effect.gen(function* () {
        const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
        yield* awaitStatus(service, started.runId, "ready");
        yield* service.finish(started.runId);
        const halted = yield* awaitStatus(service, started.runId, "halted");

        const detail = `check failed:\n${errors.slice(0, 10).join("\n")}`;
        expect(halted.stops).toEqual([{ stop: 4, reason: detail, action: AGENT_ACTION }]);
        expect(halted.events).toContainEqual({
          _tag: "gateResult",
          gate: "check:changed",
          status: "failed",
          detail,
          action: AGENT_ACTION,
        });
        // Steps before the failing one passed; the finish script never ran.
        for (const key of FINISH_CHECK_KEYS) expect(yield* fake.countOf(key)).toBe(1);
        expect(yield* fake.countOf(syncKey("finish"))).toBe(0);
      }),
  );
});

it.effect("stops at the first failing finish check", () =>
  harness({ overrides: { [FMT_KEY]: failed("Format issues found") } }, ({ service, fake }) =>
    Effect.gen(function* () {
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      yield* awaitStatus(service, started.runId, "ready");
      yield* service.finish(started.runId);
      yield* awaitStatus(service, started.runId, "halted");
      expect(yield* fake.countOf(FMT_KEY)).toBe(1);
      for (const key of [BOUNDARIES_KEY, CHECK_KEY]) {
        expect(yield* fake.countOf(key)).toBe(0);
      }
    }),
  ),
);

it.effect("discards the worktree and branch, and then reports no current run", () =>
  harness({ overrides: CONFLICT_OVERRIDES }, ({ service, fake, overrides, checkout, worktree }) =>
    Effect.gen(function* () {
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      yield* awaitStatus(service, started.runId, "halted");
      yield* Ref.update(overrides, (current) => ({ ...current, [BRANCH_KEY]: ok() }));

      const discarded = yield* service.discard(started.runId);
      expect(discarded.status).toBe("discarded");
      const calls = yield* Ref.get(fake.calls);
      expect(calls.filter((command) => command.args[1] === "remove")).toEqual([
        { command: "git", args: ["worktree", "remove", "--force", worktree], cwd: checkout },
      ]);
      expect(calls.filter((command) => command.args[0] === "branch")).toEqual([
        { command: "git", args: ["branch", "-D", BRANCH], cwd: checkout },
      ]);
      expect(yield* service.current({ projectId: PROJECT_ID })).toBeNull();
    }),
  ),
);

it.effect(
  "discards a preflight-halted run without touching a worktree or branch it did not create",
  () =>
    harness({ overrides: { [BRANCH_KEY]: ok() } }, ({ service, fake }) =>
      Effect.gen(function* () {
        const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
        yield* awaitStatus(service, started.runId, "halted");

        const discarded = yield* service.discard(started.runId);
        expect(discarded.status).toBe("discarded");
        const calls = yield* Ref.get(fake.calls);
        expect(calls.filter((call) => call.args[0] === "branch")).toEqual([]);
        expect(calls.filter((call) => call.args[1] === "remove")).toEqual([]);
        expect(yield* fake.countOf(BRANCH_KEY)).toBe(1);
      }),
    ),
);

it.effect("keeps the run discardable when removing its resources fails", () =>
  harness({ overrides: CONFLICT_OVERRIDES }, ({ service, fake, overrides, worktree }) =>
    Effect.gen(function* () {
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      yield* awaitStatus(service, started.runId, "halted");
      yield* Ref.update(overrides, (current) => ({
        ...current,
        [`git worktree remove --force ${worktree}`]: failed("locked"),
      }));
      const error = yield* Effect.flip(service.discard(started.runId));
      expect(error.code).toBe("operation_failed");
      expect((yield* service.status(started.runId)).status).toBe("halted");
      expect(yield* fake.countOf(`git branch -D ${BRANCH}`)).toBe(0);
    }),
  ),
);

it.effect("refuses to discard while a thread in the worktree has a running turn", () =>
  harness({}, ({ service, fake, activeThread }) =>
    Effect.gen(function* () {
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      yield* awaitStatus(service, started.runId, "ready");
      yield* Ref.set(activeThread, true);

      const error = yield* Effect.flip(service.discard(started.runId));
      expect(error.code).toBe("thread_active");
      expect((yield* service.status(started.runId)).status).toBe("ready");
      expect((yield* Ref.get(fake.calls)).some((command) => command.args[1] === "remove")).toBe(
        false,
      );

      yield* Ref.set(activeThread, false);
      expect((yield* service.discard(started.runId)).status).toBe("discarded");
    }),
  ),
);

it.effect("refuses to discard a running sync", () =>
  harness({ overrides: { [INSTALL_KEY]: "block" } }, ({ service, fake }) =>
    Effect.gen(function* () {
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      yield* Queue.take(fake.blockedPids);
      expect((yield* Effect.flip(service.discard(started.runId))).code).toBe("invalid_state");
    }),
  ),
);

it.effect("streams the current run first, then exactly the events the snapshot lacks", () =>
  harness({ overrides: { [INSTALL_KEY]: "block" } }, ({ service, fake, overrides }) =>
    Effect.gen(function* () {
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      yield* Queue.take(fake.blockedPids);

      const reader = yield* service.subscribe(started.runId).pipe(
        Stream.takeUntil((item) => item._tag === "event" && item.status === "ready"),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Ref.set(overrides, {});
      yield* service.cancel(started.runId);
      yield* service.resume(started.runId);
      const items = Array.from(yield* Fiber.join(reader));
      const ready = yield* service.status(started.runId);

      const [first, ...rest] = items;
      expect(first?._tag).toBe("snapshot");
      const snapshotEvents = first?._tag === "snapshot" ? first.run.events : [];
      const streamedEvents: Array<UpstreamSyncEvent> = [...snapshotEvents];
      for (const item of rest) {
        if (item._tag === "snapshot") streamedEvents.splice(0, Infinity, ...item.run.events);
        else streamedEvents.push(item.event);
      }
      expect(streamedEvents).toEqual(ready.events);
    }),
  ),
);

it.effect("carries the halt reason on the event that ends the run", () =>
  harness({ overrides: { [INSTALL_KEY]: "block" } }, ({ service, fake, overrides }) =>
    Effect.gen(function* () {
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      yield* Queue.take(fake.blockedPids);

      const reader = yield* service.subscribe(started.runId).pipe(
        Stream.filter((item) => item._tag === "event" && item.status === "halted"),
        Stream.runHead,
        Effect.forkChild,
      );
      yield* Ref.set(overrides, { [syncKey("verify")]: verifyGateFailed("lint broke") });
      yield* service.cancel(started.runId);
      yield* service.resume(started.runId);
      const halting = yield* Fiber.join(reader);

      expect(Option.getOrUndefined(halting)).toMatchObject({
        _tag: "event",
        status: "halted",
        haltReason: "lint broke",
      });
    }),
  ),
);

const i18nOverlayFailed = (detail: string): ProcessRunner.ProcessResult => ({
  exitCode: 1,
  stdout: syncOutput([{ _tag: "gateResult", gate: "i18n-overlay", status: "failed", detail }]),
  stderr: "",
});

const gateFailed = (
  gate: string,
  action?: Extract<UpstreamSyncEvent, { _tag: "gateResult" }>["action"],
): ProcessRunner.ProcessResult => ({
  exitCode: 1,
  stdout: syncOutput([
    {
      _tag: "gateResult",
      gate,
      status: "failed",
      detail: gate + " failed",
      ...(action ? { action } : {}),
    },
  ]),
  stderr: "",
});

const finishOutput = (
  events: ReadonlyArray<UpstreamSyncEvent>,
  exitCode: number,
): ProcessRunner.ProcessResult => ({ exitCode, stdout: syncOutput(events), stderr: "" });

it.effect("auto-fixes the i18n overlay, stages only its catalogs, and re-verifies once", () =>
  harness(
    {
      overrides: {
        [syncKey("verify")]: [
          i18nOverlayFailed("overlay en.json is stale"),
          syncSucceeded([{ _tag: "gateResult", gate: "i18n-overlay", status: "passed" }]),
        ],
      },
    },
    ({ service, fake, worktree }) =>
      Effect.gen(function* () {
        const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
        const ready = yield* awaitStatus(service, started.runId, "ready");

        const calls = yield* Ref.get(fake.calls);
        const keys = calls.map(keyOf);
        expect(keys.filter((key) => key === syncKey("verify"))).toHaveLength(2);
        expect(callsOf(calls, I18N_GENERATE_KEY).map((call) => call.cwd)).toEqual([worktree]);
        expect(callsOf(calls, I18N_STAGE_KEY)).toEqual([
          {
            command: "git",
            args: ["add", "--", ...OVERLAY_CATALOGS],
            cwd: worktree,
          },
        ]);
        const verifyIndexes = keys.flatMap((key, index) =>
          key === syncKey("verify") ? [index] : [],
        );
        expect(keys.indexOf(I18N_GENERATE_KEY)).toBeGreaterThan(verifyIndexes[0] ?? Infinity);
        expect(keys.indexOf(I18N_STAGE_KEY)).toBeGreaterThan(keys.indexOf(I18N_GENERATE_KEY));
        expect(keys.indexOf(I18N_STAGE_KEY)).toBeLessThan(verifyIndexes[1] ?? -1);

        expect(ready.events).toContainEqual({
          _tag: "gateResult",
          gate: "i18n-overlay",
          status: "passed",
          detail: expect.stringContaining("Regenerated"),
          action: { kind: "auto", commands: [] },
        });
        expect(
          ready.events.some((event) => event._tag === "gateResult" && event.status === "failed"),
        ).toBe(false);
        expect(ready.stops).toEqual([]);
        expect(ready.events.some((event) => event._tag === "syncHalted")).toBe(false);
        expect((yield* Effect.flip(service.handoffPrompt(started.runId))).code).toBe(
          "invalid_state",
        );
      }),
  ),
);

it.effect("routes an i18n failure to an agent when the generator fails, without a retry", () =>
  harness(
    {
      overrides: {
        [syncKey("verify")]: i18nOverlayFailed("overlay en.json is stale"),
        [I18N_GENERATE_KEY]: failed("gt generate failed"),
      },
    },
    ({ service, fake }) =>
      Effect.gen(function* () {
        const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
        const halted = yield* awaitStatus(service, started.runId, "halted");
        expect(halted.stops).toEqual([
          { stop: 4, reason: "overlay en.json is stale", action: AGENT_ACTION },
        ]);
        expect(yield* fake.countOf(syncKey("verify"))).toBe(1);
        expect(yield* fake.countOf(I18N_GENERATE_KEY)).toBe(1);
        expect(yield* fake.countOf(I18N_STAGE_KEY)).toBe(0);
        expect(typeof (yield* service.handoffPrompt(started.runId))).toBe("string");
      }),
  ),
);

it.effect("marks a fixed i18n overlay as automatic when a later gate halts the retry", () =>
  harness(
    {
      overrides: {
        [syncKey("verify")]: [
          i18nOverlayFailed("overlay en.json is stale"),
          {
            exitCode: 1,
            stdout: syncOutput([
              { _tag: "gateResult", gate: "i18n-overlay", status: "passed" },
              {
                _tag: "gateResult",
                gate: "workflow-forge",
                status: "failed",
                detail: "workflow-forge failed",
              },
            ]),
            stderr: "",
          },
        ],
      },
    },
    ({ service }) =>
      Effect.gen(function* () {
        const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
        const halted = yield* awaitStatus(service, started.runId, "halted");
        expect(halted.stops).toEqual([
          { stop: 4, reason: "workflow-forge failed", action: AGENT_ACTION },
        ]);
        expect(halted.events).toContainEqual({
          _tag: "gateResult",
          gate: "i18n-overlay",
          status: "passed",
          detail: expect.stringContaining("Regenerated"),
          action: { kind: "auto", commands: [] },
        });
        expect(
          halted.events.some(
            (event) =>
              event._tag === "gateResult" &&
              event.gate === "i18n-overlay" &&
              event.status === "failed",
          ),
        ).toBe(false);
      }),
  ),
);

it.effect("routes an i18n failure to an agent when the retry still fails, without looping", () =>
  harness(
    {
      overrides: {
        [syncKey("verify")]: [
          i18nOverlayFailed("overlay en.json is stale"),
          i18nOverlayFailed("overlay de.json has k untranslated"),
        ],
      },
    },
    ({ service, fake }) =>
      Effect.gen(function* () {
        const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
        const halted = yield* awaitStatus(service, started.runId, "halted");
        expect(halted.stops).toEqual([
          { stop: 4, reason: "overlay de.json has k untranslated", action: AGENT_ACTION },
        ]);
        expect(yield* fake.countOf(syncKey("verify"))).toBe(2);
        expect(yield* fake.countOf(I18N_GENERATE_KEY)).toBe(1);
        const failedOverlayDetails = halted.events.flatMap((event) =>
          event._tag === "gateResult" && event.gate === "i18n-overlay" && event.status === "failed"
            ? [[event.detail, event.action]]
            : [],
        );
        expect(failedOverlayDetails).toEqual([
          ["overlay de.json has k untranslated", AGENT_ACTION],
        ]);
        expect(
          halted.events.some(
            (event) => event._tag === "gateResult" && event.action?.kind === "auto",
          ),
        ).toBe(false);
        expect(typeof (yield* service.handoffPrompt(started.runId))).toBe("string");
      }),
  ),
);

it.effect("never executes a command a script action lists", () =>
  harness(
    {
      overrides: {
        [syncKey("verify")]: gateFailed(
          "identity-scan",
          userAction({ next: "resume", commands: ["rm -rf /tmp/never"], cwd: "/tmp" }),
        ),
      },
    },
    ({ service, fake }) =>
      Effect.gen(function* () {
        const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
        const halted = yield* awaitStatus(service, started.runId, "halted");
        expect(halted.stops[0]?.action).toEqual(
          userAction({ next: "resume", commands: ["rm -rf /tmp/never"], cwd: "/tmp" }),
        );
        const keys = (yield* Ref.get(fake.calls)).map(keyOf);
        expect(keys.some((key) => key.includes("rm -rf"))).toBe(false);
      }),
  ),
);

it.effect("decorates a script user action that lacks next with rerun", () =>
  harness(
    {
      overrides: {
        [syncKey("verify")]: gateFailed("workflow", { kind: "user", commands: ["git status"] }),
      },
    },
    ({ service }) =>
      Effect.gen(function* () {
        const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
        const halted = yield* awaitStatus(service, started.runId, "halted");
        const expected = { kind: "user", next: "rerun", commands: ["git status"] };
        expect(halted.stops).toEqual([{ stop: 4, reason: "workflow failed", action: expected }]);
        expect(halted.events).toContainEqual({
          _tag: "gateResult",
          gate: "workflow",
          status: "failed",
          detail: "workflow failed",
          action: expected,
        });
      }),
  ),
);

it.effect.each(
  [
    "identity-scan",
    "replay-identity",
    "projection-table-set",
    "lockfile-scope",
    "workflow",
    "workflow-forge",
    "merge-state",
  ].map((gate) => ({ gate })),
)("routes a failed $gate gate to an agent without an i18n retry", ({ gate }) =>
  harness({ overrides: { [syncKey("verify")]: gateFailed(gate) } }, ({ service, fake }) =>
    Effect.gen(function* () {
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      const halted = yield* awaitStatus(service, started.runId, "halted");
      expect(halted.stops).toEqual([{ stop: 4, reason: gate + " failed", action: AGENT_ACTION }]);
      expect(halted.events).toContainEqual({
        _tag: "gateResult",
        gate,
        status: "failed",
        detail: gate + " failed",
        action: AGENT_ACTION,
      });
      expect(yield* fake.countOf(I18N_GENERATE_KEY)).toBe(0);
      expect(typeof (yield* service.handoffPrompt(started.runId))).toBe("string");
    }),
  ),
);

it.effect("routes resolver stops 1, 2, 3, 5 and 6 to an agent", () =>
  harness(
    {
      overrides: {
        [syncKey("prepare")]: syncHalted(
          [1, 2, 3, 5, 6].map((stop) => ({
            stop,
            path: "src/" + stop + ".ts",
            reason: "stop " + stop,
          })),
        ),
      },
    },
    ({ service }) =>
      Effect.gen(function* () {
        const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
        const halted = yield* awaitStatus(service, started.runId, "halted");
        expect(halted.stops.map((stop) => [stop.stop, stop.action])).toEqual(
          [1, 2, 3, 5, 6].map((stop) => [stop, AGENT_ACTION]),
        );
        expect(halted.events.at(-1)).toEqual({ _tag: "syncHalted", stops: halted.stops });
        expect(typeof (yield* service.handoffPrompt(started.runId))).toBe("string");
      }),
  ),
);

it.effect("halts preflight with resume and no command when the worktree path exists", () =>
  harness({}, ({ service, worktree }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem.makeDirectory(worktree);
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      const halted = yield* awaitStatus(service, started.runId, "halted");
      expect(halted.events).toContainEqual({
        _tag: "gateResult",
        gate: "preflight",
        status: "failed",
        detail: halted.haltReason,
        action: { kind: "user", next: "resume", commands: [] },
      });
    }),
  ),
);

it.effect(
  "hands off only agent stops: a user-only halt is refused, a mixed halt keeps the agent ones",
  () =>
    harness(
      {
        overrides: {
          [syncKey("prepare")]: syncHalted([
            {
              stop: 3,
              path: "docs/user-only.md",
              reason: "user",
              action: userAction({ next: "rerun" }),
            },
            { stop: 3, path: "src/agent-only.ts", reason: "agent" },
          ]),
        },
      },
      ({ service, overrides }) =>
        Effect.gen(function* () {
          const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
          yield* awaitStatus(service, started.runId, "halted");
          const prompt = yield* service.handoffPrompt(started.runId);
          expect(prompt).toContain("src/agent-only.ts");
          expect(prompt).not.toContain("docs/user-only.md");

          yield* service.discard(started.runId);
          yield* Ref.set(overrides, {
            [syncKey("prepare")]: syncHalted([
              {
                stop: 3,
                path: "docs/user-only.md",
                reason: "user",
                action: userAction({ next: "rerun" }),
              },
            ]),
          });
          const second = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
          yield* awaitStatus(service, second.runId, "halted");
          expect((yield* Effect.flip(service.handoffPrompt(second.runId))).code).toBe(
            "invalid_state",
          );
        }),
    ),
);

it.effect(
  "passes --events jsonl to finish and routes a drifted checkout to the user to rerun",
  () =>
    harness(
      {
        overrides: {
          [syncKey("finish")]: finishOutput(
            [{ _tag: "gateResult", gate: "finish-state", status: "failed", detail: "HEAD moved" }],
            1,
          ),
        },
      },
      ({ service, fake, worktree }) =>
        Effect.gen(function* () {
          const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
          yield* awaitStatus(service, started.runId, "ready");
          yield* service.finish(started.runId);
          const halted = yield* awaitStatus(service, started.runId, "halted");

          const finishCalls = callsOf(yield* Ref.get(fake.calls), syncKey("finish"));
          expect(finishCalls.map((call) => [call.cwd, call.args.slice(-2)])).toEqual([
            [worktree, ["--events", "jsonl"]],
          ]);
          const rerunAction = { kind: "user", next: "rerun", commands: [] };
          expect(halted.stops).toEqual([{ stop: 4, reason: "HEAD moved", action: rerunAction }]);
          expect(halted.events).toContainEqual({
            _tag: "gateResult",
            gate: "finish-state",
            status: "failed",
            detail: "HEAD moved",
            action: rerunAction,
          });
          expect((yield* Effect.flip(service.handoffPrompt(started.runId))).code).toBe(
            "invalid_state",
          );
        }),
    ),
);

it.effect("routes a finish commit mismatch to an agent stop 4", () =>
  harness(
    {
      overrides: {
        [syncKey("finish")]: finishOutput(
          [
            {
              _tag: "gateResult",
              gate: "finish-commit",
              status: "failed",
              detail: "tree mismatch",
            },
          ],
          1,
        ),
      },
    },
    ({ service }) =>
      Effect.gen(function* () {
        const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
        yield* awaitStatus(service, started.runId, "ready");
        yield* service.finish(started.runId);
        const halted = yield* awaitStatus(service, started.runId, "halted");
        expect(halted.stops).toEqual([{ stop: 4, reason: "tree mismatch", action: AGENT_ACTION }]);
        expect(typeof (yield* service.handoffPrompt(started.runId))).toBe("string");
      }),
  ),
);

it.effect("falls back to an agent stop when finish exits nonzero without an event", () =>
  harness({ overrides: { [syncKey("finish")]: failed("boom") } }, ({ service }) =>
    Effect.gen(function* () {
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      yield* awaitStatus(service, started.runId, "ready");
      yield* service.finish(started.runId);
      const halted = yield* awaitStatus(service, started.runId, "halted");
      expect(halted.stops).toEqual([
        { stop: 4, reason: "finish failed: boom", action: AGENT_ACTION },
      ]);
      expect(halted.haltReason).toBe("finish failed: boom");
      expect(typeof (yield* service.handoffPrompt(started.runId))).toBe("string");
    }),
  ),
);

it.effect("finishes when an old finish script exits 0 without events", () =>
  harness({ overrides: { [syncKey("finish")]: ok("Finished the merge.\n") } }, ({ service }) =>
    Effect.gen(function* () {
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      yield* awaitStatus(service, started.runId, "ready");
      yield* service.finish(started.runId);
      const finished = yield* awaitStatus(service, started.runId, "finished");
      expect(finished.events.slice(-3)).toEqual([
        { _tag: "gateResult", gate: "check:changed", status: "passed" },
        { _tag: "phaseChanged", phase: "finish", status: "completed" },
        { _tag: "syncFinished", branch: BRANCH, pushCommands: [`git push origin ${BRANCH}`] },
      ]);
    }),
  ),
);

it.effect.each([
  { name: "malformed output", resolveResponse: ok("not an event\n") },
  {
    name: "output past the retention cap",
    resolveResponse: { exitCode: 0, stdout: "", stderr: "", stdoutTruncated: true as const },
  },
  {
    name: "a terminal event with a failing exit",
    resolveResponse: { ...syncSucceeded(), exitCode: 1 },
  },
])(
  "tells the user to discard when a resumed prepare's resolve fails on $name",
  ({ resolveResponse }) =>
    harness({ overrides: { [syncKey("prepare")]: "block" } }, ({ service, fake, overrides }) =>
      Effect.gen(function* () {
        const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
        yield* Queue.take(fake.blockedPids);
        yield* service.cancel(started.runId);

        yield* Ref.set(overrides, {
          [BRANCH_KEY]: ok(),
          [MERGE_HEAD_KEY]: ok(),
          [syncKey("resolve")]: resolveResponse,
        });
        yield* service.resume(started.runId);
        const failedRun = yield* awaitStatus(service, started.runId, "failed");

        expect(failedRun.haltReason).toContain("Discard this run");
        expect(failedRun.events).toContainEqual(
          failedPhaseGate("prepare", failedRun.haltReason, "discard"),
        );
      }),
    ),
);

it.effect("resumes a failed resolve phase on protocol failure outside a partial prepare", () =>
  harness({ overrides: { [syncKey("resolve")]: ok("not an event\n") } }, ({ service }) =>
    Effect.gen(function* () {
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      const failedRun = yield* awaitStatus(service, started.runId, "failed");
      expect(failedRun.events).toContainEqual(
        failedPhaseGate("resolve", failedRun.haltReason, "resume"),
      );
    }),
  ),
);

it.effect("halts at stop 4 when finish exits 0 after a failed finish-state gate", () =>
  harness(
    {
      overrides: {
        [syncKey("finish")]: finishOutput(
          [{ _tag: "gateResult", gate: "finish-state", status: "failed", detail: "HEAD moved" }],
          0,
        ),
      },
    },
    ({ service }) =>
      Effect.gen(function* () {
        const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
        yield* awaitStatus(service, started.runId, "ready");
        yield* service.finish(started.runId);
        const halted = yield* awaitStatus(service, started.runId, "halted");
        expect(halted.stops).toEqual([
          { stop: 4, reason: "HEAD moved", action: userAction({ next: "rerun" }) },
        ]);
        expect(halted.events.some((event) => event._tag === "syncFinished")).toBe(false);
      }),
  ),
);

it.effect(
  "halts at stop 4 for an agent when finish exits 0 after a failed finish-commit gate",
  () =>
    harness(
      {
        overrides: {
          [syncKey("finish")]: finishOutput(
            [
              {
                _tag: "gateResult",
                gate: "finish-commit",
                status: "failed",
                detail: "tree mismatch",
              },
            ],
            0,
          ),
        },
      },
      ({ service }) =>
        Effect.gen(function* () {
          const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
          yield* awaitStatus(service, started.runId, "ready");
          yield* service.finish(started.runId);
          const halted = yield* awaitStatus(service, started.runId, "halted");
          expect(halted.stops).toEqual([
            { stop: 4, reason: "tree mismatch", action: AGENT_ACTION },
          ]);
          expect(halted.events.some((event) => event._tag === "syncFinished")).toBe(false);
          expect(typeof (yield* service.handoffPrompt(started.runId))).toBe("string");
        }),
    ),
);

it.effect("names the generated overlay catalogs after the configs that produce them", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = path.resolve(import.meta.dirname, "../../../../..");
    const fromConfigs = yield* Effect.forEach(["apps/web", "apps/mobile"], (app) =>
      fileSystem.readFileString(path.join(root, app, "gt.plusplus.config.json")).pipe(
        Effect.map((text) => {
          const config = JSON.parse(text) as {
            defaultLocale: string;
            locales: ReadonlyArray<string>;
            files: { gt: { output: string } };
          };
          return [config.defaultLocale, ...config.locales]
            .toSorted()
            .map((locale) => `${app}/${config.files.gt.output.replace("[locale]", locale)}`);
        }),
      ),
    );
    expect(fromConfigs.flat().toSorted()).toEqual(OVERLAY_CATALOGS.toSorted());
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("fails the phase for the user to resume when it fails unexpectedly", () =>
  harness({ overrides: { [INSTALL_KEY]: "die" } }, ({ service }) =>
    Effect.gen(function* () {
      const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
      const failedRun = yield* awaitStatus(service, started.runId, "failed");
      expect(failedRun.haltReason).toBe(
        "The setup phase failed unexpectedly. See the server logs.",
      );
      expect(failedRun.events).toContainEqual(
        failedPhaseGate("setup", failedRun.haltReason, "resume"),
      );
      expect(failedRun.stops).toEqual([]);
    }),
  ),
);

it.effect("routes an i18n failure to an agent when staging fails after the generator", () =>
  harness(
    {
      overrides: {
        [syncKey("verify")]: i18nOverlayFailed("overlay en.json is stale"),
        [I18N_STAGE_KEY]: failed("index.lock exists"),
      },
    },
    ({ service, fake }) =>
      Effect.gen(function* () {
        const started = yield* service.start({ projectId: PROJECT_ID, tag: TAG });
        const halted = yield* awaitStatus(service, started.runId, "halted");
        expect(halted.stops).toEqual([
          { stop: 4, reason: "overlay en.json is stale", action: AGENT_ACTION },
        ]);
        expect(yield* fake.countOf(I18N_GENERATE_KEY)).toBe(1);
        expect(yield* fake.countOf(I18N_STAGE_KEY)).toBe(1);
        expect(yield* fake.countOf(syncKey("verify"))).toBe(1);
        expect(typeof (yield* service.handoffPrompt(started.runId))).toBe("string");
      }),
  ),
);
