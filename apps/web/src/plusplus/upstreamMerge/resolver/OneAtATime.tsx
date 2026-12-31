import type { Item } from "@t3tools/contracts/plusplus/upstreamMerge";
import { T, useGT } from "gt-react";
import { useEffect } from "react";

import { Button } from "../../facade";
import { ItemChoices, ItemHeader } from "./ItemHeader";
import { FileText, HandEditors, ResultPane } from "./ResultPane";
import {
  ALL_ITEMS,
  bulkPaths,
  EMPTY_DRAFT,
  isDeleted,
  isEditable,
  kindLabel,
  nextUndecided,
  type ChoiceOption,
  type Slot,
} from "./resolver.logic";
import { OneSidedChange, type ViewProps } from "./SideBySide";

type OneAtATimeProps = ViewProps & {
  readonly queue: ReadonlyArray<Item>;
  readonly onSelectPath: (path: string | null) => void;
};

const KEY_OF: Readonly<Record<Slot, string>> = { upstream: "U", ours: "O", both: "B", ai: "A" };

function isTyping(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])") !==
      null
  );
}

/** Arrows scroll a focused code block. */
function inCodeBlock(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("[role='group'][tabindex='0']") !== null;
}

function overlayOpen(): boolean {
  return (
    document.querySelector(
      "[role='dialog'], [role='alertdialog'], [role='menu'], [data-slot$='-popup']:not([data-slot='tooltip-popup'])",
    ) !== null
  );
}

export function OneAtATime(props: OneAtATimeProps) {
  const { run, resolved, options, position, resolver, queue, onSelectPath } = props;
  const gt = useGT();
  const { item } = resolved;
  const path = item.path;
  const index = queue.findIndex((candidate) => candidate.path === path);
  const previous = index > 0 ? queue[index - 1] : undefined;
  const next = index >= 0 ? queue[index + 1] : undefined;
  const keyed = options.map((option) => option.slot);
  // A fork test offers "ours" only for its own unreadable file, never for similar items.
  const bulkOptions = options.filter(
    (option) =>
      option.slot !== "ai" &&
      option.choice !== "by-hand" &&
      !(item.kind === "fork-test" && option.choice === "ours"),
  );
  const scope = { ...ALL_ITEMS, kind: item.kind };
  const bulk = bulkOptions.map((option) => ({
    option,
    paths: bulkPaths({ items: run.items, drafts: resolver.drafts, option, scope }),
  }));
  const bulkCount = bulk[0]?.paths.length ?? 0;

  // Selecting even the current item pins it: an item that opened by itself would otherwise give way
  // to another once it is decided.
  const advance = (option: ChoiceOption) => {
    const drafts = {
      ...resolver.drafts,
      [path]: { ...EMPTY_DRAFT, picked: option.slot },
    };
    const nextPath = option.choice === "by-hand" ? null : nextUndecided({ queue, drafts, path });
    onSelectPath(nextPath ?? path);
  };
  const move = (target: Item | undefined) => {
    if (target !== undefined) onSelectPath(target.path);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the view's document-level keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        isTyping(event.target) ||
        overlayOpen()
      )
        return;
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        if (inCodeBlock(event.target)) return;
        event.preventDefault();
        move(event.key === "ArrowLeft" ? previous : next);
        return;
      }
      // A held key would decide the following items unseen.
      if (event.repeat) return;
      const slot = { u: "upstream", o: "ours", b: "both", a: "ai" }[event.key.toLowerCase()] as
        | ChoiceOption["slot"]
        | undefined;
      const option = options.find((candidate) => candidate.slot === slot);
      const disabled =
        !resolver.allowed ||
        !isEditable(run, item) ||
        resolved.changes.some((change) => change.locked);
      if (option === undefined || disabled) return;
      event.preventDefault();
      resolver.choose(item, option);
      advance(option);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [advance, move, next, options, previous, resolved.changes, resolver, run, item]);

  return (
    <div className="space-y-4">
      <p className="text-xs text-muted-foreground">
        <T>One conflict per screen, with keys. It moves on after each choice.</T>
      </p>
      <ItemHeader resolved={resolved} position={position} />
      <ItemChoices
        run={run}
        resolved={resolved}
        options={options}
        resolver={resolver}
        keyed={keyed}
        onChosen={advance}
      />
      {resolved.changes.map((change) => (
        <section key={change.id} className="space-y-2" aria-label={change.label}>
          <h3 className="text-sm font-medium wrap-anywhere">
            {change.label}{" "}
            <span className="text-muted-foreground">{gt`line ${{ line: change.line }}`}</span>
          </h3>
          <OneSidedChange resolved={resolved} change={change} />
          <ResultPane run={run} resolved={resolved} change={change} resolver={resolver} />
        </section>
      ))}
      {resolved.changes.length === 0 ? (
        <ResultPane run={run} resolved={resolved} change={null} resolver={resolver} />
      ) : null}
      <HandEditors run={run} resolved={resolved} resolver={resolver} />
      <FileText run={run} resolved={resolved} resolver={resolver} />
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={previous === undefined}
          onClick={() => move(previous)}
        >
          <T>Previous item</T>
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={next === undefined}
          onClick={() => move(next)}
        >
          <T>Next item</T>
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        {gt`Keys: ${{ keys: options.map((option) => `${KEY_OF[option.slot]} ${option.label.toLowerCase()}`).join(", ") }}, arrows move between items.`}
      </p>
      {!isDeleted(item) && bulk.length > 0 ? (
        <section
          aria-label={gt`Settle similar undecided items`}
          className="space-y-2 rounded-md border p-3"
        >
          <h3 className="text-sm font-semibold">
            <T>Settle similar undecided items</T>
          </h3>
          <p className="text-xs text-muted-foreground">
            {gt`${{ kind: kindLabel(item.kind, gt) }}: ${{ count: bulkCount }} undecided items can change. Decided items stay untouched.`}
          </p>
          <div className="flex flex-wrap gap-1.5">
            {bulk.map(({ option, paths }) => (
              <Button
                key={option.slot}
                size="sm"
                variant="outline"
                disabled={run.step !== "decide" || !resolver.allowed || paths.length === 0}
                onClick={() => resolver.chooseMany(paths, option)}
              >
                {option.label}
              </Button>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}
