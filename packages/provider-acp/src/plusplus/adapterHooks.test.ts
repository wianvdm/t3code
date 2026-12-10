import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, ProviderDriverKind } from "@t3tools/contracts";
import type { ProjectInstructions } from "@t3tools/provider-core/server/projectInstructions";
import type { ProviderAdapterV2TurnInput } from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { noCompatibilityPolicy } from "@t3tools/provider-core/server/compatibility";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import type * as EffectAcpSchema from "effect-acp/compat";

import { makeAcpAdapterHooks } from "./adapterHooks.ts";

const PROJECT_INSTRUCTIONS: ProjectInstructions = {
  id: "project-instructions-1",
  text: "<project_instructions>ONE</project_instructions>",
};
const SESSION_ID = "acp-session-1";

const layerTest = Layer.succeed(
  ProviderHost.ProviderHost,
  ProviderHost.ProviderHost.of({
    paths: {
      cwd: "/workspace",
      baseDir: "/workspace",
      stateDir: "/workspace",
      providerStatusCacheDir: "/workspace",
      attachmentsDir: "/workspace",
    },
    settings: {
      get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
      withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
      changes: Stream.empty,
      subscribe: Effect.succeed(Stream.empty),
    },
    shouldRunBackgroundWork: () => Effect.succeed(true),
    resolveAttachmentPath: () => null,
    credentials: () => Effect.die("Credentials are not used by this test"),
    compatibility: noCompatibilityPolicy,
  }),
);

const makeHooks = Effect.gen(function* () {
  return yield* makeAcpAdapterHooks(
    yield* ProviderHost.ProviderHost,
    ProviderDriverKind.make("grok"),
  );
});

const addProjectInstructions = (
  hooks: Effect.Success<typeof makeHooks>,
  prompt: Array<EffectAcpSchema.ContentBlock>,
  input: {
    readonly nativeSlashCommand?: boolean;
    readonly compacted?: boolean;
    readonly runtimeInstructions?: string;
  },
) =>
  hooks.addProjectInstructions(prompt, {
    sessionId: SESSION_ID,
    projectInstructions: PROJECT_INSTRUCTIONS,
    nativeSlashCommand: input.nativeSlashCommand ?? false,
    compacted: input.compacted ?? false,
    runtimeInstructions: input.runtimeInstructions,
  });

describe("ACP adapter hooks project instructions", () => {
  it.effect("joins project text to the trailing runtime block", () =>
    Effect.gen(function* () {
      const hooks = yield* makeHooks;
      const prompt: Array<EffectAcpSchema.ContentBlock> = [
        { type: "text", text: "user" },
        { type: "text", text: "runtime" },
      ];

      const plan = yield* addProjectInstructions(hooks, prompt, {
        runtimeInstructions: "runtime",
      });

      assert.equal(plan?.text, PROJECT_INSTRUCTIONS.text);
      assert.deepStrictEqual(prompt, [
        { type: "text", text: "user" },
        { type: "text", text: `runtime\n\n${PROJECT_INSTRUCTIONS.text}` },
      ]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("pushes a project block when runtime instructions are not sent", () =>
    Effect.gen(function* () {
      const hooks = yield* makeHooks;
      const prompt: Array<EffectAcpSchema.ContentBlock> = [{ type: "text", text: "user" }];

      yield* addProjectInstructions(hooks, prompt, {});

      assert.deepStrictEqual(prompt, [
        { type: "text", text: "user" },
        { type: "text", text: PROJECT_INSTRUCTIONS.text },
      ]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("leaves an unchanged prompt untouched and returns its plan", () =>
    Effect.gen(function* () {
      const hooks = yield* makeHooks;
      const prompt: Array<EffectAcpSchema.ContentBlock> = [{ type: "text", text: "user" }];
      const first = yield* addProjectInstructions(hooks, prompt, {});
      yield* first?.commit ?? Effect.void;
      const expected = structuredClone(prompt);

      const second = yield* addProjectInstructions(hooks, prompt, {});

      assert.isDefined(second);
      assert.deepStrictEqual(prompt, expected);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("skips native slash commands without changing the prompt", () =>
    Effect.gen(function* () {
      const hooks = yield* makeHooks;
      const prompt: Array<EffectAcpSchema.ContentBlock> = [{ type: "text", text: "/status" }];

      const plan = yield* addProjectInstructions(hooks, prompt, { nativeSlashCommand: true });

      assert.isUndefined(plan);
      assert.deepStrictEqual(prompt, [{ type: "text", text: "/status" }]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("forgets on compaction even for a native slash command", () =>
    Effect.gen(function* () {
      const hooks = yield* makeHooks;
      const first = yield* addProjectInstructions(hooks, [{ type: "text", text: "user" }], {});
      yield* first?.commit ?? Effect.void;

      const compacted = yield* addProjectInstructions(hooks, [{ type: "text", text: "/status" }], {
        nativeSlashCommand: true,
        compacted: true,
      });
      const next = yield* addProjectInstructions(hooks, [{ type: "text", text: "next" }], {});

      assert.isUndefined(compacted);
      assert.equal(next?.text, PROJECT_INSTRUCTIONS.text);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("uses project text alone when the runtime block is empty", () =>
    Effect.gen(function* () {
      const hooks = yield* makeHooks;
      const prompt: Array<EffectAcpSchema.ContentBlock> = [{ type: "text", text: "" }];

      yield* addProjectInstructions(hooks, prompt, { runtimeInstructions: "" });

      assert.deepStrictEqual(prompt, [{ type: "text", text: PROJECT_INSTRUCTIONS.text }]);
    }).pipe(Effect.provide(layerTest)),
  );
});

describe("ACP adapter hooks session lifecycle", () => {
  it.effect("ignores a null active session and forgets a set one", () =>
    Effect.gen(function* () {
      const hooks = yield* makeHooks;
      const first = yield* addProjectInstructions(hooks, [{ type: "text", text: "user" }], {});
      yield* first?.commit ?? Effect.void;

      yield* hooks.forgetActiveSession(yield* Ref.make<string | null>(null));
      const unchanged = yield* addProjectInstructions(hooks, [{ type: "text", text: "user" }], {});
      assert.isUndefined(unchanged?.text);

      yield* hooks.forgetActiveSession(yield* Ref.make<string | null>(SESSION_ID));
      const next = yield* addProjectInstructions(hooks, [{ type: "text", text: "user" }], {});
      assert.equal(next?.text, PROJECT_INSTRUCTIONS.text);
    }).pipe(Effect.provide(layerTest)),
  );
});

describe("ACP adapter hooks context bridge", () => {
  it.effect("returns nothing while the bridge is off", () =>
    Effect.gen(function* () {
      const hooks = yield* makeHooks;
      const turn = {
        runtimePolicy: { cwd: "/workspace" },
      } as ProviderAdapterV2TurnInput;

      assert.equal(yield* hooks.bridgedContext(turn), "");
    }).pipe(Effect.provide(layerTest)),
  );
});
