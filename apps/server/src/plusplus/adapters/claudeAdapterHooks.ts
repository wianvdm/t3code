import type { ContextBridgeSettings } from "@t3tools/contracts";
import { makeBackgroundTaskStartedAt } from "@t3tools/plusplus/backgroundTaskStartedAt";
import type { ProjectInstructions } from "@t3tools/plusplus/projectInstructions";
import { resolveBridgedSkillRoots } from "@t3tools/provider-core/server/contextBridge";
import {
  bridgedInstructionsForTurn,
  currentContextBridgeSettings,
} from "@t3tools/provider-core/server/contextBridgeRuntime";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

export { claudeEffectiveQueryKey } from "../projectInstructions/claude.ts";

export type ClaudeSkillContextBridge =
  | ContextBridgeSettings
  | Effect.Effect<ContextBridgeSettings | undefined>;

export const makeClaudeContextBridge = Effect.gen(function* () {
  const host = yield* ProviderHost.ProviderHost;
  return {
    settings: currentContextBridgeSettings(host),
    with: <A, E, R>(use: (settings: ContextBridgeSettings | undefined) => Effect.Effect<A, E, R>) =>
      currentContextBridgeSettings(host).pipe(Effect.flatMap(use)),
  };
});

export const makeClaudeAdapterHooks = Effect.gen(function* () {
  const host = yield* ProviderHost.ProviderHost;
  const contextBridge = yield* makeClaudeContextBridge;
  return {
    contextBridge: contextBridge.settings,
    openBackgroundTaskStarts: makeBackgroundTaskStartedAt,
    turnContext: Effect.fnUntraced(function* (input: {
      readonly runtimePolicy: { readonly cwd: string | null | undefined };
      readonly projectInstructions?: ProjectInstructions | undefined;
    }) {
      const bridgedContext = yield* bridgedInstructionsForTurn({
        host,
        targetDriver: "claudeAgent",
        cwd: input.runtimePolicy.cwd,
      });
      return {
        bridgedContext,
        projectInstructions: input.projectInstructions?.text,
      };
    }),
  };
});

export const claudeBridgedSkillRoots = Effect.fn("claudeBridgedSkillRoots")(function* (
  contextBridge: ClaudeSkillContextBridge | undefined,
  cwd: string | undefined,
): Effect.fn.Return<
  ReadonlyArray<{ readonly directory: string; readonly scope: "user" | "project" }>
> {
  const settings = Effect.isEffect(contextBridge) ? yield* contextBridge : contextBridge;
  if (settings === undefined) return [];
  const roots = resolveBridgedSkillRoots({
    settings,
    targetDriver: "claudeAgent",
    cwd,
    userHome: yield* HostProcess.HomeDirectory,
  });
  if (roots === null) return [];
  return [
    ...roots.global.map((directory) => ({ directory, scope: "user" as const })),
    ...roots.project.map((directory) => ({ directory, scope: "project" as const })),
  ];
});

/**
 * Built-in local slash commands whose `/name` intercepts a same-named skill.
 * The SDK documents these under `SDKLocalCommandOutputMessage` and offers no
 * way to make `/name` mean the skill, so shadowed names read SKILL.md instead.
 * The CLI owns this list and grows it; other names keep the native route.
 */
export const CLAUDE_BUILTIN_LOCAL_COMMANDS: ReadonlySet<string> = new Set([
  "voice",
  "usage",
  "cost",
  "stats",
]);

export function claudeSkillCommand(
  last: {
    readonly name: string;
    readonly skill: { readonly path: string; readonly userInvocationOnly?: boolean | undefined };
  },
  tail: string,
): { readonly commandText: string; readonly skillName: string } {
  const commandText = CLAUDE_BUILTIN_LOCAL_COMMANDS.has(last.name)
    ? last.skill.userInvocationOnly === true
      ? `The user invoked this skill. Follow the instructions at: ${last.skill.path}${tail}`
      : `The user invoked the "${last.name}" skill. Claude Code's built-in /${last.name} command shadows it, so read and follow the skill instructions at: ${last.skill.path}.${
          tail.trim().length > 0 ? ` Arguments:${tail}` : ""
        }`
    : `/${last.name}${tail}`;
  return { commandText: commandText.trimEnd(), skillName: last.name };
}
