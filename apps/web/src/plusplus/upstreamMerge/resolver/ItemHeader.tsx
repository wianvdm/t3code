import type { Item, Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import { useGT } from "gt-react";

import { Button, cn, Tooltip, TooltipPopup, TooltipTrigger } from "../../facade";
import { Badge } from "../../facade.upstreamMerge";
import {
  type ChoiceOption,
  hasTwoSides,
  isDeleted,
  isEditable,
  kindLabel,
  refusalText,
  type ResolvedItem,
  type Slot,
} from "./resolver.logic";
import { replacesStartedText } from "./ResultPane";
import type { ResolverHandle } from "./useResolver";

const PATH_LIMIT = 52;
const PATH_HEAD = 23;
const PATH_TAIL = 25;

const HELP_CLASS = "text-xs text-muted-foreground";
const WARNING_CLASS =
  "rounded-md border border-warning/50 bg-warning/8 px-2.5 py-1.5 text-xs text-warning-foreground";
const INFO_CLASS = "rounded-md border bg-info/8 px-2.5 py-2 text-xs text-info-foreground";

const KEY_OF: Readonly<Record<Slot, string>> = { upstream: "U", ours: "O", both: "B", ai: "A" };

function ItemPath({ path }: { readonly path: string }) {
  if (path.length <= PATH_LIMIT) {
    return <code className="min-w-0 break-all text-xs">{path}</code>;
  }
  const short = `${path.slice(0, PATH_HEAD)}…${path.slice(-PATH_TAIL)}`;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <code
            tabIndex={0}
            className="min-w-0 break-all rounded-sm text-xs focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
          />
        }
      >
        <span aria-hidden>{short}</span>
        <span className="sr-only">{path}</span>
      </TooltipTrigger>
      <TooltipPopup>{path}</TooltipPopup>
    </Tooltip>
  );
}

/** The changes the user locked in an item whose other changes are not theirs, or null. */
export function lockedChoicesText(item: Item, gt: ReturnType<typeof useGT>): string | null {
  const total = item.changes.length;
  const decided = item.changes.filter(
    (change) => change.locked === true && change.choice !== undefined,
  ).length;
  if (decided === 0 || decided === total) return null;
  return gt`${{ decided }} of ${{ total }} decided by you`;
}

type ItemBadgeProps = {
  readonly resolved: Pick<ResolvedItem, "status" | "decidedChanges" | "totalChanges">;
};

export function ItemBadge({ resolved }: ItemBadgeProps) {
  const gt = useGT();
  const { status, decidedChanges, totalChanges } = resolved;
  switch (status) {
    case "waiting":
      return <Badge variant="warning">{gt`Waiting for you`}</Badge>;
    case "started":
      return <Badge variant="warning">{gt`Started, not finished`}</Badge>;
    case "for-ai":
      return <Badge variant="outline">{gt`For AI`}</Badge>;
    case "partial":
      return (
        <Badge variant="warning">
          {gt`${{ decided: decidedChanges }} of ${{ total: totalChanges }} decided`}
        </Badge>
      );
    case "you":
      return <Badge variant="info">{gt({ context: "decided by the user" })`You`}</Badge>;
    case "ai":
      return <Badge variant="success">{gt`AI`}</Badge>;
    case "rule":
      return <Badge variant="secondary">{gt({ context: "decided by a rule" })`Rule`}</Badge>;
    case "undecided":
      return <Badge variant="secondary">{gt`Undecided`}</Badge>;
  }
}

type ItemHeaderProps = {
  readonly resolved: ResolvedItem;
  readonly position: { readonly index: number; readonly total: number };
};

export function ItemHeader({ resolved, position }: ItemHeaderProps) {
  const gt = useGT();
  const { item, decidedChanges, totalChanges } = resolved;
  const partlyDecided = resolved.decidedBy === null && totalChanges > 1 && decidedChanges > 0;
  const choicesMade =
    lockedChoicesText(item, gt) ??
    (partlyDecided
      ? gt`${{ decided: decidedChanges }} of ${{ total: totalChanges }} changes decided`
      : null);
  return (
    <header className="space-y-1">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
        {/* The views move focus here after a move the user starts. */}
        <h2
          tabIndex={-1}
          data-item-heading
          className="min-w-0 rounded-sm text-sm font-semibold wrap-anywhere focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
        >
          {item.title}
        </h2>
        <ItemPath path={item.path} />
        <span className={HELP_CLASS}>
          {kindLabel(item.kind, gt)} · {item.area}
        </span>
        <span className={HELP_CLASS}>
          {gt`${{ position: position.index }} of ${{ total: position.total }}`}
        </span>
        <span className="flex gap-1">
          <ItemBadge resolved={resolved} />
          {resolved.locked ? <Badge variant="outline">{gt`Locked`}</Badge> : null}
        </span>
      </div>
      <p className={HELP_CLASS}>{item.summary}</p>
      {choicesMade === null ? null : (
        <p className="text-xs text-warning-foreground">{choicesMade}</p>
      )}
    </header>
  );
}

type ItemResolution = ResolvedItem & { readonly tooLarge?: boolean };

function NoTwoSides({
  resolved,
  options,
}: {
  readonly resolved: ItemResolution;
  readonly options: ReadonlyArray<ChoiceOption>;
}) {
  const gt = useGT();
  const { item } = resolved;
  if (resolved.tooLarge === true) {
    return <p className={INFO_CLASS}>{gt`This file is too large to edit here.`}</p>;
  }
  if (hasTwoSides(item)) return null;
  const noRebuild = item.kind === "generated" && item.canRebuild !== true && !isDeleted(item);
  const offersAi = options.some((option) => option.choice === "ai");
  return (
    <p className={INFO_CLASS}>
      {noRebuild && offersAi
        ? gt`This file has no rebuild step. Merge it by hand or let AI merge it.`
        : gt`There are no two sides to pick from. Choose what should happen to this file.`}
    </p>
  );
}

/** The picked button's help, or the warning a choice carries before anything is picked. */
function ChoiceHelp({
  resolved,
  options,
}: {
  readonly resolved: ResolvedItem;
  readonly options: ReadonlyArray<ChoiceOption>;
}) {
  const gt = useGT();
  const picked = options.find((option) => option.slot === resolved.picked);
  if (picked !== undefined) {
    return <p className={picked.warning === null ? HELP_CLASS : WARNING_CLASS}>{picked.help}</p>;
  }
  if (resolved.picked === "custom") {
    return (
      <p className={HELP_CLASS}>
        {gt`Custom line selection. Edit the result or change the selected lines.`}
      </p>
    );
  }
  const skipping = options.find((option) => option.warning !== null);
  if (skipping === undefined) return null;
  return <p className={HELP_CLASS}>{`${skipping.label}: ${skipping.warning}`}</p>;
}

type ItemChoicesProps = {
  readonly run: Run;
  readonly resolved: ItemResolution;
  readonly options: ReadonlyArray<ChoiceOption>;
  readonly resolver: ResolverHandle;
  /** The choices that show their key. */
  readonly keyed: ReadonlyArray<Slot>;
  onChosen?(option: ChoiceOption): void;
};

export function ItemChoices(props: ItemChoicesProps) {
  const { run, resolved, options, resolver, keyed, onChosen } = props;
  const gt = useGT();
  const { item, totalChanges } = resolved;
  const editable = resolver.allowed && isEditable(run, item);
  const notPermitted = resolver.denied
    ? gt`You do not have permission to decide these items.`
    : null;
  // A whole choice would rewrite a change that is already locked.
  const wholeDisabled = !editable || item.changes.some((change) => change.locked);
  const refusal = refusalText(run, item, gt) ?? notPermitted;
  const partlyLocked = item.locked !== true && item.changes.some((change) => change.locked);
  const canFinish =
    editable && run.step === "ai" && resolved.decidedBy === "you" && !resolved.locked;
  return (
    <div className="space-y-2">
      <NoTwoSides resolved={resolved} options={options} />
      {totalChanges > 1 ? (
        <p className={HELP_CLASS}>
          {gt`These buttons decide all ${{ count: totalChanges }} changes in this file. Decide one change at a time below.`}
        </p>
      ) : null}
      {replacesStartedText({ run, resolved, resolver }) ? (
        <p className={HELP_CLASS}>{gt`Choosing here replaces the text you started below.`}</p>
      ) : null}
      <div className="flex flex-wrap gap-1.5">
        {options.map((option) => {
          const picked = resolved.picked === option.slot;
          const key = keyed.includes(option.slot) ? KEY_OF[option.slot] : null;
          return (
            <Button
              key={option.slot}
              size="sm"
              variant={picked ? "default" : "outline"}
              aria-pressed={picked}
              aria-keyshortcuts={key ?? undefined}
              title={option.help}
              disabled={wholeDisabled}
              onClick={() => {
                resolver.choose(item, option);
                onChosen?.(option);
              }}
            >
              {key === null ? null : (
                <span aria-hidden className={cn("font-mono", !picked && "text-muted-foreground")}>
                  {key}
                </span>
              )}
              {option.label}
            </Button>
          );
        })}
      </div>
      <ChoiceHelp resolved={resolved} options={options} />
      {refusal === null && partlyLocked ? (
        <p role="status" className={HELP_CLASS}>
          {gt`Your earlier changes are locked. Decide only the changes still undecided.`}
        </p>
      ) : null}
      {refusal === null ? null : (
        <p role="status" className={HELP_CLASS}>
          {refusal}
        </p>
      )}
      {canFinish ? (
        <Button
          size="sm"
          disabled={resolver.saving || resolver.isFinishing(item.path)}
          onClick={() => resolver.finish(item)}
        >
          {gt`Done with this item`}
        </Button>
      ) : null}
    </div>
  );
}
