import type { Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { useRef, type RefObject } from "react";

import { Button } from "../../facade";
import { Spinner } from "../../facade.upstreamMerge";
import { useItemContent, useItemContentRetry } from "../mergeState";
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
  /** The item a move inside the view asked for; its heading takes focus once it is on screen. */
  readonly focusTargetRef: RefObject<string | null>;
};

function LoadFailure({ onRetry }: { readonly onRetry: () => void }) {
  return (
    <div role="alert" className="space-y-2 rounded-md border border-destructive/40 p-3">
      <p className="text-sm text-destructive-foreground">
        <T>Could not load this item.</T>
      </p>
      <Button size="sm" variant="outline" onClick={onRetry}>
        <T>Try again</T>
      </Button>
    </div>
  );
}

function Content(input: ContentProps) {
  const { run, path, view, filter, resolver, onSelectPath, focusTargetRef } = input;
  const gt = useGT();
  const result = useItemContent(run, path);
  const retry = useItemContentRetry(run, path);
  const content = result === null ? null : Option.getOrNull(AsyncResult.value(result));
  const failed = result !== null && AsyncResult.isFailure(result) && !result.waiting;
  // The heading mounts with the content, which can arrive long after the move.
  const takeFocus = (node: HTMLDivElement | null) => {
    if (node === null || focusTargetRef.current !== path) return;
    focusTargetRef.current = null;
    node.querySelector<HTMLElement>("[data-item-heading]")?.focus();
  };
  if (content === null) {
    if (result === null || AsyncResult.isInitial(result) || result.waiting) {
      return (
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner size="sm" />
          <T>Loading this item…</T>
        </p>
      );
    }
    if (failed) return <LoadFailure onRetry={retry} />;
    return null;
  }
  const item = run.items.find((candidate) => candidate.path === path);
  if (item === undefined) return null;
  const resolved = {
    ...resolveItem({
      item,
      content,
      draft: resolver.drafts[path] ?? EMPTY_DRAFT,
    }),
    tooLarge: content.tooLarge,
  };
  // The server takes a file left for AI only while the user decides.
  const options = choiceOptions(item, content, gt).filter(
    (option) => option.choice !== "ai" || run.step === "decide",
  );
  const props: ViewProps = {
    run,
    resolved,
    content,
    options,
    position: { index: 1, total: 1 },
    resolver,
  };
  const items = visibleItems(run);
  const body = () => {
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
    const matching = shownItems({ items, filter, drafts: resolver.drafts, openPath: path });
    const index = matching.findIndex((candidate) => candidate.path === path);
    const position = { index: index + 1, total: matching.length };
    return view === "side-by-side" ? (
      <SideBySide {...props} position={position} />
    ) : (
      <InPlace {...props} position={position} />
    );
  };
  return (
    <div ref={takeFocus} className="space-y-4">
      {failed ? <LoadFailure onRetry={retry} /> : null}
      {body()}
    </div>
  );
}

export function Resolver({ run, path, view, filter, onSelectPath }: ResolverProps) {
  const resolver: ResolverHandle = useResolver(run);
  const focusTargetRef = useRef<string | null>(null);
  const selectFromView = (nextPath: string | null) => {
    focusTargetRef.current = nextPath === path ? null : nextPath;
    onSelectPath(nextPath);
  };
  return (
    <Content
      key={path}
      run={run}
      path={path}
      view={view}
      filter={filter}
      resolver={resolver}
      onSelectPath={selectFromView}
      focusTargetRef={focusTargetRef}
    />
  );
}
