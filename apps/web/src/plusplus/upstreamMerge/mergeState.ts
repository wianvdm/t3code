import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { request, type EnvironmentRpcInput } from "@t3tools/client-runtime/rpc";
import {
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
  environmentConnectionAtom,
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ScopedProjectRef } from "@t3tools/contracts";
import {
  applyChanged,
  MergeFailure,
  UPSTREAM_MERGE_WS_METHODS,
  type ItemContent,
  type ItemInput,
  type ProjectInput,
  type Run,
  type Snapshot,
  type StopOutput,
  type SubscriptionEvent,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { useGT } from "gt-react";
import { useContext, useSyncExternalStore } from "react";

import { appAtomRegistry, connectionAtomRuntime, useProjects } from "../facade";
import { pickForkProject } from "../upstreamRelease.logic";
import {
  mergeRunView,
  mergeView,
  type MergeSource,
  type MergeView,
  type Review,
} from "./mergeView.logic";

const PREVIEW_STORAGE_KEY = "t3code:upstream-merge-preview";
const LABEL = "environment-data:plusplus:upstream-merge";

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
  /** True on success. A call while the command is pending is dropped. */
  readonly run: (input: PayloadOf<Name>) => Promise<boolean>;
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
}

const IDLE_COMMAND: CommandState = { pending: false, error: null };

const isMergeFailure = Schema.is(MergeFailure);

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
  return {
    code: isMergeFailure(error) ? error.code : "operation_failed",
    message: errorMessage(result),
    input,
  };
}

/** Ends the stream at a gap and subscribes again, which starts with a fresh snapshot. */
const foldUntilGap = <E, R>(events: Stream.Stream<SubscriptionEvent, E, R>) =>
  events.pipe(
    Stream.mapAccum(
      () => null as Snapshot | null,
      (current, event) => {
        const next = event._tag === "snapshot" ? event : current && applyChanged(current, event);
        return [next, [next]] as const;
      },
    ),
    Stream.takeUntil((snapshot) => snapshot === null),
    Stream.filter((snapshot) => snapshot !== null),
    Stream.forever,
  );

/** The atoms over one runtime, so tests can put a fake environment under them. */
export function createUpstreamMergeAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
) {
  const subscription = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: `${LABEL}:subscribe`,
    tag: UPSTREAM_MERGE_WS_METHODS.subscribe,
    transform: foldUntilGap,
  });
  const subscriptionFor = ({ environmentId, projectId }: ScopedProjectRef) =>
    subscription({ environmentId, input: { projectId } });

  const projectSource = (ref: ScopedProjectRef) =>
    Atom.make((get): MergeSource => {
      const result = get(subscriptionFor(ref));
      if (AsyncResult.isFailure(result) && !result.waiting) {
        return { state: "failed", error: errorMessage(result) };
      }
      const snapshot = Option.getOrNull(AsyncResult.value(result));
      if (snapshot === null) return { state: "loading" };
      const connection = AsyncResult.getOrElse(
        get(environmentConnectionAtom(runtime, ref.environmentId)),
        () => null,
      );
      const reconnecting = connection !== null && connection[0].phase !== "connected";
      return { state: "ready", snapshot, reconnecting };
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
      return current.state === "ready" && current.snapshot.run?.runId === requested.runId
        ? requested.review
        : null;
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

  const run = async <Name extends MergeCommandName>(
    registry: AtomRegistry.AtomRegistry,
    { name, environmentId }: CommandTarget<Name>,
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
    const succeeded = AsyncResult.isSuccess(result);
    if (succeeded && (name === "start" || name === "discard" || name === "handToAi")) {
      registry.set(review, null);
    }
    return succeeded;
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
    retry: (registry: AtomRegistry.AtomRegistry, ref: ScopedProjectRef) =>
      registry.refresh(subscriptionFor(ref)),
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

function subscribeToStorage(onChange: () => void) {
  window.addEventListener("storage", onChange);
  return () => window.removeEventListener("storage", onChange);
}

export function useUpstreamMergePreview(): boolean {
  return useSyncExternalStore(
    subscribeToStorage,
    () => localStorage.getItem(PREVIEW_STORAGE_KEY) === "1",
  );
}

/** Null with the preview off, which keeps every atom below from sending an RPC. */
function useMergeProject(): ScopedProjectRef | null {
  const preview = useUpstreamMergePreview();
  const projects = useProjects();
  return preview ? pickForkProject(projects) : null;
}

export function useMerge(): MergeHandle {
  const gt = useGT();
  const projectRef = useMergeProject();
  const source = useAtomValue(mergeAtoms.source(projectRef));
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
  const registry = useContext(RegistryContext);
  const environmentId = useMergeProject()?.environmentId ?? null;
  const allowed = useAtomValue(mergeAtoms.allowed(name, environmentId));
  const state = useAtomValue(mergeAtoms.commandState(name, environmentId));
  const run = (input: PayloadOf<Name>) =>
    environmentId === null
      ? Promise.resolve(false)
      : mergeAtoms.run(registry, { name, environmentId }, input);
  return {
    allowed,
    pending: state.pending,
    error:
      state.error === null ? null : { ...state.error, input: state.error.input as PayloadOf<Name> },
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
