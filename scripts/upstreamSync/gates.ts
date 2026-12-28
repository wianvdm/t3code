import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ChildProcessSpawner, ChildProcess } from "effect/process";

import type { Check, Finding } from "@t3tools/contracts/plusplus/upstreamMerge";
import type {
  UpstreamSyncAction,
  UpstreamSyncStop,
} from "@t3tools/contracts/plusplus/upstreamSync";

import {
  type RegistryWorkflows,
  compareText,
  SEAM_REGISTRY_PATH,
  type SeamRegistry,
  fingerprintOf,
  collectStreamAsString,
  readFilesAt,
  readIndexFiles,
} from "../seamRegistry.ts";
import {
  unallowedIdentityHits,
  upstreamMentioningPaths,
  scanText,
  identityAllowedPaths,
  renderIdentityHits,
} from "../identityScan.ts";
import { replayIdentity } from "../seamReplay.ts";
import projectionTables from "../../plusplus/projection-tables.json" with { type: "json" };
import {
  EXPECTED_REMOTES,
  git,
  WORKFLOWS_DIRECTORY,
  NO_REGISTRY_WORKFLOWS,
  UpstreamSyncError,
  USER_ACTION_WITHOUT_COMMANDS,
  indentLines,
  asSyncError,
  GATE_FAILED_STOP,
  runProcess,
  shellQuote,
  LOCKFILE_PATH,
} from "./core.ts";
import { scriptEvents } from "./events.ts";
import { workflowCheckOf } from "./items.ts";
import { parseNullSeparated, parseLines } from "./parsers.ts";
import { lockfileScopeBreachesOf } from "./lockfile.ts";

const WORKFLOW_FILE_PATTERN = /\.ya?ml$/;
const RISKY_WORKFLOW_TRIGGERS = ["pull_request_target", "workflow_run"] as const;
const LOCAL_WORKFLOW_USE_PATTERN = /uses:\s*["']?\.\/\.github\/workflows\/([^"'\s@#]+)/g;

export const CHECK_LABELS = {
  "merge-state": "Merge state",
  "seam-refresh": "Seam registry",
  "projection-table-set": "Projection tables",
  "replay-identity": "Fork edits replay",
  workflow: "Upstream workflows",
  "identity-scan": "Links to upstream",
  "lockfile-scope": "Lockfile scope",
  "i18n-overlay": "Translations",
  "workflow-forge": "Workflows disabled on GitHub",
} as const;
export type CheckId = keyof typeof CHECK_LABELS;

/** What one gate or merge-state check found. Every output mode reads this one result. */
export interface GateOutcome {
  readonly findings: ReadonlyArray<Finding>;
  /** Set when the check fails: what a jsonl or text run fails with. */
  readonly halt?: UpstreamSyncError;
  /** Text a jsonl or text run prints although the check passed. */
  readonly note?: string;
}

export const CLEAR: GateOutcome = { findings: [] };

export function combinedOutcome(outcomes: ReadonlyArray<GateOutcome>): GateOutcome {
  const findings = outcomes.flatMap((outcome) => outcome.findings);
  const halts = outcomes.flatMap((outcome) => outcome.halt ?? []);
  if (halts.length === 0) return { findings };
  if (halts.length === 1) return { findings, halt: halts[0]! };
  const stops = halts.flatMap((halt) => halt.stops ?? []);
  const message = halts.map((halt) => halt.message).join("\n\n");
  return {
    findings,
    halt: new UpstreamSyncError({
      message,
      detail: message,
      ...(stops.length === 0 ? {} : { stops }),
    }),
  };
}

/** Fails as the check halts. A jsonl run's stdout carries events only, so a note goes to stderr. */
export const requireClear = <E, R>(
  options: { readonly events?: "jsonl" | undefined },
  gate: Effect.Effect<GateOutcome, E, R>,
) =>
  Effect.flatMap(gate, (outcome) => {
    if (outcome.halt !== undefined) return Effect.fail(outcome.halt);
    if (outcome.note === undefined) return Effect.void;
    return options.events === "jsonl" ? Console.error(outcome.note) : Console.log(outcome.note);
  });

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

export const emitSkippedCheck = (id: CheckId) =>
  scriptEvents.check({ check: { id, label: CHECK_LABELS[id], state: "skipped", findings: [] } });

/** Runs one check of a v2 run and writes its final event. */
export const runCheck = Effect.fn("upstream-sync.runCheck")(function* <E, R>(
  id: CheckId,
  gate: Effect.Effect<GateOutcome, E, R>,
) {
  const label = CHECK_LABELS[id];
  yield* scriptEvents.progress({ label });
  const startedAt = yield* nowIso;
  const { findings, halt } = yield* gate;
  const check: Check = {
    id,
    label,
    state: halt === undefined ? "passed" : "failed",
    startedAt,
    endedAt: yield* nowIso,
    findings,
  };
  yield* scriptEvents.check({ check });
  return check;
});

export interface WorkflowGateIssue {
  // The workflow to disable or list to clear the issue.
  readonly file: string;
  readonly reason: string;
}

interface WorkflowGateInput {
  // Workflow file name to text, at the registry's upstreamRef and at the new tag.
  readonly before: ReadonlyMap<string, string>;
  readonly after: ReadonlyMap<string, string>;
  readonly workflows: RegistryWorkflows;
}

// Matches before any `#`, so a commented-out trigger does not count.
const riskyTriggersOf = (text: string): Array<string> =>
  RISKY_WORKFLOW_TRIGGERS.filter((trigger) =>
    new RegExp(`^[^#\\n]*\\b${trigger}\\b`, "m").test(text),
  );

const localWorkflowUsesOf = (text: string): Set<string> =>
  new Set([...text.matchAll(LOCAL_WORKFLOW_USE_PATTERN)].map((match) => match[1]!));

// Halts whichever list the file is on: an allowed workflow runs with the fork's
// secrets, so only moving it to workflows.disabled clears a gained trigger.
function gainedTriggerIssue(
  file: string,
  text: string,
  previous: string | undefined,
): WorkflowGateIssue | undefined {
  const previousTriggers = new Set(previous === undefined ? [] : riskyTriggersOf(previous));
  const gained = riskyTriggersOf(text).filter((trigger) => !previousTriggers.has(trigger));
  if (gained.length === 0) return undefined;
  return {
    file,
    reason: `${file} gained the ${gained.join(", ")} trigger; only moving it to workflows.disabled clears this`,
  };
}

// A called workflow runs even when it is disabled, so only an allowed callee clears.
function newCallIssues(
  file: string,
  text: string,
  previous: string | undefined,
  allowed: ReadonlySet<string>,
): Array<WorkflowGateIssue> {
  const previousCalls = previous === undefined ? new Set<string>() : localWorkflowUsesOf(previous);
  return [...localWorkflowUsesOf(text)]
    .filter((callee) => !previousCalls.has(callee) && !allowed.has(callee))
    .map((callee) => ({
      file,
      reason: `${file} newly calls ${callee}, which is not in workflows.allowed`,
    }));
}

export function findWorkflowGateIssues(input: WorkflowGateInput): Array<WorkflowGateIssue> {
  const disabled = new Set(input.workflows.disabled);
  const allowed = new Set(input.workflows.allowed);
  const issues: Array<WorkflowGateIssue> = [];
  for (const [file, text] of [...input.after].sort(([a], [b]) => compareText(a, b))) {
    if (disabled.has(file)) continue;
    const previous = input.before.get(file);
    if (previous === undefined && !allowed.has(file)) {
      issues.push({ file, reason: `new workflow ${file}` });
    }
    const gained = gainedTriggerIssue(file, text, previous);
    if (gained !== undefined) issues.push(gained);
    issues.push(...newCallIssues(file, text, previous, allowed));
  }
  return issues;
}

export function renderWorkflowGateHalt(tag: string, issues: ReadonlyArray<WorkflowGateIssue>) {
  const files = [...new Set(issues.map((issue) => issue.file))];
  return [
    `Workflow gate (halt ④): upstream workflows in ${tag} could run on the fork.`,
    ...issues.map((issue) => `  - ${issue.reason}`),
    `Clear each in ${SEAM_REGISTRY_PATH} on this branch: add the file to workflows.allowed (never enough for a gained trigger), or to workflows.disabled and disable it on GitHub (for a file GitHub has not seen yet, right after the first push). Then run verify --tag ${tag}. Disable commands:`,
    ...files.map((file) => `  gh workflow disable ${file} -R ${EXPECTED_REMOTES.origin}`),
  ].join("\n");
}

const readWorkflowsAt = Effect.fn("upstream-sync.readWorkflowsAt")(function* (
  cwd: string,
  ref: string,
) {
  const paths = parseNullSeparated(
    yield* git(cwd, ["ls-tree", "-z", "--name-only", ref, "--", `${WORKFLOWS_DIRECTORY}/`]),
  );
  const workflowPaths = paths.filter((candidate) => WORKFLOW_FILE_PATTERN.test(candidate));
  const texts = yield* readFilesAt(cwd, ref, workflowPaths).pipe(Effect.mapError(asSyncError));
  return new Map(
    [...texts].flatMap(([path, text]): Array<[string, string]> =>
      Option.isNone(text) ? [] : [[path.slice(WORKFLOWS_DIRECTORY.length + 1), text.value]],
    ),
  );
});

export const workflowGateIssues = Effect.fn("upstream-sync.workflowGateIssues")(function* (
  cwd: string,
  range: { readonly upstreamRef: string; readonly targetRef: string },
  workflows: RegistryWorkflows | undefined,
) {
  const [before, after] = yield* Effect.all(
    [readWorkflowsAt(cwd, range.upstreamRef), readWorkflowsAt(cwd, range.targetRef)],
    { concurrency: 2 },
  );
  return findWorkflowGateIssues({ before, after, workflows: workflows ?? NO_REGISTRY_WORKFLOWS });
});

const isNewWorkflow = (issue: WorkflowGateIssue) => issue.reason === `new workflow ${issue.file}`;

// A new workflow is settled in the registry, so its finding points there.
function workflowFindingsOf(issue: WorkflowGateIssue): ReadonlyArray<Finding> {
  if (!isNewWorkflow(issue)) return workflowCheckOf([issue]).findings;
  return [
    {
      path: SEAM_REGISTRY_PATH,
      message: `${issue.reason}: it has no row in workflows.allowed or workflows.disabled. Add it to one; a disabled one also has to be disabled on GitHub right after the first push.`,
    },
  ];
}

export function workflowOutcome(
  tag: string,
  issues: ReadonlyArray<WorkflowGateIssue>,
): GateOutcome {
  if (issues.length === 0) return CLEAR;
  const message = renderWorkflowGateHalt(tag, issues);
  return {
    findings: issues.flatMap(workflowFindingsOf),
    halt: new UpstreamSyncError({ message, detail: message, action: USER_ACTION_WITHOUT_COMMANDS }),
  };
}

// What `scanTrackedSource` finds in a tree, without one git process for every file.
const scanStagedSource = Effect.fn("upstream-sync.scanStagedSource")(function* (
  cwd: string,
  tree: string,
) {
  const paths = yield* upstreamMentioningPaths(cwd, tree).pipe(
    Effect.mapError((message) => new UpstreamSyncError({ message })),
  );
  const texts = yield* readFilesAt(cwd, tree, paths).pipe(Effect.mapError(asSyncError));
  const hitsPerFile = yield* Effect.forEach(paths, (path) =>
    Option.match(texts.get(path) ?? Option.none<string>(), {
      onNone: () =>
        Effect.fail(new UpstreamSyncError({ message: `identity-scan: cannot read ${path}` })),
      onSome: (text) => Effect.succeed(scanText(path, text)),
    }),
  );
  return hitsPerFile.flat();
});

export const identityGate = Effect.fn("upstream-sync.identityGate")(function* (input: {
  readonly cwd: string;
  readonly tag: string;
  readonly stagedTree: string;
  readonly registry: SeamRegistry;
}) {
  const { cwd, tag, stagedTree, registry } = input;
  const hits = unallowedIdentityHits(
    yield* scanStagedSource(cwd, stagedTree),
    identityAllowedPaths(registry),
  );
  if (hits.length === 0) return CLEAR;
  return {
    findings: hits.map((hit) => ({
      path: hit.path,
      line: hit.line,
      message: `${renderIdentityHits([hit])} points the fork at upstream. Replace the upstream reference with the fork's, or list the path in identityAllowList in ${SEAM_REGISTRY_PATH} (a file with an override seam is already allowed).`,
    })),
    halt: new UpstreamSyncError({
      message: [
        `Identity gate (halt ④): the merge of ${tag} points the fork at upstream.`,
        indentLines(renderIdentityHits(hits).split("\n")),
        `Clear each on this branch: replace the upstream reference with the fork's, or list the path in identityAllowList in ${SEAM_REGISTRY_PATH} (a file with an override seam is already allowed). Then run verify --tag ${tag}.`,
      ].join("\n"),
    }),
  };
});

const PROJECTION_MIGRATIONS_DIRECTORY = "apps/server/src/persistence/Migrations";
const PROJECTION_TABLE_SET_PATH = "plusplus/projection-tables.json";
const ProjectionTableSet = Schema.Struct({
  deleted: Schema.Array(Schema.String),
  kept: Schema.Array(Schema.String),
});
const decodeProjectionTableSet = Schema.decodeEffect(Schema.fromJsonString(ProjectionTableSet));
const CREATE_PROJECTION_TABLE_PATTERN =
  /\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(orchestration_v2_projection_[a-z0-9_]+|orchestration_v2_turn_item_positions)\b/gi;

function compareProjectionTableSet(
  migrationSources: ReadonlyArray<string>,
  expected: ReadonlyArray<string>,
) {
  const upstreamTables = new Set<string>();
  for (const source of migrationSources) {
    for (const match of source.matchAll(CREATE_PROJECTION_TABLE_PATTERN)) {
      if (match[1] !== undefined) upstreamTables.add(match[1]);
    }
  }

  const expectedTables = new Set<string>(expected);
  const sortedTables = Array.from(upstreamTables).sort();
  return {
    added: sortedTables.filter((table) => !expectedTables.has(table)),
    removed: expected.filter((table) => !upstreamTables.has(table)),
    fingerprint: fingerprintOf(sortedTables.join("\n")),
  };
}

// The server runs a bundled copy of this script, so the folder's own table set wins.
const readProjectionTableSet = Effect.fn("upstream-sync.readProjectionTableSet")(function* (
  cwd: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tableSetPath = path.join(cwd, PROJECTION_TABLE_SET_PATH);
  const hasTableSet = yield* fs.exists(tableSetPath).pipe(Effect.mapError(asSyncError));
  if (!hasTableSet) return projectionTables;
  return yield* fs
    .readFileString(tableSetPath)
    .pipe(Effect.flatMap(decodeProjectionTableSet), Effect.mapError(asSyncError));
});

const projectionTableFailure = (halt: UpstreamSyncError): GateOutcome => ({
  findings: [{ path: PROJECTION_TABLE_SET_PATH, message: halt.message }],
  halt,
});

export const projectionTableSetGate = Effect.fn("upstream-sync.projectionTableSetGate")(
  function* (input: { readonly cwd: string; readonly tag: string }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.join(input.cwd, PROJECTION_MIGRATIONS_DIRECTORY);
    const hasMigrations = yield* fs.exists(directory).pipe(Effect.mapError(asSyncError));
    if (!hasMigrations) return CLEAR;
    const entries = yield* fs
      .readDirectory(directory, { recursive: true })
      .pipe(Effect.mapError(asSyncError));
    const migrationPaths = entries
      .filter((entry) => entry.endsWith(".ts") && !entry.endsWith(".test.ts"))
      .map((entry) => path.join(directory, entry));
    const sources = yield* Effect.forEach(migrationPaths, (migrationPath) =>
      fs.readFileString(migrationPath).pipe(Effect.mapError(asSyncError)),
    );
    const tableSet = yield* Effect.result(readProjectionTableSet(input.cwd));
    if (tableSet._tag === "Failure") return projectionTableFailure(tableSet.failure);
    const difference = compareProjectionTableSet(sources, [
      ...tableSet.success.deleted,
      ...tableSet.success.kept,
    ]);
    if (difference.added.length === 0 && difference.removed.length === 0) return CLEAR;

    const added = difference.added.join(", ") || "none";
    const removed = difference.removed.join(", ") || "none";
    const reason = `added: ${added}; removed: ${removed}; fingerprint: ${difference.fingerprint}`;
    return projectionTableFailure(
      new UpstreamSyncError({
        message: [
          `Projection table-set gate (halt ④): the merge of ${input.tag} changes upstream projection tables (${difference.fingerprint}).`,
          `Added upstream tables: ${added}`,
          `Removed upstream tables: ${removed}`,
          `Adapt ${PROJECTION_TABLE_SET_PATH}, including rebuild deletes and deliberately kept tables, then run verify --tag ${input.tag}.`,
        ].join("\n"),
        stops: [{ stop: GATE_FAILED_STOP, path: PROJECTION_TABLE_SET_PATH, reason }],
      }),
    );
  },
);

export const requireProjectionTableSet = (input: { readonly cwd: string; readonly tag: string }) =>
  requireClear({}, projectionTableSetGate(input));

const I18N_OVERLAY_SCRIPT = "scripts/plusplus-i18n.ts";

export const i18nOverlayGate = Effect.fn("upstream-sync.i18nOverlayGate")(function* (
  cwd: string,
  tag: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hasOverlayScript = yield* fs
    .exists(path.join(cwd, I18N_OVERLAY_SCRIPT))
    .pipe(Effect.orElseSucceed(() => false));
  if (!hasOverlayScript) return CLEAR;
  const result = yield* runProcess(cwd, {
    command: "node",
    args: [I18N_OVERLAY_SCRIPT, "check"],
    // Inside the single executable `process.execPath` is `t3`, not Node.
    env: { ELECTRON_RUN_AS_NODE: undefined },
  });
  if (result.exitCode === 0) return CLEAR;
  const message = [
    `i18n overlay gate (halt ④): the merge of ${tag} leaves the ++ i18n overlay out of step with the source.`,
    indentLines((result.stderr || result.stdout).trim().split("\n")),
    `Run \`vp run i18n:plusplus:generate\`, translate new overlay keys in every locale, then run verify --tag ${tag}.`,
  ].join("\n");
  return { findings: [{ message }], halt: new UpstreamSyncError({ message }) };
});

export const requireI18nOverlay = (cwd: string, tag: string) =>
  requireClear({}, i18nOverlayGate(cwd, tag));

const FORGE_WORKFLOW_STATES_JQ = '.workflows[] | "\\(.path)\\t\\(.state)"';
const ACTIVE_WORKFLOW_STATE = "active";

const GH_AUTH_COMMANDS = ["gh auth login", "gh auth status"];
// gh exits 4 without a login; a rejected token exits 1 and only its output tells.
const GH_NO_LOGIN_EXIT_CODE = 4;
const GH_SIGN_IN_OUTPUT = /HTTP 401|gh auth login/;

const forgeReadError = (
  detail: string,
  advice: string,
  action: UpstreamSyncAction = USER_ACTION_WITHOUT_COMMANDS,
) => {
  const message = `Workflow gate (halt ④): cannot read workflow state for ${EXPECTED_REMOTES.origin} from GitHub, so no disabled workflow can be proven off. ${advice}\n${detail}`;
  return new UpstreamSyncError({ message, detail: message, action });
};

const unreachableForgeError = (detail: string) =>
  forgeReadError(detail, "GitHub could not be read. Check the connection and run verify again.");

const forgeExitError = (cwd: string, exitCode: number, stderr: string) => {
  const detail = `gh api exited with code ${exitCode}: ${stderr.trim()}`;
  const needsSignIn = exitCode === GH_NO_LOGIN_EXIT_CODE || GH_SIGN_IN_OUTPUT.test(stderr);
  if (!needsSignIn) return unreachableForgeError(detail);
  return forgeReadError(
    detail,
    "Authenticate gh (gh auth login, or set GH_TOKEN) and run verify again.",
    { kind: "user", commands: GH_AUTH_COMMANDS, cwd },
  );
};

// The forge read is an external input: any failure halts, it never passes.
const readForgeWorkflowStates = Effect.fn("upstream-sync.readForgeWorkflowStates")(function* (
  cwd: string,
) {
  const args = [
    "api",
    "--paginate",
    `repos/${EXPECTED_REMOTES.origin}/actions/workflows`,
    "--jq",
    FORGE_WORKFLOW_STATES_JQ,
  ];
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // A detached child would outlive a kill of the script's process group.
  const command = ChildProcess.make("gh", args, {
    cwd,
    stdin: "ignore",
    extendEnv: true,
    detached: false,
  });
  const child = yield* spawner
    .spawn(command)
    .pipe(
      Effect.mapError((cause) =>
        forgeReadError(
          `Failed to start gh: ${String(cause)}`,
          "gh could not be started. Check that it is installed and on PATH, then run verify again.",
        ),
      ),
    );
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      collectStreamAsString(child.stdout),
      collectStreamAsString(child.stderr),
      child.exitCode.pipe(Effect.map(Number)),
    ],
    { concurrency: "unbounded" },
  ).pipe(
    Effect.mapError((cause) => unreachableForgeError(`Failed while reading gh: ${String(cause)}`)),
  );
  if (exitCode !== 0) return yield* forgeExitError(cwd, exitCode, stderr);
  return new Map(
    parseLines(stdout).map((line) => {
      const [path = "", state = ""] = line.split("\t");
      return [path, state] as const;
    }),
  );
}, Effect.scoped);

export function findActiveDisabledWorkflows(
  states: ReadonlyMap<string, string>,
  disabled: ReadonlyArray<string>,
): Array<string> {
  return disabled.filter(
    (file) => states.get(`${WORKFLOWS_DIRECTORY}/${file}`) === ACTIVE_WORKFLOW_STATE,
  );
}

// GitHub lists a workflow only once a pushed ref carries it, so a new upstream file
// cannot be disabled before the sync branch is pushed.
export function findUnknownDisabledWorkflows(
  states: ReadonlyMap<string, string>,
  disabled: ReadonlyArray<string>,
): Array<string> {
  return disabled.filter((file) => !states.has(`${WORKFLOWS_DIRECTORY}/${file}`));
}

const disableCommandsOf = (files: ReadonlyArray<string>): Array<string> =>
  files.map((file) => `gh workflow disable ${shellQuote(file)} -R ${EXPECTED_REMOTES.origin}`);

const disableCommands = (files: ReadonlyArray<string>): string =>
  indentLines(disableCommandsOf(files));

const disabledWorkflowFinding = (file: string, message: string): Finding => ({
  path: `${WORKFLOWS_DIRECTORY}/${file}`,
  message,
  userOnly: true,
  commands: disableCommandsOf([file]),
});

function activeWorkflowsOutcome(cwd: string, active: ReadonlyArray<string>): GateOutcome {
  const message = `Workflow gate (halt ④): workflows listed in workflows.disabled are active on ${EXPECTED_REMOTES.origin}. Disable them, then run verify again:\n${disableCommands(active)}`;
  return {
    findings: active.map((file) =>
      disabledWorkflowFinding(
        file,
        `${file} is listed in workflows.disabled but is active on ${EXPECTED_REMOTES.origin}. Disable it, then check again.`,
      ),
    ),
    halt: new UpstreamSyncError({
      message,
      detail: message,
      action: { kind: "user", commands: disableCommandsOf(active), cwd },
    }),
  };
}

// Passes: GitHub cannot disable a file it has not seen.
function unknownWorkflowsOutcome(unknown: ReadonlyArray<string>): GateOutcome {
  if (unknown.length === 0) return CLEAR;
  return {
    findings: unknown.map((file) =>
      disabledWorkflowFinding(
        file,
        `GitHub does not list ${file} yet, so it is not proven off. Run this immediately after the first push of this branch.`,
      ),
    ),
    note: `Workflow gate: GitHub does not list these workflows.disabled entries yet, so they are not proven off. Disable each right after the first push of this branch:\n${disableCommands(unknown)}`,
  };
}

export const forgeWorkflowsGate = Effect.fn("upstream-sync.forgeWorkflowsGate")(function* (
  cwd: string,
  workflows: RegistryWorkflows,
) {
  const states = yield* Effect.result(readForgeWorkflowStates(cwd));
  if (states._tag === "Failure") {
    const halt = states.failure;
    const commands = halt.action?.commands ?? [];
    const finding = {
      message: halt.message,
      userOnly: true,
      ...(commands.length === 0 ? {} : { commands }),
    };
    return { findings: [finding], halt } satisfies GateOutcome;
  }
  const active = findActiveDisabledWorkflows(states.success, workflows.disabled);
  if (active.length > 0) return activeWorkflowsOutcome(cwd, active);
  return unknownWorkflowsOutcome(findUnknownDisabledWorkflows(states.success, workflows.disabled));
});

export const requireForgeWorkflowsDisabled = (
  cwd: string,
  workflows: RegistryWorkflows,
  options: { readonly events?: "jsonl" | undefined },
) => requireClear(options, forgeWorkflowsGate(cwd, workflows));

const workflowStopReason = (issue: WorkflowGateIssue) =>
  isNewWorkflow(issue)
    ? `${issue.reason}. Stage the workflows.allowed or workflows.disabled edit in ${SEAM_REGISTRY_PATH}, then Re-run. For a newly disabled workflow, disable it on GitHub after the first push.`
    : issue.reason;

export const workflowStops = (issues: ReadonlyArray<WorkflowGateIssue>): Array<UpstreamSyncStop> =>
  issues.map((issue) => ({
    stop: GATE_FAILED_STOP,
    path: `${WORKFLOWS_DIRECTORY}/${issue.file}`,
    reason: workflowStopReason(issue),
    action: USER_ACTION_WITHOUT_COMMANDS,
  }));

interface ReplayProblem {
  readonly path: string;
  readonly line?: number;
  readonly message: string;
}

const renderReplayProblem = ({ path, line, message }: ReplayProblem) =>
  `${path}${line === undefined ? "" : `:${line}`}: ${message}`;

const identityProblemsOf = (
  path: string,
  result: ReturnType<typeof replayIdentity>,
): Array<ReplayProblem> => {
  if (result._tag === "Differs") {
    return [
      { path, line: result.line, message: "the staged text differs from the replay of its ops" },
    ];
  }
  if (result._tag !== "Halted") return [];
  return result.results
    .filter((entry) => entry.outcome === "halted")
    .map((entry) => ({ path, message: `${entry.seamId} halts the replay: ${entry.reason}` }));
};

// Every file whose seams all carry ops must equal the replay of those ops over upstream's text at
// the registry's upstreamRef. A file with a seam that has no op is skipped.
export const replayIdentityGate = Effect.fn("upstream-sync.replayIdentityGate")(function* (input: {
  readonly cwd: string;
  readonly tag: string;
  readonly registry: SeamRegistry;
}) {
  const { cwd, tag, registry } = input;
  const rows = Object.entries(registry.files).flatMap(([path, row]) =>
    "seams" in row && row.seams.every((seam) => seam.op !== undefined)
      ? [{ path, seams: row.seams }]
      : [],
  );
  const paths = rows.map((row) => row.path);
  const [upstreamTexts, stagedTexts] = yield* Effect.all([
    readFilesAt(cwd, registry.upstreamRef, paths),
    readIndexFiles(cwd, paths),
  ]).pipe(Effect.mapError(asSyncError));
  const problemsOf = ({ path, seams }: (typeof rows)[number]): Array<ReplayProblem> => {
    const upstream = upstreamTexts.get(path) ?? Option.none();
    const staged = stagedTexts.get(path) ?? Option.none();
    if (Option.isNone(upstream) || Option.isNone(staged)) {
      return [{ path, message: "absent at upstreamRef or in the staged tree" }];
    }
    return identityProblemsOf(
      path,
      replayIdentity({ path, upstream: upstream.value, fork: staged.value, seams }),
    );
  };
  // Parsing blocks for many seconds on a whole registry; yielding lets the other gates' processes
  // be read meanwhile.
  const problems = (yield* Effect.forEach(rows, (row) =>
    Effect.yieldNow.pipe(Effect.map(() => problemsOf(row))),
  )).flat();
  if (problems.length === 0) return CLEAR;
  return {
    findings: problems.map((problem) => ({
      ...problem,
      message: `${problem.message}. Fix the op in ${SEAM_REGISTRY_PATH} or the file, then stage it.`,
    })),
    halt: new UpstreamSyncError({
      message: [
        `Replay identity gate (halt ④): the staged tree of ${tag} does not equal the replay of the registry's ops over upstream at ${registry.upstreamRef}.`,
        indentLines(problems.map(renderReplayProblem)),
        `Fix the op in ${SEAM_REGISTRY_PATH} or the file, stage it, then run verify --tag ${tag}.`,
      ].join("\n"),
    }),
  };
});

// Only a lockfile the registry marks generated is held to the ++ scope; otherwise it is a legacy
// delta a person owns.
export const lockfileScopeGate = Effect.fn("upstream-sync.lockfileScopeGate")(function* (input: {
  readonly cwd: string;
  readonly tag: string;
  readonly registry: SeamRegistry;
  readonly targetRef: string;
}) {
  const row = input.registry.files[LOCKFILE_PATH];
  const isGenerated =
    row !== undefined &&
    "seams" in row &&
    row.seams.every((seam) => seam.mechanism === "generated");
  if (!isGenerated) return CLEAR;
  const lockfile = yield* git(input.cwd, ["show", `:${LOCKFILE_PATH}`]);
  const breaches = yield* lockfileScopeBreachesOf(input.cwd, {
    targetRef: input.targetRef,
    lockfile,
    registry: input.registry,
  });
  if (breaches.length === 0) return CLEAR;
  return {
    findings: breaches.map((message) => ({ path: LOCKFILE_PATH, message })),
    halt: new UpstreamSyncError({
      message: [
        `Lockfile scope gate (halt ④): the staged ${LOCKFILE_PATH} of ${input.tag} changes entries no ++ workspace package explains.`,
        indentLines(breaches),
      ].join("\n"),
    }),
  };
});
