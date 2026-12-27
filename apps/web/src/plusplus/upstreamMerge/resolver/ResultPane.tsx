import type { Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import { useGT } from "gt-react";
import { Fragment, useId } from "react";

import { Button, Label, Textarea } from "../../facade";
import { CodeBlock, type CodeRow } from "./CodeBlock";
import {
  blankIsUndecided,
  isEditable,
  refusalText,
  skipWarning,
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

/**
 * "Clear decision" and "Leave for AI" drop the saved text, which the loaded content still carries
 * until the server answers.
 */
function dropsSavedText(resolver: ResolverHandle, resolved: ResolvedItem, changeId: string | null) {
  const draft = resolver.drafts[resolved.item.path];
  const typed = changeId === null ? draft?.text : draft?.changes[changeId]?.text;
  return typeof typed !== "string" && (draft?.cleared === true || resolved.picked === "ai");
}

/** A failed save shows beside each change still holding typed text, or else beside the first. */
function showsFailure(resolver: ResolverHandle, resolved: ResolvedItem, changeId: string): boolean {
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

type NothingChosenProps = {
  readonly resolved: ResolvedItem;
  /** The lines both sides started from, or null when there are none to show. */
  readonly base: { readonly lines: ReadonlyArray<string>; readonly start: number } | null;
};

function NothingChosen({ resolved, base }: NothingChosenProps) {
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
        {base === null ? null : ` ${gt`The lines below are the version both sides started from.`}`}
      </p>
      {base === null ? null : <BaseLines path={resolved.item.path} base={base} />}
    </div>
  );
}

function BaseLines({
  path,
  base,
}: {
  readonly path: string;
  readonly base: NonNullable<NothingChosenProps["base"]>;
}) {
  const gt = useGT();
  if (base.lines.length === 0) return <p className="font-mono">{gt`Nothing here before`}</p>;
  return (
    <CodeBlock
      path={path}
      label={gt`The version both sides started from`}
      rows={base.lines.map((text, index) => ({
        kind: "line",
        text,
        number: base.start + index,
        tone: "context",
      }))}
    />
  );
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
  if (wholeChoice || !change.leavesOutUpstream) return null;
  return <p className={WARNING_CLASS}>{skipWarning(gt)}</p>;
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
  const dropped = dropsSavedText(resolver, resolved, change.id);
  if (!change.decided && (change.text === null || dropped)) {
    return <NothingChosen resolved={resolved} base={{ lines: change.base, start: change.line }} />;
  }
  // Ticked lines outrank text saved before them.
  const ticked = change.picked.upstream.length + change.picked.ours.length > 0;
  const result = (change.result ?? []).join("\n");
  const value = ticked ? result : (change.text ?? result);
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
          onClick={() => sendLines(resolver, item, { id: change.id, text: value })}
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

/** An item without changes has nothing to edit here: its result is a whole file. */
function FileResult({ resolved }: { readonly resolved: ResolvedItem }) {
  const gt = useGT();
  if (resolved.decidedBy === null) return <NothingChosen resolved={resolved} base={null} />;
  return (
    <div className="space-y-1.5">
      <SavedHeading by={resolved.decidedBy} />
      {resolved.text === null ? null : (
        <CodeBlock
          path={resolved.item.path}
          label={gt`Lines that will be saved`}
          rows={fileRows(resolved.text)}
        />
      )}
    </div>
  );
}

export function ResultPane(props: ResultProps & { readonly change: ResolvedChange | null }) {
  const { resolved, resolver, change } = props;
  // Hand placing has its own editors.
  if (resolved.byHand) return null;
  return (
    <section className="space-y-2">
      {change === null ? (
        <FileResult resolved={resolved} />
      ) : (
        <ChangeResult {...props} change={change} />
      )}
      {change === null || showsFailure(resolver, resolved, change.id) ? (
        <SaveFailure {...props} />
      ) : null}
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
        <Button size="sm" disabled={props.disabled || !props.usable} onClick={props.onUse}>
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
    const saved = dropsSavedText(resolver, resolved, change.id) ? null : change.text;
    const value = saved ?? change.ours.join("\n");
    const blank = value.trim() === "";
    return (
      <Fragment key={change.id}>
        <HandEditor
          label={gt`Your change: ${{ label: change.label }}`}
          value={value}
          disabled={!editable || change.locked}
          confirmed={change.decided}
          usable={!blank || (change.text !== null && !blankIsUndecided(item))}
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
  const text = dropsSavedText(resolver, resolved, null) ? null : resolved.text;
  const value = text ?? "";
  const blank = value.trim() === "";
  return (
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
  const base =
    changes.length === 0
      ? null
      : { lines: changes.flatMap((change) => change.base), start: changes[0]?.line ?? 1 };
  return (
    <section className="space-y-2">
      <HandNotice {...props} />
      {decidedBy === null ? (
        <>
          <NothingChosen resolved={resolved} base={base} />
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
