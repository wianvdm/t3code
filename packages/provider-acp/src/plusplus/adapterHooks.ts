import type { ProviderDriverKind } from "@t3tools/contracts";
import type { ProviderAdapterV2TurnInput } from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderHost } from "@t3tools/provider-core/server/ProviderHost";
import { bridgedInstructionsForTurn } from "@t3tools/provider-core/server/contextBridgeRuntime";
import { makeProjectInstructionsDeliveryTracker } from "@t3tools/provider-core/server/projectInstructions";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type * as EffectAcpSchema from "effect-acp/compat";

export const makeAcpAdapterHooks = Effect.fnUntraced(function* (
  host: ProviderHost["Service"],
  driver: ProviderDriverKind,
) {
  const tracker = yield* makeProjectInstructionsDeliveryTracker;

  return {
    forgetSession: (sessionId: string): Effect.Effect<void> => tracker.forget(sessionId),
    forgetActiveSession: Effect.fnUntraced(function* (activeSessionId: Ref.Ref<string | null>) {
      const sessionId = yield* Ref.get(activeSessionId);
      if (sessionId !== null) yield* tracker.forget(sessionId);
    }),
    bridgedContext: Effect.fnUntraced(function* (
      turnInput: Pick<ProviderAdapterV2TurnInput, "runtimePolicy">,
    ) {
      return yield* bridgedInstructionsForTurn({
        host,
        targetDriver: driver,
        cwd: turnInput.runtimePolicy.cwd,
      });
    }),
    addProjectInstructions: Effect.fnUntraced(function* (
      prompt: Array<EffectAcpSchema.ContentBlock>,
      input: {
        readonly sessionId: string;
        readonly projectInstructions: ProviderAdapterV2TurnInput["projectInstructions"];
        readonly nativeSlashCommand: boolean;
        readonly compacted: boolean;
        readonly runtimeInstructions: string | undefined;
      },
    ) {
      if (input.compacted) yield* tracker.forget(input.sessionId);
      if (input.nativeSlashCommand) return undefined;
      const projectDelivery = yield* tracker.plan(input.sessionId, input.projectInstructions);
      const projectText = projectDelivery.text || undefined;
      if (projectText === undefined) return projectDelivery;

      // Upstream pushes the runtime block last, so project text joins it as one trailing block.
      if (input.runtimeInstructions !== undefined) {
        prompt[prompt.length - 1] = {
          type: "text",
          text: [input.runtimeInstructions, projectText].filter(Boolean).join("\n\n"),
        };
      } else {
        prompt.push({ type: "text", text: projectText });
      }
      return projectDelivery;
    }),
  };
});
