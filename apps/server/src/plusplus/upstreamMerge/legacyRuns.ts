import type { UnreadableFile } from "@t3tools/contracts/plusplus/upstreamMerge";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { ServerConfig } from "../facade.ts";

const RUN_FILE_EXTENSION = ".json";
/** An unreadable file is sent to every client, and a decode error can quote the whole file. */
const ERROR_LIMIT = 500;

/** Only what the new flow needs, so it outlives the old flow's contract. */
const LegacyRunFile = Schema.Struct({
  runId: Schema.String,
  tag: Schema.String,
  status: Schema.String,
  worktreePath: Schema.String,
  branch: Schema.String,
});
export type LegacyRun = typeof LegacyRunFile.Type;

const decodeRunFile = Schema.decodeEffect(Schema.fromJsonString(LegacyRunFile));

/** Runs of the old flow, read from `<stateDir>/plusplus/upstream-sync` and never written. */
export class LegacyRuns extends Context.Service<
  LegacyRuns,
  {
    /** Reads the folder on every call. Bad files are logged and listed. */
    readonly read: Effect.Effect<{
      readonly runs: ReadonlyArray<LegacyRun>;
      readonly unreadable: ReadonlyArray<UnreadableFile>;
    }>;
  }
>()("t3/plusplus/upstreamMerge/legacyRuns") {}

const badFile = Effect.fn("LegacyRuns.badFile")(function* (file: string, cause: Error) {
  const error = cause.message.slice(0, ERROR_LIMIT);
  yield* Effect.logWarning("cannot read an old upstream sync run", { path: file, error });
  return { path: file, error };
});

const readRunFile = (fileSystem: FileSystem.FileSystem, file: string) =>
  fileSystem.readFileString(file).pipe(
    Effect.flatMap(decodeRunFile),
    Effect.map((run) => ({ run })),
    Effect.catch((cause) => Effect.map(badFile(file, cause), (unreadable) => ({ unreadable }))),
  );

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const directory = path.join(stateDir, "plusplus", "upstream-sync");

  const read = Effect.gen(function* () {
    const names = (yield* fileSystem.exists(directory))
      ? yield* fileSystem.readDirectory(directory)
      : [];
    const files = yield* Effect.forEach(
      names.filter((name) => name.endsWith(RUN_FILE_EXTENSION)).toSorted(),
      (name) => readRunFile(fileSystem, path.join(directory, name)),
    );
    return {
      runs: files.flatMap((file) => ("run" in file ? [file.run] : [])),
      unreadable: files.flatMap((file) => ("unreadable" in file ? [file.unreadable] : [])),
    };
  }).pipe(
    Effect.catch((cause) =>
      Effect.map(badFile(directory, cause), (unreadable) => ({
        runs: [],
        unreadable: [unreadable],
      })),
    ),
  );

  return LegacyRuns.of({ read });
});

export const layer = Layer.effect(LegacyRuns, make);
