import { ProviderDriverKind, type ServerProvider } from "@t3tools/contracts";
import { usageAccountsFields } from "@t3tools/plusplus/contracts";
import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { mergeBridgedSkillsForSnapshot } from "@t3tools/provider-core/server/contextBridgeRuntime";
import { readKimiCodeUsageAccount } from "@t3tools/provider-core/server/kimiUsage";
import { readOpenRouterUsageAccount } from "@t3tools/provider-core/server/openRouterUsage";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import type { ServerProviderDraft } from "@t3tools/provider-core/server/snapshotProbe";
import {
  discoverUpstreamCredentials,
  probeUpstreamUsage,
  type StoredUpstreamCredential,
  type UpstreamUsageReader,
} from "@t3tools/provider-core/server/upstreamUsage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HttpClient from "effect/http/HttpClient";

import { readKimiCodeAccount } from "../server/usageLimits.ts";

const DRIVER_KIND = ProviderDriverKind.make("pi");

// Keys must match Pi's auth.json provider ids.
const UPSTREAM_USAGE_READERS: Readonly<Record<string, UpstreamUsageReader<HttpClient.HttpClient>>> =
  {
    "kimi-coding": (context) =>
      readKimiCodeUsageAccount({
        driver: context.driver,
        credential: {
          provider: context.credential.providerId,
          key: context.credential.secret ?? "",
        },
        checkedAt: context.checkedAt,
      }),
    openrouter: (context) =>
      readOpenRouterUsageAccount({
        driver: context.driver,
        credential: {
          provider: context.credential.providerId,
          key: context.credential.secret ?? "",
        },
        checkedAt: context.checkedAt,
      }),
  };

// Pi reports this entry through readKimiCodeAccount, so additive discovery would duplicate it.
const isNativelyReportedCredential = (credential: StoredUpstreamCredential) =>
  credential.providerId === "kimi-coding" &&
  credential.authType === "api_key" &&
  credential.secret !== undefined;

export const makePiDriverHooks = Effect.fn("PiDriverHooks.make")(function* (input: {
  readonly host: ProviderHost.ProviderHost["Service"];
  readonly environment: NodeJS.ProcessEnv;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly httpClient: HttpClient.HttpClient;
}) {
  const home = yield* HostProcess.HomeDirectory;
  const agentDir = input.environment.PI_CODING_AGENT_DIR?.trim();
  const upstreamAuthPath = input.path.resolve(
    agentDir ? expandHomePath(agentDir, home) : input.path.join(home, ".pi", "agent"),
    "auth.json",
  );
  const readUpstreamUsageAccounts = discoverUpstreamCredentials(upstreamAuthPath).pipe(
    // A malformed or unreadable auth file must not affect provider health.
    Effect.orElseSucceed((): StoredUpstreamCredential[] => []),
    Effect.flatMap((credentials) =>
      probeUpstreamUsage({
        driver: DRIVER_KIND,
        credentials: credentials.filter((credential) => !isNativelyReportedCredential(credential)),
        readers: UPSTREAM_USAGE_READERS,
      }),
    ),
    Effect.provideService(FileSystem.FileSystem, input.fileSystem),
    Effect.provideService(HttpClient.HttpClient, input.httpClient),
  );

  return {
    withUsage: <A extends ServerProviderDraft, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.flatMap((draft) =>
          Effect.gen(function* () {
            if (!draft.enabled || !draft.installed || draft.auth.status !== "authenticated") {
              return draft;
            }
            const [{ usageLimits }, usageAccounts] = yield* Effect.all([
              readKimiCodeAccount(input.environment),
              readUpstreamUsageAccounts,
            ]);
            return {
              ...draft,
              usageLimits,
              ...usageAccountsFields(usageAccounts.length > 0 ? usageAccounts : undefined),
            };
          }).pipe(
            Effect.provideService(HttpClient.HttpClient, input.httpClient),
            Effect.provideService(FileSystem.FileSystem, input.fileSystem),
            Effect.provideService(Path.Path, input.path),
          ),
        ),
      ),
    mergeBridgedSkills: (workspaceCwd: string) =>
      Effect.flatMap((snapshot: ServerProvider) =>
        mergeBridgedSkillsForSnapshot({
          host: input.host,
          targetDriver: DRIVER_KIND,
          cwd: workspaceCwd,
          environment: input.environment,
          nativeSkills: snapshot.skills,
        }).pipe(Effect.map((skills) => ({ ...snapshot, skills }))),
      ),
  };
});
