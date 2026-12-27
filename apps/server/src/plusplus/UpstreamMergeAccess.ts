import { SourceControlProviderKind } from "@t3tools/contracts";
import { FORK_HOST, FORK_REPOSITORY } from "@t3tools/plusplus/forkRepository";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import { SourceControlBuiltInDrivers } from "./facade.ts";

const ACCESS_TTL = Duration.hours(1);
const NO_ACCESS_TTL = Duration.minutes(10);
const UNKNOWN_ACCESS_TTL = Duration.seconds(30);
const CACHE_KEY = "fork-push-access";
const GITHUB_KIND = SourceControlProviderKind.make("github");

type Access = "allowed" | "denied" | "unknown";

export class UpstreamMergeAccess extends Context.Service<
  UpstreamMergeAccess,
  { readonly check: Effect.Effect<boolean> }
>()("t3/plusplus/UpstreamMergeAccess") {}

export class UpstreamMergeAccessState extends Context.Service<
  UpstreamMergeAccessState,
  { readonly access: Effect.Effect<Access> }
>()("t3/plusplus/UpstreamMergeAccess/UpstreamMergeAccessState") {}

const makeCachedAccess = Effect.fn("UpstreamMergeAccess.makeCachedAccess")(function* (
  unknownTtl: Duration.Duration,
) {
  const drivers = yield* SourceControlBuiltInDrivers.SourceControlDrivers;
  const lookup = Effect.fn("UpstreamMergeAccess.lookup")(
    function* () {
      const canPush = (yield* drivers.get(GITHUB_KIND))?.canPushRepository;
      if (canPush === undefined) return "denied" as const;
      return (yield* canPush(FORK_HOST, FORK_REPOSITORY))
        ? ("allowed" as const)
        : ("denied" as const);
    },
    Effect.orElseSucceed(() => "unknown" as const),
  );
  const cache = yield* Cache.makeWith(() => lookup(), {
    capacity: 1,
    timeToLive: (exit) => {
      if (!Exit.isSuccess(exit) || exit.value === "unknown") return unknownTtl;
      return exit.value === "allowed" ? ACCESS_TTL : NO_ACCESS_TTL;
    },
  });
  return Cache.get(cache, CACHE_KEY);
});

// Separate caches: the boolean flow holds a failed lookup as long as a denial.
const layerCheck = Layer.effect(
  UpstreamMergeAccess,
  Effect.map(makeCachedAccess(NO_ACCESS_TTL), (access) =>
    UpstreamMergeAccess.of({ check: Effect.map(access, (value) => value === "allowed") }),
  ),
);

const layerState = Layer.effect(
  UpstreamMergeAccessState,
  Effect.map(makeCachedAccess(UNKNOWN_ACCESS_TTL), (access) =>
    UpstreamMergeAccessState.of({ access }),
  ),
);

export const layer = Layer.merge(layerCheck, layerState);
