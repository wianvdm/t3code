import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

import {
  pendingBackgroundTaskStartedAtFields,
  readPendingBackgroundTaskStartedAt,
  type PendingBackgroundTaskStartedAtLike,
} from "./contracts.ts";

const LAST_KNOWN_OPAQUE_TASK_LIMIT = 64;

type StartedAtFields = ReturnType<typeof pendingBackgroundTaskStartedAtFields>;

type StartedAtLookup =
  | { readonly found: true; readonly startedAt: string | undefined }
  | { readonly found: false };

export interface BackgroundTaskStartedAt<
  Task extends PendingBackgroundTaskStartedAtLike & { readonly taskId: string },
> {
  preserveForReset(
    nativeThreadId: string,
    liveRoster: ReadonlyMap<string, Task>,
    persisted: ReadonlyArray<Task> | undefined,
  ): Effect.Effect<void>;
  rosterEntryFields(nativeThreadId: string, taskId: string): Effect.Effect<StartedAtFields>;
  taskStartedFields(nativeThreadId: string, taskId: string): Effect.Effect<StartedAtFields>;
}

export const makeBackgroundTaskStartedAt = Effect.fn("makeBackgroundTaskStartedAt")(function* <
  Task extends PendingBackgroundTaskStartedAtLike & { readonly taskId: string },
  Thread extends { readonly pendingBackgroundTasks?: ReadonlyArray<Task> | undefined },
>(sources: {
  readonly liveRosters: Ref.Ref<Map<string, Map<string, Task>>>;
  readonly providerThreads: Ref.Ref<Map<string, Thread>>;
  readonly lastKnownOpaqueTasks: Ref.Ref<Map<string, Task>>;
}): Effect.fn.Return<BackgroundTaskStartedAt<Task>> {
  const preserved = yield* Ref.make(new Map<string, ReadonlyMap<string, string | null>>());

  const lookup = Effect.fnUntraced(function* (
    nativeThreadId: string,
    taskId: string,
  ): Effect.fn.Return<StartedAtLookup> {
    const live = (yield* Ref.get(sources.liveRosters)).get(nativeThreadId)?.get(taskId);
    if (live !== undefined) {
      return { found: true, startedAt: readPendingBackgroundTaskStartedAt(live) };
    }
    const seeded = (yield* Ref.get(preserved)).get(nativeThreadId)?.get(taskId);
    if (seeded !== undefined) {
      return { found: true, startedAt: seeded ?? undefined };
    }
    const persisted = (yield* Ref.get(sources.providerThreads))
      .get(nativeThreadId)
      ?.pendingBackgroundTasks?.find((task) => task.taskId === taskId);
    if (persisted !== undefined) {
      return { found: true, startedAt: readPendingBackgroundTaskStartedAt(persisted) };
    }
    return { found: false };
  });

  const preserveForReset = Effect.fnUntraced(function* (
    nativeThreadId: string,
    liveRoster: ReadonlyMap<string, Task>,
    persisted: ReadonlyArray<Task> | undefined,
  ) {
    yield* Ref.update(sources.lastKnownOpaqueTasks, (current) => {
      const stamped = (persisted ?? []).filter(
        (task) =>
          readPendingBackgroundTaskStartedAt(task) !== undefined && !current.has(task.taskId),
      );
      if (stamped.length === 0) return current;
      const updated = new Map(current);
      for (const task of stamped) updated.set(task.taskId, task);
      for (const oldest of updated.keys()) {
        if (updated.size <= LAST_KNOWN_OPAQUE_TASK_LIMIT) break;
        updated.delete(oldest);
      }
      return updated;
    });
    yield* Ref.update(preserved, (current) => {
      const snapshot = new Map<string, string | null>();
      for (const task of persisted ?? []) {
        snapshot.set(task.taskId, readPendingBackgroundTaskStartedAt(task) ?? null);
      }
      for (const [taskId, task] of liveRoster) {
        snapshot.set(
          taskId,
          readPendingBackgroundTaskStartedAt(task) ?? snapshot.get(taskId) ?? null,
        );
      }
      const updated = new Map(current);
      if (snapshot.size === 0) {
        updated.delete(nativeThreadId);
      } else {
        updated.set(nativeThreadId, snapshot);
      }
      return updated;
    });
  });

  const rosterEntryFields = Effect.fnUntraced(function* (nativeThreadId: string, taskId: string) {
    const existing = yield* lookup(nativeThreadId, taskId);
    return pendingBackgroundTaskStartedAtFields(existing.found ? existing.startedAt : undefined);
  });

  const taskStartedFields = Effect.fnUntraced(function* (nativeThreadId: string, taskId: string) {
    const existing = yield* lookup(nativeThreadId, taskId);
    const startedAt = existing.found ? existing.startedAt : DateTime.formatIso(yield* DateTime.now);
    return pendingBackgroundTaskStartedAtFields(startedAt);
  });

  return { preserveForReset, rosterEntryFields, taskStartedFields };
});
