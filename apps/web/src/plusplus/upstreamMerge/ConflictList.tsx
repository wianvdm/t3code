import type { Item, ItemKind, Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import { msg, T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import { useState } from "react";

import { Button, cn, Tooltip, TooltipPopup, TooltipTrigger } from "../facade";
import { Badge } from "../facade.upstreamMerge";
import { useMerge } from "./mergeState";
import type { ConflictSelection } from "./mergeView.logic";
import { ItemBadge, lockedChoicesText } from "./resolver/ItemHeader";
import {
  ALL_ITEMS,
  bulkPaths,
  choiceOptions,
  choiceLabel,
  EMPTY_DRAFT,
  filterItems,
  kindLabel,
  kindOptions,
  openPath,
  resolveItem,
  shownItems,
  visibleItems,
  type ChoiceOption,
  type ConflictFilter,
} from "./resolver/resolver.logic";
import { useDecideView, useResolver } from "./resolver/useResolver";

const PATH_LIMIT = 52;
const PATH_TAIL = 10;
const STATUS_FILTERS = [
  ["all", msg("All")],
  ["undecided", msg("Undecided")],
  ["you", msg("You")],
  ["ai", msg("AI")],
] as const;
const ITEM_KINDS: ReadonlyArray<ItemKind> = [
  "both-changed",
  "needs-place",
  "upstream-deleted",
  "fork-test",
  "generated",
];

function FilterButton({
  active,
  label,
  onClick,
}: {
  readonly active: boolean;
  readonly label: string;
  readonly onClick: () => void;
}) {
  return (
    <Button
      size="xs-pill"
      variant={active ? "outline" : "ghost-muted"}
      aria-pressed={active}
      onClick={onClick}
    >
      {label}
    </Button>
  );
}

function StatusChipRow({
  filter,
  onChange,
}: {
  readonly filter: ConflictFilter;
  readonly onChange: (filter: ConflictFilter) => void;
}) {
  const m = useMessages();
  return (
    <div className="flex flex-wrap gap-1">
      {STATUS_FILTERS.map(([status, label]) => (
        <FilterButton
          key={status}
          active={filter.status === status}
          label={m(label)}
          onClick={() => onChange({ ...filter, status })}
        />
      ))}
    </div>
  );
}

function MoreFilters({
  items,
  filter,
  onChange,
}: {
  readonly items: ReadonlyArray<Item>;
  readonly filter: ConflictFilter;
  readonly onChange: (filter: ConflictFilter) => void;
}) {
  const gt = useGT();
  const areas = [...new Set(items.map((item) => item.area))];
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-1">
        <FilterButton
          active={filter.kind === null}
          label={gt`Any kind`}
          onClick={() => onChange({ ...filter, kind: null })}
        />
        {ITEM_KINDS.map((kind) => (
          <FilterButton
            key={kind}
            active={filter.kind === kind}
            label={kindLabel(kind, gt)}
            onClick={() => onChange({ ...filter, kind })}
          />
        ))}
      </div>
      <div className="flex flex-wrap gap-1">
        <FilterButton
          active={filter.area === null}
          label={gt`Any area`}
          onClick={() => onChange({ ...filter, area: null })}
        />
        {areas.map((area) => (
          <FilterButton
            key={area}
            active={filter.area === area}
            label={area}
            onClick={() => onChange({ ...filter, area })}
          />
        ))}
      </div>
    </div>
  );
}

function BulkActions({
  items,
  drafts,
  filter,
  options,
  allowed,
  onChoose,
}: {
  readonly items: ReadonlyArray<Item>;
  readonly drafts: Parameters<typeof bulkPaths>[0]["drafts"];
  readonly filter: ConflictFilter;
  readonly options: ReadonlyArray<ChoiceOption>;
  readonly allowed: boolean;
  readonly onChoose: (paths: string[], option: ChoiceOption) => void;
}) {
  const gt = useGT();
  const first = items[0];
  if (first === undefined) return null;
  const ai = choiceOptions(first, null, gt).find((option) => option.choice === "ai");
  if (ai === undefined) return null;
  const leavePaths = bulkPaths({ items, drafts, option: ai, scope: ALL_ITEMS });
  const bulk = options
    .map((option) => ({
      option,
      paths: bulkPaths({ items, drafts, option, scope: filter }),
    }))
    .filter(({ paths }) => paths.length > 0);
  return (
    <div className="space-y-2">
      <div>
        <Button
          size="xs"
          variant="outline"
          disabled={!allowed || leavePaths.length === 0}
          onClick={() => onChoose(leavePaths, ai)}
        >
          <T>Leave all for AI</T>
        </Button>
      </div>
      {filter.kind === null || bulk.length === 0 ? null : (
        <div className="flex flex-wrap items-center gap-1 text-xs">
          <span className="w-full text-muted-foreground">
            <T>All open items shown:</T>
          </span>
          {bulk.map(({ option, paths }) => (
            <Button
              key={option.slot}
              size="xs-multiline"
              variant="outline"
              title={option.help}
              disabled={!allowed}
              onClick={() => onChoose(paths, option)}
            >
              {option.label} ({paths.length})
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}

function Path({ path }: { readonly path: string }) {
  const characters = Array.from(path);
  // Only a long path is cut. A short one wraps, so a narrow list keeps its start.
  if (characters.length <= PATH_LIMIT) {
    return <span className="block font-mono text-xs break-all text-muted-foreground">{path}</span>;
  }
  const head = characters.slice(0, PATH_LIMIT - PATH_TAIL - 1).join("");
  const tail = characters.slice(-PATH_TAIL).join("");
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span className="flex min-w-0 max-w-full font-mono text-xs text-muted-foreground" />
        }
      >
        <span aria-hidden className="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
          {head}
        </span>
        <span aria-hidden className="shrink-0 whitespace-nowrap">
          …{tail}
        </span>
        <span className="sr-only">{path}</span>
      </TooltipTrigger>
      <TooltipPopup>{path}</TooltipPopup>
    </Tooltip>
  );
}

function ConflictRow({
  item,
  resolved,
  selected,
  peek,
  onActivate,
}: {
  readonly item: Item;
  readonly resolved: ReturnType<typeof resolveItem>;
  readonly selected: boolean;
  readonly peek: boolean | undefined;
  readonly onActivate: () => void;
}) {
  const gt = useGT();
  const lockedChoices = lockedChoicesText(item, gt);
  return (
    <button
      type="button"
      aria-current={selected ? "true" : undefined}
      aria-expanded={peek === undefined ? undefined : peek}
      className={cn(
        "flex w-full min-w-0 items-start justify-between gap-2 border-b px-2 py-2 text-left outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        selected && "bg-accent",
      )}
      onClick={onActivate}
    >
      <span className="min-w-0 flex-1">
        <span className="block truncate text-xs font-medium">{item.title}</span>
        <Path path={item.path} />
      </span>
      <span className="flex shrink-0 flex-col items-end gap-1">
        <Badge variant="secondary">{item.area}</Badge>
        <ItemBadge resolved={resolved} />
        {lockedChoices === null ? null : <Badge variant="info">{lockedChoices}</Badge>}
      </span>
    </button>
  );
}

function Peek({ item, onClose }: { readonly item: Item; readonly onClose: () => void }) {
  const gt = useGT();
  const decision = item.decision;
  const choice = choiceLabel(item, gt);
  const settled =
    decision?.by === "ai"
      ? gt`AI decided this item.`
      : choice === null
        ? (lockedChoicesText(item, gt) ?? gt`No choice yet.`)
        : gt`Choice: ${{ label: choice }}`;
  return (
    <div className="space-y-2 border-b bg-accent/50 p-2 text-xs">
      <p>{item.summary}</p>
      <p>
        {settled}
        {item.locked === true ? gt` Locked.` : null}
      </p>
      <Button size="xs" variant="ghost" onClick={onClose}>
        <T>Close</T>
      </Button>
    </div>
  );
}

export function ConflictList(props: ConflictSelection & { readonly run: Run }) {
  const { run, selectedPath, onSelectPath } = props;
  const gt = useGT();
  const { review } = useMerge();
  const { view, filter, setFilter } = useDecideView(run);
  const resolver = useResolver(run);
  const [more, setMore] = useState(false);
  const [peekPath, setPeekPath] = useState<string | null>(null);
  const items = visibleItems(run);
  const deciding = run.step === "decide" && review === null;
  // The stage opens an item by itself when none is selected.
  const openedPath = deciding
    ? openPath({ items, filter, drafts: resolver.drafts, view, selectedPath })
    : selectedPath;
  const rows = shownItems({ items, filter, drafts: resolver.drafts, openPath: openedPath });
  const bulkOptions =
    filter.kind === null
      ? []
      : kindOptions(items, filter.kind, gt).filter((option) => option.choice !== "ai");
  const activeFilters = [
    filter.kind === null ? null : kindLabel(filter.kind, gt),
    filter.area,
  ].filter((label) => label !== null);
  const changeFilter = (next: ConflictFilter) => {
    setFilter(next);
    const selected = items.find((item) => item.path === selectedPath);
    if (selected === undefined) return;
    if (filterItems([selected], next, resolver.drafts).length === 0) onSelectPath(null);
  };

  return (
    <div className="space-y-3">
      <div className="space-y-2 border-b pb-3">
        <div className="flex items-center gap-2">
          <span className="flex-1 text-xs text-muted-foreground">
            {gt`${{ shown: rows.length }} of ${{ total: items.length }} items`}
          </span>
          <Button
            size="xs"
            variant="ghost"
            aria-expanded={more}
            onClick={() => setMore((open) => !open)}
          >
            {more ? <ChevronUpIcon aria-hidden="true" /> : <ChevronDownIcon aria-hidden="true" />}
            {more ? <T>Fewer filters</T> : <T>More filters</T>}
          </Button>
        </div>
        <StatusChipRow filter={filter} onChange={changeFilter} />
        {more ? (
          <MoreFilters items={items} filter={filter} onChange={changeFilter} />
        ) : activeFilters.length === 0 ? null : (
          <p className="text-xs text-muted-foreground">{activeFilters.join(", ")}</p>
        )}
        {deciding && run.status === "waiting" ? (
          <BulkActions
            items={items}
            drafts={resolver.drafts}
            filter={filter}
            options={bulkOptions}
            allowed={resolver.allowed}
            onChoose={resolver.chooseMany}
          />
        ) : null}
      </div>

      {rows.length === 0 ? (
        <p role="status" className="rounded-md border border-dashed p-4 text-center text-xs">
          <T>Nothing matches these filters.</T>
        </p>
      ) : (
        <ul className="max-h-[60vh] overflow-y-auto rounded-md border">
          {rows.map((item) => {
            const resolved = resolveItem({
              item,
              content: null,
              draft: resolver.drafts[item.path] ?? EMPTY_DRAFT,
            });
            const peek = deciding ? undefined : peekPath === item.path;
            return (
              <li key={item.path}>
                <ConflictRow
                  item={item}
                  resolved={resolved}
                  selected={deciding ? openedPath === item.path : peek === true}
                  peek={peek}
                  onActivate={() => {
                    if (deciding) {
                      onSelectPath(item.path);
                      return;
                    }
                    setPeekPath((open) => (open === item.path ? null : item.path));
                  }}
                />
                {peek === true ? <Peek item={item} onClose={() => setPeekPath(null)} /> : null}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
