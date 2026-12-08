import { ProviderDriverKind } from "@t3tools/contracts";
import type { ProjectInstructions } from "@t3tools/plusplus/projectInstructions";
import { appendRuntimeContext } from "@t3tools/plusplus/runtimeInstructions";
import { resolveBridgedSkillRoots } from "@t3tools/provider-core/server/contextBridge";
import {
  bridgedInstructionsForTurn,
  currentContextBridgeSettings,
} from "@t3tools/provider-core/server/contextBridgeRuntime";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as CodexClient from "effect-codex-app-server/client";
import type { V2TurnStartParams__AdditionalContextEntry } from "effect-codex-app-server/schema";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import { parse as parseSkillYaml } from "yaml";

import {
  refreshCodexProjectInstructionsCache,
  withCodexProjectInstructions,
} from "../projectInstructions/codex.ts";

const CODEX_DRIVER_KIND = ProviderDriverKind.make("codex");
const SKILL_FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

type AdditionalContext = Record<string, V2TurnStartParams__AdditionalContextEntry>;
type AdditionalContextByThread = Ref.Ref<Map<string, AdditionalContext>>;

/**
 * Codex registers a bridged skill under its SKILL.md frontmatter `name`, so
 * the unsupported-roots mention guard must match that, not the directory
 * basename.
 */
export function bridgedSkillFrontmatterName(contents: string): string | null {
  const frontmatter = SKILL_FRONTMATTER_PATTERN.exec(contents)?.[1];
  if (frontmatter === undefined) return null;
  try {
    const parsed = parseSkillYaml(frontmatter) as { name?: unknown } | null;
    return typeof parsed?.name === "string" && parsed.name.length > 0 ? parsed.name : null;
  } catch {
    return null;
  }
}

/** The bridged block joins the runtime entry's text; project instructions get their own entries. */
export function codexTurnAdditionalContext(
  additionalContext: AdditionalContext | undefined,
  input: {
    readonly bridgedContext: string | undefined;
    readonly projectInstructions: ProjectInstructions | undefined;
  },
): AdditionalContext | undefined {
  const runtime = additionalContext?.t3_code_runtime;
  const withBridge =
    additionalContext === undefined || runtime === undefined || runtime.kind !== "application"
      ? additionalContext
      : {
          ...additionalContext,
          t3_code_runtime: {
            ...runtime,
            value: appendRuntimeContext({ bridgedContext: input.bridgedContext }, runtime.value),
          },
        };
  return withCodexProjectInstructions(withBridge, input.projectInstructions);
}

interface CodexAdapterHooks<IE, IR> {
  /** Syncs the bridged skill roots once the app-server is initialized. */
  readonly ensureThread: (cwd: string | null | undefined) => Effect.Effect<void, IE, IR>;
  /** Syncs the roots, then rejects a turn that mentions a bridged skill the app-server cannot load. */
  readonly onTurn: (
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
  ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
  /** Adds the bridged block and project instructions to the decoded turn/start params. */
  readonly decorateTurnStart: (
    turnStartParams: { additionalContext?: AdditionalContext | undefined },
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
  ) => Effect.Effect<void>;
  /** Restores the current project instructions in the cache a compaction replays. */
  readonly beforeCompact: (
    additionalContextByThread: AdditionalContextByThread,
    threadId: string,
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
  ) => Effect.Effect<void>;
}

interface CodexAdapterHooksServices {
  readonly host: ProviderHost.ProviderHost["Service"];
  readonly pathService: Path.Path;
}

interface CodexSessionHooksInput<IE, IR> {
  readonly client: CodexClient.CodexAppServerClient["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly ensureInitialized: Effect.Effect<void, IE, IR>;
}

const makeSessionHooks = Effect.fn("CodexAdapterHooks.makeSessionHooks")(function* <IE, IR>(
  { host, pathService }: CodexAdapterHooksServices,
  input: CodexSessionHooksInput<IE, IR>,
) {
  const { client, fileSystem, ensureInitialized } = input;
  const lastSyncedExtraRoots = yield* Ref.make<ReadonlyArray<string> | null>(null);
  const extraRootsUnsupported = yield* Ref.make<boolean>(false);
  // Real SKILL.md frontmatter names in the last resolved bridged roots;
  // null when no external roots apply, so only those exact mentions can
  // ever be rejected (never arbitrary $tokens or native-only skills).
  const bridgedSkillNames = yield* Ref.make<ReadonlySet<string> | null>(null);

  const syncBridgedSkillRoots = Effect.fn("CodexAdapterV2.syncBridgedSkillRoots")(function* (
    cwd: string | null | undefined,
  ) {
    const settings = yield* currentContextBridgeSettings(host);
    if (settings === undefined) {
      yield* Ref.set(bridgedSkillNames, null);
      return;
    }
    const userHome = yield* HostProcess.HomeDirectory;
    // A synchronous throw here must not fail the turn: log and skip
    // this sync, leaving the last synced state (and the latch) intact.
    const resolved = yield* Effect.try({
      try: () =>
        resolveBridgedSkillRoots({
          settings,
          targetDriver: CODEX_DRIVER_KIND,
          cwd: cwd ?? undefined,
          userHome,
        }),
      catch: (cause) => new Cause.UnknownError(cause),
    }).pipe(
      Effect.asSome,
      Effect.catch((cause) =>
        Effect.logWarning("orchestration-v2.codex-extra-roots-resolve-failed", {
          cause,
        }).pipe(Effect.as(Option.none())),
      ),
    );
    if (Option.isNone(resolved)) return;
    const roots = resolved.value;
    if (roots === null) {
      yield* Ref.set(bridgedSkillNames, null);
      const previous = yield* Ref.get(lastSyncedExtraRoots);
      if (previous !== null) {
        const unsupported = yield* Ref.get(extraRootsUnsupported);
        if (!unsupported) {
          yield* client.request("skills/extraRoots/set", { extraRoots: [] }).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("orchestration-v2.codex-extra-roots-clear-failed", {
                cause,
              }),
            ),
          );
        }
        yield* Ref.set(lastSyncedExtraRoots, null);
      }
      return;
    }
    const extraRoots = Array.from(new Set([...roots.global, ...roots.project]));
    // Track bridged skill names before the RPC, and rescan every sync
    // even when roots are unchanged so frontmatter renames are caught.
    // Unregistered roots can only surface as the turn's rejected
    // mention; any other mention of one would silently do nothing.
    const skillNames = new Set<string>();
    for (const root of extraRoots) {
      const entries = yield* fileSystem
        .readDirectory(root)
        .pipe(Effect.orElseSucceed(() => [] as string[]));
      for (const entry of entries) {
        const contents = yield* fileSystem
          .readFileString(pathService.join(root, entry, "SKILL.md"))
          .pipe(Effect.orElseSucceed(() => null));
        const name = contents === null ? null : bridgedSkillFrontmatterName(contents);
        if (name !== null) skillNames.add(name);
      }
    }
    yield* Ref.set(bridgedSkillNames, skillNames);
    const previous = yield* Ref.get(lastSyncedExtraRoots);
    if (
      previous !== null &&
      previous.length === extraRoots.length &&
      previous.every((root, index) => root === extraRoots[index])
    ) {
      return;
    }
    const unsupported = yield* Ref.get(extraRootsUnsupported);
    if (unsupported) return;
    yield* client.request("skills/extraRoots/set", { extraRoots }).pipe(
      Effect.tap(() => Ref.set(lastSyncedExtraRoots, extraRoots)),
      // Every failure fails soft: never propagate into ensureThread or
      // a turn. Latch only a permanent protocol rejection (method not
      // found / invalid params); transient RPC errors stay fail-open
      // and retry on a later sync.
      Effect.catch((cause) =>
        Effect.logWarning("orchestration-v2.codex-extra-roots-set-failed", { cause }).pipe(
          Effect.andThen(
            cause._tag === "CodexAppServerRequestError" &&
              (cause.code === METHOD_NOT_FOUND || cause.code === INVALID_PARAMS)
              ? Ref.set(extraRootsUnsupported, true)
              : Effect.void,
          ),
        ),
      ),
    );
  });

  const rejectUnsupportedBridgedMentions = Effect.fn(
    "CodexAdapterHooks.rejectUnsupportedBridgedMentions",
  )(function* (turnInput: ProviderAdapter.ProviderAdapterV2TurnInput) {
    const isUnsupported = yield* Ref.get(extraRootsUnsupported);
    if (!isUnsupported) return;
    const bridgedNames = yield* Ref.get(bridgedSkillNames);
    const mentions =
      bridgedNames === null
        ? []
        : [...turnInput.message.text.matchAll(SKILL_MENTION_PATTERN)].flatMap((match) =>
            bridgedNames.has(match[2] ?? "") ? [match[2]!] : [],
          );
    if (mentions.length === 0) return;
    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
      driver: CODEX_DRIVER_KIND,
      detail: `Codex app-server cannot register external skill roots (skills/extraRoots/set), and this turn mentions bridged skill(s): ${mentions.join(
        ", ",
      )}.`,
    });
  });

  return {
    ensureThread: (cwd) => ensureInitialized.pipe(Effect.andThen(syncBridgedSkillRoots(cwd))),
    onTurn: (turnInput) =>
      syncBridgedSkillRoots(turnInput.runtimePolicy.cwd).pipe(
        Effect.andThen(rejectUnsupportedBridgedMentions(turnInput)),
      ),
    decorateTurnStart: Effect.fn("CodexAdapterHooks.decorateTurnStart")(
      function* (turnStartParams, turnInput) {
        const bridgedContext = yield* bridgedInstructionsForTurn({
          host,
          targetDriver: CODEX_DRIVER_KIND,
          cwd: turnInput.runtimePolicy.cwd,
        });
        const additionalContext = codexTurnAdditionalContext(turnStartParams.additionalContext, {
          bridgedContext,
          projectInstructions: turnInput.projectInstructions,
        });
        if (additionalContext === undefined) return;
        // Mutates the decoded params: upstream's const cannot be replaced additively.
        Object.assign(turnStartParams, { additionalContext });
      },
    ),
    beforeCompact: (additionalContextByThread, threadId, turnInput) =>
      refreshCodexProjectInstructionsCache(
        additionalContextByThread,
        threadId,
        turnInput.projectInstructions,
      ),
  } satisfies CodexAdapterHooks<IE, IR>;
});

/**
 * Captured once per adapter, because a session's open effect cannot require services. Each
 * session gets its own hooks, since the root-sync state follows that session's app-server.
 */
export const makeCodexAdapterHooks = Effect.gen(function* () {
  const services = {
    host: yield* ProviderHost.ProviderHost,
    pathService: yield* Path.Path,
  };
  return {
    forSession: <IE, IR>(input: CodexSessionHooksInput<IE, IR>) =>
      makeSessionHooks(services, input),
  };
});
