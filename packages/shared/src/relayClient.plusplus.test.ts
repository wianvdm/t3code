import { sha256 } from "@noble/hashes/sha2";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as HostProcess from "./HostProcess.ts";

import * as RelayClient from "./relayClient.ts";

// POSIX exec-bit checks do not apply on NTFS.
const windowsHost = HostProcess.Platform.defaultValue() === "win32";
// Tests that complete an install must match the injected platform's managed layout.
const installPlatform: NodeJS.Platform = windowsHost ? "win32" : "linux";
const managedLockPath = (baseDir: string) =>
  `${baseDir}/tools/cloudflared/${RelayClient.CLOUDFLARED_VERSION}/${installPlatform}-x64/${
    windowsHost ? "cloudflared.exe" : "cloudflared"
  }.lock`;
// The runtime joins lock paths with native separators; tests assemble them with forward slashes.
const samePath = (left: string, right: string) =>
  left.replaceAll("\\", "/") === right.replaceAll("\\", "/");

const layerHostRuntime = (env: Record<string, string> = {}, platform: NodeJS.Platform = "linux") =>
  Layer.mergeAll(
    Layer.succeed(HostProcess.Platform, platform),
    Layer.succeed(HostProcess.Architecture, "x64"),
    Layer.succeed(HostProcess.Environment, env),
    ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
  );

function makeHandle(exitCode = 0, output = "") {
  const stdout = output ? Stream.make(new TextEncoder().encode(output)) : Stream.empty;
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(100),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(exitCode) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout,
    stderr: Stream.empty,
    all: stdout,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

const layerHttpClient = (bytes: Uint8Array) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(request, new Response(bytes.buffer as ArrayBuffer)),
      ),
    ),
  );

const layerSpawner = (commands: Array<string>, versions: Record<string, string> = {}) =>
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        if (!ChildProcess.isStandardCommand(command)) {
          commands.push("piped-command");
          return makeHandle();
        }
        commands.push(command.command);
        if (command.args[0] === "version") {
          const version = versions[command.command] ?? RelayClient.CLOUDFLARED_VERSION;
          return makeHandle(0, `cloudflared version ${version} (built 2026-01-01-00:00 UTC)\n`);
        }
        return makeHandle();
      }),
    ),
  );

const testBinary = new TextEncoder().encode("test-cloudflared-binary");
const testReleaseAsset = {
  url: "https://example.test/cloudflared",
  sha256: Hex.encode(sha256(testBinary)),
  archive: "binary",
} as const;

const layerInstallRuntime = (platform: NodeJS.Platform) =>
  Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    layerHttpClient(testBinary),
    layerSpawner([]),
    layerHostRuntime({ PATH: "" }, platform),
  );

describe("RelayClient", () => {
  it.effect.skipIf(!windowsHost)(
    "never clobbers a late legacy lock created before publication",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-cloudflared-test-",
        });
        const lockPath = managedLockPath(baseDir);
        const outcomes: Array<string> = [];
        let injected = false;
        const manager = yield* RelayClient.makeCloudflaredRelayClient({
          baseDir,
          releaseAsset: testReleaseAsset,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fileSystem,
            // A legacy installer grabs the path in the window before the first lock-publishing rename.
            rename: (from, to) =>
              Effect.suspend(() => {
                if (injected || !samePath(to, lockPath)) return fileSystem.rename(from, to);
                injected = true;
                return fileSystem.writeFileString(lockPath, "late-legacy", { flag: "wx" }).pipe(
                  Effect.tap(() => Effect.sync(() => void outcomes.push("late-legacy-created"))),
                  Effect.catch(() => Effect.sync(() => void outcomes.push("late-legacy-rejected"))),
                  Effect.andThen(
                    fileSystem
                      .rename(from, to)
                      .pipe(
                        Effect.tap(() => Effect.sync(() => void outcomes.push("rename-succeeded"))),
                      ),
                  ),
                );
              }),
          }),
        );

        expect(yield* manager.install).toMatchObject({ status: "available" });
        const created = outcomes.indexOf("late-legacy-created");
        const clobbered = created >= 0 && outcomes.slice(created + 1).includes("rename-succeeded");
        expect(clobbered).toBe(false);
        expect(yield* fileSystem.exists(lockPath)).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(layerInstallRuntime(installPlatform))),
  );

  it.effect("serializes concurrent installs across independent managers", () => {
    const counter = { downloads: 0 };
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-cloudflared-test-",
      });
      const lockPath = managedLockPath(baseDir);
      const options = { baseDir, releaseAsset: testReleaseAsset };
      const firstManager = yield* RelayClient.makeCloudflaredRelayClient(options);
      const secondManager = yield* RelayClient.makeCloudflaredRelayClient(options);
      const firstDownloading = yield* Deferred.make<void>();
      const releaseFirst = yield* Deferred.make<void>();
      const secondWaiting = yield* Deferred.make<void>();
      const secondStages: Array<string> = [];
      const clock = yield* Clock.Clock;

      const installingFirst = yield* firstManager
        .installWithProgress((event) =>
          event.type === "progress" && event.stage === "downloading"
            ? Deferred.succeed(firstDownloading, undefined).pipe(
                Effect.andThen(Deferred.await(releaseFirst)),
              )
            : Effect.void,
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(firstDownloading);
      expect(yield* fileSystem.exists(lockPath)).toBe(true);

      const installingSecond = yield* secondManager
        .installWithProgress((event) =>
          Effect.sync(() => {
            if (event.type === "progress") secondStages.push(event.stage);
          }),
        )
        .pipe(
          Effect.provideService(Clock.Clock, {
            ...clock,
            sleep: (duration) =>
              Deferred.succeed(secondWaiting, undefined).pipe(
                Effect.andThen(clock.sleep(duration)),
              ),
          }),
          Effect.forkChild,
        );
      yield* Deferred.await(secondWaiting);
      expect(secondStages).not.toContain("downloading");

      yield* Deferred.succeed(releaseFirst, undefined);
      const installedFirst = yield* Fiber.join(installingFirst);
      yield* TestClock.adjust("100 millis");
      const installedSecond = yield* Fiber.join(installingSecond);

      expect(installedSecond).toEqual(installedFirst);
      expect(secondStages).not.toContain("downloading");
      expect(counter.downloads).toBe(1);
      expect(yield* fileSystem.exists(lockPath)).toBe(false);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.sync(() => {
                counter.downloads += 1;
              }).pipe(
                Effect.andThen(
                  Effect.succeed(
                    HttpClientResponse.fromWeb(
                      request,
                      new Response(testBinary.buffer as ArrayBuffer),
                    ),
                  ),
                ),
              ),
            ),
          ),
          layerSpawner([]),
          layerHostRuntime({ PATH: "" }, installPlatform),
        ),
      ),
    );
  });
});
