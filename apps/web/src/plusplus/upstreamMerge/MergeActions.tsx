import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { FactName, Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import { Atom } from "effect/reactivity";
import { T, useGT, useLocale } from "gt-react";
import { useContext, useEffect, type ComponentProps, type ReactNode } from "react";

import { Button, cn } from "../facade";
import { useCopyToClipboard } from "../facade.upstreamMerge";
import { mergeSastTime } from "./mergeCopy";
import {
  OUTCOME_UNKNOWN,
  useMerge,
  useMergeCommand,
  type MergeCommand,
  type MergeCommandName,
} from "./mergeState";
import type { MergeView, Translate } from "./mergeView.logic";

/** The names GitHub gives the checks a merge into main waits for. */
const REQUIRED_CHECKS = ["Check", "Agent context budget", "Fork Boundaries"] as const;

/** A git command or several lines are meant to be taken out of the message. */
const WORTH_COPYING = /\n|`|\bgit [a-z]/;

interface Press {
  /** Where the run was, so a refusal is not shown for another step. */
  readonly stage: string;
  /** The stop it was pressed at, or empty. A newer stop makes the refusal old. */
  readonly stop: string;
  /** The button stays shut while the run is below this revision. */
  readonly until: number;
  /** For a lost answer: null until the server is heard again, then where the run was. */
  readonly landed?: string | null;
}

/** No answer yet, so no revision frees the button. */
const UNANSWERED = Number.POSITIVE_INFINITY;
const REFUSED = 0;

// Outlives the buttons, so the page and the panel send a command once between them.
const presses = Atom.family((_key: string) => Atom.make<Press | null>(null).pipe(Atom.keepAlive));

const pressAtom = (run: Run, name: MergeCommandName) =>
  presses(`${run.projectId}:${run.runId}:${name}`);

// The step's start tells a later hand-off apart from the stop that was continued.
const stageOf = (run: Run) => `${run.step}:${run.ship?.stage ?? ""}:${run.stepStartedAt}`;

const stopOf = ({ stop }: Run) =>
  stop === undefined ? "" : JSON.stringify([stop.step, stop.code, stop.lines]);

/** Still on its way, or accepted and the run has not reached the answered revision. */
const isSpent = (press: Press | null, run: Run) => press !== null && run.revision < press.until;

/** The server writes no "resumed" line, so only this client's accepted Continue says so. */
export function useContinueAccepted(run: Run): boolean {
  const press = useAtomValue(pressAtom(run, "continueRun"));
  if (press === null || press.stage !== stageOf(run)) return false;
  return press.until !== UNANSWERED && press.until !== REFUSED;
}

function useReconnecting(): boolean {
  const { source } = useMerge();
  return source.state === "ready" && source.reconnecting;
}

export interface ActionProps {
  readonly run: Run;
  readonly view: MergeView;
  readonly size?: "xs" | "sm" | "xs-multiline" | "sm-multiline";
  readonly variant?: ComponentProps<typeof Button>["variant"];
}

interface ActionButtonProps<Name extends MergeCommandName> extends ActionProps {
  readonly name: Name;
  readonly input: Parameters<MergeCommand<Name>["run"]>[0];
  readonly label: string;
  readonly pendingLabel: string;
  readonly disabled?: boolean;
}

/** The press record behind every command of a run, so it goes out once from wherever it is sent. */
export function useGuardedCommand<Name extends MergeCommandName>(name: Name, run: Run) {
  const registry = useContext(RegistryContext);
  const command = useMergeCommand(name);
  const reconnecting = useReconnecting();
  const atom = pressAtom(run, name);
  const busy = isSpent(useAtomValue(atom), run) || command.pending;

  /** True once the server accepted it. */
  const send = async (input: Parameters<MergeCommand<Name>["run"]>[0]) => {
    // Read here and not from the render: a second press can arrive before React redraws.
    if (reconnecting || isSpent(registry.get(atom), run)) return false;
    const press = { stage: stageOf(run), stop: stopOf(run) };
    registry.set(atom, { ...press, until: UNANSWERED });
    const accepted = await command.run(input, (until) => registry.set(atom, { ...press, until }));
    if (!accepted) registry.set(atom, { ...press, until: REFUSED });
    return accepted;
  };

  return { allowed: command.allowed, busy, send };
}

export function ActionButton<Name extends MergeCommandName>({
  name,
  input,
  run,
  view,
  label,
  pendingLabel,
  disabled = false,
  variant = "default",
  size,
}: ActionButtonProps<Name>) {
  const { allowed, busy, send } = useGuardedCommand(name, run);

  return (
    <Button
      // A new element per command, so the next step's button does not inherit this one's focus.
      key={name}
      variant={variant}
      size={size ?? "default"}
      disabled={disabled || busy || !allowed || view.reconnecting}
      onClick={(event) => {
        // The second click of a double click may land on the button that replaced the first one.
        if (event.detail > 1) return;
        void send(input);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" && event.repeat) event.preventDefault();
      }}
    >
      {busy ? pendingLabel : label}
    </Button>
  );
}

export function PushButton(props: ActionProps) {
  const gt = useGT();
  const { run } = props;
  const fix = run.ship?.stage === "push-fix";
  return (
    <ActionButton
      {...props}
      name="push"
      input={{ runId: run.runId, sha: run.commit?.sha ?? "" }}
      disabled={run.commit === undefined || props.view.accessUnknown}
      label={fix ? gt`Push the fix` : gt`Push the branch`}
      pendingLabel={fix ? gt`Pushing the fix…` : gt`Pushing the branch…`}
    />
  );
}

export function OpenPullRequestButton(props: ActionProps) {
  const gt = useGT();
  return (
    <ActionButton
      {...props}
      name="openPullRequest"
      input={{ runId: props.run.runId }}
      disabled={props.view.accessUnknown}
      label={gt`Open the pull request`}
      pendingLabel={gt`Opening the pull request…`}
    />
  );
}

export function MergeIntoMainButton(props: ActionProps) {
  const gt = useGT();
  const { run } = props;
  return (
    <ActionButton
      {...props}
      name="mergeIntoMain"
      input={{ runId: run.runId, sha: run.ship?.pushedSha ?? "" }}
      disabled={props.view.accessUnknown || mergeBlockReason(run, gt) !== null}
      label={gt`Merge into main`}
      pendingLabel={gt`Merging into main…`}
    />
  );
}

export function CommitButton(props: ActionProps) {
  const gt = useGT();
  return (
    <ActionButton
      {...props}
      name="commit"
      input={{ runId: props.run.runId }}
      label={gt`Finish the merge locally`}
      pendingLabel={gt`Finishing the merge…`}
    />
  );
}

export function ContinueToShipButton(props: ActionProps) {
  const gt = useGT();
  return (
    <ActionButton
      {...props}
      name="continueToShip"
      input={{ runId: props.run.runId }}
      label={gt`Continue to push and PR`}
      pendingLabel={gt`Continuing…`}
    />
  );
}

export function RunChecksButton({ label, ...props }: ActionProps & { readonly label?: string }) {
  const gt = useGT();
  return (
    <ActionButton
      {...props}
      name="runChecks"
      input={{ runId: props.run.runId }}
      label={label ?? gt`Run the checks`}
      pendingLabel={gt`Starting the checks…`}
    />
  );
}

export function CancelButton(props: ActionProps) {
  const gt = useGT();
  return (
    <ActionButton
      variant="outline"
      {...props}
      name="cancel"
      input={{ runId: props.run.runId }}
      label={gt`Cancel`}
      pendingLabel={gt`Cancelling…`}
    />
  );
}

function askAiLabel(count: number, gt: Translate): string {
  if (count <= 1) return gt`Ask AI to fix it`;
  if (count === 2) return gt`Ask AI to fix both`;
  return gt`Ask AI to fix all ${{ count }}`;
}

export function AskAiToFixButton({ count, ...props }: ActionProps & { readonly count: number }) {
  const gt = useGT();
  return (
    <ActionButton
      {...props}
      name="askAiToFix"
      input={{ runId: props.run.runId }}
      label={askAiLabel(count, gt)}
      pendingLabel={gt`Asking AI…`}
    />
  );
}

export function ContinueRunButton(
  props: ActionProps & { readonly label: string; readonly pendingLabel: string },
) {
  return <ActionButton {...props} name="continueRun" input={{ runId: props.run.runId }} />;
}

export function TakeBackButton(props: ActionProps) {
  const gt = useGT();
  return (
    <ActionButton
      {...props}
      name="takeBack"
      input={{ runId: props.run.runId }}
      label={gt`Decide the rest yourself`}
      pendingLabel={gt`Taking it back…`}
    />
  );
}

/** In a wrapping row of buttons it takes its own line below them. */
function FolderLossNote({
  size,
  children,
}: {
  readonly size: ActionProps["size"];
  readonly children: ReactNode;
}) {
  return (
    <p
      className={cn(
        "order-last basis-full text-muted-foreground",
        size === "sm" ? "text-xs" : "text-sm",
      )}
    >
      {children}
    </p>
  );
}

export function RebuildButton(props: ActionProps) {
  const gt = useGT();
  return (
    <>
      <ActionButton
        {...props}
        name="rebuild"
        input={{ runId: props.run.runId }}
        label={gt`Rebuild the merge`}
        pendingLabel={gt`Rebuilding the merge…`}
      />
      <FolderLossNote size={props.size}>
        <T>Files that .gitignore hides, such as .env.local, are deleted with the old folder.</T>
      </FolderLossNote>
    </>
  );
}

export function CloseMergeButton(props: ActionProps) {
  const gt = useGT();
  return (
    <>
      <ActionButton
        {...props}
        name="close"
        input={{ runId: props.run.runId }}
        label={gt`Close this merge`}
        pendingLabel={gt`Closing the merge…`}
      />
      {props.view.screen === "discard-gone" ? null : (
        <FolderLossNote size={props.size}>
          <T>Files that .gitignore hides, such as .env.local, are deleted with the merge folder.</T>
        </FolderLossNote>
      )}
    </>
  );
}

export function DiscardButton(props: ActionProps) {
  const gt = useGT();
  return (
    <ActionButton
      variant="destructive"
      {...props}
      name="discard"
      input={{ runId: props.run.runId }}
      label={gt`Discard merge work`}
      pendingLabel={gt`Discarding…`}
    />
  );
}

/** For a stop that offers no retry. A rebuild is still accepted and keeps the choices. */
export function CannotRetryNote({ view }: { readonly view: MergeView }) {
  return (
    <p className="text-sm text-muted-foreground">
      {view.canDiscard ? (
        <T>
          Trying again does not help here. Rebuilding keeps your choices; discarding starts over.
        </T>
      ) : (
        <T>
          Trying again does not help here. Rebuild the merge, or finish it outside the app; the
          result is read from the repository.
        </T>
      )}
    </p>
  );
}

/** The one way out a stop offers. */
export function StoppedActions(props: ActionProps) {
  const gt = useGT();
  const action = props.run.stop?.action;
  if (action === undefined) return null;
  if (action === "rebuild") return <RebuildButton {...props} />;
  if (action === "retry") {
    return <ContinueRunButton {...props} label={gt`Try again`} pendingLabel={gt`Trying again…`} />;
  }
  return (
    <div className="space-y-2">
      <CannotRetryNote view={props.view} />
      <RebuildButton {...props} variant="outline" />
    </div>
  );
}

/** The remote facts each step's button stands on. */
const REMOTE_FACTS = {
  push: ["branch-pushed"],
  openPullRequest: ["branch-pushed", "pr-open"],
  mergeIntoMain: ["branch-pushed", "pr-open", "ci-green"],
} as const satisfies Record<string, ReadonlyArray<FactName>>;

interface RemoteReadAtProps {
  readonly run: Run;
  readonly command: keyof typeof REMOTE_FACTS;
  readonly className?: string;
}

/** The oldest read the button depends on, so a stale one is seen before pressing. */
export function RemoteReadAt({ run, command, className }: RemoteReadAtProps) {
  const gt = useGT();
  const locale = useLocale();
  const reads = REMOTE_FACTS[command].map((fact) => run.facts[fact].checkedAt);
  const known = reads.filter((read) => read !== undefined);
  const oldest = known.toSorted()[0];
  if (oldest === undefined || known.length < reads.length) return null;
  return (
    <p className={cn("text-sm text-muted-foreground", className)}>
      {gt`Read from origin and GitHub at ${{ time: mergeSastTime(oldest, locale) }} SAST.`}
    </p>
  );
}

/** A lost answer is read off the first fresh snapshot. Once the run leaves that state it is old. */
function useLostNoteOver(run: Run, name: MergeCommandName, lost: boolean): boolean {
  const registry = useContext(RegistryContext);
  const reconnecting = useReconnecting();
  const atom = pressAtom(run, name);
  const press = useAtomValue(atom);
  const now = stageOf(run);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records what the server's first snapshot after a lost answer showed
  useEffect(() => {
    if (!lost || press === null) return;
    if (reconnecting && press.landed === undefined) registry.set(atom, { ...press, landed: null });
    if (!reconnecting && press.landed === null) registry.set(atom, { ...press, landed: now });
  }, [lost, press, reconnecting, now, registry, atom]);
  return lost && typeof press?.landed === "string" && press.landed !== now;
}

function ActionError({ name, run }: { readonly name: MergeCommandName; readonly run: Run }) {
  const gt = useGT();
  const { error } = useMergeCommand(name);
  const press = useAtomValue(pressAtom(run, name));
  const { copyToClipboard } = useCopyToClipboard();
  const lostAnswerIsOld = useLostNoteOver(run, name, error?.code === OUTCOME_UNKNOWN);
  if (error === null || !("runId" in error.input) || error.input.runId !== run.runId) return null;
  if (lostAnswerIsOld) return null;
  const stale = error.code === "stale";
  // A stale refusal is about the state the run has just left, and after a lost answer the user
  // has to read what the run did before pressing again.
  const lasts = stale || error.code === OUTCOME_UNKNOWN;
  const moved =
    press !== null &&
    (press.stage !== stageOf(run) || (press.stop !== "" && press.stop !== stopOf(run)));
  if (!lasts && moved) return null;
  return (
    <div role="alert" className="min-w-0 space-y-1 text-sm break-words text-destructive-foreground">
      {stale ? (
        <p>
          <T>The branch moved. This page shows the new state.</T>
        </p>
      ) : null}
      <p className="whitespace-pre-wrap">{error.message}</p>
      {WORTH_COPYING.test(error.message) ? (
        <Button
          variant="outline"
          size="xs"
          aria-label={gt`Copy the message`}
          onClick={() => copyToClipboard(error.message)}
        >
          <T>Copy</T>
        </Button>
      ) : null}
    </div>
  );
}

export function ActionErrors({
  names,
  run,
}: {
  readonly names: ReadonlyArray<MergeCommandName>;
  readonly run: Run;
}) {
  return names.map((name) => <ActionError key={name} name={name} run={run} />);
}

function requiredCheckReason(run: Run, name: string, gt: Translate): string | null {
  const state = run.ship?.requiredChecks.find((check) => check.label === name)?.state;
  if (state === "passed") return null;
  if (state === undefined) return gt`The check ${{ name }} has not reported.`;
  if (state === "skipped") return gt`The check ${{ name }} was skipped.`;
  if (state === "failed") return gt`The check ${{ name }} failed.`;
  return gt`Merge is offered only once CI is green.`;
}

/** Why "Merge into main" is shut, or null when it may be pressed. */
export function mergeBlockReason(run: Run, gt: Translate): string | null {
  if (run.ship?.mergedAt !== undefined) {
    return gt`The pull request is merged. Origin/main is read next.`;
  }
  if (run.ship?.stage !== "ready") return gt`Merge is offered only once CI is green.`;
  if (run.commit === undefined || run.ship.pushedSha !== run.commit.sha) {
    return gt`The pushed commit is not the local merge commit.`;
  }
  const reasons = REQUIRED_CHECKS.map((name) => requiredCheckReason(run, name, gt));
  return reasons.find((reason) => reason !== null) ?? null;
}
