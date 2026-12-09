import type { OrchestrationV2ProviderTurn } from "@t3tools/contracts";
import {
  bridgedInstructionsForTurn,
  currentContextBridgeSettings,
} from "@t3tools/provider-core/server/contextBridgeRuntime";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  makeProjectInstructionsDeliveryTracker,
  type ProjectInstructionsDeliveryPlan,
} from "@t3tools/provider-core/server/projectInstructions";
import * as Effect from "effect/Effect";

import { CURSOR_PROVIDER } from "./facade.ts";

type TurnInput = ProviderAdapter.ProviderAdapterV2TurnInput;

interface TurnDelivery {
  readonly nativeThreadId: string;
  readonly plan: ProjectInstructionsDeliveryPlan | undefined;
}

export function joinCursorTurnText(parts: {
  readonly userText: string;
  readonly runtimeInstructions: string | undefined;
  readonly projectInstructions: string | undefined;
}): string {
  return [parts.userText, parts.runtimeInstructions, parts.projectInstructions]
    .filter(Boolean)
    .join("\n\n");
}

export const makeCursorAdapterHooks = Effect.fn("CursorAdapterHooks.make")(function* (
  host: ProviderHost.ProviderHost["Service"],
) {
  const tracker = yield* makeProjectInstructionsDeliveryTracker;
  // Keyed by the turn input object: startTurn hands the same object to the message builder and
  // to the finalized turn context, and resume/compress turns never get a plan.
  const turns = new WeakMap<TurnInput, TurnDelivery>();

  const composeTurnText = Effect.fn("CursorAdapterHooks.composeTurnText")(function* (
    turnInput: TurnInput,
    parts: { readonly userText: string; readonly runtimeInstructions: string | undefined },
  ) {
    const turn = turns.get(turnInput);
    if (turn === undefined) {
      return yield* Effect.die("Cursor turn text composed before the turn began.");
    }
    const plan = yield* tracker.plan(turn.nativeThreadId, turnInput.projectInstructions);
    turns.set(turnInput, { nativeThreadId: turn.nativeThreadId, plan });
    return joinCursorTurnText({ ...parts, projectInstructions: plan.text });
  });

  const endTurn = Effect.fn("CursorAdapterHooks.endTurn")(function* (
    turnInput: TurnInput,
    status: OrchestrationV2ProviderTurn["status"],
  ) {
    const turn = turns.get(turnInput);
    turns.delete(turnInput);
    // Cursor replays interrupted runs only, so failure after prompt acceptance still counts as delivered.
    if (status === "interrupted" || status === "cancelled") return;
    yield* turn?.plan?.commit ?? Effect.void;
  });

  return {
    contextBridgeSettings: currentContextBridgeSettings(host),
    bridgedContext: (cwd: string | null | undefined) =>
      bridgedInstructionsForTurn({ host, targetDriver: CURSOR_PROVIDER, cwd }),
    beginTurn: (turnInput: TurnInput, nativeThreadId: string) =>
      Effect.sync(() => void turns.set(turnInput, { nativeThreadId, plan: undefined })),
    composeTurnText,
    endTurn,
    forget: tracker.forget,
  };
});
