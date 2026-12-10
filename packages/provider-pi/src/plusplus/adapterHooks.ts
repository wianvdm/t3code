import { ProviderDriverKind } from "@t3tools/contracts";
import { PI_T3_PROJECT_INSTRUCTIONS_COMMAND } from "@t3tools/plusplus/projectInstructions";
import type { BridgedContextForTurn } from "@t3tools/provider-core/server/contextBridgeRuntime";
import { bridgedContextForTurn } from "@t3tools/provider-core/server/contextBridgeRuntime";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { makeProjectInstructionsDeliveryTracker } from "@t3tools/provider-core/server/projectInstructions";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import {
  piRecordString,
  piT3ContextBridgeReportPath,
  removePiT3SessionScopedFiles,
  type PiRpcRecord,
} from "./facade.ts";
import type { PiContextBridgeExtensionPayload } from "./mcpExtension.ts";

const PI_DRIVER_KIND = ProviderDriverKind.make("pi");

export function piContextBridgePayload(
  bridgedContext: BridgedContextForTurn,
): PiContextBridgeExtensionPayload | undefined {
  if (bridgedContext.instructions === null && bridgedContext.skillRoots === null) {
    return undefined;
  }
  return {
    instructions: bridgedContext.instructions,
    skillRoots: [
      ...(bridgedContext.skillRoots?.global ?? []),
      ...(bridgedContext.skillRoots?.project ?? []),
    ],
  };
}

interface PiTurn<E, R> {
  readonly turnInput: ProviderAdapter.ProviderAdapterV2TurnInput;
  readonly continuation: boolean;
  readonly request: (record: PiRpcRecord) => Effect.Effect<unknown, E, R>;
}

export interface PiSessionHooks {
  /** Materializer options: a bridged session gets its own extension file. */
  readonly extension: {
    readonly contextBridge: PiContextBridgeExtensionPayload | undefined;
    readonly sessionId: string;
  };
  readonly contextBridgeReportPath: string | undefined;
  /** Unbridged sessions share the static extension file; only a bridged session owns files to remove. */
  readonly close: Effect.Effect<void>;
  /** A replaced native session has not seen the project instructions. */
  readonly resetSession: Effect.Effect<void>;
  /** Delivers changed project instructions through the extension command before the prompt. */
  readonly beforeTurn: <E, R>(
    turn: PiTurn<E, R>,
  ) => Effect.Effect<void, E | ProviderAdapter.ProviderAdapterProtocolError, R>;
}

export const makePiAdapterHooks = Effect.fn("PiAdapterHooks.make")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const host = yield* ProviderHost.ProviderHost;
  const fileSystem = yield* FileSystem.FileSystem;
  const tracker = yield* makeProjectInstructionsDeliveryTracker;
  const cacheDir = host.paths.providerStatusCacheDir;

  const openSession = Effect.fn("PiAdapterHooks.openSession")(function* (
    input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
    cwd: string,
  ) {
    const sessionId = input.providerSessionId;
    yield* tracker.forget(sessionId);
    const contextBridge = piContextBridgePayload(
      yield* bridgedContextForTurn({
        host,
        targetDriver: "pi",
        cwd,
        environment,
      }),
    );
    const resetSession = tracker.forget(sessionId);

    const beforeTurn = Effect.fn("PiAdapterHooks.beforeTurn")(function* <E, R>(turn: PiTurn<E, R>) {
      if (turn.continuation) return;
      const delivery = yield* tracker.plan(sessionId, turn.turnInput.projectInstructions);
      if (delivery.change._tag === "Unchanged") return;
      const result = yield* turn.request({
        type: "prompt",
        message:
          `/${PI_T3_PROJECT_INSTRUCTIONS_COMMAND} ${Buffer.from(delivery.text ?? "", "utf8").toString("base64url")}`.trimEnd(),
      });
      const disposition = piRecordString(result, "disposition");
      if (disposition !== undefined && disposition !== "handled") {
        yield* turn.request({ type: "abort" }).pipe(Effect.ignore);
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver: PI_DRIVER_KIND,
          detail: "T3 Code's Pi extension did not apply the project instructions",
        });
      }
      yield* delivery.commit;
    });

    return {
      extension: { contextBridge, sessionId },
      contextBridgeReportPath:
        contextBridge === undefined ? undefined : piT3ContextBridgeReportPath(cacheDir, sessionId),
      close:
        contextBridge === undefined
          ? Effect.void
          : removePiT3SessionScopedFiles(cacheDir, sessionId).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
            ),
      resetSession,
      beforeTurn,
    } satisfies PiSessionHooks;
  });

  return { openSession };
});
