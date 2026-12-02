import { UpstreamSyncRun } from "@t3tools/contracts/plusplus/upstreamSync";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const RUN_FILE_EXTENSION = ".json";
const TEMP_FILE_EXTENSION = ".tmp";

export class UpstreamSyncRunStateError extends Schema.TaggedError<UpstreamSyncRunStateError>()(
  "UpstreamSyncRunStateError",
  {
    operation: Schema.Literals(["write", "read"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} upstream sync run state.`;
  }
}

const RunFileJson = Schema.fromJsonString(UpstreamSyncRun);
const encodeRun = Schema.encodeEffect(RunFileJson);
const decodeRun = Schema.decodeEffect(RunFileJson);

export const runStateDirectory = Effect.fn("UpstreamSyncRunState.directory")(function* (
  stateDir: string,
) {
  const path = yield* Path.Path;
  return path.join(stateDir, "plusplus", "upstream-sync");
});

/** Writes next to the target and renames, so a crash never leaves a half-written run. */
export const writeRunState = Effect.fn("UpstreamSyncRunState.write")(
  function* (directory: string, run: UpstreamSyncRun) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const target = path.join(directory, `${run.runId}${RUN_FILE_EXTENSION}`);
    const temporary = `${target}${TEMP_FILE_EXTENSION}`;
    const text = yield* encodeRun(run);
    yield* fileSystem.makeDirectory(directory, { recursive: true });
    yield* fileSystem.writeFileString(temporary, text);
    yield* fileSystem.rename(temporary, target);
  },
  Effect.mapError((cause) => new UpstreamSyncRunStateError({ operation: "write", cause })),
);

/** Files that no longer decode are skipped so one bad run cannot block the service from booting. */
export const readRunStates = Effect.fn("UpstreamSyncRunState.readAll")(
  function* (directory: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (!(yield* fileSystem.exists(directory))) return [];
    const names = (yield* fileSystem.readDirectory(directory)).filter((name) =>
      name.endsWith(RUN_FILE_EXTENSION),
    );
    const runs: Array<UpstreamSyncRun> = [];
    for (const name of names) {
      const text = yield* fileSystem.readFileString(path.join(directory, name));
      const run = yield* decodeRun(text).pipe(Effect.option);
      if (run._tag === "Some") runs.push(run.value);
    }
    return runs;
  },
  Effect.mapError((cause) => new UpstreamSyncRunStateError({ operation: "read", cause })),
);
