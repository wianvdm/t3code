import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { UpstreamSyncStop } from "@t3tools/contracts/plusplus/upstreamSync";

import { git, UpstreamSyncError, asSyncError } from "./core.ts";
import { DryRunConflictEntry } from "./parsers.ts";

const VERIFIED_MERGE_RECORD_NAME = "upstream-sync.verified.json";

// Finish re-checks this record and commits only the parents and tree verify approved.
export const VerifiedMergeRecord = Schema.Struct({
  head: Schema.String,
  mergeHead: Schema.String,
  tree: Schema.String,
});
export type VerifiedMergeRecord = typeof VerifiedMergeRecord.Type;

const VerifiedMergeRecordJson = Schema.fromJsonString(VerifiedMergeRecord);
const encodeVerifiedMergeRecord = Schema.encodeEffect(VerifiedMergeRecordJson);
const decodeVerifiedMergeRecord = Schema.decodeEffect(VerifiedMergeRecordJson);

const resolveRecordPath = Effect.fn("upstream-sync.resolveRecordPath")(function* (cwd: string) {
  const path = yield* Path.Path;
  const gitDir = (yield* git(cwd, ["rev-parse", "--absolute-git-dir"])).trim();
  return path.join(gitDir, VERIFIED_MERGE_RECORD_NAME);
});

export const clearVerifiedMergeRecord = Effect.fn("upstream-sync.clearVerifiedMergeRecord")(
  function* (cwd: string) {
    const fs = yield* FileSystem.FileSystem;
    const recordPath = yield* resolveRecordPath(cwd);
    yield* fs.remove(recordPath, { force: true }).pipe(
      Effect.mapError(
        (cause) =>
          new UpstreamSyncError({
            message: `Failed to clear the verified merge record at ${recordPath}: ${cause.message}`,
          }),
      ),
    );
  },
);

export const writeVerifiedMergeRecord = Effect.fn("upstream-sync.writeVerifiedMergeRecord")(
  function* (cwd: string, record: VerifiedMergeRecord) {
    const fs = yield* FileSystem.FileSystem;
    const recordPath = yield* resolveRecordPath(cwd);
    const text = yield* encodeVerifiedMergeRecord(record).pipe(
      Effect.mapError(
        (cause) =>
          new UpstreamSyncError({
            message: `Failed to encode the verified merge record: ${cause.message}`,
          }),
      ),
    );
    yield* fs.writeFileString(recordPath, `${text}\n`).pipe(
      Effect.mapError(
        (cause) =>
          new UpstreamSyncError({
            message: `Failed to write the verified merge record at ${recordPath}: ${cause.message}`,
          }),
      ),
    );
  },
);

export const readVerifiedMergeRecord = Effect.fn("upstream-sync.readVerifiedMergeRecord")(
  function* (cwd: string, tag: string) {
    const fs = yield* FileSystem.FileSystem;
    const recordPath = yield* resolveRecordPath(cwd);
    const rerunHint = `Run verify --tag ${tag} again before finish.`;
    const text = yield* fs.readFileString(recordPath).pipe(
      Effect.mapError(
        (cause) =>
          new UpstreamSyncError({
            message:
              cause.reason._tag === "NotFound"
                ? `No verified merge record was found at ${recordPath}. ${rerunHint}`
                : `Failed to read the verified merge record at ${recordPath}: ${cause.message}`,
          }),
      ),
    );
    return yield* decodeVerifiedMergeRecord(text).pipe(
      Effect.mapError(
        (cause) =>
          new UpstreamSyncError({
            message: `The verified merge record at ${recordPath} is invalid: ${cause.message}. ${rerunHint}`,
          }),
      ),
    );
  },
);
const RESOLVER_RECORD_NAME = "upstream-sync.resolver.json";

// What the resolver left in the index and working tree. `resolve` compares against it to tell a
// path a person staged from one still waiting.
export const ResolverRecord = Schema.Struct({
  paths: Schema.Record(
    Schema.String,
    Schema.Struct({
      index: Schema.String,
      halted: Schema.Boolean,
      worktree: Schema.optionalKey(Schema.String),
    }),
  ),
  // Prepare's full stop list and conflicted paths, kept for the sync-stats sidecar. Absent in
  // records written by older versions.
  stops: Schema.optionalKey(Schema.Array(UpstreamSyncStop)),
  conflicts: Schema.optionalKey(Schema.Array(DryRunConflictEntry)),
});
export type ResolverRecord = typeof ResolverRecord.Type;

const ResolverRecordJson = Schema.fromJsonString(ResolverRecord);
const encodeResolverRecord = Schema.encodeEffect(ResolverRecordJson);
const decodeResolverRecord = Schema.decodeEffect(ResolverRecordJson);

const resolverRecordPath = Effect.fn("upstream-sync.resolverRecordPath")(function* (cwd: string) {
  const path = yield* Path.Path;
  const gitDir = (yield* git(cwd, ["rev-parse", "--absolute-git-dir"])).trim();
  return path.join(gitDir, RESOLVER_RECORD_NAME);
});

export const clearResolverRecord = Effect.fn("upstream-sync.clearResolverRecord")(function* (
  cwd: string,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs
    .remove(yield* resolverRecordPath(cwd), { force: true })
    .pipe(Effect.mapError(asSyncError));
});

export const writeResolverRecord = Effect.fn("upstream-sync.writeResolverRecord")(function* (
  cwd: string,
  record: ResolverRecord,
) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* encodeResolverRecord(record).pipe(Effect.mapError(asSyncError));
  yield* fs
    .writeFileString(yield* resolverRecordPath(cwd), `${text}\n`)
    .pipe(Effect.mapError(asSyncError));
});

export const readResolverRecord = Effect.fn("upstream-sync.readResolverRecord")(function* (
  cwd: string,
  tag: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString(yield* resolverRecordPath(cwd)).pipe(
    Effect.tapError((cause) => Effect.logDebug("Reading the resolver record failed.", { cause })),
    Effect.mapError(
      () =>
        new UpstreamSyncError({
          message: `No resolver record was found. Run prepare --tag ${tag} first.`,
        }),
    ),
  );
  return yield* decodeResolverRecord(text).pipe(Effect.mapError(asSyncError));
});

export const readResolverRecordIfPresent = Effect.fn("upstream-sync.readResolverRecordIfPresent")(
  function* (cwd: string, tag: string) {
    const fs = yield* FileSystem.FileSystem;
    const recordPath = yield* resolverRecordPath(cwd);
    const exists = yield* fs.exists(recordPath).pipe(Effect.mapError(asSyncError));
    return exists ? yield* readResolverRecord(cwd, tag) : undefined;
  },
);
