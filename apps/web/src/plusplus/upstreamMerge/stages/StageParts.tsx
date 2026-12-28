import { useGT } from "gt-react";
import {
  CheckIcon,
  CircleCheckIcon,
  CircleIcon,
  CircleXIcon,
  ClockIcon,
  CopyIcon,
  InfoIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { Button, cn } from "../../facade";
import { useCopyToClipboard } from "../../facade.upstreamMerge";

export function StageTitle({
  heading,
  text,
}: {
  readonly heading: ReactNode;
  readonly text?: ReactNode;
}) {
  return (
    <div className="space-y-1">
      <h2 data-stage-heading tabIndex={-1} className="text-xl font-semibold text-balance">
        {heading}
      </h2>
      {text === undefined || text === null ? null : (
        <p className="text-sm break-words text-muted-foreground">{text}</p>
      )}
    </div>
  );
}

const bannerTones = {
  waiting: {
    icon: TriangleAlertIcon,
    className: "border-warning/32 bg-warning-surface text-warning-foreground",
  },
  done: { icon: CheckIcon, className: "border-success/32 bg-success/8 text-success-foreground" },
} as const;

export function StageBanner({
  heading,
  text,
  tone = "waiting",
}: {
  readonly heading: ReactNode;
  readonly text?: ReactNode;
  readonly tone?: keyof typeof bannerTones;
}) {
  const { icon: Icon, className } = bannerTones[tone];
  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-x-2 gap-y-1 border-b px-4 py-3 text-sm",
        className,
      )}
    >
      <Icon aria-hidden="true" className="size-4 shrink-0" />
      <strong className="font-medium">{heading}</strong>
      {text === undefined || text === null ? null : <span className="break-words">{text}</span>}
    </div>
  );
}

type AlertTone = "failed" | "done" | "waiting" | "info";

const alertClasses: Readonly<Record<AlertTone, string>> = {
  failed: "border-destructive/32 bg-destructive/4 text-destructive-foreground",
  done: "border-success/32 bg-success/8 text-success-foreground",
  waiting: "border-warning/32 bg-warning-surface text-warning-foreground",
  info: "border-info/32 bg-info/8 text-info-foreground",
};

const alertIcons = {
  failed: CircleXIcon,
  done: CircleCheckIcon,
  waiting: ClockIcon,
  info: InfoIcon,
} as const;

export function StageAlert({
  tone,
  heading,
  children,
}: {
  readonly tone: AlertTone;
  readonly heading: ReactNode;
  readonly children?: ReactNode;
}) {
  const Icon = alertIcons[tone];
  return (
    <div
      className={cn(
        "flex items-start gap-3 rounded-lg border p-4 text-sm break-words",
        alertClasses[tone],
      )}
    >
      <Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      <div className="min-w-0 space-y-1">
        <p className="font-medium">{heading}</p>
        {children === undefined || children === null ? null : <div>{children}</div>}
      </div>
    </div>
  );
}

export function StageCard({
  title,
  children,
  footer,
}: {
  readonly title: ReactNode;
  readonly children: ReactNode;
  readonly footer?: ReactNode;
}) {
  return (
    <section className="min-w-0 overflow-hidden rounded-lg border border-border">
      <h3 className="border-b border-border px-4 py-3 text-sm font-medium break-words">{title}</h3>
      <div className="min-w-0 p-4">{children}</div>
      {footer === undefined || footer === null ? null : (
        <div className="border-t border-border px-4 py-3">{footer}</div>
      )}
    </section>
  );
}

export function StageRows({ children }: { readonly children: ReactNode }) {
  return <ul className="min-w-0 space-y-4">{children}</ul>;
}

type RowState = "done" | "failed" | "lost" | "waiting" | "working" | "idle";

const rowIcons = {
  done: CheckIcon,
  failed: XIcon,
  lost: XIcon,
  waiting: ClockIcon,
  working: CircleIcon,
  idle: CircleIcon,
} as const;

const rowIconClasses: Readonly<Record<RowState, string>> = {
  done: "bg-success/12 text-success",
  failed: "bg-destructive/12 text-destructive-foreground",
  lost: "bg-destructive/12 text-destructive-foreground",
  waiting: "bg-muted text-muted-foreground",
  working: "bg-info/12 text-info-foreground",
  idle: "bg-muted text-muted-foreground",
};

export function StageRow({
  state,
  label,
  detail,
  children,
}: {
  readonly state: RowState;
  readonly label: ReactNode;
  readonly detail?: ReactNode;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  const Icon = rowIcons[state];
  const stateLabel =
    state === "done"
      ? gt({ context: "merge row state" })`Done`
      : state === "failed"
        ? gt({ context: "merge row state" })`Failed`
        : state === "lost"
          ? gt({ context: "merge row state" })`Lost`
          : state === "waiting"
            ? gt({ context: "merge row state" })`Waiting`
            : state === "working"
              ? gt({ context: "merge row state" })`Working`
              : gt({ context: "merge row state" })`Not started`;
  return (
    <li className="flex min-w-0 items-start gap-3 text-sm">
      <span
        aria-hidden="true"
        className={cn(
          "mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full",
          rowIconClasses[state],
        )}
      >
        <Icon className="size-3.5" />
      </span>
      <span className="sr-only">{stateLabel}</span>
      <div className="min-w-0 flex-1 space-y-1 break-words">
        <div className="font-medium">{label}</div>
        {detail === undefined || detail === null ? null : (
          <div className="text-muted-foreground">{detail}</div>
        )}
        {children}
      </div>
    </li>
  );
}

export function StageStats({
  entries,
}: {
  readonly entries: ReadonlyArray<{ readonly value: string; readonly label: string }>;
}) {
  return (
    <dl className="grid grid-cols-1 gap-3 @min-[420px]/merge:grid-cols-2 @min-[640px]/merge:grid-cols-3">
      {entries.map((entry) => (
        <div
          key={`${entry.label}:${entry.value}`}
          className="flex min-w-0 flex-col rounded-lg border border-border p-3"
        >
          <dt className="order-2 text-xs break-words text-muted-foreground">{entry.label}</dt>
          <dd className="order-1 text-2xl font-semibold break-words">{entry.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function ShareBar({
  value,
  max,
  label,
}: {
  readonly value: number;
  readonly max: number;
  readonly label: string;
}) {
  const current = Math.min(Math.max(0, value), Math.max(0, max));
  const percentage = max <= 0 ? 0 : (current / max) * 100;
  return (
    <div className="space-y-2">
      <p className="text-sm font-medium break-words">{label}</p>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={max}
        aria-valuenow={current}
        className="h-2 overflow-hidden rounded-full bg-border"
      >
        <div className="h-full rounded-full bg-primary" style={{ width: `${percentage}%` }} />
      </div>
    </div>
  );
}

export function CopyButton({ text, label }: { readonly text: string; readonly label?: string }) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const copyLabel = label ?? gt({ context: "verb, copies text" })`Copy`;
  return (
    <Button variant="outline" size="xs" onClick={() => copyToClipboard(text, undefined)}>
      {isCopied ? (
        <CheckIcon aria-hidden="true" className="text-success" />
      ) : (
        <CopyIcon aria-hidden="true" />
      )}
      {isCopied ? gt`Copied` : copyLabel}
    </Button>
  );
}

export function CommandList({ commands }: { readonly commands: ReadonlyArray<string> }) {
  return (
    <ul className="min-w-0 space-y-2">
      {commands.map((command) => (
        <li
          key={command}
          className="flex min-w-0 flex-wrap items-start gap-2 rounded-md border border-border bg-background p-2"
        >
          <code className="min-w-0 flex-1 font-mono text-xs break-all whitespace-pre-wrap">
            {command}
          </code>
          <CopyButton text={command} />
        </li>
      ))}
    </ul>
  );
}
