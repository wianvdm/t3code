import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_TERMINAL_ID, TerminalSummary } from "./terminal.ts";

function decodeSync<S extends Schema.Top>(schema: S, input: unknown): Schema.Schema.Type<S> {
  return Schema.decodeUnknownSync(schema as never)(input) as Schema.Schema.Type<S>;
}

describe("TerminalSummary", () => {
  const base = {
    threadId: "thread-1",
    terminalId: DEFAULT_TERMINAL_ID,
    cwd: "/tmp/project",
    worktreePath: null,
    status: "running",
    pid: 1234,
    exitCode: null,
    exitSignal: null,
    hasRunningSubprocess: true,
    label: "Primary",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };

  it("decodes summaries from an older server that has no startedAt", () => {
    const summary = decodeSync(TerminalSummary, base);
    expect(summary.startedAt).toBeUndefined();
  });

  it("keeps the session start time when a newer server reports it", () => {
    const summary = decodeSync(TerminalSummary, {
      ...base,
      startedAt: "2026-01-01T00:00:01.000Z",
    });
    expect(summary.startedAt).toBe("2026-01-01T00:00:01.000Z");
  });
});
