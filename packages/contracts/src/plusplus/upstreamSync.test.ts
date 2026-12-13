import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  UPSTREAM_SYNC_GUARDED_RPC_SCOPES,
  UPSTREAM_SYNC_SERVER_RPC_SCOPES,
  UPSTREAM_SYNC_WS_METHODS,
  UpstreamSyncEvent,
  UpstreamSyncRpcs,
  UpstreamSyncRun,
  UpstreamSyncRunId,
  UpstreamSyncStreamItem,
  UpstreamSyncTag,
} from "./upstreamSync.ts";

const decodeEvent = Schema.decodeUnknownSync(UpstreamSyncEvent);
const decodeRun = Schema.decodeUnknownSync(UpstreamSyncRun);
const decodeStreamItem = Schema.decodeUnknownSync(UpstreamSyncStreamItem);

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

const encodedRun = {
  runId: "run-1",
  projectId: "project-1",
  tag: "v1.2.3",
  forkCheckoutPath: "/repos/t3code",
  worktreePath: "/repos/t3code-upstream-sync-v1.2.3",
  branch: "sync/upstream-v1.2.3",
  phase: "verify",
  status: "halted",
  lastCompletedPhase: "prepare",
  haltReason: "verify failed",
  stops: [],
  events,
  createdAt: "2026-12-02T10:00:00.000Z",
  updatedAt: "2026-12-02T10:05:00.000Z",
} as const;

describe("upstream sync contract", () => {
  it("round-trips every event of the issue's list", () => {
    const codec = Schema.fromJsonString(UpstreamSyncEvent);
    for (const event of events) {
      const text = Schema.encodeSync(codec)(event);
      expect(Schema.decodeSync(codec)(text)).toEqual(event);
    }
    expect(new Set(events.map((event) => event._tag)).size).toBe(8);
  });

  it("round-trips a run through its JSON form", () => {
    const codec = Schema.fromJsonString(UpstreamSyncRun);
    const run = decodeRun(encodedRun);
    expect(JSON.parse(Schema.encodeSync(codec)(run))).toEqual(encodedRun);
  });

  it("ignores keys a later issue adds", () => {
    const decoded = decodeEvent({
      _tag: "syncReady",
      later: "field",
    });
    expect(decoded).toEqual({ _tag: "syncReady" });
  });

  it("accepts only stable upstream tags", () => {
    const accepts = Schema.is(UpstreamSyncTag);
    expect(accepts("v1.2.3")).toBe(true);
    for (const tag of ["1.2.3", "v1.2", "v1.2.3-nightly.20260101.1", "v1.2.3 ", "v1.2.3\n"]) {
      expect(accepts(tag)).toBe(false);
    }
  });

  it("rejects run ids that could escape the state directory", () => {
    const accepts = Schema.is(UpstreamSyncRunId);
    expect(accepts("0a1b-2c")).toBe(true);
    for (const runId of ["../run", "a/b", "a\b", "", "a".repeat(65)]) {
      expect(accepts(runId)).toBe(false);
    }
  });

  it("keeps the handoff thread on a run and decodes a run saved without one", () => {
    const withThread = { ...encodedRun, handoffThreadId: "thread-1" };
    expect(decodeRun(withThread).handoffThreadId).toBe("thread-1");
    expect(decodeRun(encodedRun).handoffThreadId).toBeUndefined();
  });

  it("starts a stream with the run, then adds single events", () => {
    const decode = decodeStreamItem;
    expect(decode({ _tag: "snapshot", run: encodedRun })._tag).toBe("snapshot");
    expect(
      decode({ _tag: "event", event: { _tag: "syncReady" }, phase: "verify", status: "ready" }),
    ).toEqual({ _tag: "event", event: { _tag: "syncReady" }, phase: "verify", status: "ready" });
    const halted = {
      _tag: "event",
      event: { _tag: "syncHalted", stops: [] },
      phase: "preflight",
      status: "halted",
      haltReason: "node is not on PATH.",
    };
    expect(decode(halted)).toEqual(halted);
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

  it("decodes stops, gate results and a run saved without an action", () => {
    const legacyStop = { stop: 3, path: "src/a.ts", reason: "Merge conflict" };
    const legacyGate = { _tag: "gateResult", gate: "check:changed", status: "failed" };
    expect(decodeEvent(legacyGate)).toEqual(legacyGate);
    const run = decodeRun({ ...encodedRun, stops: [legacyStop] });
    expect(run.stops).toEqual([legacyStop]);
    expect(run.stops[0]).not.toHaveProperty("action");
    expect(decodeRun(encodedRun).events).toEqual(events);
  });

  it("rejects an unknown action kind or next", () => {
    const stop = { stop: 4, reason: "x" };
    const decodeStopEvent = (action: unknown) =>
      decodeEvent({ _tag: "syncHalted", stops: [{ ...stop, action }] });
    expect(() => decodeStopEvent({ kind: "robot", commands: [] })).toThrow();
    expect(() => decodeStopEvent({ kind: "user", next: "retry", commands: [] })).toThrow();
  });

  it("names every method under plusplus.upstreamSync and scopes each exactly once", () => {
    const methods = Object.values(UPSTREAM_SYNC_WS_METHODS);
    expect(methods.every((method) => method.startsWith("plusplus.upstreamSync."))).toBe(true);
    expect(UpstreamSyncRpcs.map((rpc) => rpc._tag).sort()).toEqual([...methods].sort());
    expect(Object.keys(UPSTREAM_SYNC_SERVER_RPC_SCOPES).sort()).toEqual(
      [
        UPSTREAM_SYNC_WS_METHODS.current,
        UPSTREAM_SYNC_WS_METHODS.status,
        UPSTREAM_SYNC_WS_METHODS.subscribe,
        UPSTREAM_SYNC_WS_METHODS.handoffPrompt,
      ].sort(),
    );
    expect(Object.values(UPSTREAM_SYNC_SERVER_RPC_SCOPES)).toEqual(
      Array(4).fill("orchestration:read"),
    );
    expect(Object.values(UPSTREAM_SYNC_GUARDED_RPC_SCOPES)).toEqual(
      Array(7).fill("orchestration:operate"),
    );
  });
});
