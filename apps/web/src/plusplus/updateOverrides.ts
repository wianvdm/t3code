import type {
  DesktopUpdateChannel,
  DesktopUpdateState,
  ServerInstallation,
  ServerSelfUpdateCapability,
} from "@t3tools/contracts";
import {
  FORK_VERSION_PRERELEASE_CHANNEL,
  forkCliUpdateCommand,
} from "@t3tools/plusplus-extensions/forkIdentity";
import { Atom, AtomRegistry } from "effect/reactivity";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT } from "gt-react";
import { createElement } from "react";

import type { ReleaseMetadata } from "./state/releaseMetadata";
import { isForkDesktopBuild } from "./upstreamRelease.logic";

export function AboutVersionLabel() {
  return createElement(T, null, isForkDesktopBuild ? "Fork version" : "Version");
}

export function shouldUseUpdateCommandForServerInstall(): boolean {
  return true;
}

const LEGACY_INSTALL_GUIDANCE =
  "npm/dlx installs are no longer supported. Reinstall from GitHub Releases, then use t3 update.";

export function LegacyInstallGuidance() {
  return createElement(
    "span",
    { className: "text-muted-foreground text-xs" },
    LEGACY_INSTALL_GUIDANCE,
  );
}

export function overrideManualServerUpdateCommand(
  targetVersion: string,
  installation: ServerInstallation | undefined,
): string | null | undefined {
  if (installation?.kind === "t3-launcher") return undefined;
  if (installation !== undefined) return null;
  return forkCliUpdateCommand(targetVersion);
}

export function legacyInstallReinstallReason(
  selfUpdate: ServerSelfUpdateCapability,
  installation: ServerInstallation | undefined,
): string | null {
  return selfUpdate !== "desktop-managed" &&
    installation !== undefined &&
    installation.kind !== "t3-launcher"
    ? // oxlint-disable-next-line t3code/no-untranslated-copy -- fork-only English guidance, no catalog key
      "needs a reinstall from GitHub Releases"
    : null;
}

export function shouldCompareFullVersions(
  clientChannel: string | number | undefined,
  serverChannel: string | number | undefined,
): boolean {
  return (
    clientChannel === serverChannel &&
    (clientChannel === "nightly" || clientChannel === FORK_VERSION_PRERELEASE_CHANNEL)
  );
}

export function readDesktopUpdateStateFromAtom<E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<DesktopUpdateState | null, E>>,
): DesktopUpdateState | null {
  return AsyncResult.getOrElse(registry.get(atom), () => null);
}

export function channelSwitchRelease(channel: DesktopUpdateChannel, release: ReleaseMetadata) {
  return {
    channel,
    version: release.version,
    databaseMigration: release.databaseMigration,
  };
}

export function releaseMetadataStatusMessage(
  release: AsyncResult.AsyncResult<unknown, unknown>,
  label: string,
  gt: ReturnType<typeof useGT>,
): string {
  return AsyncResult.isFailure(release) || AsyncResult.isSuccess(release)
    ? gt("Could not find the latest {label} release on GitHub Releases. Try again later.", {
        label,
      })
    : gt("Checking releases…");
}
