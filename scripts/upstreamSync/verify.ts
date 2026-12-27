import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Command, Flag } from "effect/cli";

import { haltOrReadyEvent } from "../upstreamResolver.ts";
import {
  type UpstreamSyncOptions,
  NO_REGISTRY_WORKFLOWS,
  UpstreamSyncError,
  runWithSharedOptions,
} from "./core.ts";
import { emitEvents, IsV2Run, runGate, say, scriptEvents } from "./events.ts";
import {
  type CheckedMerge,
  clearStateRecord,
  readUsableStateRecord,
  readUsableVerifiedRecord,
  recordMatches,
  writeStateRecord,
  writeVerifiedMergeRecord,
} from "./records.ts";
import { readStagedRegistry } from "./lockfile.ts";
import {
  type CheckId,
  combinedOutcome,
  emitSkippedCheck,
  forgeWorkflowsGate,
  i18nOverlayGate,
  identityGate,
  lockfileScopeGate,
  projectionTableSetGate,
  replayIdentityGate,
  requireClear,
  runCheck,
  workflowGateIssues,
  workflowOutcome,
} from "./gates.ts";
import {
  type MergeShas,
  type MergeSubject,
  mergeStateGate,
  readMergeSubject,
  readRegistryAt,
  requestedShas,
  requireSeamRefresh,
  resolveContext,
  seamRefreshGate,
  shaFlags,
  verifyMergeState,
  writeTree,
} from "./mergeState.ts";

const STAGES = ["state", "gates"] as const;
const MAX_PARALLEL_GATES = 3;

export interface VerifyRequest {
  readonly shas?: MergeShas | undefined;
  /** Both stages without one. */
  readonly stage?: (typeof STAGES)[number] | undefined;
}

interface VerifyRun extends VerifyRequest {
  readonly cwd: string;
  readonly tag: string;
}

const GATE_IDS: ReadonlyArray<CheckId> = [
  "projection-table-set",
  "replay-identity",
  "workflow",
  "identity-scan",
  "lockfile-scope",
  "i18n-overlay",
  "workflow-forge",
];

const checkedMergeOf = Effect.fn("upstream-sync.checkedMergeOf")(function* (
  cwd: string,
  { baseSha, upstreamSha }: MergeSubject,
) {
  const tree = yield* writeTree(cwd);
  return { head: baseSha, mergeHead: upstreamSha, tree } satisfies CheckedMerge;
});

const requireStateRecord = Effect.fn("upstream-sync.requireStateRecord")(function* (
  run: VerifyRun,
  merge: CheckedMerge,
) {
  if (recordMatches(yield* readUsableStateRecord(run.cwd), merge)) return;
  return yield* new UpstreamSyncError({
    message: `The merge state of this tree has not been checked. Run verify --tag ${run.tag} --stage state first.`,
  });
});

// Every gate after the merge state, in the order the runs report them. None writes in the folder.
const gatesOf = Effect.fn("upstream-sync.gatesOf")(function* (
  { cwd, tag }: VerifyRun,
  merge: CheckedMerge,
) {
  // The base registry pins the diff; the staged one carries the maintainer's clearing.
  const baseRegistry = yield* readRegistryAt(cwd, merge.head);
  const stagedRegistry = yield* readStagedRegistry(cwd);
  const workflows = stagedRegistry.workflows ?? NO_REGISTRY_WORKFLOWS;
  const workflowGate = workflowGateIssues(
    cwd,
    { upstreamRef: baseRegistry.upstreamRef, targetRef: merge.mergeHead },
    workflows,
  ).pipe(Effect.map((issues) => workflowOutcome(tag, issues)));
  return [
    { id: "projection-table-set", gate: projectionTableSetGate({ cwd, tag }) },
    { id: "replay-identity", gate: replayIdentityGate({ cwd, tag, registry: stagedRegistry }) },
    { id: "workflow", gate: workflowGate },
    {
      id: "identity-scan",
      gate: identityGate({ cwd, tag, stagedTree: merge.tree, registry: stagedRegistry }),
    },
    {
      id: "lockfile-scope",
      gate: lockfileScopeGate({
        cwd,
        tag,
        registry: stagedRegistry,
        targetRef: merge.mergeHead,
      }),
    },
    { id: "i18n-overlay", gate: i18nOverlayGate(cwd, tag) },
    { id: "workflow-forge", gate: forgeWorkflowsGate(cwd, workflows) },
  ] as const;
});

// A jsonl run stops at the first halt; a text run collects every one.
const runTextGates = Effect.fn("upstream-sync.runTextGates")(function* (
  options: UpstreamSyncOptions,
  run: VerifyRun,
  merge: CheckedMerge,
) {
  const halts: Array<UpstreamSyncError> = [];
  for (const { id, gate } of yield* gatesOf(run, merge)) {
    const reported = runGate(options, id, requireClear(options, gate));
    if (options.events === "jsonl") {
      yield* reported;
      continue;
    }
    yield* reported.pipe(
      Effect.catchTags({
        UpstreamSyncError: (halt) => Effect.sync(() => void halts.push(halt)),
      }),
    );
  }
  const outcomes = halts.map((halt) => ({ findings: [], halt }));
  yield* requireClear(options, Effect.succeed(combinedOutcome(outcomes)));
});

const checkTextState = Effect.fn("upstream-sync.checkTextState")(function* (
  options: UpstreamSyncOptions,
  run: VerifyRun,
  subject: MergeSubject,
) {
  const { cwd, tag } = run;
  if (options.events !== "jsonl") {
    yield* requireClear(options, mergeStateGate(cwd, tag, subject));
    yield* requireClear(options, seamRefreshGate(cwd, tag, subject));
    return;
  }
  yield* verifyMergeState(cwd, tag, subject).pipe(
    Effect.tap((state) => requireSeamRefresh(tag, state.seamProblems)),
    Effect.catchTags({
      UpstreamSyncError: (error) => {
        if (error.stops === undefined) return Effect.fail(error);
        return emitEvents(options, [haltOrReadyEvent(error.stops)]).pipe(
          Effect.flatMap(() => Effect.fail(error)),
        );
      },
    }),
  );
});

const verifyAsText = Effect.fn("upstream-sync.verifyAsText")(function* (
  options: UpstreamSyncOptions,
  run: VerifyRun,
) {
  const { cwd, tag, stage } = run;
  const subject = yield* readMergeSubject(cwd, run);
  if (stage !== "gates") {
    yield* clearStateRecord(cwd);
    yield* checkTextState(options, run, subject);
    yield* writeStateRecord(cwd, yield* checkedMergeOf(cwd, subject));
  }
  if (stage === "state") {
    yield* say(options, `Checked the merge state of ${tag}.`);
    return { mergeHead: subject.upstreamSha };
  }
  const merge = yield* checkedMergeOf(cwd, subject);
  yield* requireStateRecord(run, merge);
  yield* runTextGates(options, run, merge);
  yield* writeVerifiedMergeRecord(cwd, merge);
  yield* emitEvents(options, [{ _tag: "syncReady" }]);
  yield* say(options, `Verified ${subject.kind} merge of ${tag} at ${merge.mergeHead}.`);
  return { mergeHead: merge.mergeHead };
});

const unrelatedOutcome = (halt: UpstreamSyncError) => ({
  findings: [{ message: halt.message }],
  halt,
});

// Whether the gates may run. seam-refresh is the only check that stages anything.
const runStateStage = Effect.fn("upstream-sync.runStateStage")(function* (run: VerifyRun) {
  const { cwd, tag } = run;
  yield* clearStateRecord(cwd);
  const subject = yield* readMergeSubject(cwd, run).pipe(
    Effect.map((value) => ({ found: true, value }) as const),
    Effect.catchTags({
      UpstreamSyncError: (halt) => Effect.succeed({ found: false, halt } as const),
    }),
  );
  if (!subject.found) {
    yield* runCheck("merge-state", Effect.succeed(unrelatedOutcome(subject.halt)));
    yield* emitSkippedCheck("seam-refresh");
    return false;
  }
  const mergeState = yield* runCheck("merge-state", mergeStateGate(cwd, tag, subject.value));
  if (mergeState.state === "failed") {
    yield* emitSkippedCheck("seam-refresh");
    return false;
  }
  const refresh = yield* runCheck("seam-refresh", seamRefreshGate(cwd, tag, subject.value));
  if (refresh.state === "failed") return false;
  yield* writeStateRecord(cwd, {
    ...(yield* checkedMergeOf(cwd, subject.value)),
    checks: [mergeState, refresh],
  });
  return true;
});

const runGatesStage = Effect.fn("upstream-sync.runGatesStage")(function* (run: VerifyRun) {
  const { cwd } = run;
  const merge = yield* checkedMergeOf(cwd, yield* readMergeSubject(cwd, run));
  yield* requireStateRecord(run, merge);
  const verified = yield* readUsableVerifiedRecord(cwd);
  if (verified?.checks !== undefined && recordMatches(verified, merge)) {
    for (const check of verified.checks) yield* scriptEvents.check({ check });
    return;
  }
  // Gates only read, so they run side by side; the saved checks keep the order of the gates.
  const checks = yield* Effect.forEach(
    yield* gatesOf(run, merge),
    ({ id, gate }) => runCheck(id, gate),
    { concurrency: MAX_PARALLEL_GATES },
  );
  if (checks.some((check) => check.state === "failed")) return;
  yield* writeVerifiedMergeRecord(cwd, { ...merge, checks });
});

// A failed check is a result, so the run still ends with `done`.
const verifyAsChecks = Effect.fn("upstream-sync.verifyAsChecks")(function* (run: VerifyRun) {
  if (run.stage !== "gates" && !(yield* runStateStage(run))) {
    if (run.stage === undefined) yield* Effect.forEach(GATE_IDS, emitSkippedCheck);
    return;
  }
  if (run.stage !== "state") yield* runGatesStage(run);
});

export const verifyUpstreamSync = Effect.fn("upstream-sync.verify")(function* (
  options: UpstreamSyncOptions,
  request: VerifyRequest = {},
) {
  const run = { ...request, ...(yield* resolveContext(options)) };
  if (!(yield* IsV2Run)) return yield* verifyAsText(options, run);
  yield* verifyAsChecks(run);
  return { mergeHead: run.shas?.upstreamSha };
});

export const verifyCommand = Command.make("verify", {
  ...shaFlags,
  stage: Flag.Literals("stage", STAGES).pipe(
    Flag.withDescription("Run only the merge-state stage, or only the gates after it."),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription("Check the upstream merge without committing it."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const request = {
        shas: yield* requestedShas(flags),
        stage: Option.getOrUndefined(flags.stage),
      };
      yield* runWithSharedOptions((options) => verifyUpstreamSync(options, request));
    }),
  ),
);
