import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import projectionTables from "../../plusplus/projection-tables.json" with { type: "json" };
import { renderIdentityHits, scanTrackedSource } from "../identityScan.ts";
import { git, UPSTREAM_URL, UpstreamSyncError } from "./core.ts";
import {
  identityGate,
  requireI18nOverlay,
  requireProjectionTableSet,
  workflowGateIssues,
} from "./gates.ts";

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

const WORKFLOWS = ".github/workflows";
const UPSTREAM_PAGE = UPSTREAM_URL.replace(/\.git$/, "");
const EMPTY_REGISTRY = {
  version: 2 as const,
  upstreamRef: "",
  features: {},
  files: {},
  siblings: [],
};

const commitAll = Effect.fn("gates.test.commitAll")(function* (cwd: string) {
  yield* git(cwd, ["add", "--all"]);
  yield* git(cwd, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--allow-empty",
    "--message",
    "change",
  ]);
  return (yield* git(cwd, ["rev-parse", "HEAD"])).trim();
});

// `before` has one workflow; `after` adds more and files that name upstream, non-ASCII included.
const makeReleases = Effect.fn("gates.test.makeReleases")(function* (added: number) {
  const fs = yield* FileSystem.FileSystem;
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "upstream-sync-gates-" });
  yield* git(cwd, ["init", "--initial-branch=main"]);
  yield* writeFileAt(cwd, { name: `${WORKFLOWS}/kept.yml`, text: "on: push\n" });
  const before = yield* commitAll(cwd);
  yield* writeFileAt(cwd, {
    name: `${WORKFLOWS}/kept.yml`,
    text: "# Überprüfung ✓\non: pull_request_target\n",
  });
  for (let index = 0; index < added; index++) {
    yield* writeFileAt(cwd, {
      name: `${WORKFLOWS}/neu-ü${index}.yml`,
      text: "on: workflow_run\n",
    });
    yield* writeFileAt(cwd, {
      name: `docs/Übersicht ${index}.md`,
      text: `\uFEFF# Straße ✓\r\nsiehe ${UPSTREAM_PAGE}\r\n`,
    });
  }
  return { cwd, before, after: yield* commitAll(cwd) };
});

const countingProcesses = Effect.fn("gates.test.countingProcesses")(function* <A, E, R>(
  work: Effect.Effect<A, E, R>,
) {
  const native = yield* ChildProcessSpawner.ChildProcessSpawner;
  let processes = 0;
  const spawner = ChildProcessSpawner.make((command) => {
    processes += 1;
    return native.spawn(command);
  });
  const result = yield* work.pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
  );
  return { result, processes };
});

const readGates = Effect.fn("gates.test.readGates")(function* (added: number) {
  const { cwd, before, after } = yield* makeReleases(added);
  const workflows = yield* countingProcesses(
    workflowGateIssues(cwd, { upstreamRef: before, targetRef: after }, undefined),
  );
  const identity = yield* countingProcesses(
    identityGate({ cwd, tag: TAG, stagedTree: after, registry: EMPTY_REGISTRY }),
  );
  const fileByFile = yield* scanTrackedSource(cwd, after);
  return { workflows, identity, fileByFile };
});

it.live("reads the workflows and the mentions of upstream in as many processes for any count", () =>
  Effect.gen(function* () {
    const one = yield* readGates(1);
    const many = yield* readGates(6);

    assert.strictEqual(many.workflows.processes, one.workflows.processes);
    assert.strictEqual(many.identity.processes, one.identity.processes);
    assert.deepStrictEqual(
      one.workflows.result.map((issue) => issue.reason),
      [
        "kept.yml gained the pull_request_target trigger; only moving it to workflows.disabled clears this",
        "new workflow neu-ü0.yml",
        "neu-ü0.yml gained the workflow_run trigger; only moving it to workflows.disabled clears this",
      ],
    );
    assert.strictEqual(many.fileByFile.length, 6);
    assert.deepStrictEqual(
      many.identity.result.findings.map((finding) => finding.message.split(" points the fork")[0]),
      many.fileByFile.map((hit) => renderIdentityHits([hit])),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
