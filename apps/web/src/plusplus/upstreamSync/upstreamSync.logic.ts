import type {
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
  "verify",
  "finish",
];

const STOP_NUMERALS = ["①", "②", "③", "④", "⑤", "⑥"] as const;
// Stops 5 (convergence) and 6 (sibling drift) flag without halting the sync.
const FLAG_STOP_NUMBERS: ReadonlyArray<number> = [5, 6];
const FLAGGED_SEAM_OUTCOME = "flagged";
const UNNUMBERED_STOP = 0;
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

export interface UpstreamSyncLanes {
  readonly mergedClean: number;
  readonly conflicted: number;
}

export interface UpstreamSyncView {
  readonly phases: ReadonlyArray<UpstreamSyncPhaseRow>;
  readonly gates: ReadonlyArray<UpstreamSyncGateRow>;
  readonly lanes: UpstreamSyncLanes | null;
  readonly haltReason: string | undefined;
  readonly stopGroups: ReadonlyArray<UpstreamSyncStopGroup>;
  readonly flags: ReadonlyArray<UpstreamSyncStopRow>;
  readonly pushCommands: ReadonlyArray<string>;
  readonly pullRequestCommands: ReadonlyArray<string>;
}

export interface UpstreamSyncActions {
  readonly cancel: boolean;
  readonly retry: "rerun" | "resume" | null;
  readonly discard: boolean;
  readonly discardAndCreateDraft: boolean;
  readonly finish: boolean;
}

const NO_ACTIONS: UpstreamSyncActions = {
  cancel: false,
  retry: null,
  discard: false,
  discardAndCreateDraft: false,
  finish: false,
};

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

function deriveGates(events: ReadonlyArray<UpstreamSyncEvent>): ReadonlyArray<UpstreamSyncGateRow> {
  const latest = new Map<string, UpstreamSyncGateRow>();
  for (const event of events) {
    if (event._tag !== "gateResult") continue;
    latest.set(event.gate, { gate: event.gate, status: event.status, detail: event.detail });
  }
  return [...latest.values()];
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
  const started = events.findLast((event) => event._tag === "syncStarted");
  if (started === undefined) return null;
  const conflictedPaths = new Set(
    stopRows.flatMap((row) => (row.path === undefined ? [] : [row.path])),
  );
  const conflicted = conflictedPaths.size;
  return { conflicted, mergedClean: Math.max(0, started.pathCount - conflicted) };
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
    ...flaggedSeamRows(run.events),
  ]);
  const latestPhases = latestPhaseEvents(run.events);
  const finished = run.events.findLast((event) => event._tag === "syncFinished");
  const gates = deriveGates(run.events);
  const haltReasonShownByGate = gates.some((gate) => gate.detail === run.haltReason);
  return {
    phases: UPSTREAM_SYNC_PHASES.map((phase) => ({
      phase,
      state: phaseState(latestPhases.get(phase), run.status),
    })),
    gates,
    lanes: deriveLanes(run.events, haltingRows),
    haltReason: haltReasonShownByGate ? undefined : run.haltReason,
    stopGroups: groupByStop(haltingRows),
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

/** Mirrors which statuses the server accepts for each command; the server stays authoritative. */
export function upstreamSyncActions(run: UpstreamSyncRun | null): UpstreamSyncActions {
  if (run === null) return NO_ACTIONS;
  switch (run.status) {
    case "running":
      return { ...NO_ACTIONS, cancel: true };
    case "halted":
      return {
        ...NO_ACTIONS,
        retry: mergePrepared(run) ? "rerun" : "resume",
        discard: true,
        discardAndCreateDraft: true,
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
