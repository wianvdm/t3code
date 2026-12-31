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
import * as Option from "effect/Option";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

import { ProjectionStoreV2, ThreadManagementService } from "../facade.ts";
import { GitVcsDriver, type ProcessRunner } from "../facade.server.ts";
import { readUserCommit } from "./commit.ts";
import { DecisionsModule, RunStore } from "./modules.ts";
import { headChangesStop, keepCommitLines } from "./outsideMerge.ts";
import { applyOutcome } from "./runMachine.ts";

export type WatchServices =
  | RunStore
  | DecisionsModule
  | ProjectionStoreV2
  | GitVcsDriver.GitVcsDriver
  | ProcessRunner.ProcessRunner
  | FileSystem.FileSystem
  | Path.Path;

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

export interface WatchMemory {
  readonly settledTurns: Map<string, string>;
}

const changeGuarded = Effect.fn("AiWatch.changeGuarded")(function* (
  run: Run,
  update: (current: Run) => Run,
) {
  const store = yield* RunStore;
  return yield* store.change(run.runId, {}, (current) =>
    current.step === run.step &&
    current.status === run.status &&
    current.ai?.state === run.ai?.state
      ? update(current)
      : current,
  );
});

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
  const now = DateTime.formatIso(yield* DateTime.now);
  return yield* changeGuarded(run, (current) =>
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
  const now = DateTime.formatIso(yield* DateTime.now);
  return yield* changeGuarded(run, (current) =>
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

/** Whether a turn runs in the merge's own thread. A thread now in another project is not it. */
export const isMergeTurnActive = Effect.fn("AiWatch.isMergeTurnActive")(function* (run: Run) {
  if (run.ai === undefined) return false;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const thread = yield* threads
    .getThreadShell(run.ai.threadId)
    .pipe(Effect.mapError(() => operationFailed("Could not read the AI thread.")));
  const isOwn = thread?.projectId === run.projectId && thread.deletedAt === null;
  return isOwn && isTurnActive(thread);
});

const checkUserCommit = Effect.fn("AiWatch.checkUserCommit")(function* (run: Run) {
  const refusal = yield* readUserCommit(run);
  if (refusal !== null) {
    return yield* new MergeFailure({
      code: "invalid_state",
      message: refusal.stopped.lines[0] ?? "The merge folder has a user's commit.",
    });
  }
});

/** Puts saved answers into effect that a cut-off did not apply. Idempotent. */
export const applyAnswers = Effect.fn("AiWatch.applyAnswers")(function* (run: Run) {
  const decisions = yield* DecisionsModule;
  let current = run;
  let checked = false;
  for (const request of run.ai?.requests ?? []) {
    const answer = request.answer;
    const reopen = request.kind === "reopen" && (answer?.value === "ai" || answer?.value === "me");
    const leave = request.kind === "question" && answer?.value === "leave-to-me";
    if (answer === undefined || (!reopen && !leave)) continue;
    const item = current.items.find((candidate) => candidate.path === request.path);
    if (item?.decision === undefined || item.decision.at >= answer.at) continue;
    const leaveAiDecision =
      run.ai?.purpose === "items" &&
      request.kind === "question" &&
      answer.value === "leave-to-me" &&
      item.decision.by === "ai";
    if (!checked) {
      checked = true;
      yield* checkUserCommit(run);
    }
    if (request.kind === "reopen" && answer.value === "ai") {
      current = yield* decisions.reopenForAi(current, request.path);
      continue;
    }
    if ((request.kind === "reopen" && answer.value === "me") || leaveAiDecision) {
      current = yield* decisions.reopenForUser(current, request.path);
    }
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

const closeThreadQuestions = Effect.fn("AiWatch.closeThreadQuestions")(function* (
  run: Run,
  thread: OrchestrationV2ThreadShell | null,
) {
  if (run.ai === undefined || thread === null || !hasOpenRequest(run)) return run;
  const projections = yield* ProjectionStoreV2;
  const records = yield* projections
    .getThreadRecords(thread.id, ["messages"])
    .pipe(Effect.mapError(() => operationFailed("Could not read the AI thread's messages.")));
  const answeredInThread = (askedAt: string) =>
    records.messages.some(
      (message) =>
        message.role === "user" &&
        message.createdBy === "user" &&
        !message.id.startsWith("upstream-merge:") &&
        DateTime.toEpochMillis(message.createdAt) > Date.parse(askedAt),
    );
  const requests = run.ai.requests.filter((request) => {
    if (request.kind !== "question" || request.answer !== undefined) return true;
    if (!answeredInThread(request.askedAt)) return true;
    if (run.ai?.purpose !== "items") return false;
    const item = run.items.find((candidate) => candidate.path === request.path);
    return item?.decision === undefined || item.decision.at <= request.askedAt;
  });
  if (requests.length === run.ai.requests.length) return run;
  const kept = new Set(requests.map((request) => request.id));
  return yield* changeGuarded(run, (current) => ({
    ...current,
    ai: {
      ...current.ai!,
      requests: current.ai!.requests.filter((request) => kept.has(request.id)),
    },
  }));
});

const finishStatus = (run: Run): Run["status"] =>
  run.status === "running" && run.checks.state !== "running" && run.step !== "commit"
    ? "waiting"
    : run.status;

const finishChecks = Effect.fn("AiWatch.finishChecks")(function* (run: Run) {
  if (run.ai?.state === "finished" && !hasOpenRequest(run)) return run;
  return yield* changeGuarded(run, (current) => ({
    ...current,
    status: finishStatus(current),
    ai: {
      ...current.ai!,
      state: "finished",
      requests: current.ai!.requests.filter((request) => request.answer !== undefined),
    },
  }));
});

const hasItemsForAi = (run: Run) =>
  run.items.some((item) => item.decision === undefined && item.assigned === "ai");

const hasItemsForUser = (run: Run) =>
  run.items.some(
    (item) => item.decision === undefined || (item.decision.by === "you" && item.locked !== true),
  );

export const settlePosition = Effect.fn("AiWatch.settlePosition")(function* (
  run: Run,
  thread: OrchestrationV2ThreadShell | null,
) {
  const checksDone =
    (run.ai?.purpose === "checks" && run.checks.state !== "failed") ||
    (run.ai?.purpose === "ci" && run.ship?.stage !== "ci-failed");
  if (checksDone) return yield* finishChecks(run);
  if (hasOpenRequest(run)) {
    const step = run.ai?.purpose === "items" ? "ai" : run.step;
    return yield* savePosition(run, "waiting", "waiting", step);
  }
  if (run.ai?.purpose !== "items") {
    if (thread === null || thread.status === "failed") {
      return yield* saveStop(run, stop(run, threadFailureLines(thread), "retry"));
    }
    return yield* savePosition(run, "finished", finishStatus(run), run.step);
  }
  if (hasItemsForAi(run)) {
    return yield* saveStop(run, stop(run, threadFailureLines(thread), "retry"));
  }
  if (hasItemsForUser(run)) return yield* savePosition(run, "waiting", "waiting", "ai");
  if (run.step !== "ai") return yield* savePosition(run, "finished", finishStatus(run), run.step);
  return yield* savePosition(run, "finished", "waiting", "checks");
});

const FOREIGN_COMMIT_LINE =
  "There is a commit in the merge folder that this merge did not make. If AI made it, it went against its rules.";

/** For a commit whose files cannot be compared with the user's choices, so nothing takes it over. */
const unreadCommitStop = Effect.fn("AiWatch.unreadCommitStop")(function* (
  run: Run,
  userStop: Stop,
  error: MergeFailure,
) {
  const sha = (yield* git(run, ["rev-parse", "--verify", "HEAD"])).stdout.trim();
  const lines = [
    FOREIGN_COMMIT_LINE,
    `The app could not read its files, so it cannot take it over: ${error.message}`,
    ...keepCommitLines(run, sha),
  ];
  return { ...userStop, lines };
});

const foreignCommitStop = Effect.fn("AiWatch.foreignCommitStop")(function* (
  run: Run,
  userStop: Stop,
) {
  const generic = { ...userStop, lines: [FOREIGN_COMMIT_LINE, ...userStop.lines] };
  return yield* headChangesStop(run).pipe(
    Effect.map((changed) => changed ?? generic),
    Effect.catchTags({ MergeFailure: (error) => unreadCommitStop(run, userStop, error) }),
  );
});

/** Applies answers, rejects forbidden Git changes, and reads the folder once. */
export const settleAnswers = Effect.fn("AiWatch.settleAnswers")(function* (
  run: Run,
  thread: OrchestrationV2ThreadShell | null,
) {
  const userCommit = yield* readUserCommit(run);
  if (userCommit !== null) {
    const stopped = yield* foreignCommitStop(run, userCommit.stopped);
    return { run: yield* saveStop(run, stopped), misused: true };
  }
  const answered = yield* applyAnswers(run);
  const expectedHead = answered.commit?.sha ?? answered.pins.baseSha;
  if (answered.commit === undefined) {
    const mergeHead = yield* git(answered, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]);
    if (mergeHead.exitCode !== 0) {
      return {
        run: yield* saveStop(answered, stop(answered, ["AI ended the merge."], "rebuild")),
        misused: true,
      };
    }
  }

  const remoteSha = yield* readRemoteSha(answered);
  const pushed = remoteSha !== null && (yield* isPushedByAi(answered, remoteSha, expectedHead));
  const decisions = yield* DecisionsModule;
  const settled = yield* closeThreadQuestions(yield* decisions.settleFromFolder(answered), thread);
  if (pushed && remoteSha !== null) {
    const lines = [
      `${answered.branch} is on origin, and this merge did not push it. AI may not push. If it holds nothing you need, delete it with: git push origin --delete ${answered.branch}`,
    ];
    return { run: yield* saveStop(settled, stop(settled, lines, "retry")), misused: true };
  }
  return { run: settled, misused: false };
});

/** Settles the folder and saves where the run stands now that no turn is active. */
const settleTurn = Effect.fn("AiWatch.settleTurn")(function* (
  run: Run,
  thread: OrchestrationV2ThreadShell | null,
) {
  const settled = yield* settleAnswers(run, thread);
  if (settled.misused) return settled.run;
  return yield* settlePosition(settled.run, thread);
});

/** Whether a commit appeared that no turn reports. A read that fails says nothing. */
const hasMovedHead = Effect.fn("AiWatch.hasMovedHead")(function* (run: Run) {
  const head = yield* git(run, ["rev-parse", "--verify", "HEAD"]).pipe(Effect.option);
  if (Option.isNone(head) || head.value.exitCode !== 0) return false;
  return head.value.stdout.trim() !== (run.commit?.sha ?? run.pins.baseSha);
});

const completionKey = (thread: OrchestrationV2ThreadShell | null) => {
  const completedAt = thread?.latestRunCompletedAt;
  if (completedAt == null) return undefined;
  return `${thread?.latestRunId ?? ""}:${DateTime.toEpochMillis(completedAt)}`;
};

export const watch = Effect.fn("AiWatch.watch")(function* (run: Run, memory: WatchMemory) {
  if (run.ai === undefined) return run;
  if (run.status === "running" && run.ai.state === "waiting") return run;
  const thread = yield* readThread(run.ai.threadId);
  if (isTurnActive(thread)) {
    const threadWork =
      run.ai.purpose === "items"
        ? run.step === "ai"
        : run.ai.purpose === "checks"
          ? run.checks.state === "failed"
          : run.ship?.stage === "ci-failed";
    if (!threadWork) return run;
    const waits =
      thread?.pendingRuntimeRequest != null && thread.pendingRuntimeRequest.blocking !== false;
    return yield* waits
      ? savePosition(run, "waiting", "waiting")
      : savePosition(run, "working", "running");
  }
  const key = completionKey(thread);
  const newCompletion = key !== undefined && memory.settledTurns.get(run.runId) !== key;
  // The take-over skips a waiting AI, so this is where a commit made while it waits is seen.
  if (run.ai.state === "waiting" && !newCompletion) {
    return (yield* hasMovedHead(run))
      ? yield* settleTurn(run, thread)
      : yield* settlePosition(run, thread);
  }
  if (run.ai.state !== "working" && !(run.ai.state === "waiting" && newCompletion)) return run;
  const settled = yield* settleTurn(run, thread);
  if (key !== undefined) memory.settledTurns.set(run.runId, key);
  return settled;
});
