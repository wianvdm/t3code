import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  type UpstreamSyncAction,
  UpstreamSyncEvent,
  type UpstreamSyncStop,
} from "@t3tools/contracts/plusplus/upstreamSync";

import { UpstreamSyncError } from "./core.ts";

const Sha = Schema.String;

const ChangeChoice = Schema.Literals(["upstream", "ours", "both", "custom"]);
const Choice = Schema.Literals(["upstream", "ours", "both", "custom", "reapply", "rebuild"]);

const Item = Schema.Struct({
  path: Schema.String,
  kind: Schema.Literals([
    "both-changed",
    "needs-place",
    "upstream-deleted",
    "fork-test",
    "generated",
  ]),
  area: Schema.String.check(Schema.isMaxLength(60)),
  title: Schema.String.check(Schema.isMaxLength(120)),
  summary: Schema.String.check(Schema.isMaxLength(300)),
  groupPaths: Schema.optionalKey(Schema.Array(Schema.String)),
  canRebuild: Schema.optionalKey(Schema.Boolean),
  upstreamDeleted: Schema.optionalKey(Schema.Boolean),
  inputs: Schema.Struct({
    base: Schema.NullOr(Sha),
    ours: Schema.NullOr(Sha),
    theirs: Schema.NullOr(Sha),
  }),
  changes: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      label: Schema.String,
      line: Schema.Int,
      choice: Schema.optionalKey(ChangeChoice),
      locked: Schema.optionalKey(Schema.Literal(true)),
    }),
  ),
  decision: Schema.optionalKey(
    Schema.Struct({
      by: Schema.Literals(["you", "ai", "rule"]),
      choice: Choice,
      result: Schema.NullOr(Sha),
      at: Schema.String,
      skipped: Schema.optionalKey(
        Schema.Struct({ whole: Schema.Boolean, labels: Schema.Array(Schema.String) }),
      ),
    }),
  ),
  assigned: Schema.optionalKey(Schema.Literals(["ai", "you"])),
  draft: Schema.optionalKey(Sha),
  locked: Schema.optionalKey(Schema.Literal(true)),
  revision: Schema.Int,
});

const Finding = Schema.Struct({
  path: Schema.optionalKey(Schema.String),
  line: Schema.optionalKey(Schema.Int),
  message: Schema.String,
  userOnly: Schema.optionalKey(Schema.Boolean),
  commands: Schema.optionalKey(Schema.Array(Schema.String)),
});

const Check = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  state: Schema.Literals(["queued", "running", "passed", "failed", "skipped"]),
  startedAt: Schema.optionalKey(Schema.String),
  endedAt: Schema.optionalKey(Schema.String),
  url: Schema.optionalKey(Schema.String),
  findings: Schema.Array(Finding),
});

export const StopCode = Schema.Literals([
  "git",
  "folder",
  "install",
  "tool",
  "ai",
  "github",
  "timeout",
  "cancelled",
]);
export type StopCode = typeof StopCode.Type;

export const ScriptEvent = Schema.Union([
  Schema.TaggedStruct("progress", {
    label: Schema.String,
    done: Schema.optionalKey(Schema.Number),
    total: Schema.optionalKey(Schema.Number),
  }),
  Schema.TaggedStruct("item", { item: Item }),
  Schema.TaggedStruct("noted", { count: Schema.Number }),
  Schema.TaggedStruct("trial", {
    baseSha: Sha,
    upstreamSha: Sha,
    commits: Schema.Number,
    filesChanged: Schema.Number,
    filesBoth: Schema.Number,
    estimate: Schema.Number,
    durationMs: Schema.Number,
  }),
  Schema.TaggedStruct("check", { check: Check }),
  Schema.TaggedStruct("committed", {
    sha: Sha,
    parents: Schema.Tuple([Sha, Sha]),
    tree: Sha,
  }),
  Schema.TaggedStruct("done", { files: Schema.optionalKey(Schema.Number) }),
  Schema.TaggedStruct("failed", { code: StopCode, lines: Schema.Array(Schema.String) }),
]);
export type ScriptEvent = typeof ScriptEvent.Type;

type EventInput<Tag extends ScriptEvent["_tag"]> = Omit<
  Extract<ScriptEvent, { readonly _tag: Tag }>,
  "_tag"
>;

export const ScriptOutput = Context.Reference<(line: string) => Effect.Effect<void>>(
  "t3/scripts/upstreamSync/ScriptOutput",
  {
    defaultValue: () => (line) =>
      Effect.callback<void>((resume) => {
        process.stdout.write(`${line}\n`, (error) => {
          resume(error ? Effect.die(error) : Effect.void);
        });
      }),
  },
);

// Set for the whole of a `--events v2` run.
export const IsV2Run = Context.Reference<boolean>("t3/scripts/upstreamSync/IsV2Run", {
  defaultValue: () => false,
});

const encodeScriptEvent = Schema.encodeSync(Schema.fromJsonString(ScriptEvent));

const emit = (event: ScriptEvent): Effect.Effect<void> =>
  Effect.suspend(() => {
    const line = encodeScriptEvent(event);
    return Effect.flatMap(ScriptOutput, (write) => write(line));
  });

export const scriptEvents = {
  progress: (input: EventInput<"progress">) => emit({ _tag: "progress", ...input }),
  item: (input: EventInput<"item">) => emit({ _tag: "item", ...input }),
  noted: (input: EventInput<"noted">) => emit({ _tag: "noted", ...input }),
  trial: (input: EventInput<"trial">) => emit({ _tag: "trial", ...input }),
  check: (input: EventInput<"check">) => emit({ _tag: "check", ...input }),
  committed: (input: EventInput<"committed">) => emit({ _tag: "committed", ...input }),
  done: (input: EventInput<"done">) => emit({ _tag: "done", ...input }),
  failed: (input: EventInput<"failed">) => emit({ _tag: "failed", ...input }),
};

const SHORT_REASON_LIMIT = 300;
const STOP_MARKS = ["①", "②", "③", "④"] as const;

const encodeSyncEvent = Schema.encodeEffect(Schema.fromJsonString(UpstreamSyncEvent));

export const shortReason = (text: string): string =>
  text.replace(/\s+/g, " ").trim().slice(0, SHORT_REASON_LIMIT);

export const stopMark = (stop: number): string => STOP_MARKS[stop - 1] ?? String(stop);

export const renderStops = (stops: ReadonlyArray<UpstreamSyncStop>): string =>
  stops
    .map(
      (entry) =>
        `  ${stopMark(entry.stop)} ${entry.path ?? entry.paths?.join(", ") ?? "(no path)"}: ${entry.reason}`,
    )
    .join("\n");

// Events carry paths and short reasons, never file contents.
function boundedEvent(event: UpstreamSyncEvent): UpstreamSyncEvent {
  if (event._tag === "seamOutcome" && event.reason !== undefined) {
    return { ...event, reason: shortReason(event.reason) };
  }
  if (event._tag === "syncHalted") {
    return {
      ...event,
      stops: event.stops.map((entry) => ({ ...entry, reason: shortReason(entry.reason) })),
    };
  }
  return event;
}

function humanLines(event: UpstreamSyncEvent): Array<string> {
  switch (event._tag) {
    case "syncStarted":
      return [
        `Resolving ${event.pathCount} paths upstream touched between ${event.upstreamRef} and ${event.tag}.`,
      ];
    case "pathResolved":
      return event.flags === undefined
        ? []
        : [`  flag ${event.flags.join(", ")} on ${event.path}: ${event.rule}`];
    case "seamOutcome":
      return event.outcome === "applied"
        ? []
        : [`  seam ${event.seamId} ${event.outcome} in ${event.path}: ${event.reason ?? ""}`];
    case "gateResult":
      return [
        `Gate ${event.gate}: ${event.status}${event.detail === undefined ? "" : ` (${event.detail})`}`,
      ];
    case "syncHalted":
      return [`Stops (${event.stops.length}):`, renderStops(event.stops)];
    case "syncReady":
      return ["Every upstream-touched path is resolved."];
    case "syncAlreadyIntegrated":
      return [`${event.tag} is already integrated into ${event.baseRef}; no merge is needed.`];
    default:
      return [];
  }
}

// In jsonl mode stdout carries only events; human text goes through `say` and stays silent there.
export const say = (options: { readonly events?: "jsonl" | undefined }, text: string) =>
  options.events === "jsonl" ? Effect.void : Console.log(text);

const emitEvent = Effect.fn("upstream-sync.emitEvent")(function* (
  options: { readonly events?: "jsonl" | undefined },
  event: UpstreamSyncEvent,
) {
  if (options.events !== "jsonl") {
    for (const line of humanLines(event)) yield* Console.log(line);
    return;
  }
  const line = yield* encodeSyncEvent(event).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamSyncError({ message: `Failed to encode a sync event: ${String(cause)}` }),
    ),
  );
  yield* Console.log(line);
});

export const emitEvents = Effect.fn("upstream-sync.emitEvents")(function* (
  options: { readonly events?: "jsonl" | undefined },
  events: ReadonlyArray<UpstreamSyncEvent>,
) {
  for (const event of events.map(boundedEvent)) yield* emitEvent(options, event);
});

const reportGateProgress = (gate: string) =>
  Effect.flatMap(IsV2Run, (isV2Run) =>
    isV2Run ? scriptEvents.progress({ label: gate }) : Effect.void,
  );

// Runs a gate, emitting its result whether it passes or halts.
export const runGate = <
  A,
  E extends {
    readonly message: string;
    readonly detail?: string;
    readonly action?: UpstreamSyncAction;
  },
  R,
>(
  options: { readonly events?: "jsonl" | undefined },
  gate: string,
  check: Effect.Effect<A, E, R>,
) =>
  reportGateProgress(gate).pipe(
    Effect.andThen(check),
    Effect.tap(() => emitEvents(options, [{ _tag: "gateResult", gate, status: "passed" }])),
    Effect.tapError((error) =>
      emitEvents(options, [
        {
          _tag: "gateResult",
          gate,
          status: "failed",
          detail: error.detail ?? shortReason(error.message.split("\n")[0] ?? ""),
          ...(error.action === undefined ? {} : { action: error.action }),
        },
      ]),
    ),
  );
