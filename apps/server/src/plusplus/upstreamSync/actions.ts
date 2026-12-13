import type {
  UpstreamSyncAction,
  UpstreamSyncActionNext,
  UpstreamSyncStop,
} from "@t3tools/contracts/plusplus/upstreamSync";

export const I18N_OVERLAY_GATE = "i18n-overlay";
export const FINISH_STATE_GATE = "finish-state";
export const FINISH_COMMIT_GATE = "finish-commit";
export const CHECK_CHANGED_GATE = "check:changed";

const SHELL_SAFE_PATTERN = /^[A-Za-z0-9_./:@=+-]+$/;

export const AGENT_ACTION: UpstreamSyncAction = { kind: "agent", commands: [] };

export const autoAction = (): UpstreamSyncAction => ({ kind: "auto", commands: [] });

export const userAction = (input: {
  readonly next: UpstreamSyncActionNext;
  readonly commands?: ReadonlyArray<string>;
  readonly cwd?: string;
}): UpstreamSyncAction => ({
  kind: "user",
  next: input.next,
  commands: input.commands ?? [],
  ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
});

/** POSIX single quotes, only when the value has characters a shell would interpret. */
export const shellQuote = (value: string): string =>
  SHELL_SAFE_PATTERN.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;

/** Every gate hands off to an agent except finish-state, whose drift a rerun re-verifies. */
export const actionForGate = (gate: string): UpstreamSyncAction =>
  gate === FINISH_STATE_GATE ? userAction({ next: "rerun" }) : AGENT_ACTION;

export const decorateAction = (
  action: UpstreamSyncAction | undefined,
  fallback: UpstreamSyncAction,
): UpstreamSyncAction => {
  if (action === undefined) return fallback;
  if (action.kind === "user" && action.next === undefined) return { ...action, next: "rerun" };
  return action;
};

export const actionForStop = (stop: UpstreamSyncStop): UpstreamSyncAction =>
  decorateAction(stop.action, AGENT_ACTION);

export const isAgentAction = (action: UpstreamSyncAction | undefined): boolean =>
  action === undefined || action.kind === "agent";
