import { CommandId, OrchestratorMcpFailure, ThreadId } from "@t3tools/contracts";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";

import * as ThreadHandover from "../../../orchestration-v2/ThreadHandoverService.ts";
import { McpInvocationContext, McpToolAccess } from "../../facade.ts";
import { assertNotLinked, newCommandId, readThread, unavailable } from "../../facade.mcp.ts";
import { ThreadHandoverToolkit } from "./tools.ts";

const handoverCommandId = Effect.fn("mcp.handoverCommandId")(function* (
  sourceThreadId: ThreadId,
  key: string,
) {
  const crypto = yield* Digest.Digest;
  // oxlint-disable-next-line effecttsgo/global-json-in-effect -- a JSON pair keeps the source thread apart from the key.
  const bytes = new TextEncoder().encode(JSON.stringify([sourceThreadId, key]));
  const digest = yield* crypto.digest(Digest.sha256, bytes).pipe(Effect.mapError(unavailable));
  return CommandId.make(`mcp:handover:${Hex.encode(digest)}`);
});

const handoverFailure = (
  error: ThreadHandover.ThreadHandoverRejectedError | ThreadHandover.ThreadHandoverError,
) =>
  new OrchestratorMcpFailure({
    code: error._tag === "ThreadHandoverRejectedError" ? "invalid_request" : "orchestration_error",
    message:
      error._tag === "ThreadHandoverRejectedError"
        ? error.message
        : "The thread handover could not be completed.",
  });

// Copy of the unexported upstream helper in mcp/toolkits/thread/handlers.ts; keep in step.
const writesThread = <P extends { readonly threadId?: ThreadId | undefined }, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
) => McpToolAccess.writesThreads((params: P) => [params.threadId], handle);

export const layer = McpToolAccess.toLayer(ThreadHandoverToolkit, {
  t3_thread_handover: writesThread((input) =>
    Effect.gen(function* () {
      const context = yield* readThread(input.threadId);
      const { caller, threads } = context;
      // The successor is a top-level thread this environment launches, and the
      // handover cannot stamp it with the caller's link, so a fenced link would
      // hand its work to a thread the fence no longer covers.
      yield* assertNotLinked(context, "hand over threads");
      const sourceId = input.threadId ?? caller?.id;
      if (sourceId === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "target_required",
          message: "Pass threadId: this MCP client is not running inside a T3 thread.",
        });
      }
      const projection = yield* threads
        .getThreadProjection(sourceId)
        .pipe(Effect.mapError(unavailable));
      const environmentId = yield* McpInvocationContext.McpInvocationContext.pipe(
        Effect.map((scope) => scope.environmentId),
      );
      const commandId =
        input.clientRequestId === undefined
          ? yield* newCommandId()
          : yield* handoverCommandId(sourceId, input.clientRequestId);
      const handovers = yield* ThreadHandover.ThreadHandoverService;
      const result = yield* handovers
        .handover({
          commandId,
          projection,
          message: input.message,
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
          byOwnAgent: caller?.id === sourceId,
        })
        .pipe(Effect.mapError(handoverFailure));
      return { ...result, link: formatThreadLink({ environmentId, threadId: result.threadId }) };
    }),
  ),
});
