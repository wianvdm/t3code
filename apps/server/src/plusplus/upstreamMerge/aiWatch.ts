import { type OrchestrationV2ThreadShell, type ThreadId } from "@t3tools/contracts";
import {
  type AiWork,
  MergeFailure,
  type Run,
  type Stop,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";

import { ProjectionStoreV2 } from "../facade.ts";
import { GitVcsDriver } from "../facade.server.ts";
import { DecisionsModule, RunStore } from "./modules.ts";
import { applyOutcome } from "./runMachine.ts";

export type WatchServices =
  | RunStore
  | DecisionsModule
  | ProjectionStoreV2
  | GitVcsDriver.GitVcsDriver;

const REMOTE_LOOKUP_TIMEOUT_MS = 30_000;
const NO_PROMPTS = { GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
const ACTIVE_STATUSES: ReadonlyArray<OrchestrationV2ThreadShell["status"]> = [
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
];

const operationFailed = (message: string) =>
  new MergeFailure({ code: "operation_failed", message });

const withAiState = (run: Run, state: AiWork["state"]): Run =>
  run.ai === undefined ? run : { ...run, ai: { ...run.ai, state } };

const stop = (run: Run, lines: ReadonlyArray<string>, action: Stop["action"]): Stop => ({
  step: run.step,
  code: "ai",
  lines: [...lines],
  action,
  hasOutput: false,
});

const saveStop = Effect.fn("AiWatch.saveStop")(function* (run: Run, stopped: Stop) {
  if (run.status === "stopped" && run.ai?.state === "stopped" && Equal.equals(run.stop, stopped)) {
    return run;
  }
  const store = yield* RunStore;
  const now = DateTime.formatIso(yield* DateTime.now);
  return yield* store.change(run.runId, {}, (current) =>
    applyOutcome(withAiState(current, "stopped"), { stopped }, now),
  );
});

const savePosition = Effect.fn("AiWatch.savePosition")(function* (
  run: Run,
  state: AiWork["state"],
  status: Run["status"],
  step = run.step,
) {
  if (run.step === step && run.status === status && run.ai?.state === state) return run;
  const store = yield* RunStore;
  const now = DateTime.formatIso(yield* DateTime.now);
  return yield* store.change(run.runId, {}, (current) =>
    applyOutcome(withAiState(current, state), { next: step, status }, now),
  );
});

/** Null when the thread does not exist or is deleted. */
export const readThread = Effect.fn("AiWatch.readThread")(function* (threadId: ThreadId) {
  const projections = yield* ProjectionStoreV2;
  const thread = yield* projections
    .getThreadShell(threadId)
    .pipe(Effect.mapError(() => operationFailed("Could not read the AI thread.")));
  return thread?.deletedAt == null ? thread : null;
});

/** A turn is active, or background work the agent waits on is still running. */
export const isTurnActive = (thread: OrchestrationV2ThreadShell | null): boolean =>
  thread !== null &&
  (thread.activeRunId !== null ||
    thread.activityRunStatus != null ||
    ACTIVE_STATUSES.includes(thread.status) ||
    backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []) ||
    (thread.runningSubagentCount ?? 0) > 0);

/** Puts saved answers into effect that a cut-off did not apply. Idempotent. */
export const applyAnswers = Effect.fn("AiWatch.applyAnswers")(function* (run: Run) {
  const decisions = yield* DecisionsModule;
  let current = run;
  for (const request of run.ai?.requests ?? []) {
    const answer = request.answer;
    if (request.kind !== "reopen" || (answer?.value !== "ai" && answer?.value !== "me")) continue;
    const item = current.items.find((candidate) => candidate.path === request.path);
    if (item?.decision === undefined || item.decision.at >= answer.at) continue;
    current = yield* answer.value === "ai"
      ? decisions.reopenForAi(current, request.path)
      : decisions.reopenForUser(current, request.path);
  }
  return current;
});

const git = Effect.fn("AiWatch.git")(function* (run: Run, args: ReadonlyArray<string>) {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  return yield* driver
    .execute({ operation: "AiWatch.git", cwd: run.worktreePath, args, allowNonZeroExit: true })
    .pipe(Effect.mapError(() => operationFailed("Could not read the merge folder's Git state.")));
});

const readRemoteSha = Effect.fn("AiWatch.readRemoteSha")(function* (run: Run) {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const lookup = driver.execute({
    operation: "AiWatch.readRemoteSha",
    cwd: run.worktreePath,
    args: ["ls-remote", "origin", `refs/heads/${run.branch}`],
    env: NO_PROMPTS,
    timeoutMs: REMOTE_LOOKUP_TIMEOUT_MS,
    allowNonZeroExit: true,
  });
  const result = yield* lookup.pipe(
    Effect.catch(() =>
      Effect.logWarning("Could not check the AI merge branch on origin").pipe(Effect.as(null)),
    ),
  );
  if (result === null) return null;
  if (result.exitCode !== 0) {
    yield* Effect.logWarning("Could not check the AI merge branch on origin");
    return null;
  }
  const sha = result.stdout.split(/\s+/u)[0];
  return sha === undefined || sha === "" ? null : sha;
});

const isPushedByAi = Effect.fn("AiWatch.isPushedByAi")(function* (
  run: Run,
  remoteSha: string,
  head: string,
) {
  if (remoteSha === run.ship?.pushedSha) return false;
  if (remoteSha === run.pins.baseSha || remoteSha === head) return true;
  const ancestry = yield* git(run, ["merge-base", "--is-ancestor", run.pins.baseSha, remoteSha]);
  return ancestry.exitCode === 0;
});

const threadFailureLines = (thread: OrchestrationV2ThreadShell | null) => {
  if (thread === null) return ["The AI thread was deleted."];
  if (thread.status !== "failed" || thread.lastError == null) return [];
  return thread.lastError.split(/\r?\n/u);
};

const hasOpenRequest = (run: Run) =>
  run.ai?.requests.some((request) => request.answer === undefined) === true;

const hasItemsForAi = (run: Run) =>
  run.items.some((item) => item.decision === undefined && item.assigned === "ai");

const hasItemsForUser = (run: Run) =>
  run.items.some(
    (item) => item.decision === undefined || (item.decision.by === "you" && item.locked !== true),
  );

const saveSettledPosition = Effect.fn("AiWatch.saveSettledPosition")(function* (
  run: Run,
  thread: OrchestrationV2ThreadShell | null,
) {
  if (hasOpenRequest(run)) {
    const step = run.ai?.purpose === "items" ? "ai" : run.step;
    return yield* savePosition(run, "waiting", "waiting", step);
  }
  if (run.ai?.purpose !== "items") {
    if (thread === null || thread.status === "failed") {
      return yield* saveStop(run, stop(run, threadFailureLines(thread), "retry"));
    }
    return yield* savePosition(run, "finished", run.status, run.step);
  }
  if (hasItemsForAi(run)) {
    return yield* saveStop(run, stop(run, threadFailureLines(thread), "retry"));
  }
  if (hasItemsForUser(run)) return yield* savePosition(run, "waiting", "waiting", "ai");
  return yield* savePosition(run, "finished", "waiting", "checks");
});

/** Applies answers, rejects forbidden Git changes, and reads the folder once. */
export const settleAnswers = Effect.fn("AiWatch.settleAnswers")(function* (run: Run) {
  const answered = yield* applyAnswers(run);
  const head = yield* git(answered, ["rev-parse", "--verify", "HEAD"]);
  const expectedHead = answered.commit?.sha ?? answered.pins.baseSha;
  if (head.exitCode !== 0) {
    return yield* operationFailed("Could not read the merge folder's HEAD.");
  }
  if (head.stdout.trim() !== expectedHead) {
    const lines = [
      "AI made a commit, which only you may do. Rebuild the merge; your choices are kept.",
    ];
    return yield* saveStop(answered, stop(answered, lines, "rebuild"));
  }
  if (answered.commit === undefined) {
    const mergeHead = yield* git(answered, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]);
    if (mergeHead.exitCode !== 0) {
      return yield* saveStop(answered, stop(answered, ["AI ended the merge."], "rebuild"));
    }
  }

  const remoteSha = yield* readRemoteSha(answered);
  const pushed =
    remoteSha !== null && (yield* isPushedByAi(answered, remoteSha, head.stdout.trim()));
  const decisions = yield* DecisionsModule;
  const settled = yield* decisions.settleFromFolder(answered);
  if (pushed && remoteSha !== null) {
    const lines = [
      `AI pushed ${answered.branch}, which only you may do. Delete it with: git push origin --delete ${answered.branch}`,
    ];
    return yield* saveStop(settled, stop(settled, lines, "retry"));
  }
  return settled;
});

/** Saves where a settled run stands now that no turn is active. */
export const settlePosition = Effect.fn("AiWatch.settlePosition")(function* (
  run: Run,
  thread: OrchestrationV2ThreadShell | null,
) {
  return yield* saveSettledPosition(run, thread);
});

/** Settles the folder and saves where the run stands now that no turn is active. */
export const settleTurn = Effect.fn("AiWatch.settleTurn")(function* (
  run: Run,
  thread: OrchestrationV2ThreadShell | null,
) {
  const settled = yield* settleAnswers(run);
  if (settled.status === "stopped") return settled;
  return yield* saveSettledPosition(settled, thread);
});

const turnEndedSince = (run: Run, thread: OrchestrationV2ThreadShell | null) => {
  const completedAt = thread?.latestRunCompletedAt;
  return completedAt != null && DateTime.toEpochMillis(completedAt) > Date.parse(run.updatedAt);
};

export const watch = Effect.fn("AiWatch.watch")(function* (run: Run) {
  if (run.ai === undefined) return run;
  const thread = yield* readThread(run.ai.threadId);
  if (isTurnActive(thread)) {
    const waits =
      thread?.pendingRuntimeRequest != null && thread.pendingRuntimeRequest.blocking !== false;
    return yield* waits
      ? savePosition(run, "waiting", "waiting")
      : savePosition(run, "working", "running");
  }
  if (run.ai.state === "working" || (run.ai.state === "waiting" && turnEndedSince(run, thread))) {
    return yield* settleTurn(run, thread);
  }
  return yield* saveSettledPosition(run, thread);
});
