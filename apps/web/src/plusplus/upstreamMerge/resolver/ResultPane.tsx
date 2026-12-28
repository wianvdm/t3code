import type { Item, Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import { T, useGT } from "gt-react";
import { Fragment, useId } from "react";

import { Button, Label, Textarea } from "../../facade";
import { useItemContent } from "../mergeState";
import { CopyButton } from "../stages/StageParts";
import { CodeBlock, type CodeRow } from "./CodeBlock";
import {
  blankIsUndecided,
  choiceOptions,
  EMPTY_DRAFT,
  isDecidedByText,
  isDeleted,
  isEditable,
  refusalText,
  skipWarning,
  takesWholeText,
  wholeText,
  type ResolvedChange,
  type ResolvedItem,
} from "./resolver.logic";
import type { ResolverHandle } from "./useResolver";

const HELP_CLASS = "text-xs text-muted-foreground";
const EMPTY_CLASS =
  "space-y-1.5 rounded-md border border-dashed border-input bg-muted/25 px-2.5 py-2 text-xs text-muted-foreground";
const WARNING_CLASS =
  "rounded-md border border-warning/50 bg-warning/8 px-2.5 py-1.5 text-xs text-warning-foreground";

type ResultProps = {
  readonly run: Run;
  readonly resolved: ResolvedItem;
  readonly resolver: ResolverHandle;
};

/** A failed save shows beside each change still holding typed text, or else beside the first. */
function showsFailure(resolver: ResolverHandle, resolved: ResolvedItem, changeId: string): boolean {
  // Typed whole-file text has its own editor below the changes, which shows the failure.
  if (typeof resolver.drafts[resolved.item.path]?.text === "string") return false;
  const edits = resolver.drafts[resolved.item.path]?.changes;
  const typed = resolved.changes.filter((change) => typeof edits?.[change.id]?.text === "string");
  const beside = typed.length > 0 ? typed : resolved.changes.slice(0, 1);
  return beside.some((change) => change.id === changeId);
}

// The method's name starts with "use", so the hook lint rejects calling it inside a component.
function sendLines(
  resolver: ResolverHandle,
  item: ResolvedItem["item"],
  change: Parameters<ResolverHandle["useLines"]>[1],
) {
  resolver.useLines(item, change);
}

/** A save that failed. The typed text stays in its editor; `retry` sends it again. */
function SaveFailure({ run, resolved, resolver }: ResultProps) {
  const gt = useGT();
  const failure = resolver.failureOf(resolved.item.path);
  if (failure === null) return null;
  if (failure.code === "locked") {
    // The choice row prints the refusal once the lock has arrived.
    if (refusalText(run, resolved.item, gt) !== null) return null;
    return (
      <p role="alert" className="text-xs text-destructive-foreground">
        {gt`Your choice is locked. It can change only if AI asks to reopen it.`}
      </p>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <p role="alert" className="text-xs text-destructive-foreground">
        {failure.message}
      </p>
      <Button size="xs" variant="outline" onClick={() => resolver.retry(resolved.item)}>
        {gt`Try again`}
      </Button>
    </div>
  );
}

type EditorProps = {
  readonly label: string;
  readonly value: string;
  readonly disabled: boolean;
  onChange(text: string): void;
  onBlur(): void;
};

function Editor({ label, value, disabled, onChange, onBlur }: EditorProps) {
  const id = useId();
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{label}</Label>
      <div className="font-mono">
        <Textarea
          id={id}
          value={value}
          disabled={disabled}
          spellCheck={false}
          onChange={(event) => onChange(event.target.value)}
          onBlur={onBlur}
        />
      </div>
    </div>
  );
}

function useChosenBy(by: ResolvedItem["decidedBy"]): string {
  const gt = useGT();
  if (by === "ai") return gt`chosen by AI`;
  if (by === "rule") return gt`chosen by a rule`;
  return gt`chosen by you`;
}

function SavedHeading({ by }: { readonly by: ResolvedItem["decidedBy"] }) {
  const gt = useGT();
  const chosenBy = useChosenBy(by);
  return (
    <h3 className="text-xs font-semibold">
      {gt`Will be saved`} <span className="font-medium text-muted-foreground">{chosenBy}</span>
    </h3>
  );
}

type Base = {
  readonly id: string;
  readonly label: string;
  readonly lines: ReadonlyArray<string>;
  readonly start: number;
};

type NothingChosenProps = {
  readonly resolved: ResolvedItem;
  /** The lines both sides started from, one entry per change shown. */
  readonly bases: ReadonlyArray<Base>;
};

function NothingChosen({ resolved, bases }: NothingChosenProps) {
  const gt = useGT();
  if (resolved.picked === "ai" || resolved.status === "for-ai") {
    return (
      <div className={EMPTY_CLASS}>
        <h3 className="font-semibold">{gt`Left for AI`}</h3>
        <p>{gt`AI will decide this item. Nothing is saved here yet.`}</p>
      </div>
    );
  }
  return (
    <div className={EMPTY_CLASS}>
      <h3 className="font-semibold">{gt`Nothing chosen yet`}</h3>
      <p>
        {resolved.status === "waiting"
          ? gt`This one is yours to decide. Nothing is saved here until you do.`
          : gt`If you leave this undecided, nothing is saved here and AI gets this item.`}
        {bases.length === 0
          ? null
          : ` ${gt`The lines below are the version both sides started from.`}`}
      </p>
      {bases.map((base) => (
        <BaseLines
          key={base.id}
          path={resolved.item.path}
          base={base}
          heading={bases.length > 1 ? base.label : null}
        />
      ))}
    </div>
  );
}

function BaseLines({
  path,
  base,
  heading,
}: {
  readonly path: string;
  readonly base: Base;
  readonly heading: string | null;
}) {
  const gt = useGT();
  const version = gt`The version both sides started from`;
  return (
    <div className="space-y-1">
      {heading === null ? null : <p className="font-semibold">{heading}</p>}
      {base.lines.length === 0 ? (
        <p className="font-mono">{gt`Nothing here before`}</p>
      ) : (
        <CodeBlock
          path={path}
          label={heading === null ? version : `${heading}: ${version}`}
          rows={base.lines.map((text, index) => ({
            kind: "line",
            text,
            number: base.start + index,
            tone: "context",
          }))}
        />
      )}
    </div>
  );
}

/** Any line saved where upstream only deleted skips that deletion, with no upstream line missing. */
function keepsDeletedLines({ item }: ResolvedItem, { upstream, base, result }: ResolvedChange) {
  const deletedOnly = upstream.length === 0 && base.length > 0;
  return item.kind === "both-changed" && deletedOnly && (result?.length ?? 0) > 0;
}

/** A line selection or an edit can drop upstream lines without any button that says so. */
function SkippedWarning({
  resolved,
  change,
}: {
  readonly resolved: ResolvedItem;
  readonly change: ResolvedChange;
}) {
  const gt = useGT();
  // A whole choice carries its warning under its button already. Hand placing has no such choice.
  const wholeChoice = !resolved.byHand && resolved.picked !== "custom";
  if (wholeChoice || !(change.leavesOutUpstream || keepsDeletedLines(resolved, change)))
    return null;
  return <p className={WARNING_CLASS}>{skipWarning(gt)}</p>;
}

/** The button goes once the lines count, so the editor it used takes the focus. */
function focusEditor(button: HTMLElement) {
  button.parentElement?.querySelector("textarea")?.focus();
}

function ChangeResult({
  run,
  resolved,
  change,
  resolver,
}: ResultProps & { readonly change: ResolvedChange }) {
  const gt = useGT();
  const { item } = resolved;
  // An emptied editor decides nothing, but it stays so the empty result can be confirmed.
  const open = !change.decided && (change.text === null || isDeleted(item));
  if (open) {
    const base = { id: change.id, label: change.label, lines: change.base, start: change.line };
    return <NothingChosen resolved={resolved} bases={[base]} />;
  }
  // Ticked lines outrank text saved before them.
  const ticked = change.picked.upstream.length + change.picked.ours.length > 0;
  const result = (change.result ?? []).join("\n");
  const value = ticked ? result : (change.text ?? result);
  // A removed file is kept or deleted as a whole, so its lines are only shown.
  if (isDeleted(item)) {
    return (
      <SavedFile by={resolved.decidedBy} path={item.path} text={value === "" ? null : value} />
    );
  }
  const disabled = !resolver.allowed || !isEditable(run, item) || change.locked;
  return (
    <div className="space-y-1.5">
      {change.decided ? <SavedHeading by={resolved.decidedBy} /> : null}
      <Editor
        label={gt`Lines that will be saved`}
        value={value}
        disabled={disabled}
        onChange={(text) => resolver.editChange(item, { id: change.id, text })}
        onBlur={() => resolver.flush(item)}
      />
      {change.decided ? null : (
        <Button
          size="sm"
          disabled={disabled || (value.trim() === "" && blankIsUndecided(item))}
          onClick={(event) => {
            focusEditor(event.currentTarget);
            sendLines(resolver, item, { id: change.id, text: value });
          }}
        >
          {gt`Use these lines`}
        </Button>
      )}
      <SkippedWarning resolved={resolved} change={change} />
    </div>
  );
}

function fileRows(text: string): CodeRow[] {
  // The final line ending is not a line of its own.
  const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
  return lines.map((line, index) => ({
    kind: "line",
    text: line,
    number: index + 1,
    tone: "context",
  }));
}

/** A result that is read, not edited. */
function SavedFile({
  by,
  path,
  text,
}: {
  readonly by: ResolvedItem["decidedBy"];
  readonly path: string;
  readonly text: string | null;
}) {
  const gt = useGT();
  return (
    <div className="space-y-1.5">
      <SavedHeading by={by} />
      {text === null ? null : (
        <CodeBlock path={path} label={gt`Lines that will be saved`} rows={fileRows(text)} />
      )}
    </div>
  );
}

/** An item without changes has nothing to edit here: its result is a whole file. */
function FileResult({ resolved }: { readonly resolved: ResolvedItem }) {
  if (resolved.decidedBy === null) return <NothingChosen resolved={resolved} bases={[]} />;
  return <SavedFile by={resolved.decidedBy} path={resolved.item.path} text={resolved.text} />;
}

/** A rebuilt file's lines exist only once it is rebuilt, so none are shown before that. */
function Result(props: ResultProps & { readonly change: ResolvedChange | null }) {
  const gt = useGT();
  const { resolved, change } = props;
  const draft = props.resolver.drafts[resolved.item.path] ?? EMPTY_DRAFT;
  // The whole text below is what was saved, so no change has lines of its own to show.
  if (isDecidedByText(resolved.item) && wholeText(resolved, draft) !== null) return null;
  const rebuild = choiceOptions(resolved.item, null, gt).find(
    (option) => option.choice === "rebuild",
  );
  if (rebuild === undefined || resolved.picked !== rebuild.slot) {
    return change === null ? (
      <FileResult resolved={resolved} />
    ) : (
      <ChangeResult {...props} change={change} />
    );
  }
  // Said once for the item, below the code of every change.
  if (change !== null && change.id !== resolved.changes.at(-1)?.id) return null;
  return (
    <div className="space-y-1.5">
      <SavedHeading by={resolved.decidedBy} />
      <p className={HELP_CLASS}>{rebuild.help}</p>
    </div>
  );
}

export function ResultPane(props: ResultProps & { readonly change: ResolvedChange | null }) {
  const { resolved, resolver, change } = props;
  // Hand placing has its own editors.
  if (resolved.byHand) return null;
  return (
    <section className="space-y-2">
      <Result {...props} />
      {change === null || showsFailure(resolver, resolved, change.id) ? (
        <SaveFailure {...props} />
      ) : null}
    </section>
  );
}

function FixedText({ resolved, text }: { readonly resolved: ResolvedItem; readonly text: string }) {
  const gt = useGT();
  const { item, decidedBy } = resolved;
  const unfinished = gt`Started, not finished`;
  return (
    <div className="space-y-1.5">
      {decidedBy === null ? (
        <h3 className="text-xs font-semibold">{unfinished}</h3>
      ) : (
        <SavedHeading by={decidedBy} />
      )}
      <CodeBlock
        path={item.path}
        label={decidedBy === null ? unfinished : gt`Lines that will be saved`}
        rows={fileRows(text)}
      />
      <CopyButton text={text} />
    </div>
  );
}

/** Whether a choice is left that would take the text's place. A locked change takes none. */
function canBeReplaced(run: Run, item: Item): boolean {
  if (!isEditable(run, item)) return false;
  return item.changes.length === 0 || item.changes.some((change) => change.locked !== true);
}

/** Whether a choice made above would replace the started text shown below it. */
export function replacesStartedText({ run, resolved, resolver }: ResultProps): boolean {
  const { item } = resolved;
  if (!resolver.allowed || !canBeReplaced(run, item)) return false;
  const draft = resolver.drafts[item.path] ?? EMPTY_DRAFT;
  if (item.changes.length > 0) return wholeText(resolved, draft) !== null;
  if (!resolved.byHand) return false;
  if (draft.text !== null) return true;
  // The loaded content still carries the file "Clear decision" or "Leave for AI" just dropped.
  if (draft.cleared || resolved.picked === "ai") return false;
  // The merged file as git left it is not yet the user's text, so no choice can lose it.
  return item.draft !== undefined || item.decision?.choice === "custom";
}

/**
 * The whole-file text of an item with changes, below them. An earlier text the server kept, after a
 * moved main or a choice taken back, stays in reach here.
 */
export function FileText({ run, resolved, resolver }: ResultProps) {
  const gt = useGT();
  const { item, decidedBy } = resolved;
  const content = useItemContent(run, item.path);
  const draft = resolver.drafts[item.path] ?? EMPTY_DRAFT;
  const text = wholeText(resolved, draft);
  if (text === null) return null;
  // Text loaded before the item last moved must not be sent over what is there now.
  const current = content !== null && content._tag === "Success" && !content.waiting;
  const blank = text.trim() === "";
  return (
    <section className="space-y-2">
      {takesWholeText(item) ? (
        <>
          {decidedBy === null ? null : <SavedHeading by={decidedBy} />}
          <HandEditor
            label={decidedBy === null ? gt`Started, not finished` : gt`Lines that will be saved`}
            value={text}
            disabled={!resolver.allowed || !isEditable(run, item)}
            confirmed={decidedBy !== null}
            usable={(draft.text !== null || current) && !(blank && blankIsUndecided(item))}
            onChange={(next) => resolver.editFile(item, next)}
            onBlur={() => resolver.flush(item)}
            onUse={() => sendLines(resolver, item, { id: null, text })}
          />
        </>
      ) : (
        <FixedText resolved={resolved} text={text} />
      )}
      {replacesStartedText({ run, resolved, resolver }) ? <ReplaceNotice /> : null}
      {draft.text === null ? null : (
        <SaveFailure run={run} resolved={resolved} resolver={resolver} />
      )}
    </section>
  );
}

type HandEditorProps = {
  readonly label: string;
  readonly value: string;
  readonly disabled: boolean;
  /** Hand placing counts once these lines are used, typed or accepted as they are. */
  readonly confirmed: boolean;
  /** A blank editor nobody touched must not write an empty file. */
  readonly usable: boolean;
  onChange(text: string): void;
  onBlur(): void;
  onUse(): void;
};

function ReplaceNotice() {
  return (
    <p className={HELP_CLASS}>
      <T>Choosing a change replaces this text.</T>
    </p>
  );
}

function HandEditor(props: HandEditorProps) {
  const gt = useGT();
  return (
    <div className="space-y-1.5">
      <Editor
        label={props.label}
        value={props.value}
        disabled={props.disabled}
        onChange={props.onChange}
        onBlur={props.onBlur}
      />
      {props.confirmed ? null : (
        <Button
          size="sm"
          disabled={props.disabled || !props.usable}
          onClick={(event) => {
            focusEditor(event.currentTarget);
            props.onUse();
          }}
        >
          {gt`Use these lines`}
        </Button>
      )}
    </div>
  );
}

function ChangeEditors(props: ResultProps) {
  const { run, resolved, resolver } = props;
  const gt = useGT();
  const { item } = resolved;
  const editable = resolver.allowed && isEditable(run, item);
  return resolved.changes.map((change) => {
    // A hand-placed change always has text: the fork's lines only while nothing would be saved.
    const value = change.text ?? "";
    const blank = value.trim() === "";
    return (
      <Fragment key={change.id}>
        <HandEditor
          label={gt`Your change: ${{ label: change.label }}`}
          value={value}
          disabled={!editable || change.locked}
          confirmed={change.decided}
          usable={!blank || !blankIsUndecided(item)}
          onChange={(text) => resolver.editChange(item, { id: change.id, text })}
          onBlur={() => resolver.flush(item)}
          onUse={() => sendLines(resolver, item, { id: change.id, text: value })}
        />
        <SkippedWarning resolved={resolved} change={change} />
        {showsFailure(resolver, resolved, change.id) ? <SaveFailure {...props} /> : null}
      </Fragment>
    );
  });
}

function WholeFileEditor({ run, resolved, resolver }: ResultProps) {
  const gt = useGT();
  const { item } = resolved;
  const typed = resolver.drafts[item.path]?.text;
  // The loaded content still carries the file "Clear decision" or "Leave for AI" just dropped.
  const dropped = resolver.drafts[item.path]?.cleared === true || resolved.picked === "ai";
  const text = typed ?? (dropped ? null : resolved.text);
  const value = text ?? "";
  const blank = value.trim() === "";
  return (
    <>
      <HandEditor
        label={
          item.kind === "needs-place"
            ? gt`Your fork's lines in the rewritten code`
            : gt`The merged lines`
        }
        value={value}
        disabled={!resolver.allowed || !isEditable(run, item)}
        confirmed={resolved.decidedBy !== null}
        usable={!blank || (text !== null && !blankIsUndecided(item))}
        onChange={(text) => resolver.editFile(item, text)}
        onBlur={() => resolver.flush(item)}
        onUse={() => sendLines(resolver, item, { id: null, text: value })}
      />
      {replacesStartedText({ run, resolved, resolver }) ? <ReplaceNotice /> : null}
    </>
  );
}

function HandNotice({ resolved }: ResultProps) {
  const gt = useGT();
  const whole =
    resolved.item.kind === "needs-place"
      ? gt`Upstream rewrote the code around your change. Place your fork's lines in the rewritten code.`
      : gt`Enter the merged file contents.`;
  return (
    <p className="rounded-md border bg-info/8 px-2.5 py-2 text-xs text-info-foreground">
      {resolved.changes.length === 0
        ? whole
        : gt`Place your fork's change by hand in upstream's rewritten code. Editing these lines keeps the rest of upstream's change.`}
    </p>
  );
}

export function HandEditors(props: ResultProps) {
  const gt = useGT();
  const { resolved } = props;
  if (!resolved.byHand) return null;
  const { changes, decidedBy } = resolved;
  const bases = changes.map((change) => ({
    id: change.id,
    label: change.label,
    lines: change.base,
    start: change.line,
  }));
  return (
    <section className="space-y-2">
      <HandNotice {...props} />
      {decidedBy === null ? (
        <>
          <NothingChosen resolved={resolved} bases={bases} />
          <p className={HELP_CLASS}>{gt`It counts once you use these lines or enter your own.`}</p>
        </>
      ) : (
        <SavedHeading by={decidedBy} />
      )}
      {changes.length === 0 ? (
        <>
          <WholeFileEditor {...props} />
          <SaveFailure {...props} />
        </>
      ) : (
        <ChangeEditors {...props} />
      )}
    </section>
  );
}
