// oxlint-disable t3code/no-mock-soup-in-tests -- ++ test predates upstream's mock ban; migrate to fakes separately.
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import {
  UpstreamSyncFailure,
  type UpstreamSyncRun,
  type UpstreamSyncStop,
} from "@t3tools/contracts/plusplus/upstreamSync";
import { buildUpstreamSyncHandoffPrompt } from "@t3tools/plusplus/upstreamSyncHandoff";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import { actionForStop, isAgentAction } from "../../../plusplus/upstreamSync/actions.ts";
import * as UpstreamSyncService from "../../../plusplus/upstreamSync/UpstreamSyncService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as UpstreamSyncHandlers from "./handlers.ts";
import { UpstreamSyncToolkit } from "./tools.ts";

const threadId = ThreadId.make("thread:upstream-sync");
const projectId = ProjectId.make("project:fork");

const EPOCH = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

const runOf = (runId: string): UpstreamSyncRun => ({
  runId,
  projectId,
  tag: "v0.1.13",
  forkCheckoutPath: "/work/fork",
  worktreePath: "/work/fork-sync",
  branch: "sync/upstream-v0.1.13",
  phase: "preflight",
  status: "running",
  stops: [],
  events: [],
  createdAt: EPOCH,
  updatedAt: EPOCH,
});

const serviceCalls: Array<string> = [];
const statusRuns = new Map<string, UpstreamSyncRun>();
// Stops of halted runs the fake service hands off like the real one: agent-routed stops only, none left is refused.
const haltedRunStops = new Map<string, ReadonlyArray<UpstreamSyncStop>>();
const handoffFor = (runId: string) => {
  const stops = haltedRunStops.get(runId);
  if (stops === undefined) return Effect.succeed(`prompt for ${runId}`);
  const agentStops = stops.filter((stop) => isAgentAction(actionForStop(stop)));
  if (agentStops.length === 0) {
    return Effect.fail(
      new UpstreamSyncFailure({
        code: "invalid_state",
        message: "Only a halted sync with agent-routed stops can be handed off.",
      }),
    );
  }
  return Effect.succeed(
    buildUpstreamSyncHandoffPrompt({
      tag: "v0.1.13",
      worktreePath: "/work/fork-sync",
      stops: agentStops,
    }),
  );
};
const recordedService = Layer.mock(UpstreamSyncService.UpstreamSyncService)({
  start: (input) =>
    Effect.sync(() => {
      serviceCalls.push(`start:${input.projectId}:${input.tag}`);
      return runOf("start");
    }),
  current: (input) =>
    Effect.sync(() => {
      serviceCalls.push(`current:${input.projectId}`);
      return null;
    }),
  status: (runId) =>
    Effect.sync(() => {
      serviceCalls.push(`status:${runId}`);
      return UpstreamSyncService.projectUpstreamSyncRun(statusRuns.get(runId) ?? runOf("status"));
    }),
  resume: (runId) =>
    Effect.sync(() => {
      serviceCalls.push(`resume:${runId}`);
      return runOf("resume");
    }),
  rerun: (runId) =>
    Effect.sync(() => {
      serviceCalls.push(`rerun:${runId}`);
      return runOf("rerun");
    }),
  handoffPrompt: (runId) =>
    Effect.suspend(() => {
      serviceCalls.push(`handoffPrompt:${runId}`);
      return handoffFor(runId);
    }),
  subscribe: () => Stream.empty,
});

const callerLayer = (runtimeMode: "full-access" | "approval-required") =>
  Layer.mergeAll(
    recordedService,
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("environment:upstream-sync"),
      requestNamespace: "provider:upstream-sync",
      thread: {
        threadId,
        providerSessionId: "provider:upstream-sync",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(["orchestration" as const]),
      issuedAt: 0,
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: () => Effect.succeed(liveThreadShell(threadId, { runtimeMode })),
    }),
  );

const withToolkit = <A, E, R>(
  runtimeMode: "full-access" | "approval-required",
  body: (
    handle: <Name extends keyof typeof UpstreamSyncToolkit.tools>(
      name: Name,
      params: unknown,
    ) => Effect.Effect<unknown, never, never>,
  ) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const toolkit = yield* UpstreamSyncToolkit;
    const handle = (name: string, params: unknown) =>
      (
        toolkit.handle as unknown as (
          name: string,
          params: unknown,
        ) => Effect.Effect<Stream.Stream<{ readonly result: unknown }>>
      )(name, params).pipe(
        Effect.flatMap(Stream.runCollect),
        Effect.map((parts) => parts.at(-1)?.result),
      );
    return yield* body(handle as never);
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(UpstreamSyncHandlers.layer).pipe(
        Layer.provideMerge(callerLayer(runtimeMode)),
      ),
    ),
  );

it.effect(
  "exposes start, current, status, resume, rerun and the handoff prompt, and nothing that ends a sync",
  () =>
    Effect.sync(() => {
      expect(Object.keys(UpstreamSyncToolkit.tools).toSorted()).toEqual([
        "t3_upstream_sync_current",
        "t3_upstream_sync_handoff_prompt",
        "t3_upstream_sync_rerun",
        "t3_upstream_sync_resume",
        "t3_upstream_sync_start",
        "t3_upstream_sync_status",
      ]);
    }),
);

it.effect("passes each call straight to the service for a full-access caller", () =>
  Effect.gen(function* () {
    serviceCalls.length = 0;
    yield* withToolkit("full-access", (handle) =>
      Effect.gen(function* () {
        expect(
          yield* handle("t3_upstream_sync_start", { projectId, tag: "v0.1.13" }),
        ).toMatchObject({
          runId: "start",
        });
        expect(yield* handle("t3_upstream_sync_current", { projectId })).toBeNull();
        yield* handle("t3_upstream_sync_status", { runId: "run-1" });
        yield* handle("t3_upstream_sync_resume", { runId: "run-1" });
        yield* handle("t3_upstream_sync_rerun", { runId: "run-1" });
        expect(yield* handle("t3_upstream_sync_handoff_prompt", { runId: "run-1" })).toEqual({
          prompt: "prompt for run-1",
        });
      }),
    );
    expect(serviceCalls).toEqual([
      "start:project:fork:v0.1.13",
      "current:project:fork",
      "status:run-1",
      "resume:run-1",
      "rerun:run-1",
      "handoffPrompt:run-1",
    ]);
  }),
);

it.effect("returns MCP status without stale events from the service's stored run", () =>
  Effect.gen(function* () {
    const firstStart = { _tag: "phaseChanged", phase: "preflight", status: "started" } as const;
    const restarted = { _tag: "phaseChanged", phase: "preflight", status: "started" } as const;
    const staleGate = {
      _tag: "gateResult",
      gate: "preflight",
      status: "failed",
      detail: "Remove the old branch, then resume.",
      action: {
        kind: "user",
        next: "resume",
        commands: ["git branch -D sync/upstream-v0.1.13"],
      },
    } as const;
    const staleHalt = {
      _tag: "syncHalted",
      stops: [
        {
          stop: 4,
          reason: "Remove the old branch, then resume.",
          action: staleGate.action,
        },
      ],
    } as const;
    const stored = {
      ...runOf("run-stale"),
      events: [firstStart, staleGate, staleHalt, restarted],
    } satisfies UpstreamSyncRun;
    statusRuns.set(stored.runId, stored);

    yield* withToolkit("full-access", (handle) =>
      Effect.gen(function* () {
        const result = (yield* handle("t3_upstream_sync_status", {
          runId: stored.runId,
        })) as UpstreamSyncRun;
        expect(result.events).toEqual([firstStart, restarted]);
        expect(statusRuns.get(stored.runId)?.events).toEqual(stored.events);
      }),
    );
  }),
);

it.effect("refuses to change the environment below full access without reaching the service", () =>
  Effect.gen(function* () {
    serviceCalls.length = 0;
    yield* withToolkit("approval-required", (handle) =>
      Effect.gen(function* () {
        for (const [name, params] of [
          ["t3_upstream_sync_start", { projectId, tag: "v0.1.13" }],
          ["t3_upstream_sync_resume", { runId: "run-1" }],
          ["t3_upstream_sync_rerun", { runId: "run-1" }],
        ] as const) {
          expect(yield* handle(name, params)).toMatchObject({ code: "capability_denied" });
        }
      }),
    );
    expect(serviceCalls).toEqual([]);
  }),
);

it.effect("returns the handoff prompt below full access, since it only reads", () =>
  withToolkit("approval-required", (handle) =>
    Effect.gen(function* () {
      expect(yield* handle("t3_upstream_sync_handoff_prompt", { runId: "run-1" })).toEqual({
        prompt: "prompt for run-1",
      });
    }),
  ),
);

it.effect("rejects the handoff prompt of a halt whose stops are all for the user", () =>
  Effect.gen(function* () {
    haltedRunStops.set("run-user-only", [
      {
        stop: 4,
        reason: "gh is not signed in",
        action: { kind: "user", next: "rerun", commands: ["gh auth login"] },
      },
      {
        stop: 3,
        path: "docs/user-only.md",
        reason: "sync branch exists",
        action: { kind: "user", next: "discard", commands: [] },
      },
    ]);
    yield* withToolkit("full-access", (handle) =>
      Effect.gen(function* () {
        expect(
          yield* handle("t3_upstream_sync_handoff_prompt", { runId: "run-user-only" }),
        ).toMatchObject({ _tag: "UpstreamSyncFailure", code: "invalid_state" });
      }),
    );
  }),
);

it.effect("returns a handoff prompt with only the agent stops of a mixed halt", () =>
  Effect.gen(function* () {
    haltedRunStops.set("run-mixed", [
      {
        stop: 3,
        path: "docs/user-only.md",
        reason: "sync branch exists",
        action: { kind: "user", next: "rerun", commands: [] },
      },
      { stop: 2, path: "apps/server/src/agent-only.ts", reason: "Merge conflict" },
    ]);
    yield* withToolkit("full-access", (handle) =>
      Effect.gen(function* () {
        const result = (yield* handle("t3_upstream_sync_handoff_prompt", {
          runId: "run-mixed",
        })) as { readonly prompt: string };
        expect(result.prompt).toContain("apps/server/src/agent-only.ts");
        expect(result.prompt).not.toContain("docs/user-only.md");
      }),
    );
  }),
);
