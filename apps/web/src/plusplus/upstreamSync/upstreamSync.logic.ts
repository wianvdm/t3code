import {
  deriveThreadTitleSeed,
  type StartThreadTurnInput,
} from "@t3tools/client-runtime/operations";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  isListedThreadLineage,
  type EnvironmentId,
  type MessageId,
  type ModelSelection,
  type ProjectId,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import type {
  UpstreamSyncAction,
  UpstreamSyncActionNext,
  UpstreamSyncEvent,
  UpstreamSyncPhase,
  UpstreamSyncRun,
  UpstreamSyncRunStatus,
  UpstreamSyncStop,
  UpstreamSyncStreamItem,
} from "@t3tools/contracts/plusplus/upstreamSync";

import { FORK_REPOSITORY } from "../upstreamRelease.logic";

const UPSTREAM_SYNC_PHASES: ReadonlyArray<UpstreamSyncPhase> = [
  "preflight",
  "setup",
  "prepare",
  "resolve",
  "verify",
  "finish",
];

const STOP_NUMERALS = ["①", "②", "③", "④", "⑤", "⑥"] as const;
// Stops 5 (convergence) and 6 (sibling drift) flag without halting the sync.
const FLAG_STOP_NUMBERS: ReadonlyArray<number> = [5, 6];
const FLAGGED_SEAM_OUTCOME = "flagged";
const UNNUMBERED_STOP = 0;
const HANDOFF_THREAD_LIMIT = 20;
const SYNC_PULL_REQUEST_LABEL = "upstream-sync";

export type UpstreamSyncPhaseState = "pending" | "active" | "completed" | "failed" | "stopped";

export interface UpstreamSyncPhaseRow {
  readonly phase: UpstreamSyncPhase;
  readonly state: UpstreamSyncPhaseState;
}

export interface UpstreamSyncGateRow {
  readonly gate: string;
  readonly status: "passed" | "failed";
  readonly detail: string | undefined;
}

/** A halt the user clears on the server host, as the server routed it. */
export interface UpstreamSyncUserActionRow {
  readonly key: string;
  readonly path: string | undefined;
  readonly instruction: string;
  readonly commands: ReadonlyArray<string>;
  readonly cwd: string | undefined;
  readonly next: UpstreamSyncActionNext;
}

/** A gate the service fixed itself, such as regenerating the i18n overlay. */
export interface UpstreamSyncAutoFixRow {
  readonly gate: string;
  readonly detail: string | undefined;
}

export interface UpstreamSyncStopRow {
  readonly key: string;
  readonly stop: number;
  readonly numeral: string;
  readonly path: string | undefined;
  readonly seamId: string | undefined;
  readonly reason: string;
}

export interface UpstreamSyncStopGroup {
  readonly stop: number;
  readonly numeral: string;
  readonly rows: ReadonlyArray<UpstreamSyncStopRow>;
}

export interface UpstreamSyncClassLane {
  readonly pathClass: string;
  readonly pathCount: number;
}

export interface UpstreamSyncLanes {
  readonly mergedClean: number;
  readonly conflicted: number;
  readonly byClass: ReadonlyArray<UpstreamSyncClassLane>;
}

export interface UpstreamSyncView {
  readonly phases: ReadonlyArray<UpstreamSyncPhaseRow>;
  readonly gates: ReadonlyArray<UpstreamSyncGateRow>;
  readonly lanes: UpstreamSyncLanes | null;
  readonly haltReason: string | undefined;
  readonly userActions: ReadonlyArray<UpstreamSyncUserActionRow>;
  readonly autoFixes: ReadonlyArray<UpstreamSyncAutoFixRow>;
  readonly stopGroups: ReadonlyArray<UpstreamSyncStopGroup>;
  readonly flags: ReadonlyArray<UpstreamSyncStopRow>;
  readonly pushCommands: ReadonlyArray<string>;
  readonly pullRequestCommands: ReadonlyArray<string>;
}

export interface UpstreamSyncActions {
  readonly cancel: boolean;
  readonly retry: "rerun" | "resume" | null;
  readonly discard: boolean;
  readonly finish: boolean;
  /** The button the server's `next` points at, when the halt names one. */
  readonly primary: UpstreamSyncActionNext | null;
}

const NO_ACTIONS: UpstreamSyncActions = {
  cancel: false,
  retry: null,
  discard: false,
  finish: false,
  primary: null,
};

type GateResultEvent = Extract<UpstreamSyncEvent, { _tag: "gateResult" }>;

const isUserAction = (action: UpstreamSyncAction | undefined) => action?.kind === "user";

/** An agent action, or none on a run stored before actions existed. */
const isAgentStop = (stop: UpstreamSyncStop) => !isUserAction(stop.action);

export function stopNumeral(stop: number): string {
  return STOP_NUMERALS[stop - 1] ?? String(stop);
}

/** Folds one stream item into the run. A snapshot replaces the run; an event adds to it. */
export function applyUpstreamSyncStreamItem(
  previous: UpstreamSyncRun | null,
  item: UpstreamSyncStreamItem,
): UpstreamSyncRun | null {
  if (item._tag === "snapshot") return item.run;
  if (previous === null) return null;
  const { haltReason: _previousReason, ...rest } = previous;
  return {
    ...rest,
    phase: item.phase,
    status: item.status,
    stops:
      item.event._tag === "syncHalted"
        ? item.event.stops
        : item.status === "halted"
          ? previous.stops
          : [],
    events: [...previous.events, item.event],
    ...(item.haltReason === undefined ? {} : { haltReason: item.haltReason }),
  };
}

/** A discarded run is gone for every purpose the UI has. */
export function activeUpstreamSyncRun(run: UpstreamSyncRun | null): UpstreamSyncRun | null {
  return run === null || run.status === "discarded" ? null : run;
}

function latestPhaseEvents(
  events: ReadonlyArray<UpstreamSyncEvent>,
): ReadonlyMap<UpstreamSyncPhase, "started" | "completed" | "failed"> {
  const latest = new Map<UpstreamSyncPhase, "started" | "completed" | "failed">();
  for (const event of events) {
    if (event._tag === "phaseChanged") latest.set(event.phase, event.status);
  }
  return latest;
}

function phaseState(
  status: "started" | "completed" | "failed" | undefined,
  runStatus: UpstreamSyncRunStatus,
): UpstreamSyncPhaseState {
  if (status === undefined) return "pending";
  if (status === "started") return runStatus === "running" ? "active" : "stopped";
  return status;
}

/** A rerun or resume starts a phase again, so a failure from before that start is stale. */
function currentGateEvents(
  events: ReadonlyArray<UpstreamSyncEvent>,
): ReadonlyArray<GateResultEvent> {
  const lastStart = events.findLastIndex(
    (event) => event._tag === "phaseChanged" && event.status === "started",
  );
  return events.flatMap((event, index) =>
    event._tag === "gateResult" && !(event.status === "failed" && index < lastStart) ? [event] : [],
  );
}

function latestGateEvents(
  events: ReadonlyArray<UpstreamSyncEvent>,
): ReadonlyArray<GateResultEvent> {
  const latest = new Map<string, GateResultEvent>();
  for (const event of currentGateEvents(events)) latest.set(event.gate, event);
  return [...latest.values()];
}

const isAutoFix = (gate: GateResultEvent) =>
  gate.status === "passed" && gate.action?.kind === "auto";

const isFailedUserGate = (gate: GateResultEvent) =>
  gate.status === "failed" && isUserAction(gate.action);

function userActionRow(input: {
  readonly origin: string;
  readonly path: string | undefined;
  readonly instruction: string;
  readonly action: UpstreamSyncAction;
}): UpstreamSyncUserActionRow {
  const { action } = input;
  return {
    key: `${input.origin}:${input.path ?? ""}:${input.instruction}`,
    path: input.path,
    instruction: input.instruction,
    commands: action.commands,
    cwd: action.cwd,
    next: action.next ?? "rerun",
  };
}

/** The server's decoration gives every user action a `next`; `rerun` covers a run stored without one. */
function deriveUserActions(run: UpstreamSyncRun): ReadonlyArray<UpstreamSyncUserActionRow> {
  if (run.status !== "halted" && run.status !== "failed") return [];
  const userStops = run.stops.filter(
    (stop) => isUserAction(stop.action) && !FLAG_STOP_NUMBERS.includes(stop.stop),
  );
  const failedUserGates = latestGateEvents(run.events).filter(isFailedUserGate);
  // The server truncates a gate's detail into its stop's reason, so match by prefix to list a gate
  // once, and show the gate's full detail where the stop's copy was cut.
  const stopCoversGate = (stop: UpstreamSyncStop, gate: GateResultEvent) =>
    stop.reason !== "" && gate.detail?.startsWith(stop.reason) === true;
  const fromStops = userStops.flatMap((stop) =>
    stop.action === undefined
      ? []
      : [
          userActionRow({
            origin: `stop${stop.stop}`,
            path: stop.path,
            instruction:
              failedUserGates.find((gate) => stopCoversGate(stop, gate))?.detail ?? stop.reason,
            action: stop.action,
          }),
        ],
  );
  const fromGates = failedUserGates
    .filter((gate) => !userStops.some((stop) => stopCoversGate(stop, gate)))
    .flatMap((gate) =>
      gate.action === undefined
        ? []
        : [
            userActionRow({
              origin: gate.gate,
              path: undefined,
              instruction: gate.detail ?? gate.gate,
              action: gate.action,
            }),
          ],
    );
  return [...fromStops, ...fromGates];
}

function deriveGates(events: ReadonlyArray<UpstreamSyncEvent>): ReadonlyArray<UpstreamSyncGateRow> {
  return latestGateEvents(events)
    .filter((gate) => !isFailedUserGate(gate) && !isAutoFix(gate))
    .map((gate) => ({ gate: gate.gate, status: gate.status, detail: gate.detail }));
}

function deriveAutoFixes(
  events: ReadonlyArray<UpstreamSyncEvent>,
): ReadonlyArray<UpstreamSyncAutoFixRow> {
  return latestGateEvents(events)
    .filter(isAutoFix)
    .map((gate) => ({ gate: gate.gate, detail: gate.detail }));
}

/**
 * A failed gate named after a phase says which phase failed. It wins over the phase events, so
 * one lane fails and the lanes around it read as done or not yet run.
 */
function applyFailedPhaseGate(
  phases: ReadonlyArray<UpstreamSyncPhaseRow>,
  run: UpstreamSyncRun,
): ReadonlyArray<UpstreamSyncPhaseRow> {
  if (run.status !== "halted" && run.status !== "failed") return phases;
  const failedGate = latestGateEvents(run.events).findLast(
    (gate) => gate.status === "failed" && UPSTREAM_SYNC_PHASES.some((phase) => phase === gate.gate),
  );
  const failedIndex = phases.findIndex((row) => row.phase === failedGate?.gate);
  if (failedIndex < 0) return phases;
  return phases.map((row, index): UpstreamSyncPhaseRow => {
    if (index === failedIndex) return { ...row, state: "failed" };
    if (row.state !== "failed") return row;
    return { ...row, state: index < failedIndex ? "completed" : "pending" };
  });
}

function seamIdByPath(events: ReadonlyArray<UpstreamSyncEvent>): ReadonlyMap<string, string> {
  const seams = new Map<string, string>();
  for (const event of events) {
    if (event._tag === "seamOutcome") seams.set(event.path, event.seamId);
  }
  return seams;
}

function stopRow(stop: UpstreamSyncStop, seams: ReadonlyMap<string, string>): UpstreamSyncStopRow {
  return {
    key: "",
    stop: stop.stop,
    numeral: stopNumeral(stop.stop),
    path: stop.path,
    seamId: stop.path === undefined ? undefined : seams.get(stop.path),
    reason: stop.reason,
  };
}

function flaggedPathRows(
  events: ReadonlyArray<UpstreamSyncEvent>,
): ReadonlyArray<UpstreamSyncStopRow> {
  const rows = new Map<string, UpstreamSyncStopRow>();
  for (const event of events) {
    if (event._tag !== "pathResolved") continue;
    for (const stop of (event.flags ?? []).filter((flag) => FLAG_STOP_NUMBERS.includes(flag))) {
      rows.set(`${event.path}:${stop}`, {
        key: "",
        stop,
        numeral: stopNumeral(stop),
        path: event.path,
        seamId: undefined,
        reason: event.rule,
      });
    }
  }
  return [...rows.values()];
}

function flaggedSeamRows(
  events: ReadonlyArray<UpstreamSyncEvent>,
): ReadonlyArray<UpstreamSyncStopRow> {
  const rows: UpstreamSyncStopRow[] = [];
  for (const event of events) {
    if (event._tag !== "seamOutcome" || event.outcome !== FLAGGED_SEAM_OUTCOME) continue;
    const stop = event.stop ?? UNNUMBERED_STOP;
    rows.push({
      key: "",
      stop,
      numeral: stop === UNNUMBERED_STOP ? "" : stopNumeral(stop),
      path: event.path,
      seamId: event.seamId,
      reason: event.reason ?? event.outcome,
    });
  }
  return rows;
}

/** Keys rows by their content, numbering repeats, so a list never keys on its position. */
function withUniqueKeys(
  rows: ReadonlyArray<UpstreamSyncStopRow>,
): ReadonlyArray<UpstreamSyncStopRow> {
  const seen = new Map<string, number>();
  return rows.map((row) => {
    const base = [row.stop, row.path, row.seamId, row.reason].join(":");
    const occurrence = (seen.get(base) ?? 0) + 1;
    seen.set(base, occurrence);
    return { ...row, key: `${base}#${occurrence}` };
  });
}

function groupByStop(
  rows: ReadonlyArray<UpstreamSyncStopRow>,
): ReadonlyArray<UpstreamSyncStopGroup> {
  const groups = new Map<number, UpstreamSyncStopRow[]>();
  for (const row of rows) groups.set(row.stop, [...(groups.get(row.stop) ?? []), row]);
  return [...groups.entries()]
    .toSorted(([left], [right]) => left - right)
    .map(([stop, groupRows]) => ({ stop, numeral: stopNumeral(stop), rows: groupRows }));
}

function deriveLanes(
  events: ReadonlyArray<UpstreamSyncEvent>,
  stopRows: ReadonlyArray<UpstreamSyncStopRow>,
): UpstreamSyncLanes | null {
  const started = events.find((event) => event._tag === "syncStarted");
  if (started === undefined) return null;
  const conflictedPaths = new Set(
    stopRows.flatMap((row) => (row.path === undefined ? [] : [row.path])),
  );
  const classByPath = new Map<string, string>();
  for (const event of events) {
    if (event._tag === "pathResolved") classByPath.set(event.path, event.class);
  }
  const classCounts = new Map<string, number>();
  for (const pathClass of classByPath.values()) {
    classCounts.set(pathClass, (classCounts.get(pathClass) ?? 0) + 1);
  }
  const conflicted = conflictedPaths.size;
  return {
    conflicted,
    mergedClean: Math.max(0, started.pathCount - conflicted),
    byClass: [...classCounts].map(([pathClass, pathCount]) => ({ pathClass, pathCount })),
  };
}

/** Runbook steps 4 and 5, built from the run. The app only shows them; it never runs them. */
function pullRequestCommands(run: UpstreamSyncRun): ReadonlyArray<string> {
  return [
    `gh pr create --repo ${FORK_REPOSITORY} --base main --head ${run.branch} --title "Merge upstream ${run.tag}" --label ${SYNC_PULL_REQUEST_LABEL}`,
    `gh pr merge ${run.branch} --repo ${FORK_REPOSITORY} --merge`,
  ];
}

export function deriveUpstreamSyncView(run: UpstreamSyncRun): UpstreamSyncView {
  const seams = seamIdByPath(run.events);
  const allRows = withUniqueKeys(run.stops.map((stop) => stopRow(stop, seams)));
  const haltingRows = allRows.filter((row) => !FLAG_STOP_NUMBERS.includes(row.stop));
  const flagRows = withUniqueKeys([
    ...allRows.filter((row) => FLAG_STOP_NUMBERS.includes(row.stop)),
    ...flaggedPathRows(run.events),
    ...flaggedSeamRows(run.events),
  ]);
  const latestPhases = latestPhaseEvents(run.events);
  const finished = run.events.findLast((event) => event._tag === "syncFinished");
  const gates = deriveGates(run.events);
  const userActions = deriveUserActions(run);
  const haltReasonShownByGate =
    gates.some((gate) => gate.detail === run.haltReason) ||
    userActions.some(
      (action) => run.haltReason !== undefined && action.instruction.startsWith(run.haltReason),
    );
  const agentRows = withUniqueKeys(
    run.stops.filter(isAgentStop).map((stop) => stopRow(stop, seams)),
  ).filter((row) => !FLAG_STOP_NUMBERS.includes(row.stop));
  return {
    phases: applyFailedPhaseGate(
      UPSTREAM_SYNC_PHASES.map((phase) => ({
        phase,
        state: phaseState(latestPhases.get(phase), run.status),
      })),
      run,
    ),
    gates,
    lanes: deriveLanes(run.events, haltingRows),
    haltReason: haltReasonShownByGate ? undefined : run.haltReason,
    userActions,
    autoFixes: deriveAutoFixes(run.events),
    stopGroups: groupByStop(agentRows),
    flags: flagRows,
    pushCommands: finished?.pushCommands ?? [],
    pullRequestCommands: finished === undefined ? [] : pullRequestCommands(run),
  };
}

function mergePrepared(run: UpstreamSyncRun): boolean {
  return run.events.some(
    (event) =>
      event._tag === "phaseChanged" && event.phase === "prepare" && event.status === "completed",
  );
}

/** The retry button a user action's `next` selects; discard alone leaves none. */
function retryForUserActions(
  actions: ReadonlyArray<UpstreamSyncUserActionRow>,
): UpstreamSyncActions["retry"] {
  if (actions.some((action) => action.next === "rerun")) return "rerun";
  return actions.some((action) => action.next === "resume") ? "resume" : null;
}

/** Mirrors which statuses the server accepts for each command; the server stays authoritative. */
export function upstreamSyncActions(run: UpstreamSyncRun | null): UpstreamSyncActions {
  if (run === null) return NO_ACTIONS;
  const userActions = deriveUserActions(run);
  if (userActions.length > 0) {
    const retry = retryForUserActions(userActions);
    return { ...NO_ACTIONS, retry, discard: true, primary: retry ?? "discard" };
  }
  switch (run.status) {
    case "running":
      return { ...NO_ACTIONS, cancel: true };
    case "halted":
      return {
        ...NO_ACTIONS,
        retry: mergePrepared(run) ? "rerun" : "resume",
        discard: true,
      };
    case "interrupted":
    case "cancelled":
    case "failed":
      return { ...NO_ACTIONS, retry: "resume", discard: true };
    case "ready":
      return { ...NO_ACTIONS, finish: true, discard: true };
    case "finished":
      return { ...NO_ACTIONS, discard: true };
    case "discarded":
      return NO_ACTIONS;
  }
}

/** Only a halted sync with an agent stop has anything to hand to an agent. */
export function offersAgentHandoff(run: UpstreamSyncRun): boolean {
  return run.status === "halted" && run.stops.some(isAgentStop);
}

/** The newest live threads of the fork project that can receive the handoff. */
export function handoffThreadChoices(
  shells: ReadonlyArray<EnvironmentThreadShell>,
  target: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId },
): ReadonlyArray<EnvironmentThreadShell> {
  return shells
    .filter(
      (thread) =>
        thread.environmentId === target.environmentId &&
        thread.projectId === target.projectId &&
        thread.archivedAt === null &&
        isListedThreadLineage(thread.lineage),
    )
    .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .slice(0, HANDOFF_THREAD_LIMIT);
}

/** Remounts the handoff form for a new halt or a changed recorded handoff, and for nothing else. */
export function handoffFormKey(run: UpstreamSyncRun): string {
  const stops = run.stops.map((stop) => `${stop.stop}:${stop.path ?? ""}`).join("|");
  return `${run.runId}:${stops}:${run.handoffThreadId ?? ""}`;
}

/**
 * The turn that hands the stops to an agent. A new thread starts in the sync worktree, which is
 * already set up, so it neither prepares a worktree nor runs the setup script.
 */
export function buildHandoffTurnInput(input: {
  readonly run: Pick<UpstreamSyncRun, "projectId" | "worktreePath" | "branch">;
  readonly existingThread: EnvironmentThreadShell | null;
  readonly newThreadId: ThreadId;
  readonly messageId: MessageId;
  readonly prompt: string;
  readonly modelSelection: ModelSelection;
  readonly newThreadRuntimeMode: RuntimeMode;
  readonly createdAt: string;
}): StartThreadTurnInput {
  const { run, existingThread, prompt, modelSelection, createdAt } = input;
  const message = {
    messageId: input.messageId,
    role: "user" as const,
    text: prompt,
    attachments: [],
  };
  if (existingThread !== null) {
    return {
      threadId: existingThread.id,
      message,
      modelSelection,
      runtimeMode: existingThread.runtimeMode,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      createdAt,
    };
  }
  const title = deriveThreadTitleSeed({ text: prompt, attachments: [] });
  return {
    threadId: input.newThreadId,
    message,
    modelSelection,
    titleSeed: title,
    runtimeMode: input.newThreadRuntimeMode,
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    bootstrap: {
      createThread: {
        projectId: run.projectId,
        title,
        modelSelection,
        runtimeMode: input.newThreadRuntimeMode,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        branch: run.branch,
        worktreePath: run.worktreePath,
        createdAt,
      },
      runSetupScript: false,
    },
    createdAt,
  };
}
