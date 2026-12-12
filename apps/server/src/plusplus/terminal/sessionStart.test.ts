import { describe, expect, it } from "vite-plus/test";

import {
  initialTerminalSessionStart,
  resetTerminalSessionStart,
  stampTerminalSessionStart,
  terminalSessionStartSummaryFields,
} from "./sessionStart.ts";

describe("terminal session start", () => {
  it("omits the start before spawn, stamps a successful spawn, and clears it on restart", () => {
    const session = initialTerminalSessionStart();
    expect(terminalSessionStartSummaryFields(session)).toEqual({});

    stampTerminalSessionStart(session, "2026-01-01T00:00:01.000Z");
    expect(terminalSessionStartSummaryFields(session)).toEqual({
      startedAt: "2026-01-01T00:00:01.000Z",
    });

    resetTerminalSessionStart(session);
    expect(terminalSessionStartSummaryFields(session)).toEqual({});
  });
});
