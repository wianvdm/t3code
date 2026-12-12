import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as FileSystem from "effect/FileSystem";

export function publishInstallLock(input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly candidate: string;
  readonly lockPath: string;
  readonly owner: string;
}) {
  const { fileSystem, candidate, lockPath, owner } = input;
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Lock publication must branch on the real host kernel's rename semantics, not the injectable target platform.
  const windowsHost = process.platform === "win32";
  // Windows rename silently replaces an occupied file target, so reserve the path with an exclusive wx write and rename over it; POSIX rename fails on an occupied target and publishes directly.
  return windowsHost
    ? Effect.acquireUseRelease(
        fileSystem.writeFileString(lockPath, owner, { flag: "wx" }),
        () => fileSystem.rename(candidate, lockPath),
        (_reservation, exit) =>
          Exit.isSuccess(exit)
            ? Effect.void
            : fileSystem.remove(lockPath, { force: true }).pipe(Effect.ignore),
      )
    : fileSystem.rename(candidate, lockPath);
}
