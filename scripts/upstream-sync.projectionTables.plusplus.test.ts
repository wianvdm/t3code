import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import projectionTables from "../plusplus/projection-tables.json" with { type: "json" };
import { requireProjectionTableSet, UpstreamSyncError } from "./upstream-sync.ts";

it.effect("current migrations pass the projection table-set gate", () =>
  requireProjectionTableSet({ cwd: process.cwd(), tag: "v0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
  ),
);

it.effect("an added upstream projection table halts verify at stop 4", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "projection-table-set-gate-" });
      const migrations = path.join(cwd, "apps/server/src/persistence/Migrations");
      yield* fs.makeDirectory(migrations, { recursive: true });
      const source = [
        ...projectionTables.deleted,
        ...projectionTables.kept,
        "orchestration_v2_projection_new_thing",
      ]
        .map((table) => `CREATE TABLE ${table} (id TEXT PRIMARY KEY);`)
        .join("\n");
      yield* fs.writeFileString(path.join(migrations, "999_AddedProjectionTable.ts"), source);

      const halted = yield* requireProjectionTableSet({ cwd, tag: "v9.9.9" }).pipe(Effect.flip);
      assert.instanceOf(halted, UpstreamSyncError);
      assert.equal(halted.stops?.[0]?.stop, 4);
      assert.include(halted.message, "orchestration_v2_projection_new_thing");
      assert.include(halted.message, "projection-tables.json");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
