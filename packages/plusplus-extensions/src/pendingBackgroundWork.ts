import type { OrchestrationV2Run, OrchestrationV2TurnItem } from "@t3tools/contracts";
import {
  derivePendingBackgroundWork,
  nativeTaskIdFromTurnItem,
  pendingBackgroundTurnItems,
  pendingTaskFromTurnItem,
  pullRequestWatchTasks,
  type PendingBackgroundWorkTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

// The web app reaches the sidecar reader through this module: it has no direct plusplus dependency.
export { readPendingBackgroundTaskStartedAt } from "@t3tools/plusplus/contracts";

type Input = Parameters<typeof derivePendingBackgroundWork>[0];

export type PendingBackgroundWorkTurnItem = Input["turnItems"][number] & {
  readonly startedAt?: OrchestrationV2TurnItem["startedAt"];
};

type PendingBackgroundWorkRun = NonNullable<Input["runs"]>[number] & {
  readonly queueHeld?: OrchestrationV2Run["queueHeld"];
};

const ACTIVE_RUN_STATUSES = new Set<OrchestrationV2Run["status"]>([
  "preparing",
  "starting",
  "running",
]);

// Mirrors latestUnheldRun on this narrowed run shape: the newest run not waiting in a held
// queue. Queue-held runs never outrank the run they wait behind as the thread's outcome.
function latestUnheldPendingBackgroundRun(
  runs: ReadonlyArray<PendingBackgroundWorkRun>,
): PendingBackgroundWorkRun | null {
  let latest: PendingBackgroundWorkRun | null = null;
  for (const run of runs) {
    if (run.status === "queued" && run.queueHeld === true) continue;
    if (latest === null || run.ordinal > latest.ordinal) latest = run;
  }
  return latest;
}

/** Candidate background turn items keyed by their provider-native roster task id. */
export function pendingBackgroundTurnItemsByTaskId<
  Item extends PendingBackgroundWorkTurnItem,
>(input: {
  readonly turnItems: ReadonlyArray<Item>;
  readonly runs?: ReadonlyArray<PendingBackgroundWorkRun>;
}): ReadonlyMap<string, Item> {
  const byTaskId = new Map<string, Item>();
  for (const item of pendingBackgroundTurnItems(input)) {
    byTaskId.set(nativeTaskIdFromTurnItem(item), item);
  }
  return byTaskId;
}

function collectRosterTasks(
  byTaskId: Map<string, PendingBackgroundWorkTask>,
  providerThreads: Input["providerThreads"],
  activeProviderThreadId: string | null | undefined,
): void {
  const threads =
    activeProviderThreadId === undefined || activeProviderThreadId === null
      ? providerThreads
      : providerThreads.filter((thread) => thread.id === activeProviderThreadId);

  for (const providerThread of threads) {
    for (const task of providerThread.pendingBackgroundTasks ?? []) {
      if (task.taskId.length === 0 || byTaskId.has(task.taskId)) {
        continue;
      }
      const { description: rawDescription, ...named } = task;
      const description = rawDescription?.trim();
      byTaskId.set(task.taskId, {
        ...named,
        ...(task.kind === "subagent"
          ? { providerInstanceId: providerThread.providerInstanceId }
          : {}),
        ...(description === undefined || description.length === 0 ? {} : { description }),
      });
    }
  }
}

/**
 * Ongoing work for the Processes panel, truthful through a follow-up foreground turn: the
 * provider roster is always authoritative, and a turn item is included unless an active run
 * owns it. Items an active run owns are foreground work unless the roster claims them, so
 * they never get promoted into background processes.
 */
export function deriveOngoingThreadBackgroundWork(input: {
  readonly providerThreads: Input["providerThreads"];
  readonly turnItems: ReadonlyArray<PendingBackgroundWorkTurnItem>;
  readonly activeProviderThreadId?: string | null;
  readonly runs?: ReadonlyArray<PendingBackgroundWorkRun>;
  readonly pullRequests?: Input["pullRequests"];
  /**
   * True while the owner of runless work — a provider-native thread's root turn — is active
   * or its state is unknown. Runless items are that turn's foreground work then, so item-only
   * inference is skipped; roster tasks stay authoritative either way.
   */
  readonly runlessOwnerActive?: boolean;
}): ReadonlyArray<PendingBackgroundWorkTask> {
  // A rolled-back latest run fails the whole provider-work gate, matching
  // derivePendingBackgroundWork: the roster is not run-tied and rollback removed the
  // interruption target, so any roster or inferred row would be a stale no-op. Pull request
  // watches stay independent monitors.
  if (latestUnheldPendingBackgroundRun(input.runs ?? [])?.status === "rolled_back") {
    return pullRequestWatchTasks(input.pullRequests);
  }

  const activeRunIds = new Set(
    (input.runs ?? [])
      .filter((run) => ACTIVE_RUN_STATUSES.has(run.status))
      .map((run) => String(run.id)),
  );

  const byTaskId = new Map<string, PendingBackgroundWorkTask>();
  collectRosterTasks(byTaskId, input.providerThreads, input.activeProviderThreadId);

  for (const item of pendingBackgroundTurnItems(input)) {
    const taskId = nativeTaskIdFromTurnItem(item);
    if (byTaskId.has(taskId)) {
      continue;
    }
    if (item.runId === undefined || item.runId === null) {
      if (input.runlessOwnerActive === true) {
        continue;
      }
    } else if (activeRunIds.has(String(item.runId))) {
      continue;
    }
    byTaskId.set(taskId, pendingTaskFromTurnItem(taskId, item));
  }

  for (const task of pullRequestWatchTasks(input.pullRequests)) byTaskId.set(task.taskId, task);

  return Array.from(byTaskId.values());
}
