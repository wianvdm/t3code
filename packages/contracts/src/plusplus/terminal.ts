import * as Schema from "effect/Schema";

/**
 * When the session's current PTY was spawned, stamped by the terminal manager. Optional so
 * clients talking to an older server still decode; absent means the start time is unknown.
 */
export const TerminalSummaryStartedAtField = Schema.optional(Schema.String);
