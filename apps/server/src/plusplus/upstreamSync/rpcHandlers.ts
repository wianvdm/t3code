import {
  UPSTREAM_SYNC_WS_METHODS,
  type UpstreamSyncProjectInput,
  type UpstreamSyncRecordHandoffInput,
  type UpstreamSyncRunInput,
  type UpstreamSyncStartInput,
} from "@t3tools/contracts/plusplus/upstreamSync";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import * as UpstreamMergeRpcHandlers from "../upstreamMerge/rpcHandlers.ts";
import { UpstreamSyncService } from "./UpstreamSyncService.ts";

export const handlers = {
  ...UpstreamMergeRpcHandlers.handlers,
  [UPSTREAM_SYNC_WS_METHODS.start]: (input: UpstreamSyncStartInput) =>
    UpstreamSyncService.use((service) => service.start(input)),
  [UPSTREAM_SYNC_WS_METHODS.current]: (input: UpstreamSyncProjectInput) =>
    UpstreamSyncService.use((service) => service.current(input)),
  [UPSTREAM_SYNC_WS_METHODS.status]: (input: UpstreamSyncRunInput) =>
    UpstreamSyncService.use((service) => service.status(input.runId)),
  [UPSTREAM_SYNC_WS_METHODS.subscribe]: (input: UpstreamSyncRunInput) =>
    Stream.unwrap(Effect.map(UpstreamSyncService, (service) => service.subscribe(input.runId))),
  [UPSTREAM_SYNC_WS_METHODS.cancel]: (input: UpstreamSyncRunInput) =>
    UpstreamSyncService.use((service) => service.cancel(input.runId)),
  [UPSTREAM_SYNC_WS_METHODS.resume]: (input: UpstreamSyncRunInput) =>
    UpstreamSyncService.use((service) => service.resume(input.runId)),
  [UPSTREAM_SYNC_WS_METHODS.rerun]: (input: UpstreamSyncRunInput) =>
    UpstreamSyncService.use((service) => service.rerun(input.runId)),
  [UPSTREAM_SYNC_WS_METHODS.finish]: (input: UpstreamSyncRunInput) =>
    UpstreamSyncService.use((service) => service.finish(input.runId)),
  [UPSTREAM_SYNC_WS_METHODS.discard]: (input: UpstreamSyncRunInput) =>
    UpstreamSyncService.use((service) => service.discard(input.runId)),
  [UPSTREAM_SYNC_WS_METHODS.handoffPrompt]: (input: UpstreamSyncRunInput) =>
    UpstreamSyncService.use((service) =>
      Effect.map(service.handoffPrompt(input.runId), (prompt) => ({ prompt })),
    ),
  [UPSTREAM_SYNC_WS_METHODS.recordHandoff]: (input: UpstreamSyncRecordHandoffInput) =>
    UpstreamSyncService.use((service) => service.recordHandoff(input.runId, input.threadId)),
};

export const RPC_AGGREGATES = {
  [UPSTREAM_SYNC_WS_METHODS.start]: "plusplus",
  [UPSTREAM_SYNC_WS_METHODS.current]: "plusplus",
  [UPSTREAM_SYNC_WS_METHODS.status]: "plusplus",
  [UPSTREAM_SYNC_WS_METHODS.subscribe]: "plusplus",
  [UPSTREAM_SYNC_WS_METHODS.cancel]: "plusplus",
  [UPSTREAM_SYNC_WS_METHODS.resume]: "plusplus",
  [UPSTREAM_SYNC_WS_METHODS.rerun]: "plusplus",
  [UPSTREAM_SYNC_WS_METHODS.finish]: "plusplus",
  [UPSTREAM_SYNC_WS_METHODS.discard]: "plusplus",
  [UPSTREAM_SYNC_WS_METHODS.handoffPrompt]: "plusplus",
  [UPSTREAM_SYNC_WS_METHODS.recordHandoff]: "plusplus",
} as const;
