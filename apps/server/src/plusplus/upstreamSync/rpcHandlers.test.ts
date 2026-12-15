// oxlint-disable t3code/no-mock-soup-in-tests -- ++ test predates upstream's mock ban; migrate to fakes separately.
import { expect, it } from "@effect/vitest";
import { type ProjectId, ThreadId } from "@t3tools/contracts";
import {
  UPSTREAM_SYNC_WS_METHODS,
  UpstreamSyncRpcs,
  type UpstreamSyncRun,
  type UpstreamSyncStreamItem,
} from "@t3tools/contracts/plusplus/upstreamSync";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Stream from "effect/Stream";

import { handlers, RPC_AGGREGATES } from "./rpcHandlers.ts";
import * as UpstreamSyncService from "./UpstreamSyncService.ts";

const PROJECT_ID = "project-1" as ProjectId;

// Compile-time proof that the handler record satisfies the Rpc group F2 wires.
RpcGroup.make(...UpstreamSyncRpcs).of(handlers);

const runOf = (label: string) => ({ label }) as unknown as UpstreamSyncRun;
const snapshot = (label: string): UpstreamSyncStreamItem => ({
  _tag: "snapshot",
  run: runOf(label),
});

const serviceLayer = Layer.mock(UpstreamSyncService.UpstreamSyncService)({
  start: (input) => Effect.succeed(runOf(`start:${input.projectId}:${input.tag}`)),
  current: (input) => Effect.succeed(runOf(`current:${input.projectId}`)),
  status: (runId) => Effect.succeed(runOf(`status:${runId}`)),
  subscribe: (runId) => Stream.make(snapshot(`subscribe:${runId}`)),
  cancel: (runId) => Effect.succeed(runOf(`cancel:${runId}`)),
  resume: (runId) => Effect.succeed(runOf(`resume:${runId}`)),
  rerun: (runId) => Effect.succeed(runOf(`rerun:${runId}`)),
  finish: (runId) => Effect.succeed(runOf(`finish:${runId}`)),
  discard: (runId) => Effect.succeed(runOf(`discard:${runId}`)),
  handoffPrompt: (runId) => Effect.succeed(`prompt:${runId}`),
  recordHandoff: (runId, threadId) => Effect.succeed(runOf(`recordHandoff:${runId}:${threadId}`)),
});

it.effect("maps each method straight to its service method", () =>
  Effect.gen(function* () {
    const labelOf = (run: unknown) => (run as { readonly label: string }).label;
    expect(
      labelOf(
        yield* handlers[UPSTREAM_SYNC_WS_METHODS.start]({ projectId: PROJECT_ID, tag: "v1.2.3" }),
      ),
    ).toBe("start:project-1:v1.2.3");
    expect(
      labelOf(yield* handlers[UPSTREAM_SYNC_WS_METHODS.current]({ projectId: PROJECT_ID })),
    ).toBe("current:project-1");
    for (const method of ["status", "cancel", "resume", "rerun", "finish", "discard"] as const) {
      const handler = handlers[UPSTREAM_SYNC_WS_METHODS[method]];
      expect(labelOf(yield* handler({ runId: "run-1" }))).toBe(`${method}:run-1`);
    }
    expect(yield* handlers[UPSTREAM_SYNC_WS_METHODS.handoffPrompt]({ runId: "run-1" })).toEqual({
      prompt: "prompt:run-1",
    });
    expect(
      labelOf(
        yield* handlers[UPSTREAM_SYNC_WS_METHODS.recordHandoff]({
          runId: "run-1",
          threadId: ThreadId.make("thread-1"),
        }),
      ),
    ).toBe("recordHandoff:run-1:thread-1");
  }).pipe(Effect.provide(serviceLayer)),
);

it.effect("streams the service's subscription", () =>
  Effect.gen(function* () {
    const items = yield* handlers[UPSTREAM_SYNC_WS_METHODS.subscribe]({ runId: "run-1" }).pipe(
      Stream.runCollect,
    );
    expect(Array.from(items)).toEqual([snapshot("subscribe:run-1")]);
  }).pipe(Effect.provide(serviceLayer)),
);

it("puts every method in the plusplus aggregate", () => {
  expect(Object.keys(RPC_AGGREGATES).sort()).toEqual(
    Object.values(UPSTREAM_SYNC_WS_METHODS).sort(),
  );
  expect(new Set(Object.values(RPC_AGGREGATES))).toEqual(new Set(["plusplus"]));
});
