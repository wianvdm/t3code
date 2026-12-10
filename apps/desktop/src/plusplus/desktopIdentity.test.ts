import {
  FORK_DESKTOP_VARIANT_APP_USER_MODEL_ID,
  FORK_DESKTOP_VARIANT_DISPLAY_NAME,
  FORK_DESKTOP_VARIANT_T3_HOME_DIR_NAME,
  FORK_DESKTOP_VARIANT_USER_DATA_DIR_NAME,
  FORK_DESKTOP_VARIANT_WINDOWS_ICON_FILE_NAME,
} from "@t3tools/plusplus/forkIdentity";
import { assert, describe, it } from "@effect/vitest";

import {
  filterAppLinkArguments,
  FORK_DESKTOP_APP,
  resolveDesktopAppUserModelId,
  resolveDesktopHomeDirName,
  resolveDesktopUserDataNames,
  resolveForkDesktopAppBranding,
  resolveForkSourceTreeIconPath,
  resolveLinuxDesktopEntryName,
} from "./desktopIdentity.ts";

describe("desktopIdentity", () => {
  it("reads the fork application constants from forkIdentity", () => {
    assert.deepEqual(FORK_DESKTOP_APP, {
      displayName: FORK_DESKTOP_VARIANT_DISPLAY_NAME,
      appUserModelId: FORK_DESKTOP_VARIANT_APP_USER_MODEL_ID,
      t3HomeDirName: FORK_DESKTOP_VARIANT_T3_HOME_DIR_NAME,
      userDataDirName: FORK_DESKTOP_VARIANT_USER_DATA_DIR_NAME,
      windowsIconFileName: FORK_DESKTOP_VARIANT_WINDOWS_ICON_FILE_NAME,
    });
  });

  it("selects only the fork Windows source-tree icon", () => {
    const environment = {
      desktopVariant: "fork",
      rootDir: "/repo",
      path: { join: (...segments: string[]) => segments.join("/") },
    } as const;

    assert.equal(
      resolveForkSourceTreeIconPath(environment, "ico"),
      "/repo/assets/fork/t3-fork-windows.ico",
    );
    assert.equal(resolveForkSourceTreeIconPath(environment, "png"), undefined);
    assert.equal(
      resolveForkSourceTreeIconPath({ ...environment, desktopVariant: "official" }, "ico"),
      null,
    );
  });

  it("keeps fork branding and storage separate from official and ++", () => {
    assert.deepEqual(resolveForkDesktopAppBranding("fork", "Beta"), {
      baseName: "T3 Code (Fork)",
      stageLabel: "Beta",
      displayName: "T3 Code (Fork)",
    });
    assert.equal(resolveForkDesktopAppBranding("plusplus", "Beta"), undefined);
    assert.equal(resolveDesktopHomeDirName("fork"), ".t3-fork");
    assert.equal(resolveDesktopHomeDirName("official"), ".t3");
    assert.deepEqual(resolveDesktopUserDataNames("fork"), {
      current: "t3code-fork",
      legacy: "t3code-fork",
    });
    assert.deepEqual(resolveDesktopUserDataNames("official"), {
      current: "t3code-v2",
      legacy: "T3 Code (Alpha)",
    });
    assert.equal(resolveDesktopAppUserModelId("fork", false), "com.wianvdm.t3code.fork");
    assert.equal(resolveDesktopAppUserModelId("plusplus", false), "com.t3tools.t3code.plusplus");
    assert.equal(resolveDesktopAppUserModelId("plusplus", true), "com.t3tools.t3code.plusplus.dev");
    assert.equal(resolveLinuxDesktopEntryName(false), "com.t3tools.t3code.plusplus.desktop");
    assert.equal(resolveLinuxDesktopEntryName(true), "com.t3tools.t3code.plusplus.dev.desktop");
  });

  it("filters every accepted app-link family from relaunch arguments", () => {
    const args = [
      "--no-sandbox",
      "T3CODEPLUSPLUS://pair?token=fresh",
      "T3CODE://pair?token=spent",
      "t3codeplusplus-dev://new?prompt=hello",
      "https://example.com",
    ];

    assert.deepEqual(filterAppLinkArguments(args, "t3codeplusplus:"), [
      "--no-sandbox",
      "https://example.com",
    ]);
  });
});
