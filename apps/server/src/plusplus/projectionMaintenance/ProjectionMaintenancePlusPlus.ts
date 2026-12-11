import { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import projectionTables from "../../../../../plusplus/projection-tables.json" with { type: "json" };
import { EventStore, ProjectionMaintenance, ProjectionStore } from "../facade.ts";

export interface ProjectionVerificationV2 {
  readonly valid: boolean;
  readonly schemaVersion: number;
  readonly expectedSequence: number;
  readonly projectionSequence: number;
  readonly unreadableThreadIds: ReadonlyArray<ThreadId>;
  readonly missingThreadIds: ReadonlyArray<ThreadId>;
  readonly unexpectedThreadIds: ReadonlyArray<ThreadId>;
}

export class ProjectionMaintenancePlusPlus extends Context.Service<
  ProjectionMaintenancePlusPlus,
  {
    readonly verify: Effect.Effect<
      ProjectionVerificationV2,
      ProjectionMaintenance.ProjectionMaintenanceError
    >;
    readonly rebuild: Effect.Effect<
      ProjectionVerificationV2,
      ProjectionMaintenance.ProjectionMaintenanceError
    >;
  }
>()("t3/plusplus/projectionMaintenance/ProjectionMaintenancePlusPlus") {}

type ProjectionMetadataRow = {
  readonly schema_version: number;
  readonly last_sequence: number;
};

const REBUILD_PAGE_SIZE = 500;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const eventStore = yield* EventStore.EventStoreV2;
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;

  const verify = Effect.gen(function* () {
    const expectedThreadRows = yield* sql<{ readonly thread_id: string }>`
      SELECT DISTINCT stream_id AS thread_id
      FROM orchestration_events INDEXED BY orchestration_events_v2_created_threads_idx
      WHERE application_event_version = 2
        AND aggregate_kind = 'thread'
        AND event_type = 'thread.created'
      ORDER BY stream_id ASC
    `;
    const projectionRows = yield* sql<{ readonly thread_id: string }>`
      SELECT thread_id
      FROM orchestration_v2_projection_threads
      ORDER BY thread_id ASC
    `;
    const actualIds = projectionRows.map((row) => ThreadId.make(row.thread_id));
    const expectedIds = expectedThreadRows.map((row) => ThreadId.make(row.thread_id));
    const actualSet = new Set(actualIds);
    const expectedSet = new Set(expectedIds);
    const missingThreadIds = expectedIds.filter((threadId) => !actualSet.has(threadId));
    const unexpectedThreadIds = actualIds.filter((threadId) => !expectedSet.has(threadId));
    const unreadableThreadIds = yield* projectionStore.getUnreadableThreadIds();
    const metadata = yield* sql<ProjectionMetadataRow>`
      SELECT schema_version, last_sequence
      FROM orchestration_v2_projection_metadata
      WHERE projection_name = 'thread-projections'
      LIMIT 1
    `;
    const expectedSequence = yield* eventStore.latestSequence();
    const schemaVersion = metadata[0]?.schema_version ?? 0;
    const projectionSequence = metadata[0]?.last_sequence ?? 0;
    return {
      valid:
        schemaVersion === ProjectionStore.ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION &&
        projectionSequence === expectedSequence &&
        missingThreadIds.length === 0 &&
        unexpectedThreadIds.length === 0 &&
        unreadableThreadIds.length === 0,
      schemaVersion,
      expectedSequence,
      projectionSequence,
      unreadableThreadIds,
      missingThreadIds,
      unexpectedThreadIds,
    } satisfies ProjectionVerificationV2;
  }).pipe(sql.withTransaction);

  const rebuild = Effect.gen(function* () {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const throughSequence = yield* eventStore.latestSequence();
        for (const table of projectionTables.deleted) {
          yield* sql`DELETE FROM ${sql(table)}`;
        }

        let lastSequence = 0;
        while (true) {
          const page = yield* eventStore
            .read({ afterSequence: lastSequence, throughSequence, limit: REBUILD_PAGE_SIZE })
            .pipe(Stream.runCollect);
          for (const stored of page) {
            yield* projectionStore.apply(stored.event);
            if (stored.event.type === "turn-item.updated") {
              yield* sql`
                INSERT INTO orchestration_v2_turn_item_positions (
                  thread_id,
                  turn_item_id,
                  ordinal
                )
                VALUES (
                  ${stored.event.threadId},
                  ${stored.event.payload.id},
                  ${stored.event.payload.ordinal}
                )
                ON CONFLICT(thread_id, turn_item_id) DO UPDATE SET
                  ordinal = excluded.ordinal
              `;
            }
            lastSequence = stored.sequence;
          }
          if (page.length < REBUILD_PAGE_SIZE) break;
          yield* Effect.yieldNow;
        }
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          INSERT INTO orchestration_v2_projection_metadata (
            projection_name,
            schema_version,
            last_sequence,
            updated_at
          )
          VALUES (
            'thread-projections',
            ${ProjectionStore.ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION},
            ${lastSequence},
            ${now}
          )
          ON CONFLICT(projection_name) DO UPDATE SET
            schema_version = excluded.schema_version,
            last_sequence = excluded.last_sequence,
            updated_at = excluded.updated_at
        `;
      }),
    );
    return yield* verify;
  });

  const mapError = (operation: string) =>
    Effect.mapError(
      (cause: unknown) =>
        new ProjectionMaintenance.ProjectionMaintenanceError({ operation, cause }),
    );
  const verifyOperation = Effect.fn("ProjectionMaintenancePlusPlus.verify")(function* () {
    return yield* verify;
  }, mapError("verify"));
  const rebuildOperation = Effect.fn("ProjectionMaintenancePlusPlus.rebuild")(function* () {
    return yield* rebuild;
  }, mapError("rebuild"));

  return ProjectionMaintenancePlusPlus.of({
    verify: verifyOperation(),
    rebuild: rebuildOperation(),
  });
});

export const layer: Layer.Layer<
  ProjectionMaintenancePlusPlus,
  never,
  EventStore.EventStoreV2 | ProjectionStore.ProjectionStoreV2 | SqlClient.SqlClient
> = Layer.effect(ProjectionMaintenancePlusPlus, make);
