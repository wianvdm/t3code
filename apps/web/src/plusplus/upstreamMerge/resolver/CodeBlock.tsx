// Built on the shared highlighter: `@pierre/diffs` resolves a conflict only as a whole and selects
// one contiguous range, so it cannot offer a checkbox per line.
import { getFiletypeFromFileName } from "@pierre/diffs";
import { Fragment, Suspense, use, useState } from "react";

import { cn } from "../../facade";
import {
  Checkbox,
  getSyntaxHighlighterPromise,
  RenderErrorBoundary,
  useDiffThemeName,
  useTheme,
} from "../../facade.upstreamMerge";

type CodeTone = "context" | "upstream" | "ours";

export type CodeRow =
  | {
      readonly kind: "line";
      readonly text: string;
      readonly number: number | null;
      readonly tone: CodeTone;
    }
  | { readonly kind: "label"; readonly text: string; readonly tone: CodeTone };

type CodeSelection = {
  readonly selected: ReadonlySet<number>;
  readonly disabled: boolean;
  onToggle(rowIndex: number, on: boolean): void;
  rowLabel(rowIndex: number): string;
};

type CodeBlockProps = {
  readonly path: string;
  readonly label: string;
  readonly rows: ReadonlyArray<CodeRow>;
  readonly selection?: CodeSelection;
};

type Highlighter = Awaited<ReturnType<typeof getSyntaxHighlighterPromise>>;
type TokenLine = ReturnType<Highlighter["codeToTokens"]>["tokens"][number];

const TONE_CLASS: Readonly<Record<CodeTone, string>> = {
  context: "",
  upstream: "bg-info/8 shadow-[inset_2px_0_0_var(--info)]",
  ours: "bg-warning/8 shadow-[inset_2px_0_0_var(--warning)]",
};

// Every row has one height, so a long block can mount only the rows in view.
const ROW_HEIGHT = 20;
const ROW_CLASS = "flex h-5 items-center gap-2 px-2";
/** Longer blocks are windowed; shorter ones stay whole, so find-in-page reaches every line. */
const WHOLE_LIMIT = 300;
const VISIBLE_ROWS = 20;
const OVERSCAN = 20;
/** Room for the checkbox, the line number and the gaps beside the longest line. */
const GUTTER = "6rem";

function TokenText({ tokens }: { readonly tokens: TokenLine }) {
  return tokens.map((token) => (
    <span key={token.offset} style={token.color ? { color: token.color } : undefined}>
      {token.content}
    </span>
  ));
}

function LineNumber({ value }: { readonly value: number | null }) {
  return (
    <span className="w-10 shrink-0 select-none text-right text-muted-foreground tabular-nums">
      {value}
    </span>
  );
}

type RowProps = {
  readonly row: CodeRow;
  readonly index: number;
  readonly tokens: TokenLine | undefined;
  readonly selection: CodeSelection | undefined;
};

function Row({ row, index, tokens, selection }: RowProps) {
  if (row.kind === "label") {
    return <div className={cn(ROW_CLASS, "border-t font-semibold")}>{row.text}</div>;
  }
  const code = (
    <>
      <LineNumber value={row.number} />
      <code className="whitespace-pre">{tokens ? <TokenText tokens={tokens} /> : row.text}</code>
    </>
  );
  const className = cn(ROW_CLASS, TONE_CLASS[row.tone]);
  if (selection === undefined) return <div className={className}>{code}</div>;
  if (row.tone === "context") {
    return (
      <div className={className}>
        <span aria-hidden className="w-4.5 shrink-0 sm:w-4" />
        {code}
      </div>
    );
  }
  return (
    <label data-row={index} className={className}>
      <Checkbox
        aria-label={selection.rowLabel(index)}
        checked={selection.selected.has(index)}
        disabled={selection.disabled}
        onCheckedChange={(on) => selection.onToggle(index, on)}
      />
      {code}
    </label>
  );
}

/** Tokens exist for line rows only, in their order. */
function tokensByRow(rows: ReadonlyArray<CodeRow>, tokens: ReadonlyArray<TokenLine>) {
  let line = 0;
  return rows.map((row) => (row.kind === "line" ? tokens[line++] : undefined));
}

/**
 * The rows to mount, ascending. Beside the ones in view these keep Tab in order: the focused row
 * with its neighbours, and both ends of the block.
 */
function mountedRows(count: number, view: { first: number; focused: number }): number[] {
  if (count <= WHOLE_LIMIT) return Array.from({ length: count }, (_, index) => index);
  const first = Math.min(view.first, count - VISIBLE_ROWS);
  const from = Math.max(0, first - OVERSCAN);
  const to = Math.min(count, first + VISIBLE_ROWS + OVERSCAN);
  const wanted = new Set([0, view.focused - 1, view.focused, view.focused + 1, count - 1]);
  for (let index = from; index < to; index++) wanted.add(index);
  return [...wanted].filter((index) => index >= 0 && index < count).sort((a, b) => a - b);
}

/** A windowed block is as wide as its longest line from the start, not only its mounted ones. */
function widthOf(rows: ReadonlyArray<CodeRow>) {
  if (rows.length <= WHOLE_LIMIT) return undefined;
  const longest = rows.reduce((length, row) => Math.max(length, row.text.length), 0);
  return { minWidth: `calc(${longest}ch + ${GUTTER})` };
}

function rowIndexOf(target: EventTarget) {
  const row = (target as Element).closest<HTMLElement>("[data-row]");
  return row === null ? null : Number(row.dataset.row);
}

function Rows({
  label,
  rows,
  selection,
  tokens,
}: CodeBlockProps & { readonly tokens: ReadonlyArray<TokenLine> | null }) {
  const [first, setFirst] = useState(0);
  const [focused, setFocused] = useState(0);
  const rowTokens = tokens === null ? null : tokensByRow(rows, tokens);
  const mounted = mountedRows(rows.length, { first, focused });
  return (
    <div
      role="group"
      aria-label={label}
      tabIndex={0}
      className="max-h-96 overflow-auto rounded-md border bg-muted/25 font-mono text-xs outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
      onScroll={(event) => setFirst(Math.floor(event.currentTarget.scrollTop / ROW_HEIGHT))}
      onFocus={(event) => setFocused(rowIndexOf(event.target) ?? focused)}
    >
      <div className="w-max min-w-full py-1" style={widthOf(rows)}>
        {mounted.map((index, position) => {
          const previous = position === 0 ? -1 : mounted[position - 1]!;
          const skipped = index - previous - 1;
          return (
            <Fragment key={index}>
              {skipped === 0 ? null : <div style={{ height: skipped * ROW_HEIGHT }} />}
              <Row
                row={rows[index]!}
                index={index}
                tokens={rowTokens?.[index]}
                selection={selection}
              />
            </Fragment>
          );
        })}
      </div>
    </div>
  );
}

function codeOf(rows: ReadonlyArray<CodeRow>) {
  return rows.flatMap((row) => (row.kind === "line" ? [row.text] : [])).join("\n");
}

/** Null shows plain text: an unknown grammar, or a lexer failure. */
function tokenizeCode(
  highlighter: Highlighter,
  code: string,
  options: Parameters<Highlighter["codeToTokens"]>[1],
): ReadonlyArray<TokenLine> | null {
  try {
    return highlighter.codeToTokens(code, options).tokens;
  } catch {
    return null;
  }
}

// Separate from the hooks below: the compiler caches nothing that straddles one, and the cache is
// what keeps a tick from lexing the whole side again. Callers build new rows on every render, so it
// is keyed on the joined text.
function TokenizedRows({
  highlighter,
  code,
  language,
  theme,
  ...props
}: CodeBlockProps & {
  readonly highlighter: Highlighter;
  readonly code: string;
  readonly language: string;
  readonly theme: string;
}) {
  const tokens = tokenizeCode(highlighter, code, { lang: language, theme });
  // A lone carriage return would split a line in two and shift every colour after it.
  const matches = tokens?.length === props.rows.filter((row) => row.kind === "line").length;
  return <Rows {...props} tokens={matches ? tokens : null} />;
}

function HighlightedRows(props: CodeBlockProps) {
  const { resolvedTheme } = useTheme();
  const theme = useDiffThemeName(resolvedTheme);
  const language = getFiletypeFromFileName(props.path);
  const highlighter = use(getSyntaxHighlighterPromise(language));
  return (
    <TokenizedRows
      {...props}
      highlighter={highlighter}
      code={codeOf(props.rows)}
      language={language}
      theme={theme}
    />
  );
}

export function CodeBlock(props: CodeBlockProps) {
  const plain = <Rows {...props} tokens={null} />;
  return (
    <RenderErrorBoundary fallback={plain}>
      <Suspense fallback={plain}>
        <HighlightedRows {...props} />
      </Suspense>
    </RenderErrorBoundary>
  );
}
