import type { Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { Button } from "../../facade";
import { Spinner } from "../../facade.upstreamMerge";
import { useItemContent } from "../mergeState";
import { InPlace } from "./InPlace";
import { OneAtATime } from "./OneAtATime";
import {
  choiceOptions,
  EMPTY_DRAFT,
  queueItems,
  shownItems,
  resolveItem,
  visibleItems,
  type ConflictFilter,
  type ViewMode,
} from "./resolver.logic";
import { SideBySide, type ViewProps } from "./SideBySide";
import { useResolver, type ResolverHandle } from "./useResolver";

type ResolverProps = {
  readonly run: Run;
  readonly path: string;
  readonly view: ViewMode;
  readonly filter: ConflictFilter;
  readonly onSelectPath: (path: string | null) => void;
};

type ContentProps = Omit<ViewProps, "resolved" | "content" | "options" | "position"> & {
  readonly path: string;
  readonly view: ViewMode;
  readonly filter: ConflictFilter;
  readonly onSelectPath: (path: string | null) => void;
};

function Content({ run, path, view, filter, resolver, onSelectPath }: ContentProps) {
  const gt = useGT();
  const [loadPath, setLoadPath] = useState<string | null>(path);
  const result = useItemContent(run, loadPath);
  const content = result === null ? null : Option.getOrNull(AsyncResult.value(result));
  if (content === null) {
    if (result === null || AsyncResult.isInitial(result) || result.waiting) {
      return (
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner size="sm" />
          <T>Loading this item…</T>
        </p>
      );
    }
    if (AsyncResult.isFailure(result)) {
      return (
        <div role="alert" className="space-y-2 rounded-md border border-destructive/40 p-3">
          <p className="text-sm text-destructive-foreground">
            <T>Could not load this item.</T>
          </p>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              flushSync(() => setLoadPath(null));
              setLoadPath(path);
            }}
          >
            <T>Try again</T>
          </Button>
        </div>
      );
    }
    return null;
  }
  const item = run.items.find((candidate) => candidate.path === path);
  if (item === undefined) return null;
  const resolved = resolveItem({
    item,
    content,
    draft: resolver.drafts[path] ?? EMPTY_DRAFT,
  });
  const options = choiceOptions(item, content, gt);
  const props: ViewProps = {
    run,
    resolved,
    content,
    options,
    position: { index: 1, total: 1 },
    resolver,
  };
  const items = visibleItems(run);
  if (view === "one-at-a-time") {
    const queue = queueItems(items, filter);
    const index = queue.findIndex((candidate) => candidate.path === path);
    return (
      <OneAtATime
        {...props}
        position={{ index: index + 1, total: queue.length }}
        queue={queue}
        onSelectPath={onSelectPath}
      />
    );
  }
  const matching = shownItems({
    items,
    filter,
    drafts: resolver.drafts,
    openPath: path,
  });
  const index = matching.findIndex((candidate) => candidate.path === path);
  const position = { index: index + 1, total: matching.length };
  return view === "side-by-side" ? (
    <SideBySide {...props} position={position} />
  ) : (
    <InPlace {...props} position={position} />
  );
}

export function Resolver({ run, path, view, filter, onSelectPath }: ResolverProps) {
  const resolver: ResolverHandle = useResolver(run);
  const root = useRef<HTMLDivElement>(null);
  const focusAfterMove = useRef(false);
  const selectFromView = (nextPath: string | null) => {
    focusAfterMove.current = nextPath !== null && nextPath !== path;
    onSelectPath(nextPath);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves DOM focus only after navigation requested inside this view
  useEffect(() => {
    if (!focusAfterMove.current) return;
    const heading = root.current?.querySelector<HTMLElement>("[data-item-heading]");
    if (heading == null) return;
    focusAfterMove.current = false;
    heading.focus();
  });
  return (
    <div ref={root}>
      <Content
        key={path}
        run={run}
        path={path}
        view={view}
        filter={filter}
        resolver={resolver}
        onSelectPath={selectFromView}
      />
    </div>
  );
}
