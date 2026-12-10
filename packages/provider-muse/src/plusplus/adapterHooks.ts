import type { ProviderAdapterV2TurnInput } from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderHost } from "@t3tools/provider-core/server/ProviderHost";
import { bridgedInstructionsForTurn } from "@t3tools/provider-core/server/contextBridgeRuntime";
import { makeProjectInstructionsDeliveryTracker } from "@t3tools/provider-core/server/projectInstructions";
import * as Effect from "effect/Effect";

const MUSE_DRIVER = "muse";

type MuseTurnInput = Pick<ProviderAdapterV2TurnInput, "providerThread" | "projectInstructions">;

const nativeSessionId = (turnInput: MuseTurnInput) => {
  const nativeId = turnInput.providerThread.nativeThreadRef?.nativeId;
  return typeof nativeId === "string" ? nativeId : undefined;
};

export const makeMuseAdapterHooks = Effect.fnUntraced(function* (host: ProviderHost["Service"]) {
  const tracker = yield* makeProjectInstructionsDeliveryTracker;
  const forgetSession = (turnInput: MuseTurnInput): Effect.Effect<void> => {
    const sessionId = nativeSessionId(turnInput);
    return sessionId === undefined ? Effect.void : tracker.forget(sessionId);
  };

  return {
    forgetSession,
    afterCompact: (turnInput: MuseTurnInput, declined: string | undefined): Effect.Effect<void> =>
      declined === undefined ? forgetSession(turnInput) : Effect.void,
    prepareTurn: Effect.fnUntraced(function* (turnInput: MuseTurnInput, workspaceRoot: string) {
      const bridgedContext = yield* bridgedInstructionsForTurn({
        host,
        targetDriver: MUSE_DRIVER,
        cwd: workspaceRoot,
      });
      const sessionId = nativeSessionId(turnInput);
      const delivery =
        sessionId === undefined
          ? undefined
          : yield* tracker.plan(sessionId, turnInput.projectInstructions);
      return {
        instructions: {
          bridgedContext,
          projectInstructions: delivery?.text,
        },
        commit: delivery?.commit ?? Effect.void,
      };
    }),
  };
});
