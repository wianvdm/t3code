import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

import { makeBackgroundTaskStartedAt } from "./backgroundTaskStartedAt.ts";

interface Task {
  readonly taskId: string;
  readonly startedAt?: string;
  readonly plusplus?: unknown;
}

interface Thread {
  readonly pendingBackgroundTasks?: ReadonlyArray<Task>;
}

const task = (taskId: string, startedAt?: string): Task => ({
  taskId,
  ...(startedAt === undefined ? {} : { startedAt }),
});

function fixture(
  initial: {
    readonly liveRosters?: Map<string, Map<string, Task>>;
    readonly providerThreads?: Map<string, Thread>;
    readonly lastKnownOpaqueTasks?: Map<string, Task>;
  } = {},
) {
  return Effect.gen(function* () {
    const liveRosters = yield* Ref.make(initial.liveRosters ?? new Map());
    const providerThreads = yield* Ref.make(initial.providerThreads ?? new Map());
    const lastKnownOpaqueTasks = yield* Ref.make(initial.lastKnownOpaqueTasks ?? new Map());
    const starts = yield* makeBackgroundTaskStartedAt<Task, Thread>({
      liveRosters,
      providerThreads,
      lastKnownOpaqueTasks,
    });
    return { starts, liveRosters, providerThreads, lastKnownOpaqueTasks };
  });
}

describe("makeBackgroundTaskStartedAt", () => {
  it.effect("keeps the first wake-naming stamp", () =>
    Effect.gen(function* () {
      const original = task("task", "2026-01-01T00:00:00.000Z");
      const { starts, lastKnownOpaqueTasks } = yield* fixture({
        lastKnownOpaqueTasks: new Map([[original.taskId, original]]),
      });

      yield* starts.preserveForReset("thread", new Map(), [
        task("task", "2026-02-01T00:00:00.000Z"),
      ]);

      assert.deepStrictEqual(
        yield* Ref.get(lastKnownOpaqueTasks),
        new Map([[original.taskId, original]]),
      );
    }),
  );

  it.effect("does not stamp a replayed start for a known untimed task", () =>
    Effect.gen(function* () {
      const known = task("task");
      const { starts } = yield* fixture({
        liveRosters: new Map([["thread", new Map([[known.taskId, known]])]]),
      });

      assert.deepStrictEqual(yield* starts.taskStartedFields("thread", known.taskId), {});
    }),
  );

  it.effect("stamps an unseen task when it starts", () =>
    Effect.gen(function* () {
      const { starts } = yield* fixture();

      const fields = yield* starts.taskStartedFields("thread", "task");

      assert.isString(fields.startedAt);
      assert.deepStrictEqual(fields.plusplus, { startedAt: fields.startedAt });
    }),
  );

  it.effect("keeps reset snapshots separate per native thread", () =>
    Effect.gen(function* () {
      const first = task("shared", "2026-01-01T00:00:00.000Z");
      const second = task("shared", "2026-02-01T00:00:00.000Z");
      const { starts, liveRosters } = yield* fixture();

      yield* starts.preserveForReset("thread-a", new Map([[first.taskId, first]]), undefined);
      yield* starts.preserveForReset("thread-b", new Map([[second.taskId, second]]), undefined);
      yield* Ref.set(liveRosters, new Map());

      assert.deepStrictEqual(yield* starts.rosterEntryFields("thread-a", first.taskId), {
        startedAt: first.startedAt!,
        plusplus: { startedAt: first.startedAt! },
      });
      assert.deepStrictEqual(yield* starts.rosterEntryFields("thread-b", second.taskId), {
        startedAt: second.startedAt!,
        plusplus: { startedAt: second.startedAt! },
      });
    }),
  );

  it.effect("falls back to the persisted roster", () =>
    Effect.gen(function* () {
      const persisted = task("task", "2026-01-01T00:00:00.000Z");
      const { starts } = yield* fixture({
        providerThreads: new Map([["thread", { pendingBackgroundTasks: [persisted] }]]),
      });

      assert.deepStrictEqual(yield* starts.taskStartedFields("thread", persisted.taskId), {
        startedAt: persisted.startedAt!,
        plusplus: { startedAt: persisted.startedAt! },
      });
    }),
  );

  it.effect("caps wake-naming seeds at 64 entries", () =>
    Effect.gen(function* () {
      const tasks = Array.from({ length: 65 }, (_, index) =>
        task(`task-${index}`, `2026-01-01T00:00:${String(index).padStart(2, "0")}.000Z`),
      );
      const { starts, lastKnownOpaqueTasks } = yield* fixture();

      yield* starts.preserveForReset("thread", new Map(), tasks);

      const seeded = yield* Ref.get(lastKnownOpaqueTasks);
      assert.strictEqual(seeded.size, 64);
      assert.isFalse(seeded.has("task-0"));
      assert.isTrue(seeded.has("task-64"));
    }),
  );
});
