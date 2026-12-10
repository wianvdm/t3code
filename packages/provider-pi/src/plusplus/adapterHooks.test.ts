import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderSessionId } from "@t3tools/contracts";
import type { BridgedContextForTurn } from "@t3tools/provider-core/server/contextBridgeRuntime";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { makePiAdapterHooks, piContextBridgePayload } from "./adapterHooks.ts";
import type { PiRpcRecord } from "./facade.ts";

const layerTest = Layer.mergeAll(
  NodeServices.layer,
  TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
);

const SESSION_ID = ProviderSessionId.make("provider-session-pi-hooks");
const instructions = { id: "first", text: "First instructions" };
const encodedInstructions = Buffer.from(instructions.text, "utf8").toString("base64url");

const openInput = {
  providerSessionId: SESSION_ID,
} as ProviderAdapter.ProviderAdapterV2OpenSessionInput;

const turnInput = (projectInstructions?: typeof instructions) =>
  ({ projectInstructions }) as ProviderAdapter.ProviderAdapterV2TurnInput;

const openHooks = Effect.gen(function* () {
  const host = yield* ProviderHost.ProviderHost;
  const hooks = yield* makePiAdapterHooks({});
  return yield* hooks.openSession(openInput, host.paths.cwd);
});

const recordingRequest = (disposition?: string) => {
  const sent: Array<PiRpcRecord> = [];
  const request = (record: PiRpcRecord) =>
    Effect.sync(() => {
      sent.push(record);
      return record.type === "prompt" && disposition !== undefined ? { disposition } : {};
    });
  return { sent, request };
};

describe("piContextBridgePayload", () => {
  const instructionsResolution = {
    source: "claudeAgent",
    block: "<project_context />",
    files: [],
  } as unknown as NonNullable<BridgedContextForTurn["instructions"]>;

  it("is undefined when both routes are native", () => {
    assert.isUndefined(piContextBridgePayload({ instructions: null, skillRoots: null }));
  });

  it("lists global skill roots before project roots", () => {
    const payload = piContextBridgePayload({
      instructions: null,
      skillRoots: { global: ["/global"], project: ["/project"] },
    });
    assert.deepEqual(payload, { instructions: null, skillRoots: ["/global", "/project"] });
  });

  it("carries instructions with no skill roots", () => {
    const payload = piContextBridgePayload({
      instructions: instructionsResolution,
      skillRoots: null,
    });
    assert.deepEqual(payload, { instructions: instructionsResolution, skillRoots: [] });
  });
});

describe("makePiAdapterHooks", () => {
  it.effect("sends nothing on a continuation turn", () =>
    Effect.gen(function* () {
      const session = yield* openHooks;
      const { sent, request } = recordingRequest("handled");
      yield* session.beforeTurn({
        turnInput: turnInput(instructions),
        continuation: true,
        request,
      });
      assert.deepEqual(sent, []);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("sends nothing while no instructions have been delivered or withdrawn", () =>
    Effect.gen(function* () {
      const session = yield* openHooks;
      const { sent, request } = recordingRequest("handled");
      yield* session.beforeTurn({ turnInput: turnInput(), continuation: false, request });
      assert.deepEqual(sent, []);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("commits a handled delivery so the next turn sends nothing", () =>
    Effect.gen(function* () {
      const session = yield* openHooks;
      const { sent, request } = recordingRequest("handled");
      const turn = { turnInput: turnInput(instructions), continuation: false, request };
      yield* session.beforeTurn(turn);
      yield* session.beforeTurn(turn);
      assert.deepEqual(sent, [
        { type: "prompt", message: `/t3-project-instructions ${encodedInstructions}` },
      ]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("commits when the extension omits a disposition", () =>
    Effect.gen(function* () {
      const session = yield* openHooks;
      const { sent, request } = recordingRequest();
      const turn = { turnInput: turnInput(instructions), continuation: false, request };
      yield* session.beforeTurn(turn);
      yield* session.beforeTurn(turn);
      assert.equal(sent.length, 1);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("aborts and fails a rejected delivery without committing it", () =>
    Effect.gen(function* () {
      const session = yield* openHooks;
      const { sent, request } = recordingRequest("rejected");
      const turn = { turnInput: turnInput(instructions), continuation: false, request };
      const error = yield* session.beforeTurn(turn).pipe(Effect.flip);
      assert.instanceOf(error, ProviderAdapter.ProviderAdapterProtocolError);
      assert.deepEqual(
        sent.map((record) => record.type),
        ["prompt", "abort"],
      );
      yield* session.beforeTurn(turn).pipe(Effect.flip);
      assert.equal(sent.filter((record) => record.type === "prompt").length, 2);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("redelivers after the session is reset", () =>
    Effect.gen(function* () {
      const session = yield* openHooks;
      const { sent, request } = recordingRequest("handled");
      const turn = { turnInput: turnInput(instructions), continuation: false, request };
      yield* session.beforeTurn(turn);
      yield* session.resetSession;
      yield* session.beforeTurn(turn);
      assert.equal(sent.length, 2);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("leaves the shared extension alone when closing an unbridged session", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const host = yield* ProviderHost.ProviderHost;
      const session = yield* openHooks;
      assert.isUndefined(session.extension.contextBridge);
      assert.isUndefined(session.contextBridgeReportPath);

      const sharedExtensionPath = `${host.paths.providerStatusCacheDir}/shared-extension.ts`;
      yield* fileSystem.makeDirectory(host.paths.providerStatusCacheDir, { recursive: true });
      yield* fileSystem.writeFileString(sharedExtensionPath, "// shared");
      yield* session.close;
      assert.isTrue(yield* fileSystem.exists(sharedExtensionPath));
    }).pipe(Effect.provide(layerTest)),
  );
});
