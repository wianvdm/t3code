import { describe, expect, it } from "vite-plus/test";

import {
  channelSwitchRelease,
  legacyInstallReinstallReason,
  overrideManualServerUpdateCommand,
  shouldCompareFullVersions,
} from "./updateOverrides";

describe("fork update overrides", () => {
  it("uses the fork CLI update command only when no install descriptor is known", () => {
    expect(overrideManualServerUpdateCommand("1.2.3", undefined)).toBe("t3 update 1.2.3");
    expect(overrideManualServerUpdateCommand("1.2.3", { kind: "npx" })).toBeNull();
    expect(
      overrideManualServerUpdateCommand("1.2.3", {
        kind: "t3-launcher",
        launcher: "/opt/t3",
        baseDir: "/opt/t3-home",
      }),
    ).toBeUndefined();
  });

  it("skips registry installs but preserves launcher and desktop-managed updates", () => {
    expect(legacyInstallReinstallReason("respawn", { kind: "npx" })).toBe(
      "needs a reinstall from GitHub Releases",
    );
    expect(
      legacyInstallReinstallReason("respawn", {
        kind: "t3-launcher",
        launcher: "/opt/t3",
        baseDir: "/opt/t3-home",
      }),
    ).toBeNull();
    expect(legacyInstallReinstallReason("desktop-managed", { kind: "npx" })).toBeNull();
  });

  it("compares full revisions only within nightly or fork stable channels", () => {
    expect(shouldCompareFullVersions("nightly", "nightly")).toBe(true);
    expect(shouldCompareFullVersions("plusplus", "plusplus")).toBe(true);
    expect(shouldCompareFullVersions("plusplus", "nightly")).toBe(false);
    expect(shouldCompareFullVersions(undefined, undefined)).toBe(false);
  });

  it("projects only release metadata used by a track switch", () => {
    expect(
      channelSwitchRelease("latest", {
        version: "1.2.3-plusplus.4",
        channel: "stable",
        databaseMigration: 12,
      }),
    ).toEqual({ channel: "latest", version: "1.2.3-plusplus.4", databaseMigration: 12 });
  });
});
