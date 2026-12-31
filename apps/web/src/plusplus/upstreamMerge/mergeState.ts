import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import {
  request,
  subscribeDynamicWithSession,
  type EnvironmentRpcInput,
  type RpcSession,
} from "@t3tools/client-runtime/rpc";
import {
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentSubscriptionAtomFamily,
  environmentConnectionAtom,
  environmentSessionGenerationAtom,
  isAtomCommandOutcomeUnknown,
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ScopedProjectRef } from "@t3tools/contracts";
import {
  applyChanged,
  MergeFailure,
  RunRevision,
  UPSTREAM_MERGE_WS_METHODS,
  type ItemContent,
  type ItemInput,
  type ProjectInput,
  type Run,
  type Snapshot,
  type StopOutput,
  type SubscriptionEvent,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { useGT } from "gt-react";
import { useContext } from "react";

import { appAtomRegistry, connectionAtomRuntime, useProjects } from "../facade";
import { pickUpstreamMergeProject } from "../upstreamRelease.logic";
import {
  canDiscardRun,
  mergeRunView,
  mergeView,
  type MergeSource,
  type MergeView,
  type Review,
} from "./mergeView.logic";

const LABEL = "environment-data:plusplus:upstream-merge";
const SNAPSHOT_DEADLINE = "30 seconds";
const NO_SNAPSHOT = "The server sent no merge after reconnecting.";
/** The reply was lost with the socket, so the server may have done it. */
export const OUTCOME_UNKNOWN = "outcome_unknown";

export type MergeCommandName = Exclude<
  keyof typeof UPSTREAM_MERGE_WS_METHODS,
  "subscribe" | "itemContent" | "stopOutput"
>;

type PayloadOf<Name extends MergeCommandName> = EnvironmentRpcInput<
  (typeof UPSTREAM_MERGE_WS_METHODS)[Name]
>;

export interface MergeCommand<Name extends MergeCommandName> {
  readonly allowed: boolean;
  readonly pending: boolean;
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly input: PayloadOf<Name>;
  } | null;
  /**
   * True on success. A call while the command is pending is dropped. A run command also reports the
   * revision it was answered with.
   */
  readonly run: (
    input: PayloadOf<Name>,
    onAnswered?: (revision: number) => void,
  ) => Promise<boolean>;
}

export interface MergeHandle {
  readonly projectRef: ScopedProjectRef | null;
  readonly source: MergeSource;
  readonly review: Review;
  readonly view: MergeView;
  readonly runView: MergeView | null;
}

interface CommandState {
  readonly pending: boolean;
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly input: unknown;
  } | null;
}

interface ReviewRequest {
  readonly review: Exclude<Review, null>;
  readonly runId: Run["runId"];
}

interface CommandTarget<Name extends MergeCommandName> {
  readonly name: Name;
  readonly environmentId: EnvironmentId;
  readonly onAnswered?: ((revision: number) => void) | undefined;
}

const RESTARTS: ReadonlySet<MergeCommandName> = new Set(["rebuild", "continueRun"]);

const IDLE_COMMAND: CommandState = { pending: false, error: null };

const isMergeFailure = Schema.is(MergeFailure);
const isRunRevision = Schema.is(RunRevision);

function errorMessage(result: Parameters<typeof squashAtomCommandFailure>[0]): string {
  const error = squashAtomCommandFailure(result);
  return error instanceof Error ? error.message : String(error);
}

function commandError(
  result: AtomCommandResult<unknown, unknown>,
  input: unknown,
): CommandState["error"] {
  if (!AsyncResult.isFailure(result)) return null;
  const error = squashAtomCommandFailure(result);
  const code = isMergeFailure(error) ? error.code : "operation_failed";
  return {
    code: isAtomCommandOutcomeUnknown(result) ? OUTCOME_UNKNOWN : code,
    message: errorMessage(result),
    input,
  };
}

/** The snapshot and the session that sent it, which tells an old one from a fresh one. */
interface Held {
  readonly session: RpcSession;
  readonly snapshot: Snapshot;
}

/** Null at a gap. A new session starts over with a snapshot. */
const nextHeld = (
  held: Held | null,
  [session, event]: readonly [RpcSession, SubscriptionEvent],
): Held | null => {
  if (event._tag === "snapshot") return { session, snapshot: event };
  if (held?.session !== session) return null;
  const snapshot = applyChanged(held.snapshot, event);
  return snapshot === null ? null : { session, snapshot };
};

/** Ends the stream at a gap and subscribes again, which starts with a fresh snapshot. */
const foldUntilGap = <E, R>(
  events: Stream.Stream<readonly [RpcSession, SubscriptionEvent], E, R>,
) =>
  events.pipe(
    Stream.mapAccum(
      () => null as Held | null,
      (current, event) => {
        const next = nextHeld(current, event);
        return [next, [next]] as const;
      },
    ),
    Stream.takeUntil((held) => held === null),
    Stream.filter((held) => held !== null),
    Stream.forever,
  );

/** The atoms over one runtime, so tests can put a fake environment under them. */
export function createUpstreamMergeAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
) {
  const subscription = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: `${LABEL}:subscribe`,
    subscribe: (input: ProjectInput) =>
      foldUntilGap(
        subscribeDynamicWithSession(UPSTREAM_MERGE_WS_METHODS.subscribe, () =>
          Effect.succeed(input),
        ),
      ),
  });
  const subscriptionFor = ({ environmentId, projectId }: ScopedProjectRef) =>
    subscription({ environmentId, input: { projectId } });

  // A server that takes the new session and never answers must not read as reconnecting for ever.
  // Every new session starts the wait again.
  const snapshotOverdue = Atom.family((environmentId: EnvironmentId) =>
    runtime.atom((get) => {
      get(environmentSessionGenerationAtom(runtime, environmentId));
      return Effect.sleep(SNAPSHOT_DEADLINE);
    }),
  );

  const projectSource = (ref: ScopedProjectRef) =>
    Atom.make((get): MergeSource => {
      const result = get(subscriptionFor(ref));
      if (AsyncResult.isFailure(result) && !result.waiting) {
        return { state: "failed", error: errorMessage(result) };
      }
      const held = Option.getOrNull(AsyncResult.value(result));
      if (held === null) return { state: "loading" };
      const { snapshot } = held;
      const connection = AsyncResult.getOrElse(
        get(environmentConnectionAtom(runtime, ref.environmentId)),
        () => null,
      );
      if (connection === null) return { state: "ready", snapshot, reconnecting: false };
      const [{ phase }, session] = connection;
      if (phase !== "connected") return { state: "ready", snapshot, reconnecting: true };
      if (Option.getOrNull(session) === held.session) {
        return { state: "ready", snapshot, reconnecting: false };
      }
      const overdue = get(snapshotOverdue(ref.environmentId));
      if (AsyncResult.isSuccess(overdue) && !overdue.waiting) {
        return { state: "failed", error: NO_SNAPSHOT };
      }
      return { state: "ready", snapshot, reconnecting: true };
    });
  const sourceKey = (ref: ScopedProjectRef) =>
    `${encodeURIComponent(ref.environmentId)}:${encodeURIComponent(ref.projectId)}`;
  const sources = Atom.family((key: string) => {
    const [environmentId, projectId] = key.split(":");
    return projectSource({
      environmentId: decodeURIComponent(environmentId ?? "") as EnvironmentId,
      projectId: decodeURIComponent(projectId ?? "") as ScopedProjectRef["projectId"],
    });
  });
  const unavailable = Atom.make((): MergeSource => ({ state: "unavailable" }));
  const source = (ref: ScopedProjectRef | null) =>
    ref === null ? unavailable : sources(sourceKey(ref));

  const command = <Name extends MergeCommandName>(name: Name) =>
    createEnvironmentRpcCommand(runtime, {
      label: `${LABEL}:${name}`,
      tag: UPSTREAM_MERGE_WS_METHODS[name],
    });
  const commands = {
    checkRelease: command("checkRelease"),
    setOffer: command("setOffer"),
    fixBlocker: command("fixBlocker"),
    cancelFix: command("cancelFix"),
    start: command("start"),
    decide: command("decide"),
    decideMany: command("decideMany"),
    finishItem: command("finishItem"),
    handToAi: command("handToAi"),
    answerRequest: command("answerRequest"),
    takeBack: command("takeBack"),
    continueToChecks: command("continueToChecks"),
    runChecks: command("runChecks"),
    saveFix: command("saveFix"),
    askAiToFix: command("askAiToFix"),
    commit: command("commit"),
    continueToShip: command("continueToShip"),
    push: command("push"),
    openPullRequest: command("openPullRequest"),
    mergeIntoMain: command("mergeIntoMain"),
    cancel: command("cancel"),
    continueRun: command("continueRun"),
    rebuild: command("rebuild"),
    discard: command("discard"),
    close: command("close"),
    markSeen: command("markSeen"),
  };
  const cachedCommand = <Name extends MergeCommandName>(name: Name) =>
    commands[name] as ReturnType<typeof command<Name>>;
  const review = Atom.make<ReviewRequest | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`${LABEL}:review`),
  );
  const reviewSelections = Atom.family((key: string) =>
    Atom.make((get): Review => {
      const requested = get(review);
      if (requested === null || key === "") return null;
      const current = get(sources(key));
      if (current.state !== "ready" || current.snapshot.run?.runId !== requested.runId) return null;
      // Kept, the question would come back by itself once the run allows it again.
      const { run } = current.snapshot;
      const lapsed = requested.review === "discard" ? !canDiscardRun(run) : run.step !== "decide";
      if (lapsed) {
        get.set(review, null);
        return null;
      }
      return requested.review;
    }),
  );

  // Shared by every mounted component, so the panel and the page agree on what is pending.
  const commandStates = Atom.family((_key: string) => Atom.make(IDLE_COMMAND).pipe(Atom.keepAlive));
  const commandState = (name: MergeCommandName, environmentId: EnvironmentId | null) =>
    commandStates(`${environmentId ?? ""}:${name}`);
  const pendingTargets = new Set<string>();
  const pendingCounts = new Map<string, number>();
  const commandErrors = new Map<string, Map<string, NonNullable<CommandState["error"]>>>();
  const newestError = (stateKey: string) => {
    let error: CommandState["error"] = null;
    for (const current of commandErrors.get(stateKey)?.values() ?? []) error = current;
    return error;
  };

  /** A restart can bring a run back to the step it left, which then says nothing about its errors. */
  const forgetErrors = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    runId: Run["runId"],
  ) => {
    for (const name of Object.keys(commands) as MergeCommandName[]) {
      const stateKey = `${environmentId}:${name}`;
      const errors = commandErrors.get(stateKey) ?? new Map();
      const old = [...errors].filter(([, { input }]) => input.runId === runId);
      for (const [targetKey] of old) errors.delete(targetKey);
      if (old.length === 0) continue;
      const error = newestError(stateKey);
      registry.update(commandState(name, environmentId), (state) => ({ ...state, error }));
    }
  };

  const run = async <Name extends MergeCommandName>(
    registry: AtomRegistry.AtomRegistry,
    { name, environmentId, onAnswered }: CommandTarget<Name>,
    input: PayloadOf<Name>,
  ): Promise<boolean> => {
    const stateKey = `${environmentId}:${name}`;
    const targetKey = "path" in input ? `${stateKey}:${input.runId}:${input.path}` : stateKey;
    if (pendingTargets.has(targetKey)) return false;
    pendingTargets.add(targetKey);
    pendingCounts.set(stateKey, (pendingCounts.get(stateKey) ?? 0) + 1);
    const state = commandState(name, environmentId);
    const stateErrors = commandErrors.get(stateKey) ?? new Map();
    commandErrors.set(stateKey, stateErrors);
    stateErrors.delete(targetKey);
    registry.set(state, { pending: true, error: newestError(stateKey) });
    const result = await runAtomCommand(registry, cachedCommand(name), { environmentId, input });
    pendingTargets.delete(targetKey);
    const pendingCount = (pendingCounts.get(stateKey) ?? 1) - 1;
    if (pendingCount === 0) pendingCounts.delete(stateKey);
    else pendingCounts.set(stateKey, pendingCount);
    const error = commandError(result, input);
    if (error === null) stateErrors.delete(targetKey);
    else stateErrors.set(targetKey, error);
    registry.set(state, { pending: pendingCount > 0, error: newestError(stateKey) });
    if (!AsyncResult.isSuccess(result)) return false;
    if (name === "start" || name === "discard" || name === "handToAi") registry.set(review, null);
    if (RESTARTS.has(name) && "runId" in input) forgetErrors(registry, environmentId, input.runId);
    if (isRunRevision(result.value)) onAnswered?.(result.value.revision);
    return true;
  };

  const stopOutput = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: `${LABEL}:stop-output`,
    tag: UPSTREAM_MERGE_WS_METHODS.stopOutput,
    staleTimeMs: 0,
  });

  // The project is in the input only to find the item whose revision refreshes the content.
  const itemContent = createEnvironmentQueryAtomFamily(runtime, {
    label: `${LABEL}:item-content`,
    staleTimeMs: 0,
    execute: ({ runId, path }: ItemInput & ProjectInput) =>
      request(UPSTREAM_MERGE_WS_METHODS.itemContent, { runId, path }),
    refreshTrigger: ({ environmentId, input: { projectId, path } }) =>
      Atom.make((get) => {
        const current = get(source({ environmentId, projectId }));
        if (current.state !== "ready") return null;
        return current.snapshot.run?.items.find((item) => item.path === path)?.revision;
      }),
  });

  return {
    source,
    reviewFor: (ref: ScopedProjectRef | null) =>
      reviewSelections(ref === null ? "" : sourceKey(ref)),
    retry: (registry: AtomRegistry.AtomRegistry, ref: ScopedProjectRef) => {
      registry.refresh(snapshotOverdue(ref.environmentId));
      registry.refresh(subscriptionFor(ref));
    },
    allowed: (name: MergeCommandName, environmentId: EnvironmentId | null) =>
      cachedCommand(name).permissionAtom(environmentId),
    review,
    commandState,
    run,
    stopOutput,
    itemContent,
  };
}

const mergeAtoms = createUpstreamMergeAtoms(connectionAtomRuntime);

const notAskedAtom = Atom.make(null);

function useMergeProject(): ScopedProjectRef | null {
  return pickUpstreamMergeProject(useProjects());
}

export function useMerge(): MergeHandle {
  const gt = useGT();
  const projectRef = useMergeProject();
  const loaded = useAtomValue(mergeAtoms.source(projectRef));
  const source: MergeSource =
    loaded.state === "failed" && loaded.error === NO_SNAPSHOT
      ? { state: "failed", error: gt`The server sent no merge after reconnecting.` }
      : loaded;
  const review = useAtomValue(mergeAtoms.reviewFor(projectRef));
  return {
    projectRef,
    source,
    review,
    view: mergeView(source, review, gt),
    runView: mergeRunView(source, review, gt),
  };
}

export function useMergeRetry(): () => void {
  const registry = useContext(RegistryContext);
  const projectRef = useMergeProject();
  return () => {
    if (projectRef !== null) mergeAtoms.retry(registry, projectRef);
  };
}

export function openReview(review: "handoff" | "discard", runId: Run["runId"]): void {
  appAtomRegistry.set(mergeAtoms.review, { review, runId });
}

export function closeReview(): void {
  appAtomRegistry.set(mergeAtoms.review, null);
}

export function useMergeCommand<Name extends MergeCommandName>(name: Name): MergeCommand<Name> {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const environmentId = useMergeProject()?.environmentId ?? null;
  const allowed = useAtomValue(mergeAtoms.allowed(name, environmentId));
  const state = useAtomValue(mergeAtoms.commandState(name, environmentId));
  const run: MergeCommand<Name>["run"] = (input, onAnswered) =>
    environmentId === null
      ? Promise.resolve(false)
      : mergeAtoms.run(registry, { name, environmentId, onAnswered }, input);
  return {
    allowed,
    pending: state.pending,
    error:
      state.error === null
        ? null
        : {
            ...state.error,
            message:
              state.error.code === OUTCOME_UNKNOWN
                ? gt`The answer was lost with the connection. The state is read again.`
                : state.error.message,
            input: state.error.input as PayloadOf<Name>,
          },
    run,
  };
}

export function useStopOutput(
  run: Run | null,
): AsyncResult.AsyncResult<StopOutput, unknown> | null {
  const environmentId = useMergeProject()?.environmentId;
  return useAtomValue<AsyncResult.AsyncResult<StopOutput, unknown> | null>(
    run === null || environmentId === undefined
      ? notAskedAtom
      : mergeAtoms.stopOutput({ environmentId, input: { runId: run.runId } }),
  );
}

export function useStopOutputRetry(run: Run | null): () => void {
  const registry = useContext(RegistryContext);
  const environmentId = useMergeProject()?.environmentId;
  const runId = run?.runId;
  return () => {
    if (environmentId === undefined || runId === undefined) return;
    registry.refresh(mergeAtoms.stopOutput({ environmentId, input: { runId } }));
  };
}

export function useItemContent(
  run: Run,
  path: string | null,
): AsyncResult.AsyncResult<ItemContent, unknown> | null {
  const environmentId = useMergeProject()?.environmentId;
  const { runId, projectId } = run;
  return useAtomValue<AsyncResult.AsyncResult<ItemContent, unknown> | null>(
    path === null || environmentId === undefined
      ? notAskedAtom
      : mergeAtoms.itemContent({ environmentId, input: { runId, projectId, path } }),
  );
}

/** A failed load is cached, so reading it again does not ask the server again. */
export function useItemContentRetry(run: Run, path: string): () => void {
  const registry = useContext(RegistryContext);
  const environmentId = useMergeProject()?.environmentId;
  const { runId, projectId } = run;
  return () => {
    if (environmentId === undefined) return;
    registry.refresh(mergeAtoms.itemContent({ environmentId, input: { runId, projectId, path } }));
  };
}
