import { appendRuntimeContext } from "@t3tools/plusplus/runtimeInstructions";
import type { ProviderAdapterV2TurnInput } from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderHost } from "@t3tools/provider-core/server/ProviderHost";
import {
  bridgedInstructionsForTurn,
  currentContextBridgeSettings,
} from "@t3tools/provider-core/server/contextBridgeRuntime";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import { bridgedSkillNames, syncBridgedOpenCodeSkills } from "../server/openCodeContextBridge.ts";

const OPENCODE_DRIVER = "opencode";

const syncAndLog = (
  settings: Parameters<typeof syncBridgedOpenCodeSkills>[0]["settings"],
  cwd: string,
  userHome: string,
) =>
  Effect.sync(() => syncBridgedOpenCodeSkills({ settings, cwd, userHome })).pipe(
    Effect.catchCause((cause) => Effect.logWarning("context-bridge.skills-sync-failed", { cause })),
    Effect.tap((result) =>
      Effect.forEach(result?.warnings ?? [], (warning) =>
        Effect.logWarning("context-bridge.skills-sync", { warning }),
      ),
    ),
  );

export const makeOpenCodeAdapterHooks = (host: ProviderHost["Service"]) => {
  const projectInstructionsByTurn = new WeakMap<object, string>();

  return {
    openTurn(
      turn: object,
      turnInput: Pick<ProviderAdapterV2TurnInput, "projectInstructions">,
    ): void {
      const projectInstructions = turnInput.projectInstructions?.text;
      if (projectInstructions !== undefined) {
        projectInstructionsByTurn.set(turn, projectInstructions);
      }
    },
    decoratePrompt: Effect.fnUntraced(function* (
      turn: { readonly runtimePolicy: { readonly cwd?: string | null | undefined } },
      payload: { system?: string },
    ) {
      const bridgedContext = yield* bridgedInstructionsForTurn({
        host,
        targetDriver: OPENCODE_DRIVER,
        cwd: turn.runtimePolicy.cwd,
      });
      if (payload.system !== undefined) {
        payload.system = appendRuntimeContext(
          { bridgedContext, projectInstructions: projectInstructionsByTurn.get(turn) },
          payload.system,
        );
      }
    }),
    prepareTurn: Effect.fnUntraced(function* (input: {
      readonly directory: string;
      readonly turnInput: ProviderAdapterV2TurnInput;
    }) {
      // Skills sync runs only for skill mentions; this warning path is every turn.
      const bridgedContext = yield* bridgedInstructionsForTurn({
        host,
        targetDriver: OPENCODE_DRIVER,
        cwd: input.directory,
      });
      const contextBridge = yield* currentContextBridgeSettings(host);
      if (contextBridge !== undefined) {
        const userHome = yield* HostProcess.HomeDirectory;
        yield* syncAndLog(contextBridge, input.directory, userHome);
      }
      return {
        bridgedContext,
        projectInstructions: input.turnInput.projectInstructions?.text,
      };
    }),
    syncSkills: Effect.fnUntraced(function* (location: { readonly directory: string }) {
      // Copies bridged skills where OpenCode scans and returns their names, which it may not list yet.
      const contextBridge = yield* currentContextBridgeSettings(host);
      if (contextBridge === undefined) return new Set<string>();
      const userHome = yield* HostProcess.HomeDirectory;
      yield* syncAndLog(contextBridge, location.directory, userHome);
      return yield* Effect.sync((): ReadonlySet<string> =>
        bridgedSkillNames({ settings: contextBridge, cwd: location.directory, userHome }),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("context-bridge.skills-resolve-failed", { cause }).pipe(
            Effect.as(new Set<string>()),
          ),
        ),
      );
    }),
  };
};
