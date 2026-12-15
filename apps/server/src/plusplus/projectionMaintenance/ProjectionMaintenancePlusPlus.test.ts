import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { EventStore, ProjectionStore } from "../facade.ts";
import * as ProjectionMaintenancePlusPlus from "./ProjectionMaintenancePlusPlus.ts";

const database = SqlitePersistence.layerMemory;
const eventStoreProvided = EventStore.layer.pipe(Layer.provideMerge(database));
const projectionStoreProvided = ProjectionStore.layer.pipe(Layer.provideMerge(database));
const stores = Layer.mergeAll(database, eventStoreProvided, projectionStoreProvided);
const layerTest = Layer.mergeAll(
  stores,
  EventSink.layer.pipe(Layer.provide(stores)),
  ProjectionMaintenancePlusPlus.layer.pipe(Layer.provide(stores)),
).pipe(Layer.provide(NodeCrypto.layerDigest));

const providerInstanceId = ProviderInstanceId.make("codex");

const makeThread = (threadId: ThreadId, now: DateTime.Utc): OrchestrationV2AppThread => ({
  id: threadId,
  projectId: ProjectId.make(`project:${threadId}`),
  title: "Projection maintenance",
  providerInstanceId,
  modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  createdBy: "user",
  creationSource: "web",
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
});

const threadCreated = (
  thread: OrchestrationV2AppThread,
  now: DateTime.Utc,
): OrchestrationV2DomainEvent => ({
  id: EventId.make("event:projection-maintenance:thread"),
  type: "thread.created",
  threadId: thread.id,
  providerInstanceId,
  occurredAt: now,
  payload: thread,
});

it.effect("verify reports missing projections and rebuild restores them", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const maintenance = yield* ProjectionMaintenancePlusPlus.ProjectionMaintenancePlusPlus;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:projection-maintenance");
    yield* sink.write({ events: [threadCreated(makeThread(threadId, now), now)] });

    const initial = yield* maintenance.verify;
    assert.isTrue(initial.valid);

    yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}`;
    const invalid = yield* maintenance.verify;
    assert.isFalse(invalid.valid);
    assert.deepEqual(invalid.missingThreadIds, [threadId]);

    const rebuilt = yield* maintenance.rebuild;
    assert.isTrue(rebuilt.valid);
    assert.equal(rebuilt.projectionSequence, rebuilt.expectedSequence);
    assert.deepEqual(rebuilt.missingThreadIds, []);
    assert.isDefined(
      yield* ProjectionStore.ProjectionStoreV2.pipe(
        Effect.flatMap((store) => store.getThread(threadId)),
      ),
    );
  }).pipe(Effect.provide(layerTest)),
);
