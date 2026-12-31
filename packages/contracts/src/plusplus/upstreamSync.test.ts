import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { WsRpcGroup } from "../rpc.ts";
import { PlusplusRpcs } from "./rpc.ts";
import { UpstreamSyncEvent } from "./upstreamSync.ts";

const decodeEvent = Schema.decodeUnknownSync(UpstreamSyncEvent);

const events = [
  { _tag: "syncStarted", tag: "v1.2.3", upstreamRef: "refs/upstream-sync/v1.2.3", pathCount: 4 },
  { _tag: "phaseChanged", phase: "prepare", status: "completed" },
  { _tag: "pathResolved", path: "src/a.ts", class: "legacy", rule: "take-upstream" },
  { _tag: "seamOutcome", path: "src/a.ts", seamId: "seam-1", outcome: "kept", stop: 3 },
  { _tag: "gateResult", gate: "check:changed", status: "failed", detail: "lint" },
  { _tag: "syncHalted", stops: [{ stop: 3, path: "src/a.ts", reason: "Merge conflict" }] },
  { _tag: "syncReady" },
  { _tag: "syncFinished", branch: "sync/upstream-v1.2.3", pushCommands: ["git push origin x"] },
] as const;

describe("upstream sync contract", () => {
  it("exposes no legacy upstream-sync RPCs", () => {
    const tags = [...PlusplusRpcs.map((rpc) => rpc._tag), ...WsRpcGroup.requests.keys()];
    expect(tags.filter((tag) => tag.startsWith("plusplus.upstreamSync."))).toEqual([]);
  });

  it("round-trips every event of the issue's list", () => {
    const codec = Schema.fromJsonString(UpstreamSyncEvent);
    for (const event of events) {
      const text = Schema.encodeSync(codec)(event);
      expect(Schema.decodeSync(codec)(text)).toEqual(event);
    }
    expect(new Set(events.map((event) => event._tag)).size).toBe(8);
  });

  it("ignores keys a later issue adds", () => {
    const decoded = decodeEvent({
      _tag: "syncReady",
      later: "field",
    });
    expect(decoded).toEqual({ _tag: "syncReady" });
  });

  it("round-trips the action on stops and on a passed gateResult", () => {
    const codec = Schema.fromJsonString(UpstreamSyncEvent);
    const roundTrip = (event: unknown) =>
      Schema.decodeSync(codec)(Schema.encodeSync(codec)(decodeEvent(event)));
    const passedGate = {
      _tag: "gateResult",
      gate: "vp i",
      status: "passed",
      action: { kind: "auto", commands: ["vp i"] },
    };
    const halted = {
      _tag: "syncHalted",
      stops: [
        {
          stop: 4,
          reason: "Gate failed",
          action: {
            kind: "user",
            next: "resume",
            commands: ["vp run fix 'a b'"],
            cwd: "/repos/t3code-upstream-sync-v1.2.3",
          },
        },
        { stop: 2, path: "src/a.ts", reason: "Overlap", action: { kind: "agent", commands: [] } },
      ],
    };
    expect(roundTrip(passedGate)).toEqual(passedGate);
    expect(roundTrip(halted)).toEqual(halted);
  });

  it("decodes stops and gate results saved without an action", () => {
    const legacyStop = { stop: 3, path: "src/a.ts", reason: "Merge conflict" };
    const legacyGate = { _tag: "gateResult", gate: "check:changed", status: "failed" };
    expect(decodeEvent(legacyGate)).toEqual(legacyGate);
    expect(decodeEvent({ _tag: "syncHalted", stops: [legacyStop] })).toEqual({
      _tag: "syncHalted",
      stops: [legacyStop],
    });
  });

  it("rejects an unknown action kind or next", () => {
    const stop = { stop: 4, reason: "x" };
    const decodeStopEvent = (action: unknown) =>
      decodeEvent({ _tag: "syncHalted", stops: [{ ...stop, action }] });
    expect(() => decodeStopEvent({ kind: "robot", commands: [] })).toThrow();
    expect(() => decodeStopEvent({ kind: "user", next: "retry", commands: [] })).toThrow();
  });
});
