import type { Item, Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import { part, plural, T, useGT, useLocale, Var } from "gt-react";

import { Button } from "../../facade";
import { useGuardedCommand } from "../MergeActions";
import { closeReview, openReview, useMergeCommand } from "../mergeState";
import {
  mergeCounts,
  type ConflictSelection,
  type MergeCounts,
  type StageProps,
} from "../mergeView.logic";
import { Resolver } from "../resolver/Resolver";
import {
  ALL_ITEMS,
  isEditable,
  openPath,
  startedItems,
  unconfirmedItems,
  visibleItems,
  type Drafts,
  type ViewMode,
} from "../resolver/resolver.logic";
import { useDecideView, useResolver, type ResolverHandle } from "../resolver/useResolver";

function RunFacts({ run }: { readonly run: Run }) {
  const gt = useGT();
  const number = new Intl.NumberFormat(useLocale());
  const { files, noted, estimate } = run;
  const checked =
    files === undefined
      ? null
      : gt`${plural(
          { fileCount: files },
          {
            one: part`${{ fileLabel: number.format(files) }} file checked`,
            other: part`${{ fileLabel: number.format(files) }} files checked`,
          },
        )}`;
  const informational =
    noted === undefined
      ? null
      : gt`${plural(
          { notedCount: noted },
          {
            one: part`${{ notedLabel: number.format(noted) }} more change is noted for information`,
            other: part`${{ notedLabel: number.format(noted) }} more changes are noted for information`,
          },
        )}`;
  return (
    <div className="space-y-1 text-xs text-muted-foreground">
      <p>{[checked, informational].filter((fact) => fact !== null).join(" · ")}</p>
      {estimate === undefined ? null : (
        <p>
          {gt`The estimate of ${{ estimate: number.format(estimate) }} counted only files git cannot merge. The rules also list fork edits to check.`}
        </p>
      )}
    </div>
  );
}

// Set by "Keep deciding", so the stage it returns to takes the focus the review had.
let returningFromReview = false;

export function keepDeciding(): void {
  returningFromReview = true;
  closeReview();
}

function focusOnReturn(heading: HTMLHeadingElement | null): void {
  if (heading === null || !returningFromReview) return;
  returningFromReview = false;
  heading.focus();
}

/** Says which items the server still holds a decision for that the screen no longer shows. */
function UnconfirmedNote({
  items,
  onOpen,
}: {
  readonly items: ReadonlyArray<Item>;
  readonly onOpen: ((path: string) => void) | undefined;
}) {
  const number = new Intl.NumberFormat(useLocale());
  const [first] = items;
  if (first === undefined) return null;
  const shortened = "inline-block max-w-40 truncate align-bottom";
  const title =
    onOpen === undefined ? (
      <span className={shortened}>{first.title}</span>
    ) : (
      <button
        type="button"
        className={`${shortened} underline underline-offset-2`}
        onClick={() => onOpen(first.path)}
      >
        {first.title}
      </button>
    );
  return (
    <p role="status" className="min-w-0 text-xs text-warning-foreground">
      {items.length === 1 ? (
        <T>
          <Var>{title}</Var> is not finished. Use its lines or choose again.
        </T>
      ) : (
        <T>
          <Var>{title}</Var> and <Var>{number.format(items.length - 1)}</Var> more are not finished.
          Use their lines or choose again.
        </T>
      )}
    </p>
  );
}

/** Items started by hand that go to AI. One whose saved decision was emptied holds the run. */
export function goingToAi(items: ReadonlyArray<Item>, drafts: Drafts): Item[] {
  const held = new Set(unconfirmedItems(items, drafts).map((item) => item.path));
  return startedItems(items, drafts).filter((item) => !held.has(item.path));
}

/** Three lines of height, so a note appearing beside the primary button moves nothing below it. */
export function StatusLine({
  saving,
  items,
  onOpen,
}: {
  readonly saving: boolean;
  readonly items: ReadonlyArray<Item>;
  readonly onOpen?: (path: string) => void;
}) {
  return (
    <div className="flex h-12 min-w-48 flex-1 items-center justify-end gap-2 overflow-hidden @max-[560px]/merge:basis-full">
      <UnconfirmedNote items={items} onOpen={onOpen} />
      {saving ? (
        <p role="status" className="shrink-0 text-xs text-muted-foreground">
          <T>Saving your choices…</T>
        </p>
      ) : null}
    </div>
  );
}

function ViewSwitch({
  mode,
  onChange,
}: {
  readonly mode: ViewMode;
  readonly onChange: (mode: ViewMode) => void;
}) {
  const gt = useGT();
  const views: ReadonlyArray<{ readonly mode: ViewMode; readonly label: string }> = [
    { mode: "side-by-side", label: gt`Side by side` },
    { mode: "in-place", label: gt`In place` },
    { mode: "one-at-a-time", label: gt`One at a time` },
  ];
  return (
    <div
      role="group"
      aria-label={gt`Way of deciding`}
      className="flex flex-wrap gap-1 rounded-lg border p-0.5"
    >
      {views.map((view) => (
        <Button
          key={view.mode}
          size="xs"
          variant={view.mode === mode ? "outline" : "ghost-muted"}
          aria-pressed={view.mode === mode}
          onClick={() => onChange(view.mode)}
        >
          {view.label}
        </Button>
      ))}
    </div>
  );
}

function HandOver({
  run,
  counts,
  disabled,
}: {
  readonly run: Run;
  readonly counts: MergeCounts;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const number = new Intl.NumberFormat(useLocale());
  const { left, forAi } = counts;
  const leftLabel = number.format(left);
  const label =
    forAi === 0
      ? gt`${plural(
          { leftCount: left },
          {
            one: part`Hand ${{ leftLabel }} undecided item to AI`,
            other: part`Hand ${{ leftLabel }} undecided items to AI`,
          },
        )}`
      : gt`${plural(
          { leftCount: left },
          {
            one: part`Hand ${{ leftLabel }} item to AI`,
            other: part`Hand ${{ leftLabel }} items to AI`,
          },
        )}`;
  return (
    <Button disabled={disabled} onClick={() => openReview("handoff", run.runId)}>
      {label}
    </Button>
  );
}

function ContinueToChecks({
  run,
  view,
  resolver,
  blocked,
}: {
  readonly run: Run;
  readonly view: StageProps["view"];
  readonly resolver: ResolverHandle;
  readonly blocked: boolean;
}) {
  const gt = useGT();
  const command = useMergeCommand("continueToChecks");
  const guard = useGuardedCommand("continueToChecks", run);
  // A save refused on a locked item cannot be retried into place, so it does not hold the run.
  const unsaved = run.items.find(
    (item) => resolver.failureOf(item.path) !== null && isEditable(run, item),
  );
  const error = command.error?.input.runId === run.runId ? command.error.message : null;
  return (
    <div className="flex flex-col items-end gap-2 text-right">
      <p className="text-xs text-muted-foreground">
        <T>Your choices are locked once you continue.</T>
      </p>
      {unsaved === undefined ? null : (
        <p role="alert" className="text-xs text-destructive-foreground">
          {gt`${{ path: unsaved.path }} is not saved. Open it and try again.`}
        </p>
      )}
      {error === null ? null : (
        <p role="alert" className="text-xs text-destructive-foreground">
          {error}
        </p>
      )}
      <Button
        disabled={
          blocked ||
          view.reconnecting ||
          !guard.allowed ||
          guard.busy ||
          resolver.saving ||
          unsaved !== undefined
        }
        onClick={() => void guard.send({ runId: run.runId })}
      >
        <T>Continue to checks</T>
      </Button>
    </div>
  );
}

function DecidedProgress({ counts }: { readonly counts: MergeCounts }) {
  const gt = useGT();
  const number = new Intl.NumberFormat(useLocale());
  const { total, undecided } = counts;
  const decided = total - undecided;
  return (
    <div
      role="progressbar"
      aria-label={gt`Items decided`}
      aria-valuemin={0}
      aria-valuemax={total}
      aria-valuenow={decided}
      aria-valuetext={gt`${{ decided: number.format(decided) }} of ${{ total: number.format(total) }}`}
      className="h-2 overflow-hidden rounded-full bg-border"
    >
      <div
        className="h-full rounded-full bg-primary"
        style={{ width: `${total === 0 ? 0 : (decided / total) * 100}%` }}
      />
    </div>
  );
}

function UnfinishedNote({ count }: { readonly count: number }) {
  const gt = useGT();
  const number = new Intl.NumberFormat(useLocale());
  if (count === 0) return null;
  const startedLabel = number.format(count);
  return (
    <p role="status" className="rounded-lg border border-warning/32 p-3 text-sm">
      {gt`${plural(
        { startedCount: count },
        {
          one: part`${{ startedLabel }} item you started by hand is not finished. It goes to AI.`,
          other: part`${{ startedLabel }} items you started by hand are not finished. They go to AI.`,
        },
      )}`}
    </p>
  );
}

export function DecideStage({
  run,
  view,
  selectedPath,
  onSelectPath,
}: StageProps & ConflictSelection) {
  const resolver = useResolver(run);
  const { view: mode, setView, filter, setFilter } = useDecideView(run);
  const items = visibleItems(run);
  const unconfirmed = unconfirmedItems(items, resolver.drafts);
  const openItem = (next: string) => {
    setFilter(ALL_ITEMS);
    onSelectPath(next);
  };
  const path = openPath({ items, filter, drafts: resolver.drafts, view: mode, selectedPath });
  const counts = mergeCounts(run);
  // Touching the item that opened by itself keeps it open, so deciding it does not bring another in.
  const keepOpen = () => {
    if (path !== null && path !== selectedPath) onSelectPath(path);
  };

  return (
    <section className="space-y-4">
      <header className="space-y-2">
        <h1 ref={focusOnReturn} tabIndex={-1} className="text-lg font-semibold">
          <T>Your decisions</T>
        </h1>
        <RunFacts run={run} />
      </header>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <ViewSwitch mode={mode} onChange={setView} />
        <div className="flex flex-1 flex-wrap items-end justify-end gap-3">
          <StatusLine
            saving={view.screen === "self-decide" && resolver.saving}
            items={unconfirmed}
            onOpen={openItem}
          />
          {view.screen === "self-decide" ? (
            <ContinueToChecks
              run={run}
              view={view}
              resolver={resolver}
              blocked={unconfirmed.length > 0}
            />
          ) : (
            <HandOver
              run={run}
              counts={counts}
              disabled={!resolver.allowed || unconfirmed.length > 0}
            />
          )}
        </div>
      </div>
      <DecidedProgress counts={counts} />
      {path === null ? (
        <p className="text-sm text-muted-foreground">
          <T>Nothing matches these filters.</T>
        </p>
      ) : (
        <div onClickCapture={keepOpen} onChangeCapture={keepOpen}>
          <Resolver run={run} path={path} view={mode} filter={filter} onSelectPath={onSelectPath} />
        </div>
      )}
      {/* Below the resolver, so coming and going it moves no button under the pointer. */}
      <UnfinishedNote count={goingToAi(items, resolver.drafts).length} />
    </section>
  );
}

export function Banner(_props: StageProps) {
  return null;
}
