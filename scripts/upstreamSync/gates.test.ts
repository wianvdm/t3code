import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import projectionTables from "../../plusplus/projection-tables.json" with { type: "json" };
import { UpstreamSyncError } from "./core.ts";
import { requireI18nOverlay, requireProjectionTableSet } from "./gates.ts";

const TAG = "v9.9.9";
const MIGRATIONS_DIRECTORY = "apps/server/src/persistence/Migrations";
const TABLE_SET_PATH = "plusplus/projection-tables.json";
const FOLDER_TABLE = "orchestration_v2_projection_folder_only";
const BUNDLED_TABLES = [...projectionTables.deleted, ...projectionTables.kept];
const ELECTRON_FLAG = "ELECTRON_RUN_AS_NODE";

const writeFileAt = Effect.fn("gates.test.writeFileAt")(function* (
  cwd: string,
  file: { readonly name: string; readonly text: string },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const target = path.join(cwd, file.name);
  yield* fs.makeDirectory(path.dirname(target), { recursive: true });
  yield* fs.writeFileString(target, file.text);
});

const makeFolder = Effect.fn("gates.test.makeFolder")(function* (tables: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem;
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "upstream-sync-gates-" });
  yield* writeFileAt(cwd, {
    name: `${MIGRATIONS_DIRECTORY}/001_Tables.ts`,
    text: tables.map((table) => `CREATE TABLE ${table} (id TEXT PRIMARY KEY);`).join("\n"),
  });
  return cwd;
});

describe("projection table-set gate", () => {
  it.effect("reads the folder's table file when present", () =>
    Effect.gen(function* () {
      const cwd = yield* makeFolder([FOLDER_TABLE]);
      yield* writeFileAt(cwd, {
        name: TABLE_SET_PATH,
        text: `{"deleted":["${FOLDER_TABLE}"],"kept":[]}`,
      });

      yield* requireProjectionTableSet({ cwd, tag: TAG });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("falls back to the bundled table set when the folder has none", () =>
    Effect.gen(function* () {
      yield* requireProjectionTableSet({ cwd: yield* makeFolder(BUNDLED_TABLES), tag: TAG });

      const halted = yield* requireProjectionTableSet({
        cwd: yield* makeFolder([...BUNDLED_TABLES, FOLDER_TABLE]),
        tag: TAG,
      }).pipe(Effect.flip);
      assert.include(halted.message, FOLDER_TABLE);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("fails on an unreadable table file instead of falling back", () =>
    Effect.gen(function* () {
      const cwd = yield* makeFolder(BUNDLED_TABLES);
      yield* writeFileAt(cwd, { name: TABLE_SET_PATH, text: "not json" });

      const failure = yield* requireProjectionTableSet({ cwd, tag: TAG }).pipe(Effect.flip);

      assert.instanceOf(failure, UpstreamSyncError);
      assert.isUndefined(failure.stops);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

const setElectronFlag = Effect.acquireRelease(
  Effect.sync(() => vi.stubEnv(ELECTRON_FLAG, "1")),
  () => Effect.sync(() => vi.unstubAllEnvs()),
);

it.effect("the i18n gate starts `node` from PATH without ELECTRON_RUN_AS_NODE", () =>
  Effect.gen(function* () {
    const cwd = yield* makeFolder([]);
    yield* writeFileAt(cwd, {
      name: "scripts/plusplus-i18n.ts",
      text: `if ("${ELECTRON_FLAG}" in process.env) process.exit(1);\n`,
    });
    yield* setElectronFlag;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const commands: Array<string> = [];
    const recordingSpawner = ChildProcessSpawner.make((command) => {
      if (ChildProcess.isStandardCommand(command)) commands.push(command.command);
      return spawner.spawn(command);
    });

    yield* requireI18nOverlay(cwd, TAG).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, recordingSpawner),
    );

    assert.deepStrictEqual(commands, ["node"]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
