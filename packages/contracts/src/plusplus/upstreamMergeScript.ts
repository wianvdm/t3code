import * as Schema from "effect/Schema";

import { Check, Item, MergeCommit, Progress, StopCode, Trial } from "./upstreamMerge.ts";

const ScriptDone = Schema.TaggedStruct("done", { files: Schema.optionalKey(Schema.Int) });
const ScriptFailed = Schema.TaggedStruct("failed", {
  code: StopCode,
  lines: Schema.Array(Schema.String),
});

/** What the sync script writes with `--events v2`: one JSON object per line, `done` or `failed` last. */
export const ScriptEvent = Schema.Union([
  Schema.TaggedStruct("progress", Progress.fields),
  Schema.TaggedStruct("item", { item: Item }),
  Schema.TaggedStruct("noted", { count: Schema.Int }),
  Schema.TaggedStruct("trial", Trial.fields),
  Schema.TaggedStruct("check", { check: Check }),
  Schema.TaggedStruct("committed", MergeCommit.fields),
  ScriptDone,
  ScriptFailed,
]);
export type ScriptEvent = typeof ScriptEvent.Type;
