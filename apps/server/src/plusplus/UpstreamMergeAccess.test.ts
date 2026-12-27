import { expect, it } from "@effect/vitest";
import type { SourceControlDriverInstance } from "@t3tools/source-control-core/server/driver";
import { fakeSourceControlDriverInstance } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as SourceControlBuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as UpstreamMergeAccess from "./UpstreamMergeAccess.ts";

class TestCanPushError extends Schema.TaggedError<TestCanPushError>()("TestCanPushError", {}) {}

type CanPush = (host: string, repository: string) => Effect.Effect<boolean, TestCanPushError>;

function testLayer(
  canPushRepository?: CanPush,
  options?: { readonly includeGitHubDriver?: boolean },
) {
  const instance = {
    ...fakeSourceControlDriverInstance("github"),
    canPushRepository,
  } as SourceControlDriverInstance;
  const drivers = Layer.succeed(
    SourceControlBuiltInDrivers.SourceControlDrivers,
    SourceControlBuiltInDrivers.fromInstances(
      options?.includeGitHubDriver === false ? [] : [instance],
    ),
  );
  return UpstreamMergeAccess.layer.pipe(
    Layer.provide(drivers),
    Layer.provideMerge(TestClock.layer()),
  );
}

it.effect("returns the GitHub driver's answer for the fixed fork", () => {
  const canPush = vi.fn<CanPush>().mockReturnValue(Effect.succeed(true));
  return Effect.gen(function* () {
    const access = yield* UpstreamMergeAccess.UpstreamMergeAccess;
    expect(yield* access.check).toBe(true);
    expect(canPush).toHaveBeenCalledWith("github.com", "WianVDM/t3code");
  }).pipe(Effect.provide(testLayer(canPush)));
});

it.effect("returns false without a GitHub push capability", () =>
  Effect.gen(function* () {
    const access = yield* UpstreamMergeAccess.UpstreamMergeAccess;
    expect(yield* access.check).toBe(false);
  }).pipe(Effect.provide(testLayer())),
);

it.effect("returns false when the GitHub capability fails", () => {
  const canPush = vi.fn<CanPush>().mockReturnValue(Effect.fail(new TestCanPushError()));
  return Effect.gen(function* () {
    const access = yield* UpstreamMergeAccess.UpstreamMergeAccess;
    expect(yield* access.check).toBe(false);
  }).pipe(Effect.provide(testLayer(canPush)));
});

it.effect("returns false when no GitHub driver is registered", () =>
  Effect.gen(function* () {
    const access = yield* UpstreamMergeAccess.UpstreamMergeAccess;
    expect(yield* access.check).toBe(false);
  }).pipe(Effect.provide(testLayer(undefined, { includeGitHubDriver: false }))),
);

it.effect("checks GitHub once while a true result is cached", () => {
  const canPush = vi.fn<CanPush>().mockReturnValue(Effect.succeed(true));
  return Effect.gen(function* () {
    const access = yield* UpstreamMergeAccess.UpstreamMergeAccess;
    expect(yield* access.check).toBe(true);
    expect(yield* access.check).toBe(true);
    yield* TestClock.adjust("59 minutes");
    expect(yield* access.check).toBe(true);
    expect(canPush).toHaveBeenCalledTimes(1);
    yield* TestClock.adjust("1 minute");
    expect(yield* access.check).toBe(true);
    expect(canPush).toHaveBeenCalledTimes(2);
  }).pipe(Effect.provide(testLayer(canPush)));
});

it.effect("expires a false result after ten minutes", () => {
  const canPush = vi
    .fn<CanPush>()
    .mockReturnValueOnce(Effect.succeed(false))
    .mockReturnValueOnce(Effect.succeed(true));
  return Effect.gen(function* () {
    const access = yield* UpstreamMergeAccess.UpstreamMergeAccess;
    expect(yield* access.check).toBe(false);
    expect(yield* access.check).toBe(false);
    yield* TestClock.adjust("9 minutes");
    expect(yield* access.check).toBe(false);
    expect(canPush).toHaveBeenCalledTimes(1);
    yield* TestClock.adjust("1 minute");
    expect(yield* access.check).toBe(true);
    expect(canPush).toHaveBeenCalledTimes(2);
  }).pipe(Effect.provide(testLayer(canPush)));
});

it.effect("reports a failed lookup as unknown and looks again after 30 seconds", () => {
  const canPush = vi
    .fn<CanPush>()
    .mockReturnValueOnce(Effect.fail(new TestCanPushError()))
    .mockReturnValueOnce(Effect.succeed(false));
  return Effect.gen(function* () {
    const state = yield* UpstreamMergeAccess.UpstreamMergeAccessState;
    expect(yield* state.access).toBe("unknown");
    yield* TestClock.adjust("29 seconds");
    expect(yield* state.access).toBe("unknown");
    expect(canPush).toHaveBeenCalledTimes(1);
    yield* TestClock.adjust("1 second");
    expect(yield* state.access).toBe("denied");
    expect(canPush).toHaveBeenCalledTimes(2);
  }).pipe(Effect.provide(testLayer(canPush)));
});

it.effect("keeps a failed lookup false for ten minutes in check", () => {
  const canPush = vi
    .fn<CanPush>()
    .mockReturnValueOnce(Effect.fail(new TestCanPushError()))
    .mockReturnValueOnce(Effect.succeed(true));
  return Effect.gen(function* () {
    const access = yield* UpstreamMergeAccess.UpstreamMergeAccess;
    expect(yield* access.check).toBe(false);
    yield* TestClock.adjust("9 minutes");
    expect(yield* access.check).toBe(false);
    expect(canPush).toHaveBeenCalledTimes(1);
    yield* TestClock.adjust("1 minute");
    expect(yield* access.check).toBe(true);
  }).pipe(Effect.provide(testLayer(canPush)));
});
