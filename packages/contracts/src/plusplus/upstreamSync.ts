import * as Schema from "effect/Schema";

const UpstreamSyncPhase = Schema.Literals([
  "preflight",
  "setup",
  "prepare",
  "resolve",
  "verify",
  "finish",
]);

/** Who clears a halt: `auto` on passed gates only, the user, or an agent. */
const UpstreamSyncActionKind = Schema.Literals(["auto", "user", "agent"]);

const UpstreamSyncActionNext = Schema.Literals(["resume", "rerun", "discard"]);

/** `commands` are shell-quoted strings the user runs on the server host; the script never runs them. */
export const UpstreamSyncAction = Schema.Struct({
  kind: UpstreamSyncActionKind,
  next: Schema.optionalKey(UpstreamSyncActionNext),
  commands: Schema.Array(Schema.String),
  cwd: Schema.optionalKey(Schema.String),
});
export type UpstreamSyncAction = typeof UpstreamSyncAction.Type;

/**
 * Stop numbers: 1 anchor lost, 2 genuine overlap, 3 no ops to replay, 4 gate failed, 5 convergence, 6 sibling drift.
 * An absent `action` means an agent handoff.
 */
export const UpstreamSyncStop = Schema.Struct({
  stop: Schema.Int,
  path: Schema.optionalKey(Schema.String),
  /** Every member path of a seam group stop, halted or not. */
  paths: Schema.optionalKey(Schema.Array(Schema.String)),
  reason: Schema.String,
  action: Schema.optionalKey(UpstreamSyncAction),
});
export type UpstreamSyncStop = typeof UpstreamSyncStop.Type;

export const UpstreamSyncEvent = Schema.Union([
  Schema.TaggedStruct("syncStarted", {
    tag: Schema.String,
    upstreamRef: Schema.String,
    pathCount: Schema.Int,
  }),
  Schema.TaggedStruct("phaseChanged", {
    phase: UpstreamSyncPhase,
    status: Schema.Literals(["started", "completed", "failed"]),
  }),
  Schema.TaggedStruct("pathResolved", {
    path: Schema.String,
    class: Schema.String,
    rule: Schema.String,
    /** 5 is an add/add rename, 6 a changed sibling fingerprint. */
    flags: Schema.optionalKey(Schema.Array(Schema.Int)),
  }),
  Schema.TaggedStruct("seamOutcome", {
    path: Schema.String,
    seamId: Schema.String,
    outcome: Schema.String,
    stop: Schema.optionalKey(Schema.Int),
    reason: Schema.optionalKey(Schema.String),
  }),
  Schema.TaggedStruct("gateResult", {
    gate: Schema.String,
    status: Schema.Literals(["passed", "failed"]),
    detail: Schema.optionalKey(Schema.String),
    action: Schema.optionalKey(UpstreamSyncAction),
  }),
  Schema.TaggedStruct("syncHalted", { stops: Schema.Array(UpstreamSyncStop) }),
  Schema.TaggedStruct("syncReady", {}),
  Schema.TaggedStruct("syncAlreadyIntegrated", {
    tag: Schema.String,
    baseRef: Schema.String,
  }),
  Schema.TaggedStruct("syncFinished", {
    branch: Schema.String,
    pushCommands: Schema.Array(Schema.String),
  }),
]);
export type UpstreamSyncEvent = typeof UpstreamSyncEvent.Type;
