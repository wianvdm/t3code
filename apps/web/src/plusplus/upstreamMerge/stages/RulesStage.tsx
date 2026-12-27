import { T, useGT, useLocale, Var } from "gt-react";
import { CheckIcon } from "lucide-react";
import { useSyncExternalStore, type ReactNode } from "react";

import type { StageProps } from "../mergeView.logic";

const MINUTE_MS = 60_000;
const ELAPSED_REFRESH_MS = 30_000;

function minutesSince(startedAt: string) {
  return Math.max(0, Math.floor((Date.now() - Date.parse(startedAt)) / MINUTE_MS));
}

function useElapsedMinutes(startedAt: string) {
  const subscribe = (onChange: () => void) => {
    const timer = setInterval(onChange, ELAPSED_REFRESH_MS);
    return () => clearInterval(timer);
  };
  const read = () => minutesSince(startedAt);
  return useSyncExternalStore(subscribe, read, read);
}

function CompletedRule({ children }: { readonly children: ReactNode }) {
  return (
    <li className="flex items-start gap-3">
      <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-success/12 text-success">
        <CheckIcon aria-hidden="true" className="size-3.5" />
      </span>
      <div className="min-w-0">{children}</div>
    </li>
  );
}

function ElapsedCard({ startedAt }: { readonly startedAt: string }) {
  const gt = useGT();
  const elapsed = useElapsedMinutes(startedAt);
  const numberFormat = new Intl.NumberFormat(useLocale());
  return (
    <div className="rounded-lg border p-4">
      <div className="text-2xl font-semibold">
        {gt`${{ elapsed: numberFormat.format(elapsed) }} min`}
      </div>
      <div className="text-sm text-muted-foreground">
        <T>elapsed</T>
      </div>
    </div>
  );
}

export function RulesStage({ run, view }: StageProps) {
  const gt = useGT();
  const rebuilding = run.removal?.reason === "rebuild";
  const numberFormat = new Intl.NumberFormat(useLocale());
  const done = run.progress?.done ?? 0;
  const total = run.progress?.total ?? run.files;
  const progress = total === undefined ? 0 : Math.min(done, total);
  const progressLabel = run.progress?.label ?? gt`Checking files`;
  const progressText =
    total === undefined
      ? progressLabel
      : gt`${{ done: numberFormat.format(progress) }} of ${{ total: numberFormat.format(total) }} files checked`;

  return (
    <section aria-labelledby="rules-stage-title" className="space-y-6">
      <div className="space-y-2">
        <h2 id="rules-stage-title" className="text-xl font-semibold">
          {rebuilding ? <T>Rebuilding the merge</T> : <T>Rules: checking files</T>}
        </h2>
        <p className="text-sm text-muted-foreground">
          {rebuilding ? (
            view.headline
          ) : (
            <T>Nothing is waiting for you. You can leave this page and come back.</T>
          )}
        </p>
        <p className="text-sm">
          <T>Rules take everything your fork never touched and put back your recorded edits.</T>
        </p>
      </div>

      <div className={rebuilding ? "grid gap-3" : "grid grid-cols-2 gap-3"}>
        <div className="rounded-lg border p-4">
          <div className="text-2xl font-semibold">
            {total === undefined ? progressLabel : numberFormat.format(progress)}
          </div>
          {total === undefined ? null : (
            <div className="text-sm text-muted-foreground">
              {gt`of ${{ total: numberFormat.format(total) }} files checked`}
            </div>
          )}
        </div>
        {rebuilding ? null : <ElapsedCard startedAt={run.stepStartedAt} />}
      </div>
      <div
        role="progressbar"
        aria-label={gt`Rules progress`}
        aria-valuemin={total === undefined ? undefined : 0}
        aria-valuemax={total}
        aria-valuenow={total === undefined ? undefined : progress}
        aria-valuetext={progressText}
        className="h-2 overflow-hidden rounded-full bg-border"
      >
        <div
          className={`h-full rounded-full ${total === undefined ? "w-full bg-primary/25" : "bg-primary"}`}
          style={
            total === undefined
              ? undefined
              : { width: `${total === 0 ? 0 : (progress / total) * 100}%` }
          }
        />
      </div>

      <section aria-labelledby="current-rule-step" className="overflow-hidden rounded-lg border">
        <h3 id="current-rule-step" className="border-b px-4 py-3 font-medium">
          <T>Current step</T>
        </h3>
        <ol className="space-y-4 p-4 text-sm">
          {rebuilding ? null : (
            <>
              <CompletedRule>
                <div>
                  <T>
                    Download <Var>{run.tag}</Var>
                  </T>
                </div>
                <div className="text-muted-foreground">
                  <T>Tag is local.</T>
                </div>
              </CompletedRule>
              <CompletedRule>
                <div>
                  <T>Set up the merge folder</T>
                </div>
                <div className="font-mono text-xs break-all text-muted-foreground">
                  {run.branch}
                </div>
              </CompletedRule>
            </>
          )}
          <li className="flex items-start gap-3">
            <span
              aria-hidden="true"
              className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full border-2 border-primary"
            >
              <span className="size-2 rounded-full bg-primary" />
            </span>
            <div>
              <div>
                <T>Check files with rules</T>
              </div>
              <div className="text-muted-foreground">
                <T>Progress is saved as it goes.</T>
              </div>
            </div>
          </li>
        </ol>
      </section>
    </section>
  );
}

export function Banner(_props: StageProps) {
  return null;
}
