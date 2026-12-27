import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  type UpstreamSyncAction,
  UpstreamSyncEvent,
  type UpstreamSyncStop,
} from "@t3tools/contracts/plusplus/upstreamSync";
import type { StopCode } from "@t3tools/contracts/plusplus/upstreamMerge";
import { ScriptEvent } from "@t3tools/contracts/plusplus/upstreamMergeScript";

import { UpstreamSyncError } from "./core.ts";

export { ScriptEvent, type StopCode };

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

// `cli.ts` ends every run with `done({})`, so a command leaves its file count here.
const CheckedFiles = Context.Reference<{ count?: number }>("t3/scripts/upstreamSync/CheckedFiles", {
  defaultValue: () => ({}),
});

/** The next `done` of this process then carries `files: count`. */
export const recordCheckedFiles = (count: number): Effect.Effect<void> =>
  Effect.flatMap(CheckedFiles, (checked) =>
    Effect.sync(() => {
      checked.count = count;
    }),
  );

const takeCheckedFiles = Effect.flatMap(CheckedFiles, (checked) =>
  Effect.sync(() => {
    const { count } = checked;
    delete checked.count;
    return count;
  }),
);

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
  done: (input: EventInput<"done">) =>
    Effect.flatMap(takeCheckedFiles, (count) =>
      emit({ _tag: "done", ...(count === undefined ? {} : { files: count }), ...input }),
    ),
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
