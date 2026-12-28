import type { Item, Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import { Link } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { useRef, useState } from "react";

import { buildThreadRouteParams, Button } from "../../facade";
import { Badge } from "../../facade.upstreamMerge";
import {
  ActionErrors,
  CannotRetryNote,
  ContinueRunButton,
  RebuildButton,
  TakeBackButton,
  useContinueAccepted,
  type ActionProps,
} from "../MergeActions";
import { mergeItemCount } from "../mergeCopy";
import { useMerge, useStopOutput, useStopOutputRetry } from "../mergeState";
import { mergeCounts, type ConflictSelection, type StageProps } from "../mergeView.logic";
import { AnsweredRequests, RequestCard, useFocusFollows } from "../RequestCard";
import { ItemBadge } from "../resolver/ItemHeader";
import { Resolver } from "../resolver/Resolver";
import { ALL_ITEMS, choiceLabel, kindLabel, unconfirmedItems } from "../resolver/resolver.logic";
import { useDecideView, useResolver, type ResolverHandle } from "../resolver/useResolver";
import { ShareBar, StageCard, StageRow, StageRows, StageTitle } from "./StageParts";

const LAST_DECIDED_LIMIT = 5;

type AiStageProps = StageProps & ConflictSelection;

const fileName = (path: string) => path.split("/").at(-1) ?? path;

const openRequest = (run: Run) => run.ai?.requests.find((request) => request.answer === undefined);

const isYours = (item: Item) =>
  item.locked !== true &&
  (item.decision?.by === "you" || (item.decision === undefined && item.assigned === "you"));

function hasUnsavedText(resolver: ResolverHandle, path: string): boolean {
  const draft = resolver.drafts[path];
  if (resolver.failureOf(path) !== null) return true;
  if (draft === undefined) return false;
  return draft.text !== null || Object.values(draft.changes).some((edit) => edit.text !== null);
}

function ThreadLink({ run }: { readonly run: Run }) {
  const environmentId = useMerge().projectRef?.environmentId;
  if (environmentId === undefined || run.ai === undefined) return null;
  return (
    <Button
      variant="outline"
      size="xs"
      render={
        <Link
          to="/$environmentId/$threadId"
          params={buildThreadRouteParams({ environmentId, threadId: run.ai.threadId })}
        />
      }
    >
      <T>Open AI thread</T>
    </Button>
  );
}

function ProgressCard({ run, view }: StageProps) {
  const gt = useGT();
  const counts = mergeCounts(run);
  const forAi = counts.left - counts.waiting;
  const asked = openRequest(run) !== undefined;
  // An item the user decided but has not finished waits for them too.
  const onlyYoursLeft = forAi === 0 && run.items.some(isYours);
  const paused = asked || run.status === "stopped" || onlyYoursLeft;
  return (
    <StageCard title={paused ? gt`AI progress, paused` : gt`AI progress`}>
      <div className="min-w-0 space-y-3">
        <ThreadLink run={run} />
        {asked ? null : <p className="text-sm font-medium break-words">{view.countsLine}</p>}
        <ShareBar value={counts.ai} max={counts.ai + forAi} label={gt`AI's finished share`} />
        <StageRows>
          <StageRow
            state="done"
            label={gt`Read your saved choices`}
            detail={gt`${{ you: counts.you }} kept as you set them`}
          />
          {forAi === 0 ? null : (
            <StageRow
              state={paused ? "waiting" : "working"}
              label={gt`Decide the rest`}
              detail={gt`${{ ai: counts.ai }} by AI, ${{ forAi }} left for AI`}
            />
          )}
        </StageRows>
      </div>
    </StageCard>
  );
}

function lastDecided(run: Run): Item[] {
  const newestBy = (by: "ai" | "you") =>
    run.items
      .filter((item) => item.decision?.by === by)
      .toSorted((left, right) => (right.decision?.at ?? "").localeCompare(left.decision?.at ?? ""));
  return [...newestBy("ai"), ...newestBy("you")].slice(0, LAST_DECIDED_LIMIT);
}

function DecidedRow({ item }: { readonly item: Item }) {
  const gt = useGT();
  const by = item.decision?.by === "ai" ? "ai" : "you";
  const what = (by === "you" ? choiceLabel(item, gt) : null) ?? kindLabel(item.kind, gt);
  return (
    <li className="flex min-w-0 items-start gap-2 text-sm">
      <ItemBadge resolved={{ status: by, decidedChanges: 0, totalChanges: 0 }} />
      <div className="min-w-0 flex-1 break-words">
        <p className="font-medium">{item.title}</p>
        <p className="text-muted-foreground">{what}</p>
      </div>
      {item.locked === true ? <Badge variant="outline">{gt`Locked`}</Badge> : null}
    </li>
  );
}

function LastDecided({ run }: { readonly run: Run }) {
  const gt = useGT();
  const items = lastDecided(run);
  if (items.length === 0) return null;
  return (
    <StageCard title={gt`Last decided`}>
      <ul className="space-y-3">
        {items.map((item) => (
          <DecidedRow key={item.path} item={item} />
        ))}
      </ul>
    </StageCard>
  );
}

function ComesNext({ run }: { readonly run: Run }) {
  const gt = useGT();
  const counts = mergeCounts(run);
  const forAi = counts.left - counts.waiting;
  return (
    <StageCard title={gt`What comes next`}>
      <StageRows>
        {forAi === 0 ? null : (
          <StageRow
            state="waiting"
            label={gt`AI decides the ${{ items: mergeItemCount(forAi, gt) }} left for it`}
            detail={gt`It asks here if it has a question.`}
          />
        )}
        <StageRow
          state="waiting"
          label={gt`Checks run all at once`}
          detail={gt`Every failure shows together.`}
        />
        <StageRow
          state="waiting"
          label={gt`Merge commit, then push and PR`}
          detail={gt`Merge is offered once CI is green.`}
        />
      </StageRows>
    </StageCard>
  );
}

type YoursProps = AiStageProps & {
  readonly resolver: ResolverHandle;
  readonly items: ReadonlyArray<Item>;
};

/** Finishes through the resolver, which saves typed text first. */
function DoneButton({
  view,
  resolver,
  item,
}: Pick<YoursProps, "view" | "resolver"> & {
  readonly item: Item;
}) {
  const gt = useGT();
  const file = fileName(item.path);
  const unsaved = resolver.failureOf(item.path) !== null;
  const unfinished = unconfirmedItems([item], resolver.drafts).length > 0;
  return (
    <div className="space-y-2">
      {unsaved ? (
        <p role="alert" className="text-sm break-words text-destructive-foreground">
          {gt`${{ path: item.path }} is not saved. Open it and try again.`}
        </p>
      ) : null}
      <Button
        size="sm-multiline"
        disabled={
          !resolver.allowed ||
          view.reconnecting ||
          unsaved ||
          unfinished ||
          resolver.isFinishing(item.path)
        }
        onClick={(event) => {
          if (event.detail > 1) return;
          resolver.finish(item);
        }}
      >
        <span className="min-w-0 break-all">{gt`Done with ${{ file }}`}</span>
      </Button>
    </div>
  );
}

function Yours({ run, view, items, resolver, selectedPath, onSelectPath }: YoursProps) {
  const gt = useGT();
  const { view: mode } = useDecideView(run);
  const region = useRef<HTMLDivElement>(null);
  const open = items.find((item) => item.path === selectedPath) ?? items[0];
  const follow = useFocusFollows(open?.path, "[data-item-heading]");
  if (open === undefined) return null;
  const counts = mergeCounts(run);
  const aiHasWork = counts.left > counts.waiting;
  const undecided =
    open.decision === undefined ? open : items.find((item) => item.decision === undefined);
  const show = (path: string) => {
    onSelectPath(path);
    region.current?.focus();
  };
  // Touching the item that opened by itself keeps it open, so deciding it does not bring another in.
  const keepOpen = () => {
    if (open.path !== selectedPath) onSelectPath(open.path);
  };
  const primary = () => {
    if (view.screen !== "yours-to-decide" || aiHasWork) return null;
    if (undecided === undefined) {
      return <DoneButton key={open.path} view={view} resolver={resolver} item={open} />;
    }
    const file = fileName(undecided.path);
    return (
      <Button size="sm-multiline" onClick={() => show(undecided.path)}>
        <span className="min-w-0 break-all">{gt`Decide ${{ file }}`}</span>
      </Button>
    );
  };
  return (
    <div {...follow} className="min-w-0 space-y-4">
      {primary()}
      <StageCard title={gt`Yours to decide`}>
        <div className="min-w-0 space-y-3">
          <p className="text-sm">
            <T>You kept this one. Decide it before checks run.</T>
          </p>
          <ul className="space-y-1">
            {items.map((item) => (
              <li key={item.path}>
                <Button
                  variant="ghost"
                  size="sm-multiline"
                  aria-current={item.path === open.path ? "true" : undefined}
                  onClick={() => show(item.path)}
                >
                  <span className="min-w-0 break-all">{gt`Open ${{ path: item.path }}`}</span>
                </Button>
              </li>
            ))}
          </ul>
          <div
            ref={region}
            role="region"
            aria-label={open.path}
            tabIndex={-1}
            className="min-w-0"
            onClickCapture={keepOpen}
            onChangeCapture={keepOpen}
          >
            <Resolver
              run={run}
              path={open.path}
              // Stepping through a queue would leave the user's own items.
              view={mode === "one-at-a-time" ? "side-by-side" : mode}
              filter={ALL_ITEMS}
              onSelectPath={onSelectPath}
            />
          </div>
        </div>
      </StageCard>
    </div>
  );
}

function focusOnAttach(element: HTMLElement | null) {
  element?.focus();
}

function OutputContent({ run }: { readonly run: Run }) {
  const output = useStopOutput(run);
  const retry = useStopOutputRetry(run);
  if (output === null || AsyncResult.isInitial(output) || output.waiting) {
    return (
      <p role="status" className="text-sm text-muted-foreground italic">
        <T>Loading output…</T>
      </p>
    );
  }
  if (AsyncResult.isFailure(output)) {
    return (
      <div className="flex flex-wrap items-center gap-3">
        <p role="alert" className="text-sm text-destructive-foreground">
          <T>Could not read full output.</T>
        </p>
        <Button
          variant="outline"
          size="sm"
          onClick={(event) => {
            // The button gives way to the loading text, so the region keeps the focus.
            event.currentTarget.closest<HTMLElement>("[role=region]")?.focus();
            retry();
          }}
        >
          <T>Try again</T>
        </Button>
      </div>
    );
  }
  if (!AsyncResult.isSuccess(output)) return null;
  return (
    <div className="space-y-2">
      {output.value.truncated ? (
        <p className="text-xs text-muted-foreground italic">
          <T>Earlier output not shown</T>
        </p>
      ) : null}
      <pre className="max-h-96 overflow-auto rounded-lg border bg-muted/25 p-4 font-mono text-xs whitespace-pre-wrap">
        {output.value.text}
      </pre>
    </div>
  );
}

function StopLines({ lines }: { readonly lines: ReadonlyArray<string> }) {
  if (lines.length === 0) return null;
  return (
    <div className="space-y-2 rounded-lg border border-destructive/32 bg-destructive/4 p-4 font-mono text-sm break-words whitespace-pre-wrap">
      {lines.map((line, index) => (
        <div
          // oxlint-disable-next-line react/no-array-index-key -- stop lines keep their position and may repeat
          key={index}
          className={
            /^(fatal|error):/i.test(line)
              ? "font-semibold text-destructive-foreground"
              : "text-muted-foreground"
          }
        >
          {line}
        </div>
      ))}
    </div>
  );
}

/** What can be done once the turn has ended with items left. */
function StopActions(props: ActionProps) {
  const gt = useGT();
  const action = props.run.stop?.action;
  return (
    <div className="min-w-0 space-y-2">
      {action === "none" ? <CannotRetryNote view={props.view} /> : null}
      <div className="flex min-w-0 flex-wrap gap-2">
        {action === "retry" ? (
          <ContinueRunButton
            {...props}
            label={gt`Let AI continue`}
            pendingLabel={gt`Continuing…`}
          />
        ) : null}
        {action === "rebuild" ? <RebuildButton {...props} /> : null}
        {action === "none" ? <RebuildButton {...props} variant="outline" /> : null}
        <TakeBackButton {...props} variant="outline" />
      </div>
    </div>
  );
}

function Stopped({ run, view, resolver }: StageProps & { readonly resolver: ResolverHandle }) {
  const gt = useGT();
  const [showOutput, setShowOutput] = useState(false);
  const unsaved = run.items.find(
    (item) => item.locked !== true && hasUnsavedText(resolver, item.path),
  );
  return (
    <>
      <StageTitle heading={view.headline} />
      <StopLines lines={run.stop?.lines ?? []} />
      {unsaved === undefined ? null : (
        <p role="status" className="rounded-lg border border-warning/32 p-3 text-sm break-words">
          {gt`${{ path: unsaved.path }} has text that is not saved. It is kept here: check it if you take the items back.`}
        </p>
      )}
      <ActionErrors names={["continueRun", "takeBack", "rebuild"]} run={run} />
      <StopActions run={run} view={view} />
      {run.stop?.hasOutput && !showOutput ? (
        <Button variant="outline" size="sm" onClick={() => setShowOutput(true)}>
          <T>Show full output</T>
        </Button>
      ) : null}
      {showOutput ? (
        <div ref={focusOnAttach} tabIndex={-1} role="region" aria-label={gt`Full output`}>
          <OutputContent run={run} />
        </div>
      ) : null}
      <ProgressCard run={run} view={view} />
      <AnsweredRequests run={run} />
      <LastDecided run={run} />
    </>
  );
}

export function AiStage(props: AiStageProps) {
  const gt = useGT();
  const { run, view } = props;
  const resolver = useResolver(run);
  const resumed = useContinueAccepted(run);
  if (view.screen === "ai-stopped") {
    return (
      <section className="min-w-0 space-y-4">
        <Stopped run={run} view={view} resolver={resolver} />
      </section>
    );
  }
  // A refused save keeps its item here, so the typed text stays on screen.
  const yours = run.items.filter((item) => isYours(item) || resolver.failureOf(item.path) !== null);
  // AI asking about a failed check or CI is not working through the items.
  const onItems = run.ai === undefined || run.ai.purpose === "items";
  return (
    <section className="min-w-0 space-y-4">
      <StageTitle
        heading={view.tone === "waiting" ? gt`AI: waiting for you` : gt`AI: working on the rest`}
        text={
          resumed
            ? gt`Resumed from saved work. Nothing is redone.`
            : gt`Questions and reopen requests can be answered here.`
        }
      />
      {!onItems || openRequest(run) === undefined ? null : (
        <p className="text-sm font-medium break-words">{view.countsLine}</p>
      )}
      <RequestCard run={run} view={view} />
      {onItems ? <ProgressCard run={run} view={view} /> : null}
      {/* A choice taken back during a check or CI fix is decided here too. */}
      {onItems || view.screen === "yours-to-decide" ? (
        <Yours {...props} items={yours} resolver={resolver} />
      ) : null}
      <AnsweredRequests run={run} />
      <LastDecided run={run} />
      {onItems ? <ComesNext run={run} /> : null}
    </section>
  );
}

export function Banner(_props: StageProps) {
  return null;
}
