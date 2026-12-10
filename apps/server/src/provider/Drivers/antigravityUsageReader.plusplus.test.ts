import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { antigravityTierRateModel, readAntigravityUsage } from "./antigravityUsageReader.ts";

const openDatabase = Effect.fn("openDatabase")(function* (filename: string) {
  const context = yield* Layer.build(NodeSqliteClient.layer({ filename }));
  const sql = Context.get(context, SqlClient.SqlClient);
  return {
    exec: (statement: string) => sql.unsafe(statement),
    run: (statement: string, params: ReadonlyArray<unknown>) => sql.unsafe(statement, params),
  };
});

const seedDatabase = <E>(
  filename: string,
  seed: (db: Effect.Success<ReturnType<typeof openDatabase>>) => Effect.Effect<void, E>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* seed(yield* openDatabase(filename));
    }),
  );

const tempDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-test-" });
});

function protoNumber(field: number, value: number): number[] {
  const varint = (number: number) => {
    const bytes: number[] = [];
    do {
      const byte = number % 128;
      number = Math.floor(number / 128);
      bytes.push(byte + (number > 0 ? 128 : 0));
    } while (number > 0);
    return bytes;
  };
  return [...varint(field * 8), ...varint(value)];
}

function protoBytes(field: number, bytes: readonly number[]): number[] {
  const encoded = protoNumber(field, bytes.length);
  encoded[0] = encoded[0]! + 2;
  return [...encoded, ...bytes];
}

function protoText(field: number, value: string): number[] {
  return protoBytes(field, [...Buffer.from(value)]);
}

const TABLES =
  "CREATE TABLE gen_metadata (idx INTEGER, data BLOB); CREATE TABLE steps (idx INTEGER, metadata BLOB)";

const createTables = (db: Effect.Success<ReturnType<typeof openDatabase>>) =>
  Effect.forEach(TABLES.split("; "), db.exec, { discard: true });

const records = (result: Effect.Success<ReturnType<typeof readAntigravityUsage>>) =>
  result.files.flatMap((file) => file.records);

describe("readAntigravityUsage", () => {
  it.effect("prices ACP effort variants at the base model rate", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      yield* seedDatabase(path.join(dir, "effort.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          for (const [idx, name] of [
            "gemini-4-argon-high",
            "gemini-4-argon",
            "gemini-3.7-flash-safety-le",
            "gemini-3-flash-agent",
            "gemini-3-flash",
            "gemini-default",
            "gemini-pro-orchestrator-neon",
            "gemini-4-hydrogen-orchestrator",
            "gemini-pro-orchestrator-g1-pro",
          ].entries()) {
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              idx,
              new Uint8Array(protoBytes(1, protoText(19, name))),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              idx,
              new Uint8Array(protoBytes(9, protoNumber(2, 10 + idx))),
            ]);
          }
          // Orchestrator (Neon), MODEL_PLACEHOLDER_M537, with no name in the metadata.
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            20,
            new Uint8Array(protoBytes(9, [...protoNumber(1, 1537), ...protoNumber(2, 30)])),
          ]);
        }),
      );
      const result = yield* readAntigravityUsage(dir, 0);
      assert.deepStrictEqual(
        records(result).map(({ model, rateModel }) => [model, rateModel]),
        [
          ["gemini-4-argon-high", "gemini/gemini-4-argon"],
          ["gemini-4-argon", undefined],
          ["gemini-3.7-flash-safety-le", "gemini-3.7-flash"],
          ["gemini-3-flash-agent", "gemini-3.5-flash"],
          ["gemini-3-flash", "gemini-3-flash-preview"],
          ["gemini-default", undefined],
          ["gemini-pro-orchestrator-neon", "gemini-4-neon"],
          ["gemini-4-hydrogen-orchestrator", "gemini-4-hydrogen"],
          ["gemini-pro-orchestrator-g1-pro", "gemini-4-argon"],
          ["gemini-pro-orchestrator-neon", "gemini-4-neon"],
        ],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("attaches rateModel to usage records for suffixed Antigravity models", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      yield* seedDatabase(path.join(dir, "rates.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            0,
            new Uint8Array(
              protoBytes(1, [
                ...protoBytes(4, [...protoNumber(2, 100), ...protoText(11, "res-1")]),
                ...protoText(19, "gemini-4-argon-high"),
              ]),
            ),
          ]);
        }),
      );
      const result = yield* readAntigravityUsage(dir, 0);
      assert.deepStrictEqual(result.errors, []);
      const read = records(result);
      assert.strictEqual(read.length, 1);
      assert.strictEqual(read[0]?.model, "gemini-4-argon-high");
      assert.strictEqual(read[0]?.rateModel, "gemini/gemini-4-argon");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("antigravityTierRateModel", () => {
  it("strips high, medium, low, minimal, and trial effort/trial tier suffixes", () => {
    assert.strictEqual(antigravityTierRateModel("gemini-3.8-flash-high"), "gemini-3.8-flash");
    assert.strictEqual(antigravityTierRateModel("gemini-3.8-flash-medium"), "gemini-3.8-flash");
    assert.strictEqual(antigravityTierRateModel("gemini-3.8-flash-low"), "gemini-3.8-flash");
    assert.strictEqual(antigravityTierRateModel("gemini-3.8-flash-minimal"), "gemini-3.8-flash");
    assert.strictEqual(antigravityTierRateModel("gemini-3.8-flash-trial"), "gemini-3.8-flash");
    assert.strictEqual(antigravityTierRateModel("claude-sonnet-4-5-high"), "claude-sonnet-4-5");
    assert.strictEqual(antigravityTierRateModel("claude-opus-4-6-medium"), "claude-opus-4-6");
  });

  it("maps stripped gemini-4-argon to gemini/gemini-4-argon", () => {
    assert.strictEqual(antigravityTierRateModel("gemini-4-argon-high"), "gemini/gemini-4-argon");
    assert.strictEqual(antigravityTierRateModel("gemini-4-argon-trial"), "gemini/gemini-4-argon");
    assert.strictEqual(antigravityTierRateModel("gemini-4-argon-medium"), "gemini/gemini-4-argon");
  });

  it("returns undefined for -n, unknown, bare, or unmatched model identifiers", () => {
    assert.isUndefined(antigravityTierRateModel("gemini-3.8-flash-n"));
    assert.isUndefined(antigravityTierRateModel("antigravity-unknown"));
    assert.isUndefined(antigravityTierRateModel("gemini-3.8-flash"));
    assert.isUndefined(antigravityTierRateModel("gemini-4-argon"));
    assert.isUndefined(antigravityTierRateModel("flash"));
    assert.isUndefined(antigravityTierRateModel(""));
  });
});
