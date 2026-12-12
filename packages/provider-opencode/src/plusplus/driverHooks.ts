import { ProviderDriverKind, type ServerProvider } from "@t3tools/contracts";
import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { mergeBridgedSkillsForSnapshot } from "@t3tools/provider-core/server/contextBridgeRuntime";
import { readKimiCodeUsageAccount } from "@t3tools/provider-core/server/kimiUsage";
import { readOpenRouterUsageAccount } from "@t3tools/provider-core/server/openRouterUsage";
import type { ServerProviderDraft } from "@t3tools/provider-core/server/snapshotProbe";
import {
  discoverUpstreamCredentials,
  probeUpstreamUsage,
  type UpstreamUsageReaderContext,
} from "@t3tools/provider-core/server/upstreamUsage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HttpClient from "effect/http/HttpClient";

const DRIVER_KIND = ProviderDriverKind.make("opencode");

const readKimiUsage = (context: UpstreamUsageReaderContext) =>
  readKimiCodeUsageAccount({
    driver: context.driver,
    credential: { provider: context.credential.providerId, key: context.credential.secret ?? "" },
    checkedAt: context.checkedAt,
  });

const readOpenRouterUsage = (context: UpstreamUsageReaderContext) =>
  readOpenRouterUsageAccount({
    driver: context.driver,
    credential: { provider: context.credential.providerId, key: context.credential.secret ?? "" },
    checkedAt: context.checkedAt,
  });

const upstreamUsageReaders = {
  kimi: readKimiUsage,
  "kimi-coding": readKimiUsage,
  openrouter: readOpenRouterUsage,
};

export const makeOpenCodeDriverHooks = (input: {
  readonly host: ProviderHost.ProviderHost["Service"];
  readonly config: { readonly enabled: boolean; readonly serverUrl: string };
  readonly environment: NodeJS.ProcessEnv;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly httpClient: HttpClient.HttpClient;
}) => {
  const readUpstreamUsageAccounts = Effect.fn("readUpstreamUsageAccounts")(function* (probe: {
    readonly enabled: boolean;
    readonly installed: boolean;
    readonly authenticated: boolean;
    readonly serverUrl: string;
    readonly environment: NodeJS.ProcessEnv;
  }) {
    const usesExternalServer = probe.serverUrl.trim().length > 0;
    // External servers own their credentials; an uninstalled or signed-out CLI has none to probe.
    if (!probe.enabled || !probe.installed || !probe.authenticated || usesExternalServer) {
      return [];
    }
    // A malformed or unreadable auth file must not break provider status.
    return yield* Effect.gen(function* () {
      const path = yield* Path.Path;
      const env = probe.environment;
      const home = env.HOME || env.USERPROFILE || (yield* HostProcess.HomeDirectory);
      const dataHome = env.XDG_DATA_HOME || path.join(home, ".local", "share");
      const credentials = yield* discoverUpstreamCredentials(
        path.join(dataHome, "opencode", "auth.json"),
      );
      return yield* probeUpstreamUsage({
        driver: DRIVER_KIND,
        // The native Go account is already reported on provider.usageLimits.
        credentials: credentials.filter((credential) => credential.providerId !== "opencode-go"),
        readers: upstreamUsageReaders,
      });
    }).pipe(Effect.orElseSucceed(() => []));
  });

  return {
    withUsageAccounts: <A extends Pick<ServerProviderDraft, "installed" | "auth">, E, R>(
      effect: Effect.Effect<A, E, R>,
    ) =>
      effect.pipe(
        Effect.flatMap((provider) =>
          readUpstreamUsageAccounts({
            enabled: input.config.enabled,
            installed: provider.installed,
            authenticated: provider.auth.status === "authenticated",
            serverUrl: input.config.serverUrl,
            environment: input.environment,
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, input.fileSystem),
            Effect.provideService(Path.Path, input.path),
            Effect.provideService(HttpClient.HttpClient, input.httpClient),
            Effect.map((usageAccounts) => ({ ...provider, usageAccounts })),
          ),
        ),
      ),
    mergeBridgedSkills: (cwd: string) =>
      Effect.flatMap((snapshot: ServerProvider) =>
        mergeBridgedSkillsForSnapshot({
          host: input.host,
          targetDriver: DRIVER_KIND,
          cwd,
          nativeSkills: snapshot.skills,
        }).pipe(Effect.map((skills) => ({ ...snapshot, skills }))),
      ),
  };
};
