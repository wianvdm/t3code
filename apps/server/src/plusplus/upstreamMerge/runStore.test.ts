import * as NodeBuffer from "node:buffer";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import {
  applyChanged,
  type Item,
  type Release,
  type Run,
  type RunId,
  type Snapshot,
  SubscriptionEvent,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import { LegacyRuns } from "./legacyRuns.ts";
import { RunStore } from "./modules.ts";
import { ChildProcesses, layer, MergeState } from "./runStore.ts";

const SubscriptionEventJson = Schema.fromJsonString(SubscriptionEvent);
const encodeSubscriptionEvent = Schema.encodeEffect(SubscriptionEventJson);
const decodeSubscriptionEvent = Schema.decodeEffect(SubscriptionEventJson);

const PROJECT = ProjectId.make("project-1");
const AT = "2026-01-01T00:00:00.000Z";
const fact = { state: "unknown" } as const;

const item = (path: string, overrides: Partial<Item> = {}): Item => ({
  path,
  kind: "both-changed",
  area: "server",
  title: `Title ${path}`,
  summary: `Summary ${path}`,
  inputs: { base: "a", ours: "b", theirs: "c" },
  changes: [],
  revision: 0,
  ...overrides,
});

const run = (runId: RunId, forkCheckoutPath = "/fork", overrides: Partial<Run> = {}): Run => ({
  version: 2,
  revision: 0,
  runId,
  projectId: PROJECT,
  tag: "v1.2.3",
  forkCheckoutPath,
  worktreePath: "/worktree",
  branch: "sync/upstream-v1.2.3",
  pins: { baseSha: "a", upstreamSha: "b", mergeBaseSha: "c" },
  step: "rules",
  status: "running",
  startedAt: AT,
  stepStartedAt: AT,
  updatedAt: AT,
  items: [],
  checks: { state: "not-run", results: [] },
  facts: {
    "no-conflicts": fact,
    "checks-pass": fact,
    "merge-commit": fact,
    "branch-pushed": fact,
    "pr-open": fact,
    "ci-green": fact,
    "tag-in-main": fact,
  },
  activity: [],
  ...overrides,
});

const withStore = <A, E, R>(
  body: (context: {
    readonly store: RunStore["Service"];
    readonly state: MergeState["Service"];
    readonly writes: Ref.Ref<number>;
    readonly outputBytes: Ref.Ref<number>;
    readonly failSaves: Ref.Ref<boolean>;
    readonly pauseSaves: Ref.Ref<boolean>;
    readonly saveStarted: Deferred.Deferred<void>;
    readonly saveContinue: Deferred.Deferred<void>;
    readonly pauseEnds: Ref.Ref<boolean>;
    readonly endStarted: Deferred.Deferred<void>;
    readonly endContinue: Deferred.Deferred<void>;
    readonly childStartedAt: Ref.Ref<number | null>;
    readonly keepAliveAfterEnd: Ref.Ref<boolean>;
    readonly alive: Ref.Ref<ReadonlySet<number>>;
    readonly restart: <B, E2, R2>(
      effect: Effect.Effect<B, E2, R2>,
    ) => Effect.Effect<B, E2 | PlatformError.PlatformError, R2 | FileSystem.FileSystem | Path.Path>;
    readonly stateDir: string;
  }) => Effect.Effect<A, E, R>,
  options: {
    readonly seeds?: ReadonlyArray<{ readonly runId: string; readonly text: string }>;
    readonly releaseText?: string;
  } = {},
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-run-store-" });
      const stateDir = path.join(root, "userdata");
      for (const seed of options.seeds ?? []) {
        const directory = path.join(stateDir, "plusplus", "upstream-merge", "runs", seed.runId);
        yield* fs.makeDirectory(directory, { recursive: true });
        yield* fs.writeFileString(path.join(directory, "run.json"), seed.text);
      }
      if (options.releaseText !== undefined) {
        const directory = path.join(stateDir, "plusplus", "upstream-merge");
        yield* fs.makeDirectory(directory, { recursive: true });
        yield* fs.writeFileString(path.join(directory, "release.json"), options.releaseText);
      }

      const writes = yield* Ref.make(0);
      const outputBytes = yield* Ref.make(0);
      const failSaves = yield* Ref.make(false);
      const pauseSaves = yield* Ref.make(false);
      const saveStarted = yield* Deferred.make<void>();
      const saveContinue = yield* Deferred.make<void>();
      const pauseEnds = yield* Ref.make(false);
      const endStarted = yield* Deferred.make<void>();
      const endContinue = yield* Deferred.make<void>();
      const childStartedAt = yield* Ref.make<number | null>(123);
      const keepAliveAfterEnd = yield* Ref.make(false);
      const trackedFs = FileSystem.FileSystem.of({
        ...fs,
        writeFileString: (filePath, contents) =>
          Effect.gen(function* () {
            if (filePath.includes("run.json.")) {
              yield* Ref.update(writes, (count) => count + 1);
              if (yield* Ref.get(pauseSaves)) {
                yield* Deferred.succeed(saveStarted, undefined);
                yield* Deferred.await(saveContinue);
              }
              if (yield* Ref.get(failSaves)) {
                return yield* PlatformError.badArgument({
                  module: "runStore.test",
                  method: "writeFileString",
                  description: "injected save failure",
                });
              }
            }
            return yield* fs.writeFileString(filePath, contents);
          }),
        writeFile: (filePath, bytes, options) =>
          Effect.gen(function* () {
            if (filePath.includes(`${path.sep}output${path.sep}`)) {
              yield* Ref.update(outputBytes, (count) => count + bytes.length);
            }
            return yield* fs.writeFile(filePath, bytes, options);
          }),
      });
      const alive = yield* Ref.make<ReadonlySet<number>>(new Set());
      const configLayer = ServerConfig.ServerConfig.layerTest(root, root).pipe(
        Layer.provide(Layer.succeed(FileSystem.FileSystem, trackedFs)),
      );
      const dependencies = Layer.mergeAll(
        configLayer,
        Layer.succeed(FileSystem.FileSystem, trackedFs),
        Layer.succeed(LegacyRuns, {
          read: Effect.succeed({ runs: [], unreadable: [] }),
        }),
        Layer.succeed(ChildProcesses, {
          isAlive: (pid) => Ref.get(alive).pipe(Effect.map((pids) => pids.has(pid))),
          processStartedAt: () => Ref.get(childStartedAt),
          end: (pid) =>
            Effect.gen(function* () {
              if (yield* Ref.get(pauseEnds)) {
                yield* Deferred.succeed(endStarted, undefined);
                yield* Deferred.await(endContinue);
              }
              if (!(yield* Ref.get(keepAliveAfterEnd))) {
                yield* Ref.update(alive, (pids) => {
                  const next = new Set(pids);
                  next.delete(pid);
                  return next;
                });
              }
            }),
        }),
      );
      const storeLayer = layer.pipe(
        Layer.provide(dependencies),
        Layer.provide(Digest.layerWebCrypto),
      );
      const restart = <B, E2, R2>(effect: Effect.Effect<B, E2, R2>) =>
        effect.pipe(Effect.provide(storeLayer));
      return yield* restart(
        Effect.gen(function* () {
          const store = yield* RunStore;
          const state = yield* MergeState;
          return yield* body({
            store,
            state,
            writes,
            outputBytes,
            failSaves,
            pauseSaves,
            saveStarted,
            saveContinue,
            pauseEnds,
            endStarted,
            endContinue,
            childStartedAt,
            keepAliveAfterEnd,
            alive,
            restart,
            stateDir,
          });
        }),
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer));

describe("durable runs", () => {
  // Live, because a test console swallows the printed write count.
  it.live("settles 10,000 files with at most three run-file writes", () =>
    withStore(
      Effect.fnUntraced(function* ({ store, writes }) {
        const created = yield* store.create(run("run-1"));
        const items: Item[] = [];
        for (let start = 0; start < 10_000; start += 500) {
          const batch = Array.from({ length: 500 }, (_, index) => item(`file-${start + index}.ts`));
          items.push(...batch);
          yield* store.report(created.runId, {
            label: "Settling files",
            done: start + batch.length,
            total: 10_000,
          });
        }
        yield* store.change(created.runId, {}, (current) => ({ ...current, items }));
        yield* store.change(created.runId, {}, (current) => ({
          ...current,
          status: "closed",
        }));
        const count = yield* Ref.get(writes);
        yield* Effect.logInfo(`10,000-file run-file writes: ${count}`);
        expect(count).toBeLessThanOrEqual(3);
      }),
    ).pipe(Effect.provide(Logger.layer([Logger.consolePretty()]))),
  );

  it.effect("creates one run per checkout and frees its slot on discard and close", () =>
    withStore(
      Effect.fnUntraced(function* ({ store }) {
        const ids = Array.from({ length: 8 }, (_, index) => `run-${index}` as RunId);
        const outcomes = yield* Effect.forEach(
          ids,
          (runId) =>
            store
              .create(run(runId))
              .pipe(
                Effect.as("created" as const),
                Effect.catchTags({ MergeFailure: (failure) => Effect.succeed(failure.code) }),
              ),
          { concurrency: "unbounded" },
        );
        expect(outcomes.filter((outcome) => outcome === "created")).toHaveLength(1);
        expect(outcomes.filter((outcome) => outcome === "run_active")).toHaveLength(7);
        const winner = ids[outcomes.indexOf("created")]!;
        for (const status of ["waiting", "stopped", "interrupted", "done", "removing"] as const) {
          yield* store.change(winner, {}, (current) => ({ ...current, status }));
          const failure = yield* store.create(run(`blocked-${status}`)).pipe(Effect.flip);
          expect(failure.code).toBe("run_active");
        }
        yield* store.change(winner, {}, (current) => ({ ...current, status: "discarded" }));
        yield* store.create(run("after-discard"));
        yield* store.change("after-discard", {}, (current) => ({ ...current, status: "closed" }));
        yield* store.create(run("after-close"));
      }),
    ),
  );

  it.effect("does not publish or change memory when a save fails", () =>
    withStore(
      Effect.fnUntraced(function* ({ store, state, failSaves }) {
        const created = yield* store.create(run("run-1"));
        const pull = yield* Stream.toPull(state.subscribe(PROJECT, "allowed"));
        expect(yield* pull).toHaveLength(1);
        yield* Ref.set(failSaves, true);
        const failure = yield* store
          .change(created.runId, {}, (current) => ({ ...current, step: "decide" }))
          .pipe(Effect.flip);
        expect(failure.code).toBe("save_failed");
        expect(yield* store.get(created.runId)).toEqual(created);
        yield* Ref.set(failSaves, false);
        const saved = yield* store.change(created.runId, {}, (current) => ({
          ...current,
          step: "checks",
        }));
        const events = yield* pull;
        expect(events[0]).toMatchObject({ revision: saved.revision, run: { step: "checks" } });
      }),
    ),
  );

  it.effect("keeps file, memory and subscriber consistent when interrupted during save", () =>
    withStore(
      Effect.fnUntraced(function* ({
        store,
        state,
        pauseSaves,
        saveStarted,
        saveContinue,
        stateDir,
      }) {
        const created = yield* store.create(run("run-1"));
        const pull = yield* Stream.toPull(state.subscribe(PROJECT, "allowed"));
        yield* pull;
        yield* Ref.set(pauseSaves, true);
        const changing = yield* store
          .change(created.runId, {}, (current) => ({ ...current, step: "decide" }))
          .pipe(Effect.forkChild);
        yield* Deferred.await(saveStarted);
        const interrupting = yield* Fiber.interrupt(changing).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.succeed(saveContinue, undefined);
        yield* Fiber.await(interrupting);
        yield* Fiber.await(changing);

        const memory = yield* store.get(created.runId);
        expect(memory).toMatchObject({ revision: 1, step: "decide" });
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const savedText = yield* fs.readFileString(
          path.join(stateDir, "plusplus", "upstream-merge", "runs", "run-1", "run.json"),
        );
        expect(JSON.parse(savedText)).toMatchObject({
          revision: memory.revision,
          step: memory.step,
          updatedAt: memory.updatedAt,
        });
        const events = yield* pull;
        expect(events[0]).toMatchObject({
          revision: memory.revision,
          run: { step: "decide", updatedAt: memory.updatedAt },
        });
      }),
    ),
  );

  it.effect("reports progress without saving and at most twice a second", () =>
    withStore(
      Effect.fnUntraced(function* ({ store, state, writes }) {
        const created = yield* store.create(run("run-1"));
        const pull = yield* Stream.toPull(state.subscribe(PROJECT, "allowed"));
        yield* pull;
        const before = yield* Ref.get(writes);
        for (let index = 0; index < 20; index += 1) {
          yield* store.report(created.runId, { label: `progress-${index}` });
        }
        expect(yield* pull).toHaveLength(1);
        expect(yield* Ref.get(writes)).toBe(before);
        expect((yield* store.get(created.runId)).progress).toBeUndefined();
        yield* TestClock.adjust("500 millis");
        yield* store.report(created.runId, { label: "later" });
        expect(yield* pull).toHaveLength(1);
        expect(yield* Ref.get(writes)).toBe(before);
      }),
    ),
  );

  it.effect("shows a repair's progress at most twice a second, its last line and its end", () =>
    withStore(
      Effect.fnUntraced(function* ({ state }) {
        const offer = { state: "blocked", attention: "new", skipped: [] } as const;
        const blocker = { kind: "history", message: "Shallow." } as const;
        const progressAt = (done: number): Release => ({
          ...offer,
          blocker: { ...blocker, fix: "running", progress: { label: "Fetching", done, total: 30 } },
        });
        const failed: Release = { ...offer, blocker: { ...blocker, fix: "failed" } };
        const pull = yield* Stream.toPull(state.subscribe(PROJECT, "allowed"));
        yield* pull;
        // The access event marks the end of what was published before it.
        const shownSince = Effect.gen(function* () {
          yield* state.showAccess("allowed");
          const shown: Array<number | "end" | undefined> = [];
          for (;;) {
            for (const event of yield* pull) {
              if (event._tag !== "changed") continue;
              if (event.access !== undefined) return shown;
              const next = event.release?.blocker;
              shown.push(next?.fix === "failed" ? "end" : next?.progress?.done);
            }
          }
        });

        for (let done = 1; done <= 20; done += 1) yield* state.showRelease(progressAt(done));
        yield* TestClock.adjust("499 millis");
        expect(yield* shownSince).toEqual([1]);
        // Git goes silent after the last line of a phase.
        yield* TestClock.adjust("10 seconds");
        expect(yield* shownSince).toEqual([20]);

        yield* state.showRelease(progressAt(21));
        yield* state.showRelease(progressAt(22));
        yield* state.showRelease(failed);
        expect(yield* shownSince).toEqual([21, "end"]);
        yield* state.showRelease(progressAt(23));
        yield* state.changeRelease(() => failed);
        yield* TestClock.adjust("10 seconds");
        expect(yield* shownSince).toEqual(["end"]);
      }),
    ),
  );

  it.effect("publishes creates and one-item deltas to an existing subscriber", () =>
    withStore(
      Effect.fnUntraced(function* ({ store, state }) {
        const pull = yield* Stream.toPull(state.subscribe(PROJECT, "allowed"));
        expect(yield* pull).toHaveLength(1);
        const created = yield* store.create(
          run("run-1", "/fork", { items: [item("a.ts"), item("b.ts")] }),
        );
        const createdEvents = yield* pull;
        expect(createdEvents[0]).toMatchObject({
          revision: created.revision,
          run: { runId: "run-1", items: created.items },
        });
        const changed = item("b.ts", { revision: 1, summary: "only b changed" });
        yield* store.change(created.runId, {}, (current) => ({
          ...current,
          items: [current.items[0]!, changed],
        }));
        const changedEvents = yield* pull;
        const event = changedEvents[0]!;
        expect(event.run).toMatchObject({ items: [changed] });
        expect(JSON.stringify(event)).not.toContain("Summary a.ts");
      }),
    ),
  );

  it.effect("re-enters a save from an event handler and delivers both events in order", () =>
    withStore(
      Effect.fnUntraced(function* ({ store, state }) {
        yield* store.create(run("run-1"));
        const handled = state.subscribe(PROJECT, "allowed").pipe(
          Stream.mapEffect((event) =>
            Effect.gen(function* () {
              if (
                event._tag === "changed" &&
                event.run !== undefined &&
                "step" in event.run &&
                event.run.step === "decide"
              ) {
                yield* store.change("run-1", {}, (current) => ({
                  ...current,
                  step: "checks",
                }));
              }
              return event;
            }),
          ),
        );
        const pull = yield* Stream.toPull(handled);
        yield* pull;
        yield* store.change("run-1", {}, (current) => ({ ...current, step: "decide" }));
        expect((yield* pull)[0]).toMatchObject({ run: { step: "decide" } });
        expect((yield* pull)[0]).toMatchObject({ run: { step: "checks" } });
      }),
    ),
  );

  it.effect("tracks children across scopes and store instances", () =>
    withStore(
      Effect.fnUntraced(function* ({ store, restart, alive, stateDir }) {
        yield* store.create(run("run-1"));
        yield* Ref.set(alive, new Set([42]));
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* store.trackChild("run-1", { pid: 42, startedAt: 123, label: "rules" });
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const childrenPath = path.join(
              stateDir,
              "plusplus",
              "upstream-merge",
              "runs",
              "run-1",
              "children.json",
            );
            expect(yield* fs.readFileString(childrenPath)).toContain("42");
            yield* restart(
              Effect.gen(function* () {
                yield* (yield* MergeState).endChildren("run-1");
              }),
            );
            expect(yield* Ref.get(alive)).toEqual(new Set());
            expect(yield* fs.readFileString(childrenPath)).not.toContain("42");
            const savedRun = yield* fs.readFileString(
              childrenPath.replace("children.json", "run.json"),
            );
            expect(savedRun).not.toContain("children");
          }),
        );
      }),
    ),
  );

  it.effect("saves while a child is still being ended", () =>
    withStore(
      Effect.fnUntraced(function* ({ store, state, alive, pauseEnds, endStarted, endContinue }) {
        yield* store.create(run("run-1"));
        yield* Ref.set(alive, new Set([42]));
        yield* Ref.set(pauseEnds, true);
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* store.trackChild("run-1", { pid: 42, startedAt: 123, label: "rules" });
            const ending = yield* state.endChildren("run-1").pipe(Effect.forkChild);
            yield* Deferred.await(endStarted);
            const saved = yield* store.change("run-1", {}, (current) => ({
              ...current,
              step: "decide",
            }));
            expect(saved.revision).toBe(1);
            yield* Deferred.succeed(endContinue, undefined);
            yield* Fiber.join(ending);
          }),
        );
      }),
    ),
  );

  it.effect("lists a bad v2 run and keeps create conservatively blocked", () =>
    withStore(
      Effect.fnUntraced(function* ({ store, state }) {
        const unreadable = yield* state.unreadable;
        expect(unreadable.some((entry) => entry.path.endsWith("run.json"))).toBe(true);
        const failure = yield* store.create(run("new-run")).pipe(Effect.flip);
        expect(failure.code).toBe("run_active");
        expect(failure.message).toContain("run.json");
      }),
      { seeds: [{ runId: "bad-run", text: "{ bad json" }] },
    ),
  );

  it.effect("allows create when an unreadable run names another checkout", () =>
    withStore(
      Effect.fnUntraced(function* ({ store }) {
        yield* store.create(run("new-run", "/fork"));
      }),
      {
        seeds: [
          {
            runId: "bad-run",
            text: JSON.stringify({ ...run("bad-run"), version: 1, forkCheckoutPath: "/other" }),
          },
        ],
      },
    ),
  );

  it.effect("appends 5,000 output lines with proportional bytes written", () =>
    withStore(
      Effect.fnUntraced(function* ({ store, state, outputBytes }) {
        yield* store.create(run("run-1"));
        let appendedBytes = 0;
        for (let index = 0; index < 5_000; index += 1) {
          const line = `${index}: output line\n`;
          appendedBytes += NodeBuffer.Buffer.byteLength(line);
          yield* store.appendOutput("run-1", "rules", line);
        }
        expect(yield* Ref.get(outputBytes)).toBeLessThanOrEqual(appendedBytes * 2);
        expect((yield* state.readOutput("run-1", "rules")).text).toMatch(/4999: output line\n$/);
      }),
    ),
  );

  it.effect("stores blobs and caps output at one MiB", () =>
    withStore(
      Effect.fnUntraced(function* ({ store, state }) {
        const created = yield* store.create(run("run-1"));
        const bytes = new TextEncoder().encode("blob contents");
        const sha = yield* store.putBlob(created.runId, bytes);
        expect([...(yield* store.getBlob(created.runId, sha))]).toEqual([...bytes]);
        yield* store.appendOutput(created.runId, "rules", "x".repeat(1_048_576 + 100));
        const output = yield* state.readOutput(created.runId, "rules");
        expect(output.truncated).toBe(true);
        expect(NodeBuffer.Buffer.byteLength(output.text)).toBeLessThanOrEqual(1_048_576);
        yield* state.clearOutput(created.runId, "rules");
        expect(yield* state.readOutput(created.runId, "rules")).toEqual({
          text: "",
          truncated: false,
        });
      }),
    ),
  );
});

describe("restart and recovery", () => {
  it.effect(
    "preserves unknown fields through reload and saved changes without sending them",
    () => {
      const seededItem = {
        ...item("a.ts", { changes: [{ id: "change-1", label: "Change", line: 1 }] }),
        futureItem: "kept",
        inputs: { base: "a", ours: "b", theirs: "c", futureInput: "kept" },
        changes: [{ id: "change-1", label: "Change", line: 1, futureChange: "kept" }],
      };
      const seededRun = {
        ...run("run-1", "/fork", { items: [seededItem] }),
        futureRoot: "kept",
        pins: { baseSha: "a", upstreamSha: "b", mergeBaseSha: "c", futurePin: "kept" },
      };
      const secondRun = {
        ...run("run-2", "/fork-two", { items: [seededItem] }),
        futureRoot: "second-run-kept",
      };
      const release = {
        state: "ready",
        attention: "new",
        skipped: [],
        futureRelease: "kept",
        trial: {
          baseSha: "a",
          upstreamSha: "b",
          commits: 1,
          filesChanged: 1,
          filesBoth: 1,
          estimate: 1,
          durationMs: 1,
          futureTrial: "kept",
        },
      };
      return withStore(
        Effect.fnUntraced(function* ({ store, state, stateDir }) {
          yield* store.change("run-1", {}, (current) => ({ ...current, noted: 1 }));
          yield* state.changeRelease((current) => ({ ...current, attention: "quiet" }));
          const pull = yield* Stream.toPull(state.subscribe(PROJECT, "allowed"));
          const snapshot = (yield* pull)[0]!;
          expect(JSON.stringify(snapshot)).toContain("futureRoot");
          const clientSnapshot = yield* decodeSubscriptionEvent(
            yield* encodeSubscriptionEvent(snapshot),
          );
          expect(JSON.stringify(clientSnapshot)).not.toContain("future");
          expect(clientSnapshot._tag).toBe("snapshot");

          yield* store.change("run-1", {}, (current) => ({
            ...current,
            noted: 2,
            items: [{ ...current.items[0]!, summary: "changed" }],
          }));
          const delta = (yield* pull)[0]!;
          expect(JSON.stringify(delta)).toContain("futureItem");
          const clientDelta = yield* decodeSubscriptionEvent(yield* encodeSubscriptionEvent(delta));
          expect(JSON.stringify(clientDelta)).not.toContain("future");
          expect(clientDelta._tag).toBe("changed");
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = path.join(stateDir, "plusplus", "upstream-merge");
          expect(
            JSON.parse(yield* fs.readFileString(path.join(root, "runs", "run-1", "run.json"))),
          ).toMatchObject({
            futureRoot: "kept",
            pins: { futurePin: "kept" },
            items: [
              {
                futureItem: "kept",
                inputs: { futureInput: "kept" },
                changes: [{ futureChange: "kept" }],
              },
            ],
          });
          expect(
            JSON.parse(yield* fs.readFileString(path.join(root, "runs", "run-2", "run.json"))),
          ).toMatchObject({ futureRoot: "second-run-kept" });
          expect(
            JSON.parse(yield* fs.readFileString(path.join(root, "release.json"))),
          ).toMatchObject({
            futureRelease: "kept",
            trial: { futureTrial: "kept" },
          });
        }),
        {
          seeds: [
            { runId: "run-1", text: JSON.stringify(seededRun) },
            { runId: "run-2", text: JSON.stringify(secondRun) },
          ],
          releaseText: JSON.stringify(release),
        },
      );
    },
  );

  it.effect("publishes a revived removing run with a retryable error to existing subscribers", () =>
    withStore(
      Effect.fnUntraced(function* ({ store, state, stateDir }) {
        const firstPull = yield* Stream.toPull(state.subscribe(PROJECT, "allowed"));
        yield* firstPull;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const filePath = path.join(
          stateDir,
          "plusplus",
          "upstream-merge",
          "runs",
          "bad-run",
          "run.json",
        );
        const revived = run("bad-run", "/fork", {
          status: "removing",
          removal: {
            reason: "discard",
            stage: "folder",
            from: { step: "rules", status: "running" },
          },
        });
        yield* fs.writeFileString(filePath, JSON.stringify(revived));
        const secondPull = yield* Stream.toPull(state.subscribe(PROJECT, "allowed"));
        yield* secondPull;
        const saved = yield* store.change("bad-run", {}, (current) => ({
          ...current,
          removal: { ...current.removal!, stage: "branch" },
        }));
        const events = yield* firstPull;
        expect(events[0]).toMatchObject({
          revision: 0,
          run: {
            runId: "bad-run",
            removal: { error: "The app could not read this merge before. Try again." },
          },
        });
        expect((yield* firstPull)[0]).toMatchObject({ revision: saved.revision });
      }),
      { seeds: [{ runId: "bad-run", text: "not json" }] },
    ),
  );

  it.effect("keeps clients on the current run when older unreadable runs are repaired", () =>
    withStore(
      Effect.fnUntraced(function* ({ store, state, stateDir }) {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const pull = yield* Stream.toPull(state.subscribe(PROJECT, "allowed"));
        const first = (yield* pull)[0] as Snapshot;
        expect(first.run?.runId).toBe("current");

        const fresh = Effect.gen(function* () {
          const other = yield* Stream.toPull(state.subscribe(PROJECT, "allowed"));
          return { ...((yield* other)[0] as Snapshot), unreadable: [] };
        });
        // The access event marks the end of what was published before it.
        const heldAfter = Effect.fnUntraced(function* (before: Snapshot) {
          yield* state.showAccess("allowed");
          let held: Snapshot | null = before;
          let last: SubscriptionEvent = before;
          while (last._tag === "snapshot" || last.access === undefined) {
            for (const event of yield* pull) {
              last = event;
              if (event._tag === "changed" && held !== null) held = applyChanged(held, event);
            }
          }
          return held;
        });

        for (const status of ["discarded", "closed"] as const) {
          const older = run(status, "/fork", { status, startedAt: "2025-01-01T00:00:00.000Z" });
          yield* fs.writeFileString(
            path.join(stateDir, "plusplus", "upstream-merge", "runs", status, "run.json"),
            JSON.stringify(older),
          );
        }
        const repaired = yield* fresh;
        expect((yield* store.get("discarded")).status).toBe("discarded");
        const held = yield* heldAfter({ ...first, unreadable: [] });
        expect(held).toEqual(repaired);
        expect(held?.run?.runId).toBe("current");

        yield* store.change("current", {}, (current) => ({ ...current, step: "checks" }));
        const saved = yield* heldAfter(held!);
        expect(saved).toEqual(yield* fresh);
        expect(saved?.run?.step).toBe("checks");
      }),
      {
        seeds: [
          {
            runId: "current",
            text: JSON.stringify(run("current", "/fork", { status: "waiting" })),
          },
          { runId: "discarded", text: "not json" },
          { runId: "closed", text: "not json" },
        ],
      },
    ),
  );

  it.effect("refuses to overwrite an unreadable release and publishes its revival", () =>
    withStore(
      Effect.fnUntraced(function* ({ state, stateDir }) {
        const failure = yield* state
          .changeRelease((current) => ({ ...current, attention: "quiet" }))
          .pipe(Effect.flip);
        expect(failure.code).toBe("save_failed");
        expect(failure.message).toContain("release.json");
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const filePath = path.join(stateDir, "plusplus", "upstream-merge", "release.json");
        expect(yield* fs.readFileString(filePath)).toBe("not json");
        const firstPull = yield* Stream.toPull(state.subscribe(PROJECT, "allowed"));
        yield* firstPull;
        const repaired = {
          state: "ready",
          tag: "v1.2.3",
          attention: "new",
          skipped: ["v1.0.0"],
        };
        yield* fs.writeFileString(filePath, JSON.stringify(repaired));
        const secondPull = yield* Stream.toPull(state.subscribe(PROJECT, "allowed"));
        yield* secondPull;
        const revived = yield* state.changeRelease((current) => ({
          ...current,
          attention: "quiet",
        }));
        expect(revived.skipped).toEqual(["v1.0.0"]);
        expect((yield* firstPull)[0]).toMatchObject({
          revision: 0,
          release: { state: "ready", tag: "v1.2.3" },
        });
        expect((yield* firstPull)[0]).toMatchObject({ release: { attention: "quiet" } });
      }),
      { releaseText: "not json" },
    ),
  );

  it.effect("reloads a repaired run as interrupted on subscribe", () =>
    withStore(
      Effect.fnUntraced(function* ({ store, state, stateDir }) {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const filePath = path.join(
          stateDir,
          "plusplus",
          "upstream-merge",
          "runs",
          "bad-run",
          "run.json",
        );
        yield* fs.writeFileString(filePath, JSON.stringify(run("bad-run", "/fork")));
        const pull = yield* Stream.toPull(state.subscribe(PROJECT, "allowed"));
        const events = yield* pull;
        expect(events[0]).toMatchObject({
          _tag: "snapshot",
          run: { runId: "bad-run", status: "interrupted" },
        });
        expect(events[0]).not.toHaveProperty("unreadable");
        expect((yield* store.get("bad-run")).status).toBe("interrupted");
      }),
      { seeds: [{ runId: "bad-run", text: "not json" }] },
    ),
  );

  it.effect("drops a deleted unreadable run on subscribe and frees its slot", () =>
    withStore(
      Effect.fnUntraced(function* ({ store, state, stateDir }) {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.remove(
          path.join(stateDir, "plusplus", "upstream-merge", "runs", "bad-run", "run.json"),
        );
        const pull = yield* Stream.toPull(state.subscribe(PROJECT, "allowed"));
        const events = yield* pull;
        expect(events[0]).toMatchObject({ _tag: "snapshot", run: null });
        expect(events[0]).not.toHaveProperty("unreadable");
        yield* store.create(run("new-run", "/fork"));
      }),
      { seeds: [{ runId: "bad-run", text: "not json" }] },
    ),
  );

  it.effect("loads a decided run and its active slot in a new store instance", () =>
    withStore(
      Effect.fnUntraced(function* ({ store, restart }) {
        yield* store.create(run("run-1", "/fork", { items: [item("a.ts")] }));
        const saved = yield* store.change("run-1", {}, (current) => ({
          ...current,
          items: [
            {
              ...current.items[0]!,
              decision: { by: "you", choice: "ours", result: "sha", at: AT },
            },
          ],
        }));
        yield* restart(
          Effect.gen(function* () {
            const reloaded = yield* RunStore;
            expect(yield* reloaded.get("run-1")).toEqual(saved);
            expect(yield* reloaded.current(PROJECT)).toEqual(saved);
            const failure = yield* reloaded.create(run("other", "/fork")).pipe(Effect.flip);
            expect(failure.code).toBe("run_active");
          }),
        );
      }),
    ),
  );

  it.effect("ends a live child within the start-time tolerance", () =>
    withStore(
      Effect.fnUntraced(function* ({ store, state, stateDir, alive, childStartedAt }) {
        yield* store.create(run("run-1"));
        yield* Ref.set(alive, new Set([40]));
        yield* Ref.set(childStartedAt, 2_123);
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* store.trackChild("run-1", { pid: 40, startedAt: 123, label: "rules" });
            yield* state.endChildren("run-1");
            expect(yield* Ref.get(alive)).toEqual(new Set());
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const text = yield* fs.readFileString(
              path.join(stateDir, "plusplus", "upstream-merge", "runs", "run-1", "children.json"),
            );
            expect(text).not.toContain("40");
          }),
        );
      }),
    ),
  );

  it.effect("drops a recycled child beyond the start-time tolerance without ending it", () =>
    withStore(
      Effect.fnUntraced(function* ({ store, state, stateDir, alive, childStartedAt }) {
        yield* store.create(run("run-1"));
        yield* Ref.set(alive, new Set([41]));
        yield* Ref.set(childStartedAt, 2_124);
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* store.trackChild("run-1", { pid: 41, startedAt: 123, label: "rules" });
            yield* state.endChildren("run-1");
            expect(yield* Ref.get(alive)).toEqual(new Set([41]));
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const text = yield* fs.readFileString(
              path.join(stateDir, "plusplus", "upstream-merge", "runs", "run-1", "children.json"),
            );
            expect(text).not.toContain("41");
          }),
        );
      }),
    ),
  );

  it.effect("keeps a live child and fails when its start time is unknown", () =>
    withStore(
      Effect.fnUntraced(function* ({ store, state, stateDir, alive, childStartedAt }) {
        yield* store.create(run("run-1"));
        yield* Ref.set(alive, new Set([42]));
        yield* Ref.set(childStartedAt, null);
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* store.trackChild("run-1", { pid: 42, startedAt: 123, label: "rules" });
            const failure = yield* state.endChildren("run-1").pipe(Effect.flip);
            expect(failure.code).toBe("invalid_state");
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const text = yield* fs.readFileString(
              path.join(stateDir, "plusplus", "upstream-merge", "runs", "run-1", "children.json"),
            );
            expect(text).toContain("42");
          }),
        );
      }),
    ),
  );

  it.effect("fails when an ended child is still alive", () =>
    withStore(
      Effect.fnUntraced(function* ({ store, state, alive, keepAliveAfterEnd }) {
        yield* store.create(run("run-1"));
        yield* Ref.set(alive, new Set([43]));
        yield* Ref.set(keepAliveAfterEnd, true);
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* store.trackChild("run-1", { pid: 43, startedAt: 123, label: "rules" });
            const failure = yield* state.endChildren("run-1").pipe(Effect.flip);
            expect(failure.code).toBe("invalid_state");
          }),
        );
      }),
    ),
  );

  it.effect("removes a tracked child when its own scope closes", () =>
    withStore(
      Effect.fnUntraced(function* ({ store, stateDir }) {
        yield* store.create(run("run-1"));
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const childrenPath = path.join(
          stateDir,
          "plusplus",
          "upstream-merge",
          "runs",
          "run-1",
          "children.json",
        );
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* store.trackChild("run-1", { pid: 44, startedAt: 123, label: "rules" });
            expect(yield* fs.readFileString(childrenPath)).toContain("44");
          }),
        );
        expect(yield* fs.readFileString(childrenPath)).not.toContain("44");
      }),
    ),
  );

  it.effect("puts unreadable files in the first subscription event", () =>
    withStore(
      Effect.fnUntraced(function* ({ state }) {
        const pull = yield* Stream.toPull(state.subscribe(PROJECT, "allowed"));
        const events = yield* pull;
        expect(events[0]).toMatchObject({
          _tag: "snapshot",
          unreadable: [{ path: expect.stringContaining("run.json") }],
        });
      }),
      { seeds: [{ runId: "bad-run", text: "not json" }] },
    ),
  );

  it.effect("shows an undeleted folder on open pages until it is gone, and blocks nothing", () =>
    withStore(
      Effect.fnUntraced(function* ({ store, state }) {
        const folder = { path: "/work/repo-upstream-sync-v1.2.3.removing-old", error: "Held." };
        const pull = yield* Stream.toPull(state.subscribe(PROJECT, "allowed"));
        const [opened] = yield* pull;
        yield* store.showUndeleted([folder]);
        expect(yield* pull).toEqual([{ ...opened, unreadable: [folder] }]);

        const started = yield* store.create(run("run-1"));
        expect(yield* store.byWorktree(folder.path)).toBeNull();
        expect(yield* pull).toMatchObject([{ _tag: "changed", run: { runId: "run-1" } }]);
        const reloaded = yield* Stream.runHead(state.subscribe(PROJECT, "allowed"));
        expect(Option.getOrThrow(reloaded)).toMatchObject({ unreadable: [folder] });

        yield* store.showUndeleted([]);
        expect(yield* pull).toEqual([{ ...opened, run: started }]);
      }),
    ),
  );

  it.effect("keeps a lone discarded run current", () =>
    withStore(
      Effect.fnUntraced(function* ({ store, state }) {
        yield* store.create(run("run-1"));
        const discarded = yield* store.change("run-1", {}, (current) => ({
          ...current,
          status: "discarded",
        }));
        expect(yield* store.current(PROJECT)).toEqual(discarded);
        const pull = yield* Stream.toPull(state.subscribe(PROJECT, "allowed"));
        const events = yield* pull;
        expect(events[0]).toMatchObject({ run: { status: "discarded" } });
      }),
    ),
  );
});

describe("current run selection", () => {
  it.effect("prefers slot holders, then the newest startedAt", () =>
    withStore(
      Effect.fnUntraced(function* ({ store }) {
        const older = yield* store.create(
          run("older", "/fork-one", { startedAt: "2026-01-01T00:00:00.000Z" }),
        );
        const discarded = yield* store.create(
          run("discarded", "/fork-two", { startedAt: "2026-01-02T00:00:00.000Z" }),
        );
        yield* store.change(discarded.runId, {}, (current) => ({
          ...current,
          status: "discarded",
        }));
        expect(yield* store.current(PROJECT)).toEqual(older);
        const newest = yield* store.create(
          run("newest", "/fork-three", { startedAt: "2026-01-03T00:00:00.000Z" }),
        );
        expect(yield* store.current(PROJECT)).toEqual(newest);
      }),
    ),
  );
});

describe("worktree ownership", () => {
  it.effect("finds an active run of another project with normalized paths", () =>
    withStore(
      Effect.fnUntraced(function* ({ store }) {
        const platform = yield* HostProcess.Platform;
        const worktreePath = platform === "win32" ? "C:\\Merge\\Worktree" : "/merge/worktree";
        const created = yield* store.create(
          run("run-1", "/fork-one", {
            projectId: ProjectId.make("project-other"),
            worktreePath,
          }),
        );
        const query =
          platform === "win32" ? "c:/merge/worktree/../worktree/" : "/merge/other/../worktree/";
        expect(yield* store.byWorktree(query)).toEqual(created);
      }),
    ),
  );

  it.effect("ignores discarded and closed runs", () =>
    withStore(
      Effect.fnUntraced(function* ({ store }) {
        yield* store.create(run("run-1", "/fork-one", { worktreePath: "/discarded" }));
        yield* store.change("run-1", {}, (current) => ({ ...current, status: "discarded" }));
        expect(yield* store.byWorktree("/discarded")).toBeNull();
        yield* store.create(run("run-2", "/fork-two", { worktreePath: "/closed" }));
        yield* store.change("run-2", {}, (current) => ({ ...current, status: "closed" }));
        expect(yield* store.byWorktree("/closed")).toBeNull();
      }),
    ),
  );

  it.effect("fails for an unreadable run that names the folder", () =>
    withStore(
      Effect.fnUntraced(function* ({ store }) {
        const failure = yield* store.byWorktree("/mine").pipe(Effect.flip);
        expect(failure.code).toBe("operation_failed");
      }),
      {
        seeds: [
          {
            runId: "bad-run",
            text: JSON.stringify({ ...run("bad-run"), version: 1, worktreePath: "/mine" }),
          },
        ],
      },
    ),
  );

  it.effect("fails for an unreadable run whose folder is unknown", () =>
    withStore(
      Effect.fnUntraced(function* ({ store }) {
        const failure = yield* store.byWorktree("/mine").pipe(Effect.flip);
        expect(failure.code).toBe("operation_failed");
      }),
      { seeds: [{ runId: "bad-run", text: "not json" }] },
    ),
  );

  it.effect("ignores an unreadable run that clearly names another folder", () =>
    withStore(
      Effect.fnUntraced(function* ({ store }) {
        expect(yield* store.byWorktree("/mine")).toBeNull();
      }),
      {
        seeds: [
          {
            runId: "bad-run",
            text: JSON.stringify({ ...run("bad-run"), version: 1, worktreePath: "/other" }),
          },
        ],
      },
    ),
  );
});
