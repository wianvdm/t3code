import { type ContextBridgeSettings, ProviderDriverKind, UsageReadError } from "@t3tools/contracts";
import {
  resolveBridgedSkillRoots,
  resolveContextBridgeSource,
} from "@t3tools/provider-core/server/contextBridge";
import { currentContextBridgeSettings } from "@t3tools/provider-core/server/contextBridgeRuntime";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveNodeExecutable } from "@t3tools/shared/nodeRuntime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  needsAntigravityContextBridgeSync,
  syncAntigravityContextBridgeProfile,
  type AntigravityContextBridgeSyncInput,
} from "../../provider/antigravityContextBridge.ts";

const ANTIGRAVITY_DRIVER = ProviderDriverKind.make("antigravity");
const ANTIGRAVITY_ACP_DIR = "antigravity-acp";

/** Set per fiber by `withBridgeSettings`; undefined means no bridge applies. */
export const AntigravityBridgeSettings = Context.Reference<ContextBridgeSettings | undefined>(
  "t3/plusplus/adapters/AntigravityBridgeSettings",
  { defaultValue: () => undefined },
);

export const makeAntigravityDriverHooks = Effect.fn("AntigravityDriverHooks.make")(
  function* (input: { readonly userHome: string; readonly processEnvironment: NodeJS.ProcessEnv }) {
    const host = yield* ProviderHost.ProviderHost;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const openSession = Effect.fn("AntigravityDriverHooks.openSession")(function* (cwd: string) {
      // Context bridge settings are read per runtime so a change applies
      // to the next session without a server restart. An unreadable
      // snapshot skips bridging; it must never cost the session.
      const contextBridge = yield* currentContextBridgeSettings(host);
      const bridgeSkills =
        contextBridge !== undefined &&
        resolveContextBridgeSource(contextBridge, ANTIGRAVITY_DRIVER, "skills") !== null;

      // Sync only when a bridged route can change the profile or a
      // previous bridge run left an ownership marker to clean up;
      // otherwise the profile is already what stock T3 Code would leave,
      // and no Node binary is resolved for the hook shim.
      const syncProfile = Effect.fn("AntigravityDriverHooks.syncProfile")(function* (profile: {
        readonly geminiHome: string;
        readonly platform: NodeJS.Platform;
      }) {
        if (
          contextBridge === undefined ||
          !needsAntigravityContextBridgeSync({ geminiHome: profile.geminiHome, contextBridge })
        ) {
          return;
        }
        // The hook shim is an external process, so it needs a real Node.
        // Packaged builds resolve one from PATH; without one, the agent
        // environment's ELECTRON_RUN_AS_NODE=1 runs the T3 executable as
        // Node instead (the prototype's invocation).
        const hostExecutable = yield* HostProcess.ExecutablePath;
        const nodeExecutable = yield* resolveNodeExecutable(
          "Antigravity",
          input.processEnvironment,
        ).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.catch((error) =>
            Effect.logWarning("context-bridge.node-resolve-failed", { cause: error }).pipe(
              Effect.as(hostExecutable),
            ),
          ),
        );
        const syncInput: AntigravityContextBridgeSyncInput = {
          geminiHome: profile.geminiHome,
          cwd,
          userHome: input.userHome,
          platform: profile.platform,
          contextBridge,
          nodeExecutable,
        };
        // Defensive net on top of the sync's own never-throw contract:
        // bridging must never fail a session.
        const syncResult = yield* Effect.sync(() => {
          try {
            return syncAntigravityContextBridgeProfile(syncInput);
          } catch (cause) {
            return { warnings: [`context-bridge: profile sync defect: ${String(cause)}`] };
          }
        });
        for (const warning of syncResult.warnings) {
          yield* Effect.logWarning(warning);
        }
      });

      return { linkUserSkills: !bridgeSkills, syncProfile };
    });

    const withBridgeSettings = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      currentContextBridgeSettings(host).pipe(
        Effect.flatMap((settings) =>
          self.pipe(Effect.provideService(AntigravityBridgeSettings, settings)),
        ),
      );

    return { openSession, withBridgeSettings };
  },
);

/**
 * When routed to another provider, the source's roots are scanned first (global, then
 * project) and win name collisions, followed by the native roots.
 */
export const antigravityBridgedSkillRoots = Effect.fn("AntigravityDriverHooks.bridgedSkillRoots")(
  function* (input: { readonly cwd: string; readonly userHome: string }) {
    const settings = yield* AntigravityBridgeSettings;
    if (settings === undefined) return [];
    const bridgedRoots = resolveBridgedSkillRoots({
      settings,
      targetDriver: "antigravity",
      cwd: input.cwd,
      userHome: input.userHome,
    });
    if (bridgedRoots === null) return [];
    return [
      ...bridgedRoots.global.map((directory) => ({ directory, scope: "user" })),
      ...bridgedRoots.project.map((directory) => ({ directory, scope: "project" })),
    ];
  },
);

/**
 * Profile conversations persist under <stateDir>/providers/antigravity/<key>/antigravity-acp
 * even when instances are unconfigured or were created under another state directory.
 */
export const antigravityProfileUsageRoots = Effect.fn("AntigravityDriverHooks.profileUsageRoots")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly host: ProviderHost.ProviderHost["Service"];
    readonly roots: ReadonlyArray<string>;
  }) {
    const providersDir = input.path.join(input.host.paths.stateDir, "providers", "antigravity");
    const profileEntries = yield* input.fileSystem.readDirectory(providersDir).pipe(
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])),
      Effect.mapError(
        (cause) =>
          new UsageReadError({
            reason: "scanFailed",
            detail: "Antigravity providers directory could not be read.",
            cause,
          }),
      ),
    );
    return profileEntries
      .map((entry) => input.path.join(providersDir, entry, ANTIGRAVITY_ACP_DIR))
      .filter((root) => !input.roots.includes(root));
  },
);

const ANTIGRAVITY_TIER_SUFFIX = /-(high|medium|low|minimal|trial)$/;

const STATIC_RATE_MODELS: Readonly<Record<string, string>> = {
  "gemini-3.8-flash": "gemini-3.8-flash",
  "gemini-4-argon": "gemini/gemini-4-argon",
};

/**
 * Maps Antigravity model names to a resolvable rate-table model key.
 *
 * rateModel is the list-price proxy; the subscription itself is flat-rate, so
 * this is an estimate and -n/unknown SKUs deliberately stay unpriced.
 */
export function antigravityTierRateModel(model: string): string | undefined {
  const match = model.match(ANTIGRAVITY_TIER_SUFFIX);
  if (!match || match.index === 0) return undefined;
  const base = model.slice(0, match.index);
  return STATIC_RATE_MODELS[base] ?? base;
}
