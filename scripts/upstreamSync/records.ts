import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { Check } from "@t3tools/contracts/plusplus/upstreamMerge";
import { UpstreamSyncStop } from "@t3tools/contracts/plusplus/upstreamSync";

import serverPackage from "../../apps/server/package.json" with { type: "json" };

import { git, UpstreamSyncError, asSyncError } from "./core.ts";
import { DryRunConflictEntry } from "./parsers.ts";

const VERIFIED_MERGE_RECORD_NAME = "upstream-sync.verified.json";
const STATE_RECORD_NAME = "upstream-sync.state.json";

export const SCRIPT_VERSION = serverPackage.version;

// Finish re-checks this record and commits only the parents and tree verify approved. The state
// stage keeps one of the same shape, so the gates stage knows it judges what that stage saw.
export const VerifiedMergeRecord = Schema.Struct({
  head: Schema.String,
  mergeHead: Schema.String,
  tree: Schema.String,
  scriptVersion: Schema.optionalKey(Schema.String),
  checks: Schema.optionalKey(Schema.Array(Check)),
});
export type VerifiedMergeRecord = typeof VerifiedMergeRecord.Type;

/** The two parents of the merge and the tree that was checked. */
export type CheckedMerge = Pick<VerifiedMergeRecord, "head" | "mergeHead" | "tree">;

export const recordMatches = (
  record: VerifiedMergeRecord | undefined,
  merge: CheckedMerge,
): boolean =>
  record !== undefined &&
  record.scriptVersion === SCRIPT_VERSION &&
  record.head === merge.head &&
  record.mergeHead === merge.mergeHead &&
  record.tree === merge.tree;

const VerifiedMergeRecordJson = Schema.fromJsonString(VerifiedMergeRecord);
const encodeVerifiedMergeRecord = Schema.encodeEffect(VerifiedMergeRecordJson);
const decodeVerifiedMergeRecord = Schema.decodeEffect(VerifiedMergeRecordJson);

const gitDirPath = Effect.fn("upstream-sync.gitDirPath")(function* (cwd: string, name: string) {
  const path = yield* Path.Path;
  const gitDir = (yield* git(cwd, ["rev-parse", "--absolute-git-dir"])).trim();
  return path.join(gitDir, name);
});

// A killed run leaves the old record or the new one, never half of one.
const writeAtomically = Effect.fn("upstream-sync.writeAtomically")(function* (
  target: string,
  text: string,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString(`${target}.tmp`, text);
  yield* fs.rename(`${target}.tmp`, target);
});

const removeRecord = Effect.fn("upstream-sync.removeRecord")(function* (cwd: string, name: string) {
  const fs = yield* FileSystem.FileSystem;
  const recordPath = yield* gitDirPath(cwd, name);
  yield* fs.remove(recordPath, { force: true }).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamSyncError({
          message: `Failed to clear the merge record at ${recordPath}: ${cause.message}`,
        }),
    ),
  );
});

export const clearStateRecord = (cwd: string) => removeRecord(cwd, STATE_RECORD_NAME);

export const clearVerifiedMergeRecord = Effect.fn("upstream-sync.clearVerifiedMergeRecord")(
  function* (cwd: string) {
    yield* clearStateRecord(cwd);
    yield* removeRecord(cwd, VERIFIED_MERGE_RECORD_NAME);
  },
);

const writeMergeRecord = Effect.fn("upstream-sync.writeMergeRecord")(function* (
  cwd: string,
  name: string,
  record: VerifiedMergeRecord,
) {
  const recordPath = yield* gitDirPath(cwd, name);
  const text = yield* encodeVerifiedMergeRecord({
    ...record,
    scriptVersion: SCRIPT_VERSION,
  }).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamSyncError({
          message: `Failed to encode the merge record: ${cause.message}`,
        }),
    ),
  );
  yield* writeAtomically(recordPath, `${text}\n`).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamSyncError({
          message: `Failed to write the merge record at ${recordPath}: ${cause.message}`,
        }),
    ),
  );
});

export const writeStateRecord = (cwd: string, record: VerifiedMergeRecord) =>
  writeMergeRecord(cwd, STATE_RECORD_NAME, record);

export const writeVerifiedMergeRecord = (cwd: string, record: VerifiedMergeRecord) =>
  writeMergeRecord(cwd, VERIFIED_MERGE_RECORD_NAME, record);

// Absent, unreadable and half-written all mean that nothing was checked.
const readUsableRecord = Effect.fn("upstream-sync.readUsableRecord")(function* (
  cwd: string,
  name: string,
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(yield* gitDirPath(cwd, name)).pipe(
    Effect.flatMap(decodeVerifiedMergeRecord),
    Effect.tapError((cause) => Effect.logDebug("No usable merge record.", { cause })),
    Effect.orElseSucceed(() => undefined),
  );
});

export const readUsableStateRecord = (cwd: string) => readUsableRecord(cwd, STATE_RECORD_NAME);

export const readUsableVerifiedRecord = (cwd: string) =>
  readUsableRecord(cwd, VERIFIED_MERGE_RECORD_NAME);

export const readVerifiedMergeRecord = Effect.fn("upstream-sync.readVerifiedMergeRecord")(
  function* (cwd: string, tag: string) {
    const fs = yield* FileSystem.FileSystem;
    const recordPath = yield* gitDirPath(cwd, VERIFIED_MERGE_RECORD_NAME);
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

const resolverRecordPath = (cwd: string) => gitDirPath(cwd, RESOLVER_RECORD_NAME);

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
  const text = yield* encodeResolverRecord(record).pipe(Effect.mapError(asSyncError));
  yield* writeAtomically(yield* resolverRecordPath(cwd), `${text}\n`).pipe(
    Effect.mapError(asSyncError),
  );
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
