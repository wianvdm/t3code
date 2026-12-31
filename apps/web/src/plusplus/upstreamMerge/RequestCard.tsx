import { Link } from "@tanstack/react-router";
import {
  LEAVE_TO_ME,
  type ReopenAnswer,
  type Request,
  type Run,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import { T, useGT } from "gt-react";
import { useLayoutEffect, useRef, useState, type FocusEvent, type ReactNode } from "react";

import { buildThreadRouteParams, cn } from "../facade";
import { Badge } from "../facade.upstreamMerge";
import { ActionButton } from "./MergeActions";
import { useMerge, useMergeCommand } from "./mergeState";
import type { MergeView, Translate } from "./mergeView.logic";
import { StageCard } from "./stages/StageParts";

interface Answer {
  readonly value: string;
  readonly label: string;
}

interface RequestCardProps {
  readonly run: Run;
  readonly view: MergeView;
  readonly compact?: boolean | undefined;
}

type OpenRequestProps = RequestCardProps & {
  readonly request: Request;
  readonly waiting: number;
};

const fileName = (path: string) => path.split("/").at(-1) ?? path;

const itemOf = (run: Run, path: string) => run.items.find((item) => item.path === path);

function answersTo(run: Run, request: Request, gt: Translate): ReadonlyArray<Answer> {
  if (request.kind === "reopen") {
    const reopen: ReadonlyArray<Answer & { readonly value: ReopenAnswer }> = [
      { value: "ai", label: gt`Let AI decide it` },
      { value: "keep", label: gt`Keep my choice` },
      { value: "me", label: gt`Decide it again myself` },
    ];
    return reopen;
  }
  const options = request.options.map((option) => ({ value: option, label: option }));
  // Only a reopen request may take back a locked choice.
  if (itemOf(run, request.path)?.locked === true) return options;
  const file = fileName(request.path);
  return [...options, { value: LEAVE_TO_ME, label: gt`Leave ${{ file }} to me` }];
}

function Answers({ run, view, request, compact }: OpenRequestProps) {
  const gt = useGT();
  // Every answer shares one command, so only the pressed one may say it is on its way.
  const [pressed, setPressed] = useState<string | null>(null);
  return (
    <div className="flex min-w-0 flex-wrap gap-2">
      {answersTo(run, request, gt).map((answer, index) => (
        <span key={answer.value} onClickCapture={() => setPressed(answer.value)}>
          <ActionButton
            name="answerRequest"
            input={{ runId: run.runId, requestId: request.id, answer: answer.value }}
            run={run}
            view={view}
            label={answer.label}
            pendingLabel={pressed === answer.value ? gt`Sending…` : answer.label}
            variant={index === 0 ? "default" : "outline"}
            size={compact ? "xs" : "sm"}
          />
        </span>
      ))}
    </div>
  );
}

/** Free text has no answer value, so it goes to the thread. */
function ThreadAnswer({ run }: { readonly run: Run }) {
  const environmentId = useMerge().projectRef?.environmentId;
  if (environmentId === undefined || run.ai === undefined) return null;
  return (
    <Link
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams({ environmentId, threadId: run.ai.threadId })}
      className="inline-block text-sm text-info-foreground underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
    >
      <T>Answer in the thread</T>
    </Link>
  );
}

function RequestSubject({ run, request, compact }: OpenRequestProps) {
  if (request.kind === "question") {
    return <p className="text-sm wrap-anywhere whitespace-pre-wrap">{request.text}</p>;
  }
  const item = itemOf(run, request.path);
  return (
    <div className="space-y-1">
      {item === undefined ? null : (
        <p className="text-sm font-medium wrap-anywhere">{item.title}</p>
      )}
      <code className="block text-xs break-all">{request.path}</code>
      <p className="text-sm wrap-anywhere whitespace-pre-wrap">{request.text}</p>
      {compact ? (
        <p className="text-xs">
          <T>Every other choice stays locked.</T>
        </p>
      ) : null}
    </div>
  );
}

function focusFirst(container: HTMLElement, selector: string): boolean {
  const heading = container.querySelector<HTMLElement>(selector);
  if (heading === null) return false;
  if (!heading.hasAttribute("tabindex")) heading.tabIndex = -1;
  heading.focus();
  return true;
}

/** True once focus is nowhere, as it is after the focused control was removed. */
const isFocusLost = () =>
  document.activeElement === null || document.activeElement === document.body;

/**
 * For content that is replaced in place: when the old content held the focus, the heading of the
 * new content takes it, once that heading is there.
 */
export function useFocusFollows(shown: string | undefined, headingSelector: string) {
  const ref = useRef<HTMLDivElement>(null);
  const held = useRef(false);
  const previous = useRef(shown);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores keyboard focus after the server replaced the focused content
  useLayoutEffect(() => {
    if (previous.current === shown) return;
    previous.current = shown;
    const container = ref.current;
    if (container === null || !held.current || !isFocusLost()) return;
    if (focusFirst(container, headingSelector)) return;
    const observer = new MutationObserver(() => {
      if (!isFocusLost() || focusFirst(container, headingSelector)) observer.disconnect();
    });
    observer.observe(container, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [shown, headingSelector]);

  return {
    ref,
    onFocus: () => {
      held.current = true;
    },
    // A control that goes away or is disabled names no next target; a move elsewhere does.
    onBlur: ({ currentTarget, relatedTarget }: FocusEvent) => {
      if (relatedTarget === null || currentTarget.contains(relatedTarget)) return;
      held.current = false;
    },
  };
}

/** In the panel the card itself says the merge waits for the user. */
function WaitingCard({
  title,
  children,
}: {
  readonly title: string;
  readonly children: ReactNode;
}) {
  return (
    <section className="min-w-0 space-y-2 rounded-md border border-warning/50 bg-warning/5 p-3">
      <h3 className="text-sm font-medium wrap-anywhere">{title}</h3>
      {children}
    </section>
  );
}

function OpenRequest(props: OpenRequestProps) {
  const gt = useGT();
  const { run, request, waiting, compact } = props;
  const question = request.kind === "question";
  const Card = compact ? WaitingCard : StageCard;
  return (
    <Card title={question ? gt`AI has a question` : gt`AI asks to reopen one of your choices`}>
      <div className="min-w-0 space-y-3">
        {waiting > 1 ? (
          <p className={cn("text-xs", compact ? null : "text-muted-foreground")}>
            {gt`1 of ${{ total: waiting }}`}
          </p>
        ) : null}
        <RequestSubject {...props} />
        <Answers {...props} />
        {question ? <ThreadAnswer run={run} /> : null}
      </div>
    </Card>
  );
}

/** Names the request once the card has moved past it, so it never reads as the next one's. */
function Refusal({ run, shown }: { readonly run: Run; readonly shown: Request | undefined }) {
  const gt = useGT();
  const { error } = useMergeCommand("answerRequest");
  if (error === null || error.input.runId !== run.runId) return null;
  const requests = run.ai?.requests ?? [];
  const refused = requests.find((request) => request.id === error.input.requestId);
  if (refused === undefined) return null;
  const onCard = refused.id === shown?.id;
  // A later answer makes an older refusal old news.
  const latest = requests.findLast((request) => request.answer !== undefined);
  if (!onCard && latest?.id !== refused.id) return null;
  const { message } = error;
  return (
    <p role="alert" className="text-sm wrap-anywhere text-destructive-foreground">
      {onCard
        ? message
        : gt`Your answer to “${{ question: refused.text }}” was not accepted: ${{ message }}`}
    </p>
  );
}

export function RequestCard({ run, view, compact }: RequestCardProps) {
  const open = run.ai?.requests.filter((request) => request.answer === undefined) ?? [];
  const [request] = open;
  const follow = useFocusFollows(request?.id, "h3");
  return (
    <>
      <Refusal run={run} shown={request} />
      {request === undefined ? null : (
        <div {...follow} className="min-w-0">
          <OpenRequest
            key={request.id}
            run={run}
            view={view}
            compact={compact}
            request={request}
            waiting={open.length}
          />
        </div>
      )}
    </>
  );
}

function reopenOutcome(run: Run, request: Request, gt: Translate): string {
  const value = request.answer?.value;
  if (value === "ai") return gt`AI decides it`;
  if (value === "keep") {
    return run.step === "ai"
      ? gt`your choice stays locked. AI works around it. If that breaks something, the checks show it.`
      : gt`your choice stays`;
  }
  return itemOf(run, request.path)?.locked === true
    ? gt`you decided it yourself, locked again`
    : gt`you decide it yourself`;
}

function AnsweredRequest({ run, request }: { readonly run: Run; readonly request: Request }) {
  const gt = useGT();
  if (request.kind === "reopen") {
    const outcome = reopenOutcome(run, request, gt);
    return (
      <li className="space-y-1 rounded-lg border p-3 text-sm wrap-anywhere">
        <p className="font-medium">{gt`Reopen request answered: ${{ outcome }}`}</p>
        <p>{itemOf(run, request.path)?.title ?? request.path}</p>
      </li>
    );
  }
  const file = fileName(request.path);
  const value = request.answer?.value;
  return (
    <li className="space-y-1 rounded-lg border p-3 text-sm wrap-anywhere">
      <Badge variant="success">{gt`Answered`}</Badge>
      <p>{request.text}</p>
      <p className="font-medium">{value === LEAVE_TO_ME ? gt`Leave ${{ file }} to me` : value}</p>
    </li>
  );
}

export function AnsweredRequests({ run }: { readonly run: Run }) {
  const answered = run.ai?.requests.filter((request) => request.answer !== undefined) ?? [];
  if (answered.length === 0) return null;
  return (
    <details className="min-w-0">
      <summary className="cursor-pointer text-sm font-medium">
        <T>AI questions and answers</T>
      </summary>
      <ul className="mt-2 space-y-2">
        {answered.map((request) => (
          <AnsweredRequest key={request.id} run={run} request={request} />
        ))}
      </ul>
    </details>
  );
}
