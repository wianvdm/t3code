import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  CommandId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2ThreadShell,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import {
  buildUpstreamMergeAnswer,
  buildUpstreamMergePrompt,
  checksForAi,
  itemsForAi,
  rebuildFailure,
} from "@t3tools/plusplus/upstreamMergePrompt";
import {
  type AiPurpose,
  type Item,
  LEAVE_TO_ME,
  MergeFailure,
  type Request,
  type Run,
  type Step,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Struct from "effect/Struct";

import {
  ProjectService,
  ProjectionStore,
  ServerSettings,
  ThreadLaunchService,
  ThreadManagementService,
} from "../facade.ts";
import { GitVcsDriver, ProcessRunner } from "../facade.server.ts";
import {
  applyAnswers,
  isTurnActive,
  readThread,
  settleAnswers,
  settlePosition,
  watch as watchThread,
  type WatchMemory,
  type WatchServices,
} from "./aiWatch.ts";
import { readRawCommit } from "./checkList.ts";
import { hasConflictMarkers } from "./mergeResult.ts";
import { adoptAccepted, lockedStopSha } from "./outsideMerge.ts";
import { AiModule, type AgentRequest, DecisionsModule, RunStore } from "./modules.ts";
import { applyOutcome } from "./runMachine.ts";

const TURN_WAIT = "60 seconds";
/** A detach is queued work, so the turn ends a moment after it. */
const DETACH_WAIT = "10 seconds";
const POLL = Schedule.spaced("1 second");
const CHOOSE_MODEL = "Choose a model for the AI merge thread first.";
const SET_DEFAULT_MODEL =
  "Set a default model for this project in Settings first, then ask AI again.";
const HAND_OVER_AGAIN =
  "Press Decide the rest yourself, then hand the items over again with a model.";

const failure = (code: MergeFailure["code"], message: string) =>
  new MergeFailure({ code, message });
const invalid = (message: string) => failure("invalid_state", message);

const causeMessage = (cause: unknown): string => {
  if (typeof cause === "object" && cause !== null && "cause" in cause) {
    const nested = cause.cause;
    if (nested !== undefined && nested !== null) return causeMessage(nested);
  }
  if (cause instanceof Error) return cause.message;
  if (typeof cause === "object" && cause !== null && "message" in cause) {
    return String(cause.message);
  }
  return String(cause);
};

const threadFailure = (action: string) => (cause: unknown) =>
  failure("operation_failed", `${action}: ${causeMessage(cause)}`);
const isMissingProviderSession = (cause: unknown) =>
  causeMessage(cause).includes("does not belong to thread");

const wasPreviouslyRejected = (cause: unknown): boolean => {
  if (typeof cause !== "object" || cause === null) return false;
  if ("_tag" in cause && cause._tag === "OrchestratorCommandPreviouslyRejectedError") return true;
  return "cause" in cause && cause.cause !== undefined && wasPreviouslyRejected(cause.cause);
};

const isUndecided = (item: Item) => item.decision === undefined;
const isUserHeld = (item: Item) =>
  (isUndecided(item) && item.assigned === "you") ||
  (item.decision?.by === "you" && item.locked !== true);
const isOpen = (request: Request) => request.answer === undefined;

/** Where a run stands again once nothing is wrong with the merge folder after a foreign commit. */
const positionOf = (run: Run): Step => {
  if (run.ship?.stage === "ci-failed") return "ship";
  if (run.commit === undefined || run.checks.state !== "passed") return "checks";
  return run.ship === undefined ? "commit" : "ship";
};

/** Such a run has no file left for AI to resolve, so it goes on from its own state. */
const isPastItems = (run: Run) =>
  run.status === "stopped" &&
  run.step === "ai" &&
  (run.ai?.purpose !== "items" || run.commit !== undefined);

const timestamp = Effect.map(DateTime.now, DateTime.formatIso);

const make = Effect.gen(function* () {
  const store = yield* RunStore;
  const decisions = yield* DecisionsModule;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const watchMemory: WatchMemory = { settledTurns: new Map() };

  const withWatchServices = <A>(effect: Effect.Effect<A, MergeFailure, WatchServices>) =>
    effect.pipe(
      Effect.provideService(RunStore, store),
      Effect.provideService(DecisionsModule, decisions),
      Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
      Effect.provideService(GitVcsDriver.GitVcsDriver, git),
      Effect.provideService(ProcessRunner.ProcessRunner, processRunner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  const read = (threadId: ThreadId) =>
    readThread(threadId).pipe(
      Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
    );

  const requireInactive = Effect.fn("AiModule.requireInactive")(function* (run: Run) {
    if (run.ai === undefined) return null;
    const thread = yield* read(run.ai.threadId);
    if (isTurnActive(thread)) {
      return yield* invalid("Wait for AI's current turn to end before continuing the merge.");
    }
    return thread;
  });

  const projectDefaults = Effect.fn("AiModule.projectDefaults")(function* (
    run: Run,
    model: ModelSelection | undefined,
    missingModel: string,
  ) {
    const [current, shells] = yield* Effect.all([
      settings.getSettings.pipe(Effect.option),
      projects.listShells({ projectIds: [run.projectId] }).pipe(Effect.option),
    ]);
    if (Option.isNone(current)) {
      if (model === undefined) return yield* invalid(missingModel);
      return { modelSelection: model, runtimeMode: "approval-required" as const };
    }
    const project = Option.getOrElse(shells, () => []).find((shell) => shell.id === run.projectId);
    const resolved = resolveProjectSettings(current.value, run.projectId, project ?? null).settings;
    const modelSelection = model ?? resolved.defaultModelSelection ?? undefined;
    if (modelSelection === undefined) return yield* invalid(missingModel);
    const runtimeMode: RuntimeMode = resolved.defaultRuntimeMode ?? "approval-required";
    return { modelSelection, runtimeMode };
  });

  const unarchive = Effect.fn("AiModule.unarchive")(function* (run: Run, threadId: ThreadId) {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    yield* threads
      .dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make(`upstream-merge:unarchive:${threadId}:${run.revision}`),
        threadId,
      })
      .pipe(Effect.mapError(threadFailure("Could not reopen the archived AI thread")));
  });

  const send = Effect.fn("AiModule.send")(function* (input: {
    readonly run: Run;
    readonly threadId: ThreadId;
    readonly text: string;
    readonly key: string;
    readonly createdBy: "system" | "user";
    readonly model?: ModelSelection | undefined;
  }) {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const id = `upstream-merge:${input.key}`;
    yield* threads
      .sendToThread({
        projectId: input.run.projectId,
        commandId: CommandId.make(id),
        threadId: input.threadId,
        messageId: MessageId.make(id),
        text: input.text,
        attachments: [],
        mode: "auto",
        ...(input.model === undefined ? {} : { modelSelection: input.model }),
        createdBy: input.createdBy,
        creationSource: "server",
      })
      .pipe(Effect.mapError(threadFailure("Could not send a message to the AI thread")));
    return input.run;
  });

  const launch = Effect.fn("AiModule.launch")(function* (
    run: Run,
    threadId: ThreadId,
    defaults: { readonly modelSelection: ModelSelection; readonly runtimeMode: RuntimeMode },
  ) {
    const launches = yield* ThreadLaunchService.ThreadLaunchService;
    const base = `upstream-merge:launch:${threadId}`;
    const once = (commandId: string) =>
      launches.launch({
        commandId: CommandId.make(commandId),
        threadId,
        projectId: run.projectId,
        title: `AI work on ${run.tag}`,
        titleRenamed: true,
        modelSelection: defaults.modelSelection,
        runtimeMode: defaults.runtimeMode,
        interactionMode: "default",
        workspaceStrategy: {
          type: "existing_worktree",
          worktreePath: run.worktreePath,
          branch: run.branch,
        },
        initialMessage: {
          messageId: MessageId.make(`upstream-merge:first:${threadId}`),
          text: buildUpstreamMergePrompt(run, { continued: false }),
          attachments: [],
        },
        createdBy: "system",
        creationSource: "server",
      });
    yield* once(base).pipe(
      Effect.catchIf(wasPreviouslyRejected, () => once(`${base}:retry:${run.revision}`)),
      Effect.mapError(threadFailure("Could not start the AI merge thread")),
    );
    return run;
  });

  const restoreHandoff = Effect.fn("AiModule.restoreHandoff")(function* (
    run: Run,
    purpose: AiPurpose,
    continued: boolean,
  ) {
    if (purpose !== "items" || continued) return;
    yield* store
      .change(run.runId, {}, (current) => ({
        ...current,
        items: current.items.map((item) => {
          const original = run.items.find((candidate) => candidate.path === item.path);
          if (original === undefined || original.revision !== item.revision) return item;
          return {
            ...Struct.omit(item, ["assigned", "draft"]),
            ...(original.assigned === undefined ? {} : { assigned: original.assigned }),
            ...(original.draft === undefined ? {} : { draft: original.draft }),
          };
        }),
      }))
      .pipe(
        Effect.catch((error) =>
          Effect.logError("Could not restore the user's drafts after the AI handoff failed", error),
        ),
      );
  });

  const prepare = Effect.fn("AiModule.prepare")(function* (input: {
    readonly run: Run;
    readonly purpose: AiPurpose;
    readonly thread: OrchestrationV2ThreadShell | null;
    readonly model?: ModelSelection | undefined;
    readonly continued: boolean;
  }) {
    const { run, purpose, thread, model } = input;
    const deleted =
      run.ai !== undefined && thread === null
        ? yield* projections.findThread(run.ai.threadId).pipe(
            Effect.map((candidate) => candidate?.deletedAt != null),
            Effect.mapError(threadFailure("Could not check the saved AI thread")),
          )
        : false;
    const newThread = run.ai === undefined || deleted;
    const threadId = newThread ? ThreadId.make(yield* randomUuidV4) : run.ai.threadId;
    // Only a continued handoff of items has something to take back first.
    const chooseModel = input.continued ? `${CHOOSE_MODEL} ${HAND_OVER_AGAIN}` : CHOOSE_MODEL;
    // Only the handoff of items has a model picker.
    const missingModel = purpose === "items" ? chooseModel : SET_DEFAULT_MODEL;
    const defaults = thread === null ? yield* projectDefaults(run, model, missingModel) : undefined;
    const now = yield* timestamp;
    const saved = yield* store.change(run.runId, {}, (current) => {
      const requests = (current.ai?.requests ?? []).filter(
        (request) => input.continued || (!isOpen(request) && current.ai?.purpose === purpose),
      );
      const ai = { threadId, purpose, state: "working" as const, requests };
      const items =
        purpose === "items" && !input.continued
          ? current.items.map((item) =>
              isUndecided(item)
                ? { ...Struct.omit(item, ["draft"]), assigned: "ai" as const }
                : item,
            )
          : current.items;
      return applyOutcome(
        current,
        {
          next: purpose === "items" ? "ai" : current.step,
          status: "running",
          patch: { ai, items },
        },
        now,
      );
    });
    const handoff = Effect.gen(function* () {
      if (thread !== null && thread.archivedAt !== null) yield* unarchive(saved, threadId);
      if (thread === null) return yield* launch(saved, threadId, defaults!);
      return yield* send({
        run: saved,
        threadId,
        text: buildUpstreamMergePrompt(saved, { continued: input.continued }),
        key: `continue:${threadId}:${saved.revision}`,
        createdBy: "system",
        model,
      });
    });
    return yield* handoff.pipe(Effect.onError(() => restoreHandoff(run, purpose, input.continued)));
  });

  const start = Effect.fn("AiModule.start")(function* (
    run: Run,
    purpose: AiPurpose,
    model?: ModelSelection,
  ) {
    const checking =
      run.ai === undefined
        ? {
            ...run,
            ai: {
              threadId: ThreadId.make("pending"),
              purpose,
              state: "stopped" as const,
              requests: [],
            },
          }
        : { ...run, ai: { ...run.ai, purpose } };
    if (purpose !== "items" && checksForAi(checking).length === 0) {
      return yield* invalid("Only you can fix these checks.");
    }
    const thread = yield* requireInactive(run);
    return yield* prepare({
      run,
      purpose,
      thread,
      model,
      continued: false,
    });
  });

  const saveResumeFailure = Effect.fn("AiModule.saveResumeFailure")(function* (
    run: Run,
    error: MergeFailure,
  ) {
    const now = yield* timestamp;
    return yield* store.change(run.runId, {}, (current) =>
      applyOutcome(
        { ...current, ai: { ...current.ai!, state: "stopped" } },
        {
          stopped: {
            step: run.step,
            code: "ai",
            lines: [error.message],
            action: "retry",
            hasOutput: false,
          },
        },
        now,
      ),
    );
  });

  const acceptAdoption = Effect.fn("AiModule.acceptAdoption")(function* (run: Run) {
    const lockedSha = lockedStopSha(run.stop);
    if (run.status !== "stopped" || lockedSha === null) return null;
    const head = yield* git
      .execute({
        operation: "AiModule.acceptAdoption",
        cwd: run.worktreePath,
        args: ["rev-parse", "--verify", "HEAD"],
        allowNonZeroExit: true,
      })
      .pipe(Effect.mapError(threadFailure("Could not read the merge folder's HEAD")));
    if (head.exitCode !== 0) {
      return yield* failure("operation_failed", "Could not read the merge folder's HEAD.");
    }
    const sha = head.stdout.trim();
    if (sha !== lockedSha) return null;
    const committed = yield* readRawCommit(run.worktreePath, sha).pipe(
      Effect.provideService(GitVcsDriver.GitVcsDriver, git),
      Effect.mapError(threadFailure("Could not read the merge commit")),
    );
    if (committed.parents.length !== 2) return null;
    const tip = yield* git
      .execute({
        operation: "AiModule.acceptAdoption",
        cwd: run.worktreePath,
        args: ["rev-parse", "--verify", "--quiet", `refs/heads/${run.branch}`],
        allowNonZeroExit: true,
      })
      .pipe(Effect.mapError(threadFailure("Could not read the merge branch tip")));
    if (tip.exitCode !== 0 || tip.stdout.trim() !== sha) return null;
    const adopted = yield* adoptAccepted(run, {
      sha,
      tree: committed.tree,
      parents: [committed.parents[0]!, committed.parents[1]!],
    }).pipe(
      Effect.provideService(ProcessRunner.ProcessRunner, processRunner),
      Effect.provideService(RunStore, store),
      Effect.provideService(GitVcsDriver.GitVcsDriver, git),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    return adopted === run ? null : adopted;
  });

  const restoreStoppedPosition = Effect.fn("AiModule.restoreStoppedPosition")(function* (run: Run) {
    const now = yield* timestamp;
    const next = positionOf(run);
    return yield* store.change(run.runId, {}, (current) =>
      applyOutcome(
        {
          ...current,
          ai: {
            ...current.ai!,
            state: "finished",
            requests: current.ai!.requests.filter((request) => !isOpen(request)),
          },
        },
        { next, status: "waiting" },
        now,
      ),
    );
  });

  const resume = Effect.fn("AiModule.resume")(function* (run: Run) {
    if (run.ai === undefined) return yield* invalid("This merge has no AI thread to continue.");
    const thread = yield* read(run.ai.threadId);
    if (isTurnActive(thread)) {
      if (run.status !== "interrupted") {
        return yield* invalid("Wait for AI's current turn to end before continuing the merge.");
      }
      const applied = yield* withWatchServices(applyAnswers(run));
      const now = yield* timestamp;
      const adopted = yield* store.change(run.runId, {}, (current) =>
        applyOutcome(
          { ...current, ai: { ...current.ai!, state: "working" } },
          { next: applied.step, status: "running" },
          now,
        ),
      );
      const latest = thread?.latestUserMessageAt;
      const undelivered = adopted.ai!.requests.filter(
        (request) =>
          request.answer !== undefined &&
          (latest == null || Date.parse(request.answer.at) > DateTime.toEpochMillis(latest)),
      );
      // The turn runs either way; an answer that did not go out stays saved for the next continue.
      yield* Effect.forEach(undelivered, (request) =>
        send({
          run: adopted,
          threadId: adopted.ai!.threadId,
          text: buildUpstreamMergeAnswer(adopted, request),
          key: `answer:${adopted.ai!.threadId}:${request.id}`,
          createdBy: "user",
        }),
      ).pipe(
        Effect.catchTags({
          MergeFailure: (error) =>
            Effect.logError("Could not send a saved answer to the AI thread", error),
        }),
      );
      return adopted;
    }
    const accepted = yield* acceptAdoption(run);
    if (accepted !== null) return accepted;
    const settled = yield* withWatchServices(settleAnswers(run, thread)).pipe(
      Effect.catchTags({ MergeFailure: (error) => saveResumeFailure(run, error) }),
    );
    if (!("misused" in settled)) return settled;
    if (settled.misused) return settled.run;
    if (isPastItems(settled.run)) return yield* restoreStoppedPosition(settled.run);
    const purpose = settled.run.ai!.purpose;
    const remaining = purpose === "items" ? itemsForAi(settled.run) : checksForAi(settled.run);
    if (remaining.length === 0) {
      return yield* withWatchServices(settlePosition(settled.run, thread));
    }
    const allWaiting =
      purpose === "items" &&
      itemsForAi(settled.run).every((item) =>
        settled.run.ai!.requests.some((request) => request.path === item.path && isOpen(request)),
      );
    const answerUndelivered = settled.run.ai!.requests.some(
      (request) =>
        request.answer !== undefined &&
        (thread?.latestUserMessageAt == null ||
          Date.parse(request.answer.at) > DateTime.toEpochMillis(thread.latestUserMessageAt)),
    );
    if (allWaiting && !answerUndelivered) {
      return yield* withWatchServices(settlePosition(settled.run, thread));
    }
    return yield* prepare({
      run: settled.run,
      purpose,
      thread,
      continued: true,
    }).pipe(Effect.catchTags({ MergeFailure: (error) => saveResumeFailure(settled.run, error) }));
  });

  const answer = Effect.fn("AiModule.answer")(function* (run: Run, request: Request) {
    const answerValue = request.answer;
    if (run.ai === undefined || answerValue === undefined) {
      return yield* invalid("That question is not open.");
    }
    const now = yield* timestamp;
    const saved = yield* store.change(run.runId, {}, (current) => {
      const ai = current.ai!;
      const items = current.items.map((item) =>
        answerValue.value === LEAVE_TO_ME &&
        ai.purpose === "items" &&
        item.path === request.path &&
        isUndecided(item)
          ? { ...item, assigned: "you" as const }
          : item,
      );
      const requests = ai.requests.map((candidate) =>
        candidate.id === request.id ? { ...candidate, answer: answerValue } : candidate,
      );
      return applyOutcome(
        current,
        {
          next: current.step,
          status: "running",
          patch: { ai: { ...ai, state: "working", requests }, items },
        },
        now,
      );
    });
    const applied = yield* withWatchServices(applyAnswers(saved));
    const answered = applied.ai!.requests.find((candidate) => candidate.id === request.id)!;
    return yield* send({
      run: applied,
      threadId: applied.ai!.threadId,
      text: buildUpstreamMergeAnswer(applied, answered),
      key: `answer:${applied.ai!.threadId}:${request.id}`,
      createdBy: "user",
    });
  });

  const takeBack = Effect.fn("AiModule.takeBack")(function* (run: Run) {
    if (run.ai === undefined) return yield* invalid("This merge has no AI work to take back.");
    if (run.ai.purpose !== "items" || run.commit !== undefined) {
      return yield* invalid("AI has no files to hand back to you. Use the other button to go on.");
    }
    yield* requireInactive(run);
    const applied = yield* withWatchServices(applyAnswers(run));
    const now = yield* timestamp;
    return yield* store.change(applied.runId, {}, (current) => {
      const ai = current.ai!;
      const items = current.items.map((item) =>
        isUndecided(item) && item.assigned === "ai" ? Struct.omit(item, ["assigned"]) : item,
      );
      return applyOutcome(
        current,
        {
          next: "decide",
          status: "waiting",
          patch: {
            items,
            ai: {
              ...ai,
              state: "stopped",
              requests: ai.requests.filter((request) => !isOpen(request)),
            },
          },
        },
        now,
      );
    });
  });

  const saveStopped = Effect.fn("AiModule.saveStopped")(function* (run: Run) {
    const ai = run.ai;
    if (ai === undefined) return run;
    const unchanged =
      (ai.state === "stopped" || ai.state === "finished") && !ai.requests.some(isOpen);
    if (unchanged) return run;
    const now = yield* timestamp;
    return yield* store.change(run.runId, {}, (current) => {
      if (current.ai === undefined) return current;
      const currentAi = current.ai;
      const ai = {
        ...currentAi,
        state: currentAi.state === "finished" ? ("finished" as const) : ("stopped" as const),
        requests: currentAi.requests.filter((request) => !isOpen(request)),
      };
      const watched =
        (current.status === "running" || current.status === "waiting") &&
        (currentAi.state === "working" || currentAi.state === "waiting");
      if (!watched) return { ...current, ai };
      return applyOutcome(
        { ...current, ai },
        {
          stopped: {
            step: current.step,
            code: "ai",
            lines: [],
            action: "retry",
            hasOutput: false,
          },
        },
        now,
      );
    });
  });

  const stop = Effect.fn("AiModule.stop")(function* (run: Run) {
    if (run.ai === undefined) return run;
    const thread = yield* read(run.ai.threadId);
    if (thread === null) return yield* saveStopped(run);
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const callId = yield* randomUuidV4;
    const records = yield* threads
      .getThreadRecords(thread.id, ["runs", "providerSessions"])
      .pipe(Effect.mapError(threadFailure("Could not inspect the AI thread")));
    yield* Effect.forEach(
      records.runs.filter((candidate) => candidate.status === "queued"),
      (queued) =>
        threads
          .dispatch({
            type: "queued-run.cancel",
            commandId: CommandId.make(`upstream-merge:stop:${callId}:cancel:${queued.id}`),
            threadId: thread.id,
            runId: queued.id,
          })
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning(
                "Could not cancel the queued AI turn; detaching its sessions",
                cause,
              ),
            ),
          ),
      { discard: true },
    );
    yield* threads
      .interruptThread({
        projectId: thread.projectId,
        commandId: CommandId.make(`upstream-merge:stop:${callId}:interrupt`),
        threadId: thread.id,
        reason: "The upstream merge is being stopped.",
      })
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not interrupt the AI turn; detaching its sessions", cause),
        ),
      );

    const turnEndsWithin = (limit: Duration.Input) =>
      read(thread.id).pipe(
        Effect.map(isTurnActive),
        Effect.repeat({ schedule: POLL, while: (active) => active }),
        Effect.timeoutOption(limit),
        Effect.map(Option.isSome),
      );
    if (!(yield* turnEndsWithin(TURN_WAIT))) {
      yield* Effect.logWarning("The AI turn did not end in time; detaching its sessions");
    }
    const stopped = yield* saveStopped(run);

    const sessions = yield* threads
      .getThreadRecords(thread.id, ["providerSessions"])
      .pipe(Effect.mapError(threadFailure("Could not inspect AI provider sessions")));
    const errors = yield* Effect.forEach(sessions.providerSessions, (session) =>
      threads
        .dispatch({
          type: "provider-session.detach",
          commandId: CommandId.make(`upstream-merge:stop:${callId}:detach:${session.id}`),
          threadId: thread.id,
          providerSessionId: session.id,
          reason: "The upstream merge folder is being released.",
        })
        .pipe(
          Effect.as(null),
          Effect.catch((cause) =>
            isMissingProviderSession(cause)
              ? Effect.succeed(null)
              : Effect.succeed(
                  threadFailure(
                    "Could not detach an AI provider session; the merge folder is still in use",
                  )(cause),
                ),
          ),
        ),
    );
    const detachError = errors.find((error) => error !== null);
    if (detachError !== undefined) return yield* detachError;
    // A detach ends the background work of some providers only, and no subagent T3 Code started.
    if (!(yield* turnEndsWithin(DETACH_WAIT))) {
      return yield* failure(
        "operation_failed",
        "AI is still working after it was told to stop; the merge folder is still in use. Stop it in its thread, then try again. If it still counts as working, delete that thread, but not its worktree: that is the merge folder.",
      );
    }
    return stopped;
  });

  const archive = Effect.fn("AiModule.archive")(function* (run: Run) {
    if (run.ai === undefined) return run;
    const thread = yield* read(run.ai.threadId);
    if (thread === null || thread.archivedAt !== null) return run;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    yield* threads
      .dispatch({
        type: "thread.archive",
        commandId: CommandId.make(`upstream-merge:archive:${thread.id}:${yield* randomUuidV4}`),
        threadId: thread.id,
      })
      .pipe(Effect.mapError(threadFailure("Could not archive the AI thread")));
    return run;
  });

  const item = Effect.fn("AiModule.agent.item")(function* (run: Run, itemPath: string) {
    const found = run.items.find((candidate) => candidate.path === itemPath);
    if (found === undefined) return yield* invalid("This merge has no such item.");
    return { item: found, content: yield* decisions.content(run, itemPath) };
  });

  const requireInside = Effect.fn("AiModule.requireInside")(function* (
    run: Run,
    candidate: string,
  ) {
    const root = path.resolve(run.worktreePath);
    const relative = path.relative(root, path.resolve(root, candidate));
    const outside =
      candidate.length === 0 ||
      path.isAbsolute(candidate) ||
      path.isAbsolute(relative) ||
      relative.split(/[\\/]/u)[0] === "..";
    if (outside) return yield* invalid(`${candidate} is outside the merge folder.`);
  });

  const requireAgentOpen = (run: Run) => {
    if (run.ai === undefined) return invalid("This merge has no work for AI now.");
    if (
      run.ai.state === "stopped" ||
      run.ai.state === "finished" ||
      (run.ai.purpose === "items" && run.step !== "ai")
    ) {
      return invalid("The user took this work back.");
    }
    return null;
  };

  const stageResolved = Effect.fn("AiModule.stageResolved")(function* (run: Run, itemPath: string) {
    const listed = yield* git
      .execute({
        operation: "AiModule.stageResolved",
        cwd: run.worktreePath,
        args: ["--literal-pathspecs", "ls-files", "-s", "--", itemPath],
        allowNonZeroExit: true,
      })
      .pipe(Effect.mapError(threadFailure("Could not check the resolved path's index entry")));
    if (listed.exitCode !== 0) {
      return yield* failure(
        "operation_failed",
        listed.stderr.trim() || `Could not inspect ${itemPath} in the index.`,
      );
    }
    const exists = yield* fileSystem
      .exists(path.join(run.worktreePath, itemPath))
      .pipe(Effect.mapError(() => failure("operation_failed", `Could not inspect ${itemPath}.`)));
    if (listed.stdout.trim() === "" && !exists) return;
    const staged = yield* git
      .execute({
        operation: "AiModule.resolved",
        cwd: run.worktreePath,
        args: ["--literal-pathspecs", "add", "-A", "--", itemPath],
        allowNonZeroExit: true,
      })
      .pipe(Effect.mapError(threadFailure("Could not stage the resolved file")));
    if (staged.exitCode !== 0) {
      return yield* failure(
        "operation_failed",
        staged.stderr.trim() || `Could not stage ${itemPath}.`,
      );
    }
  });

  const resolved = Effect.fn("AiModule.agent.resolved")(function* (run: Run, itemPath: string) {
    const refused = requireAgentOpen(run);
    if (refused !== null) return yield* refused;
    const ai = run.ai!;
    const found = run.items.find((candidate) => candidate.path === itemPath);
    if (ai.purpose === "items") {
      if (found === undefined) return yield* invalid("This merge has no such item.");
      if (found.locked === true) {
        return yield* failure("locked", "This choice is locked. Ask to reopen it first.");
      }
      if (isUserHeld(found)) {
        return yield* invalid("The user already holds this item. Continue with another item.");
      }
    }
    yield* requireInside(run, itemPath);
    if (ai.purpose === "items") yield* stageResolved(run, itemPath);
    const startedAt = yield* timestamp;
    const settled = yield* decisions.settleFromFolder(run);
    if (ai.purpose !== "items") return settled;
    const after = settled.items.find((candidate) => candidate.path === itemPath);
    if (after?.decision !== undefined) return settled;
    // The app then put the file with markers back itself.
    const rebuild = after?.canRebuild === true ? rebuildFailure(settled, itemPath) : null;
    if (rebuild !== null && rebuild.at >= startedAt) return yield* invalid(rebuild.text);
    const bytes = yield* fileSystem
      .readFile(path.join(run.worktreePath, itemPath))
      .pipe(Effect.option);
    const marked = Option.exists(bytes, hasConflictMarkers);
    return yield* invalid(
      marked
        ? `${itemPath} still has conflict markers. Remove them and call resolved again.`
        : `${itemPath} is not an accepted result yet. Finish the file and call resolved again.`,
    );
  });

  const ask = Effect.fn("AiModule.agent.ask")(function* (run: Run, input: AgentRequest) {
    const refused = requireAgentOpen(run);
    if (refused !== null) return yield* refused;
    const ai = run.ai!;
    if (input.text.trim() === "") {
      return yield* invalid("Write a question that tells the user what you need.");
    }
    if (input.text.length > 2_000) {
      return yield* invalid("Shorten the question to 2,000 characters or fewer.");
    }
    if (input.options.some((option) => option.length > 200)) {
      return yield* invalid("Shorten each option to 200 characters or fewer.");
    }
    if (input.options.length > 4) {
      return yield* invalid("Give no more than 4 options, or ask without options.");
    }
    if (input.options.some((option) => option.trim() === "")) {
      return yield* invalid("Remove the empty option. Give 0 to 4 non-empty options.");
    }
    if (new Set(input.options.map((option) => option.trim())).size !== input.options.length) {
      return yield* invalid("Remove the duplicate option so each answer is distinct.");
    }
    if (input.options.some((option) => option.trim() === LEAVE_TO_ME)) {
      return yield* invalid(`Leave ${LEAVE_TO_ME} out of the options; the app offers it.`);
    }
    const found = run.items.find((candidate) => candidate.path === input.path);
    if (ai.purpose === "items") {
      if (found === undefined) return yield* invalid("This merge has no such item.");
      if (input.kind === "question" && found.locked === true) {
        return yield* failure("locked", "This choice is locked; use kind reopen instead.");
      }
      if (isUserHeld(found)) {
        return yield* invalid("The user already decides this item. Continue with another item.");
      }
      if (input.kind === "reopen" && found.locked !== true) {
        return yield* invalid("Only a locked choice can be reopened. Ask a question instead.");
      }
    } else if (input.kind === "reopen") {
      return yield* invalid("Change the file directly; the user asked for this fix, not a reopen.");
    }
    const duplicate = ai.requests.some(
      (request) => request.path === input.path && request.kind === input.kind && isOpen(request),
    );
    if (duplicate) return run;
    const askedAt = yield* timestamp;
    return yield* store.change(run.runId, {}, (current) => ({
      ...current,
      ai: {
        ...current.ai!,
        requests: [
          ...current.ai!.requests,
          {
            id: `request-${current.revision + 1}`,
            kind: input.kind,
            path: input.path,
            text: input.text,
            options: input.kind === "reopen" ? [] : input.options,
            askedAt,
          },
        ],
      },
    }));
  });

  const watch = Effect.fn("AiModule.watch")(function* (run: Run) {
    return yield* withWatchServices(watchThread(run, watchMemory));
  });

  return AiModule.of({
    start,
    resume,
    answer,
    takeBack,
    stop,
    archive,
    watch,
    agent: { item, resolved, ask },
  });
});

export const layer = Layer.effect(AiModule, make);
