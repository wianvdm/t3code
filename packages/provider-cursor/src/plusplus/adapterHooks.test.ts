import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { joinCursorTurnText, makeCursorAdapterHooks } from "./adapterHooks.ts";

const layerTest = TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer));

const instructions = {
  id: "instructions-1",
  text: "<project_instructions>ONE</project_instructions>",
};
const NATIVE_THREAD = "native-cursor-thread";

const makeTurn = (): ProviderAdapter.ProviderAdapterV2TurnInput =>
  ({
    projectInstructions: instructions,
  }) as ProviderAdapter.ProviderAdapterV2TurnInput;

const makeHooks = Effect.gen(function* () {
  return yield* makeCursorAdapterHooks(yield* ProviderHost.ProviderHost);
});

describe("joinCursorTurnText", () => {
  it("joins user, runtime and project text with blank lines", () => {
    assert.equal(
      joinCursorTurnText({ userText: "u", runtimeInstructions: "r", projectInstructions: "p" }),
      "u\n\nr\n\np",
    );
  });

  it("keeps only the user text", () => {
    assert.equal(
      joinCursorTurnText({
        userText: "u",
        runtimeInstructions: undefined,
        projectInstructions: undefined,
      }),
      "u",
    );
  });

  it("starts at the runtime text when the user text is empty", () => {
    assert.equal(
      joinCursorTurnText({
        userText: "",
        runtimeInstructions: "r",
        projectInstructions: undefined,
      }),
      "r",
    );
  });

  it("returns the project text alone", () => {
    assert.equal(
      joinCursorTurnText({
        userText: "",
        runtimeInstructions: undefined,
        projectInstructions: "p",
      }),
      "p",
    );
  });

  it("returns an empty string for no parts", () => {
    assert.equal(
      joinCursorTurnText({
        userText: "",
        runtimeInstructions: undefined,
        projectInstructions: undefined,
      }),
      "",
    );
  });
});

describe("Cursor adapter hooks turn lifecycle", () => {
  const compose = (
    hooks: Effect.Success<typeof makeHooks>,
    turn: ProviderAdapter.ProviderAdapterV2TurnInput,
  ) => hooks.composeTurnText(turn, { userText: "hi", runtimeInstructions: undefined });

  const runTurn = (
    hooks: Effect.Success<typeof makeHooks>,
    status: Parameters<Effect.Success<typeof makeHooks>["endTurn"]>[1],
  ) =>
    Effect.gen(function* () {
      const turn = makeTurn();
      yield* hooks.beginTurn(turn, NATIVE_THREAD);
      const text = yield* compose(hooks, turn);
      yield* hooks.endTurn(turn, status);
      return text;
    });

  it.effect("delivers once, then omits the block after a completed turn", () =>
    Effect.gen(function* () {
      const hooks = yield* makeHooks;
      assert.include(yield* runTurn(hooks, "completed"), instructions.text);
      assert.notInclude(yield* runTurn(hooks, "completed"), instructions.text);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("counts a failed turn as delivered", () =>
    Effect.gen(function* () {
      const hooks = yield* makeHooks;
      yield* runTurn(hooks, "failed");
      assert.notInclude(yield* runTurn(hooks, "completed"), instructions.text);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("resends after an interrupted or cancelled turn", () =>
    Effect.gen(function* () {
      const hooks = yield* makeHooks;
      yield* runTurn(hooks, "interrupted");
      assert.include(yield* runTurn(hooks, "cancelled"), instructions.text);
      assert.include(yield* runTurn(hooks, "completed"), instructions.text);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("commits nothing for a begun turn that never composed", () =>
    Effect.gen(function* () {
      const hooks = yield* makeHooks;
      const resumed = makeTurn();
      yield* hooks.beginTurn(resumed, NATIVE_THREAD);
      yield* hooks.endTurn(resumed, "completed");
      assert.include(yield* runTurn(hooks, "completed"), instructions.text);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("delivers again after forget", () =>
    Effect.gen(function* () {
      const hooks = yield* makeHooks;
      yield* runTurn(hooks, "completed");
      yield* hooks.forget(NATIVE_THREAD);
      assert.include(yield* runTurn(hooks, "completed"), instructions.text);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("dies when composing before the turn began", () =>
    Effect.gen(function* () {
      const hooks = yield* makeHooks;
      const exit = yield* Effect.exit(compose(hooks, makeTurn()));
      assert.isTrue(exit._tag === "Failure");
    }).pipe(Effect.provide(layerTest)),
  );
});

describe("Cursor adapter hooks context bridge", () => {
  it.effect("returns nothing while the bridge is off", () =>
    Effect.gen(function* () {
      const hooks = yield* makeHooks;
      assert.equal(yield* hooks.bridgedContext(null), "");
      assert.isFalse((yield* hooks.contextBridgeSettings)?.enabled);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("re-reads the settings on every evaluation", () =>
    Effect.gen(function* () {
      const hooks = yield* makeHooks;
      const before = yield* hooks.contextBridgeSettings;
      const settings = yield* TestProviderHost.TestProviderHostSettings;
      yield* settings.set({
        ...DEFAULT_SERVER_SETTINGS,
        contextBridge: {
          enabled: true,
          defaultSource: "claudeAgent",
          routes: { cursor: { instructions: "default" } },
        },
      });
      const after = yield* hooks.contextBridgeSettings;
      assert.isFalse(before?.enabled);
      assert.isTrue(after?.enabled);
    }).pipe(Effect.provide(layerTest)),
  );
});
