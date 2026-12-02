import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import { UpstreamSyncRun } from "@t3tools/contracts/plusplus/upstreamSync";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { readRunStates, runStateDirectory, writeRunState } from "./runState.ts";

const run = Schema.decodeSync(UpstreamSyncRun)({
  runId: "run-1",
  projectId: "project-1",
  tag: "v1.2.3",
  forkCheckoutPath: "/repos/t3code",
  worktreePath: "/repos/t3code-upstream-sync-v1.2.3",
  branch: "sync/upstream-v1.2.3",
  phase: "prepare",
  status: "halted",
  lastCompletedPhase: "prepare",
  haltReason: "Merge conflict",
  stops: [{ stop: 3, path: "src/a.ts", reason: "Merge conflict" }],
  events: [
    { _tag: "syncStarted", tag: "v1.2.3", upstreamRef: "refs/upstream-sync/v1.2.3", pathCount: 2 },
    { _tag: "syncHalted", stops: [{ stop: 3, path: "src/a.ts", reason: "Merge conflict" }] },
  ],
  createdAt: "2026-12-02T10:00:00.000Z",
  updatedAt: "2026-12-02T10:05:00.000Z",
});

const withDirectory = <A, E>(
  body: (directory: string) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const stateDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "upstream-run-state-" });
      return yield* body(yield* runStateDirectory(stateDir));
    }),
  ).pipe(Effect.provide(NodeServices.layer));

it.effect("round-trips a run through its state file", () =>
  withDirectory((directory) =>
    Effect.gen(function* () {
      yield* writeRunState(directory, run);
      expect(yield* readRunStates(directory)).toEqual([run]);
    }),
  ),
);

it.effect("keeps the handoff thread through a state file and reads files saved without one", () =>
  withDirectory((directory) =>
    Effect.gen(function* () {
      const linked = { ...run, runId: "run-linked", handoffThreadId: ThreadId.make("thread-1") };
      yield* writeRunState(directory, run);
      yield* writeRunState(directory, linked);
      const stored = yield* readRunStates(directory);
      expect(stored.find((entry) => entry.runId === "run-1")?.handoffThreadId).toBeUndefined();
      expect(stored.find((entry) => entry.runId === "run-linked")).toEqual(linked);
    }),
  ),
);

it.effect("keeps the state under plusplus/upstream-sync and leaves no temporary file", () =>
  withDirectory((directory) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      yield* writeRunState(directory, run);
      yield* writeRunState(directory, { ...run, status: "ready" });
      expect(directory.replaceAll("\\", "/")).toMatch(/plusplus\/upstream-sync$/);
      expect(yield* fileSystem.readDirectory(directory)).toEqual(["run-1.json"]);
      expect((yield* readRunStates(directory))[0]?.status).toBe("ready");
    }),
  ),
);

it.effect("reads nothing from a directory that does not exist yet", () =>
  withDirectory((directory) =>
    Effect.gen(function* () {
      expect(yield* readRunStates(directory)).toEqual([]);
    }),
  ),
);

it.effect("skips a file that no longer decodes and keeps the others", () =>
  withDirectory((directory) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* writeRunState(directory, run);
      yield* fileSystem.writeFileString(path.join(directory, "broken.json"), "{ not json");
      expect((yield* readRunStates(directory)).map((stored) => stored.runId)).toEqual(["run-1"]);
    }),
  ),
);
