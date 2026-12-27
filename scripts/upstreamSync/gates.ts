import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ChildProcessSpawner, ChildProcess } from "effect/process";

import type { UpstreamSyncStop } from "@t3tools/contracts/plusplus/upstreamSync";

import {
  type RegistryWorkflows,
  compareText,
  SEAM_REGISTRY_PATH,
  type SeamRegistry,
  fingerprintOf,
  collectStreamAsString,
  readFileAt,
} from "../seamRegistry.ts";
import {
  unallowedIdentityHits,
  scanTrackedSource,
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
  runGit,
  LOCKFILE_PATH,
} from "./core.ts";
import { parseNullSeparated, parseLines } from "./parsers.ts";
import { lockfileScopeBreachesOf } from "./lockfile.ts";

const WORKFLOW_FILE_PATTERN = /\.ya?ml$/;
const RISKY_WORKFLOW_TRIGGERS = ["pull_request_target", "workflow_run"] as const;
const LOCAL_WORKFLOW_USE_PATTERN = /uses:\s*["']?\.\/\.github\/workflows\/([^"'\s@#]+)/g;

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
  const workflows = new Map<string, string>();
  for (const path of paths.filter((candidate) => WORKFLOW_FILE_PATTERN.test(candidate))) {
    const file = path.slice(WORKFLOWS_DIRECTORY.length + 1);
    workflows.set(file, yield* git(cwd, ["show", `${ref}:${path}`]));
  }
  return workflows;
});

export const workflowGateIssues = Effect.fn("upstream-sync.workflowGateIssues")(function* (
  cwd: string,
  range: { readonly upstreamRef: string; readonly targetRef: string },
  workflows: RegistryWorkflows | undefined,
) {
  return findWorkflowGateIssues({
    before: yield* readWorkflowsAt(cwd, range.upstreamRef),
    after: yield* readWorkflowsAt(cwd, range.targetRef),
    workflows: workflows ?? NO_REGISTRY_WORKFLOWS,
  });
});

export const requireWorkflowGate = Effect.fn("upstream-sync.requireWorkflowGate")(function* (
  tag: string,
  issues: ReadonlyArray<WorkflowGateIssue>,
) {
  if (issues.length === 0) return;
  const message = renderWorkflowGateHalt(tag, issues);
  return yield* new UpstreamSyncError({
    message,
    detail: message,
    action: USER_ACTION_WITHOUT_COMMANDS,
  });
});

export const requireIdentityGate = Effect.fn("upstream-sync.requireIdentityGate")(
  function* (input: {
    readonly cwd: string;
    readonly tag: string;
    readonly stagedTree: string;
    readonly registry: SeamRegistry;
  }) {
    const { cwd, tag, stagedTree, registry } = input;
    const hits = unallowedIdentityHits(
      yield* scanTrackedSource(cwd, stagedTree).pipe(
        Effect.mapError((message) => new UpstreamSyncError({ message })),
      ),
      identityAllowedPaths(registry),
    );
    if (hits.length === 0) return;
    return yield* new UpstreamSyncError({
      message: [
        `Identity gate (halt ④): the merge of ${tag} points the fork at upstream.`,
        indentLines(renderIdentityHits(hits).split("\n")),
        `Clear each on this branch: replace the upstream reference with the fork's, or list the path in identityAllowList in ${SEAM_REGISTRY_PATH} (a file with an override seam is already allowed). Then run verify --tag ${tag}.`,
      ].join("\n"),
    });
  },
);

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

export const requireProjectionTableSet = Effect.fn("upstream-sync.requireProjectionTableSet")(
  function* (input: { readonly cwd: string; readonly tag: string }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.join(input.cwd, PROJECTION_MIGRATIONS_DIRECTORY);
    const hasMigrations = yield* fs.exists(directory).pipe(Effect.mapError(asSyncError));
    if (!hasMigrations) return;
    const entries = yield* fs
      .readDirectory(directory, { recursive: true })
      .pipe(Effect.mapError(asSyncError));
    const migrationPaths = entries
      .filter((entry) => entry.endsWith(".ts") && !entry.endsWith(".test.ts"))
      .map((entry) => path.join(directory, entry));
    const sources = yield* Effect.forEach(migrationPaths, (migrationPath) =>
      fs.readFileString(migrationPath).pipe(Effect.mapError(asSyncError)),
    );
    const tableSet = yield* readProjectionTableSet(input.cwd);
    const difference = compareProjectionTableSet(sources, [...tableSet.deleted, ...tableSet.kept]);
    if (difference.added.length === 0 && difference.removed.length === 0) return;

    const added = difference.added.join(", ") || "none";
    const removed = difference.removed.join(", ") || "none";
    const reason = `added: ${added}; removed: ${removed}; fingerprint: ${difference.fingerprint}`;
    return yield* new UpstreamSyncError({
      message: [
        `Projection table-set gate (halt ④): the merge of ${input.tag} changes upstream projection tables (${difference.fingerprint}).`,
        `Added upstream tables: ${added}`,
        `Removed upstream tables: ${removed}`,
        `Adapt ${PROJECTION_TABLE_SET_PATH}, including rebuild deletes and deliberately kept tables, then run verify --tag ${input.tag}.`,
      ].join("\n"),
      stops: [{ stop: GATE_FAILED_STOP, path: PROJECTION_TABLE_SET_PATH, reason }],
    });
  },
);

const I18N_OVERLAY_SCRIPT = "scripts/plusplus-i18n.ts";

export const requireI18nOverlay = Effect.fn("upstream-sync.requireI18nOverlay")(function* (
  cwd: string,
  tag: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hasOverlayScript = yield* fs
    .exists(path.join(cwd, I18N_OVERLAY_SCRIPT))
    .pipe(Effect.orElseSucceed(() => false));
  if (!hasOverlayScript) return;
  const result = yield* runProcess(cwd, {
    command: "node",
    args: [I18N_OVERLAY_SCRIPT, "check"],
    // Inside the single executable `process.execPath` is `t3`, not Node.
    env: { ELECTRON_RUN_AS_NODE: undefined },
  });
  if (result.exitCode === 0) return;
  return yield* new UpstreamSyncError({
    message: [
      `i18n overlay gate (halt ④): the merge of ${tag} leaves the ++ i18n overlay out of step with the source.`,
      indentLines((result.stderr || result.stdout).trim().split("\n")),
      `Run \`vp run i18n:plusplus:generate\`, translate new overlay keys in every locale, then run verify --tag ${tag}.`,
    ].join("\n"),
  });
});

const FORGE_WORKFLOW_STATES_JQ = '.workflows[] | "\\(.path)\\t\\(.state)"';
const ACTIVE_WORKFLOW_STATE = "active";

const GH_AUTH_COMMANDS = ["gh auth login", "gh auth status"];

const forgeReadError = (cwd: string, detail: string) => {
  const message = `Workflow gate (halt ④): cannot read workflow state for ${EXPECTED_REMOTES.origin} from GitHub, so no disabled workflow can be proven off. Authenticate gh (gh auth login, or set GH_TOKEN) and run verify again.\n${detail}`;
  return new UpstreamSyncError({
    message,
    detail: message,
    action: { kind: "user", commands: GH_AUTH_COMMANDS, cwd },
  });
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
  const child = yield* spawner
    .spawn(ChildProcess.make("gh", args, { cwd, stdin: "ignore", extendEnv: true }))
    .pipe(Effect.mapError((cause) => forgeReadError(cwd, `Failed to start gh: ${String(cause)}`)));
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      collectStreamAsString(child.stdout),
      collectStreamAsString(child.stderr),
      child.exitCode.pipe(Effect.map(Number)),
    ],
    { concurrency: "unbounded" },
  ).pipe(
    Effect.mapError((cause) => forgeReadError(cwd, `Failed while reading gh: ${String(cause)}`)),
  );
  if (exitCode !== 0) {
    return yield* forgeReadError(cwd, `gh api exited with code ${exitCode}: ${stderr.trim()}`);
  }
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

export const requireForgeWorkflowsDisabled = Effect.fn(
  "upstream-sync.requireForgeWorkflowsDisabled",
)(function* (
  cwd: string,
  workflows: RegistryWorkflows,
  options: { readonly events?: "jsonl" | undefined },
) {
  const states = yield* readForgeWorkflowStates(cwd);
  const active = findActiveDisabledWorkflows(states, workflows.disabled);
  if (active.length > 0) {
    const message = `Workflow gate (halt ④): workflows listed in workflows.disabled are active on ${EXPECTED_REMOTES.origin}. Disable them, then run verify again:\n${disableCommands(active)}`;
    return yield* new UpstreamSyncError({
      message,
      detail: message,
      action: { kind: "user", commands: disableCommandsOf(active), cwd },
    });
  }
  const unknown = findUnknownDisabledWorkflows(states, workflows.disabled);
  if (unknown.length === 0) return;
  const note = `Workflow gate: GitHub does not list these workflows.disabled entries yet, so they are not proven off. Disable each right after the first push of this branch:\n${disableCommands(unknown)}`;
  // jsonl stdout carries events only, so the note goes to stderr instead of being dropped.
  yield* options.events === "jsonl" ? Console.error(note) : Console.log(note);
});

const workflowStopReason = (issue: WorkflowGateIssue) =>
  issue.reason === `new workflow ${issue.file}`
    ? `${issue.reason}. Stage the workflows.allowed or workflows.disabled edit in ${SEAM_REGISTRY_PATH}, then Re-run. For a newly disabled workflow, disable it on GitHub after the first push.`
    : issue.reason;

export const workflowStops = (issues: ReadonlyArray<WorkflowGateIssue>): Array<UpstreamSyncStop> =>
  issues.map((issue) => ({
    stop: GATE_FAILED_STOP,
    path: `${WORKFLOWS_DIRECTORY}/${issue.file}`,
    reason: workflowStopReason(issue),
    action: USER_ACTION_WITHOUT_COMMANDS,
  }));

const identityProblemsOf = (
  path: string,
  result: ReturnType<typeof replayIdentity>,
): Array<string> => {
  if (result._tag === "Differs") {
    return [`${path}:${result.line}: the staged text differs from the replay of its ops`];
  }
  if (result._tag !== "Halted") return [];
  return result.results
    .filter((entry) => entry.outcome === "halted")
    .map((entry) => `${path}: ${entry.seamId} halts the replay: ${entry.reason}`);
};

// Every file whose seams all carry ops must equal the replay of those ops over upstream's text at
// the registry's upstreamRef. A file with a seam that has no op is skipped.
export const requireReplayIdentity = Effect.fn("upstream-sync.requireReplayIdentity")(
  function* (input: {
    readonly cwd: string;
    readonly tag: string;
    readonly registry: SeamRegistry;
  }) {
    const { cwd, tag, registry } = input;
    const problems: Array<string> = [];
    for (const [path, row] of Object.entries(registry.files)) {
      if (!("seams" in row) || row.seams.some((seam) => seam.op === undefined)) continue;
      const upstream = yield* readFileAt(cwd, registry.upstreamRef, path).pipe(
        Effect.mapError(asSyncError),
      );
      const staged = yield* runGit(cwd, ["show", `:${path}`]);
      if (Option.isNone(upstream) || staged.exitCode !== 0) {
        problems.push(`${path}: absent at upstreamRef or in the staged tree`);
        continue;
      }
      problems.push(
        ...identityProblemsOf(
          path,
          replayIdentity({ path, upstream: upstream.value, fork: staged.stdout, seams: row.seams }),
        ),
      );
    }
    if (problems.length === 0) return;
    return yield* new UpstreamSyncError({
      message: [
        `Replay identity gate (halt ④): the staged tree of ${tag} does not equal the replay of the registry's ops over upstream at ${registry.upstreamRef}.`,
        indentLines(problems),
        `Fix the op in ${SEAM_REGISTRY_PATH} or the file, stage it, then run verify --tag ${tag}.`,
      ].join("\n"),
    });
  },
);

// Only a lockfile the registry marks generated is held to the ++ scope; otherwise it is a legacy
// delta a person owns.
export const requireLockfileScope = Effect.fn("upstream-sync.requireLockfileScope")(
  function* (input: {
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
    if (!isGenerated) return;
    const lockfile = yield* git(input.cwd, ["show", `:${LOCKFILE_PATH}`]);
    const breaches = yield* lockfileScopeBreachesOf(input.cwd, {
      targetRef: input.targetRef,
      lockfile,
      registry: input.registry,
    });
    if (breaches.length === 0) return;
    return yield* new UpstreamSyncError({
      message: [
        `Lockfile scope gate (halt ④): the staged ${LOCKFILE_PATH} of ${input.tag} changes entries no ++ workspace package explains.`,
        indentLines(breaches),
      ].join("\n"),
    });
  },
);
