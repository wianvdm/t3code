import type { ContextBridgeSettings } from "@t3tools/contracts";
import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { resolveBridgedSkillRoots } from "@t3tools/provider-core/server/contextBridge";
import { currentContextBridgeSettings } from "@t3tools/provider-core/server/contextBridgeRuntime";
import * as Effect from "effect/Effect";

export type CursorContextBridge = ContextBridgeSettings;

export function cursorBridgedSkillRoots(input: {
  readonly contextBridge: CursorContextBridge | undefined;
  readonly cwd: string | undefined;
  readonly userHome: string;
}) {
  if (input.contextBridge === undefined) return [];
  const roots = resolveBridgedSkillRoots({
    settings: input.contextBridge,
    targetDriver: "cursor",
    cwd: input.cwd,
    userHome: input.userHome,
  });
  if (roots === null) return [];
  return [
    ...roots.global.map((directory) => ({ directory, scope: "user" as const })),
    ...roots.project.map((directory) => ({ directory, scope: "project" as const })),
  ];
}

export const probeBridgedCursorSkills = <A, E, R>(
  probe: (
    cwd: string | undefined,
    environment: NodeJS.ProcessEnv,
    contextBridge: CursorContextBridge | undefined,
  ) => Effect.Effect<A, E, R>,
  host: ProviderHost.ProviderHost["Service"],
  cwd: string | undefined,
  environment: NodeJS.ProcessEnv,
) =>
  currentContextBridgeSettings(host).pipe(
    Effect.flatMap((contextBridge) => probe(cwd, environment, contextBridge)),
  );
