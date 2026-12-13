import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
  ProjectId,
  ThreadId,
} from "./facade.ts";

export const UPSTREAM_SYNC_TAG_PATTERN = /^v\d+\.\d+\.\d+$/;
const UPSTREAM_SYNC_RUN_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export const UpstreamSyncTag = Schema.String.check(Schema.isPattern(UPSTREAM_SYNC_TAG_PATTERN));
export type UpstreamSyncTag = typeof UpstreamSyncTag.Type;

/** Names a state file on the server, so it must not carry path separators. */
export const UpstreamSyncRunId = Schema.String.check(
  Schema.isPattern(UPSTREAM_SYNC_RUN_ID_PATTERN),
);
export type UpstreamSyncRunId = typeof UpstreamSyncRunId.Type;

export const UpstreamSyncPhase = Schema.Literals([
  "preflight",
  "setup",
  "prepare",
  "resolve",
  "verify",
  "finish",
]);
export type UpstreamSyncPhase = typeof UpstreamSyncPhase.Type;

export const UpstreamSyncRunStatus = Schema.Literals([
  "running",
  "halted",
  "ready",
  "interrupted",
  "cancelled",
  "finished",
  "failed",
  "discarded",
]);
export type UpstreamSyncRunStatus = typeof UpstreamSyncRunStatus.Type;

/** Who clears a halt: the service (`auto`, on passed gates only), the user, or an agent. */
export const UpstreamSyncActionKind = Schema.Literals(["auto", "user", "agent"]);
export type UpstreamSyncActionKind = typeof UpstreamSyncActionKind.Type;

export const UpstreamSyncActionNext = Schema.Literals(["resume", "rerun", "discard"]);
export type UpstreamSyncActionNext = typeof UpstreamSyncActionNext.Type;

/** `commands` are shell-quoted strings the user runs on the server host; the service never runs them. */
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

export const UpstreamSyncRun = Schema.Struct({
  runId: UpstreamSyncRunId,
  projectId: ProjectId,
  tag: UpstreamSyncTag,
  forkCheckoutPath: Schema.String,
  worktreePath: Schema.String,
  branch: Schema.String,
  phase: UpstreamSyncPhase,
  status: UpstreamSyncRunStatus,
  lastCompletedPhase: Schema.optionalKey(UpstreamSyncPhase),
  /** A short named reason a run stopped before conflicts exist, such as a missing remote. */
  haltReason: Schema.optionalKey(Schema.String),
  stops: Schema.Array(UpstreamSyncStop),
  /** The thread the user handed the stops to; the dialog links to it. */
  handoffThreadId: Schema.optionalKey(ThreadId),
  events: Schema.Array(UpstreamSyncEvent),
  createdAt: Schema.DateTimeUtcFromString,
  updatedAt: Schema.DateTimeUtcFromString,
});
export type UpstreamSyncRun = typeof UpstreamSyncRun.Type;

/** The first item is the full run; later items add one event with the state it left the run in. */
export const UpstreamSyncStreamItem = Schema.Union([
  Schema.TaggedStruct("snapshot", { run: UpstreamSyncRun }),
  Schema.TaggedStruct("event", {
    event: UpstreamSyncEvent,
    phase: UpstreamSyncPhase,
    status: UpstreamSyncRunStatus,
    haltReason: Schema.optionalKey(Schema.String),
  }),
]);
export type UpstreamSyncStreamItem = typeof UpstreamSyncStreamItem.Type;

export class UpstreamSyncFailure extends Schema.TaggedError<UpstreamSyncFailure>()(
  "UpstreamSyncFailure",
  {
    code: Schema.Literals([
      "access_denied",
      "invalid_tag",
      "project_not_found",
      "origin_not_fork",
      "run_not_found",
      "invalid_state",
      "thread_active",
      "operation_failed",
    ]),
    message: Schema.String,
  },
) {}

export const UpstreamSyncStartInput = Schema.Struct({ projectId: ProjectId, tag: Schema.String });
export type UpstreamSyncStartInput = typeof UpstreamSyncStartInput.Type;
export const UpstreamSyncProjectInput = Schema.Struct({ projectId: ProjectId });
export type UpstreamSyncProjectInput = typeof UpstreamSyncProjectInput.Type;
export const UpstreamSyncRunInput = Schema.Struct({ runId: UpstreamSyncRunId });
export type UpstreamSyncRunInput = typeof UpstreamSyncRunInput.Type;
export const UpstreamSyncRecordHandoffInput = Schema.Struct({
  runId: UpstreamSyncRunId,
  threadId: ThreadId,
});
export type UpstreamSyncRecordHandoffInput = typeof UpstreamSyncRecordHandoffInput.Type;
export const UpstreamSyncHandoffPrompt = Schema.Struct({ prompt: Schema.String });
export type UpstreamSyncHandoffPrompt = typeof UpstreamSyncHandoffPrompt.Type;
const RpcError = Schema.Union([UpstreamSyncFailure, EnvironmentAuthorizationError]);

export const UPSTREAM_SYNC_WS_METHODS = {
  start: "plusplus.upstreamSync.start",
  current: "plusplus.upstreamSync.current",
  status: "plusplus.upstreamSync.status",
  subscribe: "plusplus.upstreamSync.subscribe",
  cancel: "plusplus.upstreamSync.cancel",
  resume: "plusplus.upstreamSync.resume",
  rerun: "plusplus.upstreamSync.rerun",
  finish: "plusplus.upstreamSync.finish",
  discard: "plusplus.upstreamSync.discard",
  handoffPrompt: "plusplus.upstreamSync.handoffPrompt",
  recordHandoff: "plusplus.upstreamSync.recordHandoff",
} as const;

const runRpc = <const Method extends string>(method: Method) =>
  Rpc.make(method, { payload: UpstreamSyncRunInput, success: UpstreamSyncRun, error: RpcError });

export const UpstreamSyncRpcs = [
  Rpc.make(UPSTREAM_SYNC_WS_METHODS.start, {
    payload: UpstreamSyncStartInput,
    success: UpstreamSyncRun,
    error: RpcError,
  }),
  Rpc.make(UPSTREAM_SYNC_WS_METHODS.current, {
    payload: UpstreamSyncProjectInput,
    success: Schema.NullOr(UpstreamSyncRun),
    error: RpcError,
  }),
  runRpc(UPSTREAM_SYNC_WS_METHODS.status),
  Rpc.make(UPSTREAM_SYNC_WS_METHODS.subscribe, {
    payload: UpstreamSyncRunInput,
    success: UpstreamSyncStreamItem,
    error: RpcError,
    stream: true,
  }),
  runRpc(UPSTREAM_SYNC_WS_METHODS.cancel),
  runRpc(UPSTREAM_SYNC_WS_METHODS.resume),
  runRpc(UPSTREAM_SYNC_WS_METHODS.rerun),
  runRpc(UPSTREAM_SYNC_WS_METHODS.finish),
  runRpc(UPSTREAM_SYNC_WS_METHODS.discard),
  Rpc.make(UPSTREAM_SYNC_WS_METHODS.handoffPrompt, {
    payload: UpstreamSyncRunInput,
    success: UpstreamSyncHandoffPrompt,
    error: RpcError,
  }),
  Rpc.make(UPSTREAM_SYNC_WS_METHODS.recordHandoff, {
    payload: UpstreamSyncRecordHandoffInput,
    success: UpstreamSyncRun,
    error: RpcError,
  }),
] as const;

export const UPSTREAM_SYNC_SERVER_RPC_SCOPES = {
  [UPSTREAM_SYNC_WS_METHODS.current]: AuthOrchestrationReadScope,
  [UPSTREAM_SYNC_WS_METHODS.status]: AuthOrchestrationReadScope,
  [UPSTREAM_SYNC_WS_METHODS.subscribe]: AuthOrchestrationReadScope,
  [UPSTREAM_SYNC_WS_METHODS.handoffPrompt]: AuthOrchestrationReadScope,
} as const;

export const UPSTREAM_SYNC_GUARDED_RPC_SCOPES = {
  [UPSTREAM_SYNC_WS_METHODS.start]: AuthOrchestrationOperateScope,
  [UPSTREAM_SYNC_WS_METHODS.cancel]: AuthOrchestrationOperateScope,
  [UPSTREAM_SYNC_WS_METHODS.resume]: AuthOrchestrationOperateScope,
  [UPSTREAM_SYNC_WS_METHODS.rerun]: AuthOrchestrationOperateScope,
  [UPSTREAM_SYNC_WS_METHODS.finish]: AuthOrchestrationOperateScope,
  [UPSTREAM_SYNC_WS_METHODS.discard]: AuthOrchestrationOperateScope,
  [UPSTREAM_SYNC_WS_METHODS.recordHandoff]: AuthOrchestrationOperateScope,
} as const;
