import { useAtomRefresh, useAtomSet, useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  createEnvironmentRpcQueryAtomFamily,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS, type EnvironmentId, type ModelSelection } from "@t3tools/contracts";
import type { Item, Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import { createModelSelection } from "@t3tools/shared/model";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import { resolveComposerProviderModelSelection } from "../../chat/composerProviderModelSelection";
import {
  Button,
  connectionAtomRuntime,
  EMPTY_SERVER_PROVIDERS,
  environmentCatalog,
  getCustomModelOptionsByInstance,
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  useAtomCommand,
  useEnvironmentSettings,
  useProject,
} from "../../facade";
import {
  environmentShell,
  getComposerPromptInjectionState,
  ProviderModelPicker,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../../facade.upstreamMerge";
import { useGuardedCommand } from "../MergeActions";
import { useMerge, useMergeCommand } from "../mergeState";
import { mergeCounts, type ConflictSelection, type StageProps } from "../mergeView.logic";
import {
  handoffTable,
  isEditable,
  kindLabel,
  skippedBreakdown,
  skippedTotals,
  unconfirmedItems,
  visibleItems,
} from "../resolver/resolver.logic";
import { useResolver } from "../resolver/useResolver";
import { goingToAi, keepDeciding, StatusLine } from "./DecideStage";

// Asked for when the review opens: the config stream reports no failure to show or retry.
const modelCatalog = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:plusplus:upstream-merge:handoff-models",
  tag: WS_METHODS.serverGetConfig,
  staleTimeMs: 0,
});

// Outlives the review, so Keep deciding does not silently drop back to the default model.
const pickedModels = Atom.family((_runId: string) =>
  Atom.make<ModelSelection | null>(null).pipe(Atom.keepAlive),
);

// A callback ref runs once, when the review opens, so keyboard and screen reader users start here.
const focusOnOpen = (heading: HTMLHeadingElement | null) => heading?.focus();

function causeText(cause: unknown, fallback: string): string {
  return cause instanceof Error ? cause.message : fallback;
}

function useHandoffModel(run: Run, environmentId: EnvironmentId) {
  const resolveMessage = useMessages();
  const query = modelCatalog({ environmentId, input: {} });
  const catalog = useAtomValue(query);
  const reloadCatalog = useAtomRefresh(query);
  const retryConnection = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });
  const shell = useAtomValue(environmentShell.stateValueAtom(environmentId));
  const projectError = Option.getOrNull(shell.error);
  const project = useProject(scopeProjectRef(environmentId, run.projectId));
  const settings = useEnvironmentSettings(environmentId);
  const picked = useAtomValue(pickedModels(run.runId));
  const providers = AsyncResult.isSuccess(catalog)
    ? catalog.value.providers
    : EMPTY_SERVER_PROVIDERS;
  const projectModel = resolveProjectSettings(settings, run.projectId, project).settings
    .defaultModelSelection;
  const resolved = resolveComposerProviderModelSelection({
    providerStatuses: providers,
    settings,
    activeProjectId: run.projectId,
    draftModelState:
      picked === null
        ? null
        : {
            activeProvider: picked.instanceId,
            modelSelectionByProvider: { [picked.instanceId]: picked },
            modelSelectionExplicit: true,
          },
    threadModelSelection: null,
    projectModelSelection: projectModel,
    promptInjectionState: getComposerPromptInjectionState(""),
    threadStarted: false,
    candidateInstanceIds: [projectModel?.instanceId],
    lockedProvider: null,
    lockedInstanceId: undefined,
  });

  const projectCause =
    projectError === null
      ? null
      : causeText(projectError.cause, resolveMessage(projectError.message));
  const catalogError = AsyncResult.isFailure(catalog) ? squashAtomCommandFailure(catalog) : null;
  const catalogCause = catalogError === null ? null : causeText(catalogError, String(catalogError));

  return {
    providers,
    settings,
    resolved,
    picked,
    hasProjectDefault: projectModel != null,
    projectCause,
    catalogCause,
    ready: projectCause === null && project !== null && AsyncResult.isSuccess(catalog),
    retry: () => {
      reloadCatalog();
      if (projectCause !== null) void retryConnection(environmentId);
    },
  };
}

type HandoffModel = ReturnType<typeof useHandoffModel>;

function LoadFailure({ model }: { readonly model: HandoffModel }) {
  return (
    <div role="alert" className="space-y-2 rounded-lg border border-destructive/32 p-3 text-sm">
      {model.projectCause === null ? null : (
        <div>
          <p className="font-medium">
            <T>Could not load the project list.</T>
          </p>
          <p className="text-destructive-foreground">{model.projectCause}</p>
        </div>
      )}
      {model.catalogCause === null ? null : (
        <div>
          <p className="font-medium">
            <T>Could not load the models.</T>
          </p>
          <p className="text-destructive-foreground">{model.catalogCause}</p>
        </div>
      )}
      <Button variant="outline" size="sm" onClick={model.retry}>
        <T>Try again</T>
      </Button>
    </div>
  );
}

function ModelOption({
  run,
  environmentId,
  model,
}: {
  readonly run: Run;
  readonly environmentId: EnvironmentId;
  readonly model: HandoffModel;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(model.picked !== null);
  const pick = useAtomSet(pickedModels(run.runId));
  const { resolved } = model;
  return (
    <div className="space-y-2">
      <Button variant="ghost" size="sm" aria-expanded={open} onClick={() => setOpen(!open)}>
        <T>More</T>
      </Button>
      {open ? (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span>
            <T>Model</T>
          </span>
          <ProviderModelPicker
            environmentId={environmentId}
            activeInstanceId={resolved.selectedInstanceId}
            model={resolved.selectedModel}
            lockedProvider={null}
            instanceEntries={resolved.providerInstanceEntries}
            modelOptionsByInstance={getCustomModelOptionsByInstance(
              model.settings,
              model.providers,
              resolved.selectedInstanceId,
              resolved.selectedModel,
            )}
            isComposerOwned={false}
            triggerAriaLabel={gt`Model`}
            triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
            onInstanceModelChange={(instanceId, slug) =>
              pick(createModelSelection(instanceId, slug))
            }
          />
        </div>
      ) : null}
    </div>
  );
}

function Stats({ run }: { readonly run: Run }) {
  const counts = mergeCounts(run);
  const stats = [
    { id: "you", value: counts.you, label: <T>your choices</T> },
    { id: "left", value: counts.left, label: <T>items AI gets</T> },
    {
      id: "skipped",
      value: skippedTotals(visibleItems(run)).files,
      label: <T>files with skipped upstream changes</T>,
    },
  ];
  return (
    <dl className="grid grid-cols-3 gap-2 text-xs">
      {stats.map((stat) => (
        <div key={stat.id} className="rounded-md border border-border p-2">
          <dt className="text-base leading-tight font-semibold">{stat.value}</dt>
          <dd className="text-muted-foreground">{stat.label}</dd>
        </div>
      ))}
    </dl>
  );
}

function KindTable({ items }: { readonly items: ReadonlyArray<Item> }) {
  const gt = useGT();
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>
            <T>Kind</T>
          </TableHead>
          <TableHead>
            <T>You</T>
          </TableHead>
          <TableHead>{gt`AI`}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {handoffTable(items).map((row) => (
          <TableRow key={row.kind}>
            <TableCell>{kindLabel(row.kind, gt)}</TableCell>
            <TableCell>{row.you}</TableCell>
            <TableCell>{row.ai}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function SkippedNote({ items }: { readonly items: ReadonlyArray<Item> }) {
  const gt = useGT();
  const totals = skippedTotals(items);
  if (totals.files === 0) return null;
  return (
    <div className="space-y-1 text-sm text-muted-foreground">
      <p>
        <T>
          Skipped upstream changes: <Var>{skippedBreakdown(totals, gt)}</Var>.
        </T>
      </p>
      <p>
        <T>
          Keep ours means your fork keeps its version. It is still one real git merge, so git
          records the whole release as merged and will not offer the skipped upstream change again.
        </T>
      </p>
    </div>
  );
}

function Unfinished({ items }: { readonly items: ReadonlyArray<Item> }) {
  const gt = useGT();
  if (items.length === 0) return null;
  const count = items.length;
  return (
    <div className="space-y-2 rounded-lg border border-warning/50 p-3 text-sm">
      <p className="font-medium">
        {gt`${plural(
          { count },
          {
            one: part`${{ count }} item you started by hand is not finished. It goes to AI.`,
            other: part`${{ count }} items you started by hand are not finished. They go to AI.`,
          },
        )}`}
      </p>
      <ul className="space-y-1">
        {items.map((item) => (
          <li key={item.path}>
            <p>{item.title}</p>
            <p className="font-mono text-xs break-all text-muted-foreground">{item.path}</p>
          </li>
        ))}
      </ul>
    </div>
  );
}

function PartlyDecided({ items }: { readonly items: ReadonlyArray<Item> }) {
  const gt = useGT();
  // The handoff locks every choice in an item that has no decision yet.
  const count = items.filter(
    (item) => item.decision === undefined && item.changes.some((change) => change.choice),
  ).length;
  if (count === 0) return null;
  return (
    <p className="text-sm text-muted-foreground">
      {gt`${plural(
        { count },
        {
          one: part`${{ count }} item is partly decided. It goes to AI with your changes locked.`,
          other: part`${{ count }} items are partly decided. They go to AI with your changes locked.`,
        },
      )}`}
    </p>
  );
}

function HandoffReview({
  run,
  view,
  environmentId,
}: {
  readonly run: Run;
  readonly view: StageProps["view"];
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const resolver = useResolver(run);
  const model = useHandoffModel(run, environmentId);
  const handToAi = useMergeCommand("handToAi");
  const guard = useGuardedCommand("handToAi", run);
  const [attempted, setAttempted] = useState(false);
  const items = visibleItems(run);
  // A save refused on a locked item cannot be retried into place, so it does not hold the handoff.
  const unsaved = run.items.find(
    (item) => resolver.failureOf(item.path) !== null && isEditable(run, item),
  );
  const saveFailure = unsaved === undefined ? null : resolver.failureOf(unsaved.path);
  const unconfirmed = unconfirmedItems(items, resolver.drafts);
  const loadFailed = model.projectCause !== null || model.catalogCause !== null;
  const count = mergeCounts(run).left;
  const canHandOver =
    !view.reconnecting &&
    guard.allowed &&
    !guard.busy &&
    model.ready &&
    !resolver.saving &&
    !saveFailure &&
    unconfirmed.length === 0;

  const hasShownModel =
    model.resolved.selectedProviderEntry != null && model.resolved.selectedModel !== "";
  const sendModel =
    model.picked !== null || (run.ai === undefined && !model.hasProjectDefault && hasShownModel);

  const handOver = () => {
    setAttempted(true);
    const { runId } = run;
    void guard.send(
      sendModel ? { runId, model: model.resolved.selectedModelSelection } : { runId },
    );
  };

  return (
    <section className="space-y-4">
      <div className="space-y-1">
        <h2 ref={focusOnOpen} tabIndex={-1} className="text-xl font-semibold">
          <T>Your decisions: hand the rest to AI</T>
        </h2>
        <p className="text-sm text-muted-foreground">
          <T>
            Your choices will be locked when AI starts. If one cannot work, it asks to reopen that
            one item. It never overrides.
          </T>
        </p>
      </div>
      <Stats run={run} />
      <KindTable items={items} />
      <SkippedNote items={items} />
      <Unfinished items={goingToAi(items, resolver.drafts)} />
      <PartlyDecided items={items} />
      {loadFailed ? <LoadFailure model={model} /> : null}
      {model.ready ? (
        <ModelOption run={run} environmentId={environmentId} model={model} />
      ) : loadFailed ? null : (
        <p role="status" className="text-sm text-muted-foreground">
          <T>Loading the models…</T>
        </p>
      )}
      {saveFailure ? (
        <div role="alert" className="text-sm text-destructive-foreground">
          <p>
            <T>Not every choice is saved. Keep deciding to send it again.</T>
          </p>
          <p>{saveFailure.message}</p>
        </div>
      ) : null}
      {attempted && handToAi.error?.input.runId === run.runId ? (
        <p role="alert" className="text-sm text-destructive-foreground">
          {handToAi.error.message}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button disabled={!canHandOver} onClick={handOver}>
          {gt`${plural(
            { count },
            {
              one: part`Hand ${{ count }} item to AI`,
              other: part`Hand ${{ count }} items to AI`,
            },
          )}`}
        </Button>
        <Button variant="outline" onClick={keepDeciding}>
          <T>Keep deciding</T>
        </Button>
        <StatusLine saving={resolver.saving} items={unconfirmed} />
      </div>
    </section>
  );
}

export function HandoffStage({ run, view }: StageProps & ConflictSelection) {
  const environmentId = useMerge().projectRef?.environmentId;
  if (environmentId === undefined) return null;
  return <HandoffReview run={run} view={view} environmentId={environmentId} />;
}

export function Banner(_props: StageProps & ConflictSelection) {
  return null;
}
