export interface TerminalSessionStartState {
  /**
   * When the session's current PTY was spawned. Null until the spawn succeeds; only
   * startSession sets it, so activity, resize, and attach never move it and a restart does.
   */
  startedAt: string | null;
}

export const initialTerminalSessionStart = (): TerminalSessionStartState => ({ startedAt: null });

// A (re)start owns no PTY until a spawn succeeds; the previous process's start must not survive.
export const resetTerminalSessionStart = (session: TerminalSessionStartState): void => {
  session.startedAt = null;
};

// Only a successful spawn supplies a truthful process start; failed starts keep the reset value.
export const stampTerminalSessionStart = (
  session: TerminalSessionStartState,
  startedAt: string,
): void => {
  session.startedAt = startedAt;
};

export const terminalSessionStartSummaryFields = (session: TerminalSessionStartState) =>
  session.startedAt === null ? {} : { startedAt: session.startedAt };
