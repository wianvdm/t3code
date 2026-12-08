import { type ServerProviderSkill, ProviderDriverKind } from "@t3tools/contracts";
import { mergeBridgedSkillsForSnapshot } from "@t3tools/provider-core/server/contextBridgeRuntime";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as Effect from "effect/Effect";

const CODEX_DRIVER_KIND = ProviderDriverKind.make("codex");

export type CodexSkillsHost = ProviderHost.ProviderHost["Service"];

/** Snapshots merge bridged skills read-side; only turns sync roots via skills/extraRoots/set. */
export const withCodexBridgedSkills = <E, R>(
  nativeSkills: Effect.Effect<ReadonlyArray<ServerProviderSkill>, E, R>,
  input: {
    readonly host: CodexSkillsHost;
    readonly cwd: string;
    readonly environment?: NodeJS.ProcessEnv | undefined;
  },
) =>
  nativeSkills.pipe(
    Effect.flatMap((skills) =>
      mergeBridgedSkillsForSnapshot({
        host: input.host,
        targetDriver: CODEX_DRIVER_KIND,
        cwd: input.cwd,
        ...(input.environment === undefined ? {} : { environment: input.environment }),
        nativeSkills: skills,
      }),
    ),
  );

/** Wraps a skills probe so its result carries the bridged skills; reads the host itself. */
export const withCodexBridgedSkillsProbe = Effect.fn("CodexAdapterHooks.withBridgedSkillsProbe")(
  function* <
    Input extends { readonly cwd: string; readonly environment?: NodeJS.ProcessEnv | undefined },
    E,
    R,
  >(probe: (input: Input) => Effect.Effect<ReadonlyArray<ServerProviderSkill>, E, R>) {
    const host = yield* ProviderHost.ProviderHost;
    return (input: Input) => withCodexBridgedSkills(probe(input), { host, ...input });
  },
);

export const mergeCodexBridgedSnapshotSkills =
  (host: CodexSkillsHost, cwd: string) =>
  <Snapshot extends { readonly skills: ReadonlyArray<ServerProviderSkill> }>(snapshot: Snapshot) =>
    mergeBridgedSkillsForSnapshot({
      host,
      targetDriver: CODEX_DRIVER_KIND,
      cwd,
      nativeSkills: snapshot.skills,
    }).pipe(Effect.map((skills): Snapshot => ({ ...snapshot, skills })));
