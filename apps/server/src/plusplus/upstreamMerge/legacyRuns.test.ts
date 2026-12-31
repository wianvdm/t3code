import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";

import { ServerConfig } from "../facade.ts";
import { LegacyRuns, layer } from "./legacyRuns.ts";

const identity = (runId: string) => ({
  runId,
  tag: "v1.2.3",
  worktreePath: `/worktrees/${runId}`,
  branch: "sync/upstream-v1.2.3",
});

const oldRun = (runId: string, status: string, extra: Record<string, unknown> = {}) => ({
  ...identity(runId),
  projectId: "project-1",
  forkCheckoutPath: "/fork",
  phase: "prepare",
  status,
  stops: [],
  events: [{ _tag: "syncReady" }],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...extra,
});

const testLayer = layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "legacy-runs-" })),
  Layer.provideMerge(NodeServices.layer),
);

const oldRunDirectory = Effect.gen(function* () {
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  return path.join(stateDir, "plusplus", "upstream-sync");
});

const writeFiles = Effect.fn("writeFiles")(function* (files: Record<string, string>) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* oldRunDirectory;
  yield* fileSystem.makeDirectory(directory, { recursive: true });
  yield* Effect.forEach(Object.entries(files), ([name, text]) =>
    fileSystem.writeFileString(path.join(directory, name), text),
  );
});

const readFiles = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* oldRunDirectory;
  const names = (yield* fileSystem.readDirectory(directory)).toSorted();
  const texts = yield* Effect.forEach(names, (name) =>
    fileSystem.readFileString(path.join(directory, name)),
  );
  return Object.fromEntries(names.map((name, index) => [name, texts[index]]));
});

it.effect("reads every old run shape and leaves the files as they were", () =>
  Effect.gen(function* () {
    const shapes = [
      oldRun("a-finished", "discarded", { lastCompletedPhase: "prepare" }),
      oldRun("b-handed-off", "discarded", { handoffThreadId: "thread-1" }),
      oldRun("c-halted", "halted", { phase: "preflight", haltReason: "a remote is missing" }),
      // A status or event a later old build added must not hide its merge folder.
      oldRun("d-newer", "paused", { events: [{ _tag: "somethingNew" }] }),
    ];
    yield* writeFiles({
      ...Object.fromEntries(shapes.map((run) => [`${run.runId}.json`, JSON.stringify(run)])),
      "e-half-written.json.tmp": "{",
    });
    const before = yield* readFiles;

    const { read } = yield* LegacyRuns;
    const result = yield* read;

    expect(result).toEqual({
      runs: shapes.map((run) => ({ ...identity(run.runId), status: run.status })),
      unreadable: [],
    });
    expect(yield* readFiles).toEqual(before);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("lists and logs a bad file without losing the good one", () => {
  const logged: Array<unknown> = [];
  const logger = Logger.make(({ message }) => {
    logged.push(message);
  });
  return Effect.gen(function* () {
    const path = yield* Path.Path;
    const directory = yield* oldRunDirectory;
    yield* writeFiles({
      "bad.json": "{ not json",
      "good.json": JSON.stringify(oldRun("good", "halted")),
      "partial.json": JSON.stringify({ runId: "partial", events: ["x".repeat(5_000)] }),
    });
    const before = yield* readFiles;

    const { read } = yield* LegacyRuns;
    const { runs, unreadable } = yield* read;

    expect(runs.map((run) => run.runId)).toEqual(["good"]);
    expect(unreadable.map((file) => file.path)).toEqual([
      path.join(directory, "bad.json"),
      path.join(directory, "partial.json"),
    ]);
    expect(unreadable.every((file) => file.error.length > 0 && file.error.length <= 500)).toBe(
      true,
    );
    expect(logged).toHaveLength(2);
    expect(yield* readFiles).toEqual(before);
  }).pipe(
    Effect.provide(Layer.merge(testLayer, Logger.layer([logger], { mergeWithExisting: false }))),
  );
});

it.effect("has no runs without the old folder and does not create it", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const { read } = yield* LegacyRuns;

    expect(yield* read).toEqual({ runs: [], unreadable: [] });
    expect(yield* fileSystem.exists(yield* oldRunDirectory)).toBe(false);
  }).pipe(Effect.provide(testLayer)),
);
