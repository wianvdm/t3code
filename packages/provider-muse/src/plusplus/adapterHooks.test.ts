import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import type { ProjectInstructions } from "@t3tools/provider-core/server/projectInstructions";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { makeMuseAdapterHooks } from "./adapterHooks.ts";

const layerTest = TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer));
const instructions = {
  id: "instructions-1",
  text: "<project_instructions>ONE</project_instructions>",
};

const makeTurn = (
  nativeId: string | undefined,
  projectInstructions: ProjectInstructions | undefined = instructions,
): ProviderAdapter.ProviderAdapterV2TurnInput =>
  ({
    providerThread: {
      nativeThreadRef: nativeId === undefined ? null : { nativeId },
    },
    projectInstructions,
  }) as ProviderAdapter.ProviderAdapterV2TurnInput;

const makeHooks = Effect.gen(function* () {
  return yield* makeMuseAdapterHooks(yield* ProviderHost.ProviderHost);
});

describe("Muse adapter hooks", () => {
  it.effect("commits project-instruction delivery only when asked", () =>
    Effect.gen(function* () {
      const hooks = yield* makeHooks;
      const turn = makeTurn("native-muse-thread");

      const first = yield* hooks.prepareTurn(turn, "/workspace");
      assert.strictEqual(first.instructions.bridgedContext, "");
      assert.strictEqual(first.instructions.projectInstructions, instructions.text);

      const uncommitted = yield* hooks.prepareTurn(turn, "/workspace");
      assert.strictEqual(uncommitted.instructions.projectInstructions, instructions.text);

      yield* first.commit;
      const committed = yield* hooks.prepareTurn(turn, "/workspace");
      assert.strictEqual(committed.instructions.projectInstructions, undefined);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("does not plan delivery without a native session", () =>
    Effect.gen(function* () {
      const hooks = yield* makeHooks;
      const turn = makeTurn(undefined);

      const prepared = yield* hooks.prepareTurn(turn, "/workspace");
      assert.strictEqual(prepared.instructions.bridgedContext, "");
      assert.strictEqual(prepared.instructions.projectInstructions, undefined);
      yield* prepared.commit;
      yield* hooks.forgetSession(turn);
      yield* hooks.afterCompact(turn, undefined);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("delivers again after forgetting a session", () =>
    Effect.gen(function* () {
      const hooks = yield* makeHooks;
      const turn = makeTurn("native-muse-thread");
      const first = yield* hooks.prepareTurn(turn, "/workspace");
      yield* first.commit;
      yield* hooks.forgetSession(turn);

      const forgotten = yield* hooks.prepareTurn(turn, "/workspace");
      assert.strictEqual(forgotten.instructions.projectInstructions, instructions.text);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("forgets only after accepted compaction", () =>
    Effect.gen(function* () {
      const hooks = yield* makeHooks;
      const turn = makeTurn("native-muse-thread");
      const first = yield* hooks.prepareTurn(turn, "/workspace");
      yield* first.commit;

      yield* hooks.afterCompact(turn, "declined");
      const declined = yield* hooks.prepareTurn(turn, "/workspace");
      assert.strictEqual(declined.instructions.projectInstructions, undefined);

      yield* hooks.afterCompact(turn, undefined);
      const accepted = yield* hooks.prepareTurn(turn, "/workspace");
      assert.strictEqual(accepted.instructions.projectInstructions, instructions.text);
    }).pipe(Effect.provide(layerTest)),
  );
});
