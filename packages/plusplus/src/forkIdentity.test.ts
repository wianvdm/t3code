import { assert, describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";

import {
  DEFAULT_DESKTOP_USER_DATA_DIR_NAME,
  DEFAULT_T3_HOME_DIR_NAME,
  FORK_APP_LINK_DEVELOPMENT_SCHEME,
  FORK_APP_LINK_PROTOCOL,
  FORK_APP_LINK_SCHEME,
  FORK_BROWSER_SETUP_COMMAND,
  FORK_CLI_ARCHIVE_PLATFORM_KEYS,
  FORK_CLI_COMMAND_NAME,
  FORK_CLI_RELEASE_CHANNELS,
  FORK_CLI_UPDATE_COMMAND,
  FORK_COMPARE_HEAD,
  FORK_DESKTOP_APP_USER_MODEL_ID,
  FORK_DESKTOP_DEVELOPMENT_APP_USER_MODEL_ID,
  FORK_DESKTOP_DISPLAY_NAME,
  FORK_DESKTOP_LINUX_DESKTOP_ENTRY_NAME,
  FORK_DESKTOP_LINUX_DEVELOPMENT_DESKTOP_ENTRY_NAME,
  FORK_DESKTOP_VARIANT_APP_USER_MODEL_ID,
  FORK_DESKTOP_VARIANT_DISPLAY_NAME,
  FORK_DESKTOP_VARIANT_T3_HOME_DIR_NAME,
  FORK_DESKTOP_VARIANT_USER_DATA_DIR_NAME,
  FORK_DESKTOP_VARIANT_WINDOWS_ICON_FILE_NAME,
  FORK_ISSUES_URL,
  FORK_MULTIPLE_ACCOUNTS_FAQ_URL,
  FORK_NEW_ISSUE_URL,
  FORK_RELEASE_DOWNLOAD_BASE_URL,
  FORK_RELEASES_URL,
  FORK_REPOSITORY,
  FORK_REPOSITORY_CANONICAL_KEY,
  FORK_REPOSITORY_NAME,
  FORK_REPOSITORY_OWNER,
  FORK_REPOSITORY_URL,
  FORK_SERVE_CLI_COMMAND,
  FORK_TRIAGE_CLI_COMMAND,
  FORK_TRIAGE_ISSUE_URL,
  FORK_TRIAGE_PLAYBOOK_URL,
  FORK_VERSION_PRERELEASE_CHANNEL,
  LEGACY_DESKTOP_LOCAL_STORAGE_ORIGIN,
  LEGACY_DESKTOP_USER_DATA_DIR_NAME,
  UPSTREAM_APP_LINK_SCHEME,
  forkCliReleaseChannelOf,
  forkCliReleaseIndexPageUrl,
  forkCliUpdateCommand,
  InvalidDesktopUpdateRepositoryError,
  isForkStableReleaseTag,
  newestForkCliReleaseVersion,
  resolveForkGitHubPublishConfig,
} from "./forkIdentity.ts";

const envLayer = (env: Readonly<Record<string, string>>) =>
  ConfigProvider.layer(ConfigProvider.fromEnv({ env }));

describe("fork identity", () => {
  it("points every release surface at the fork repository", () => {
    expect(FORK_REPOSITORY).toBe("WianVDM/t3code");
    expect(FORK_RELEASES_URL).toBe("https://github.com/WianVDM/t3code/releases");
    expect(FORK_RELEASE_DOWNLOAD_BASE_URL).toBe(
      "https://github.com/WianVDM/t3code/releases/download",
    );
    expect(forkCliReleaseIndexPageUrl(2)).toBe(
      "https://api.github.com/repos/WianVDM/t3code/releases?per_page=100&page=2",
    );
  });

  it("sets up the browser sandbox with the installed fork CLI, never npx", () => {
    expect(FORK_BROWSER_SETUP_COMMAND).toBe("sudo t3 browser setup");
    expect(FORK_BROWSER_SETUP_COMMAND).not.toContain("npx");
  });

  it("defines repository, issue, and triage destinations", () => {
    expect({
      owner: FORK_REPOSITORY_OWNER,
      name: FORK_REPOSITORY_NAME,
      repositoryUrl: FORK_REPOSITORY_URL,
      issuesUrl: FORK_ISSUES_URL,
      newIssueUrl: FORK_NEW_ISSUE_URL,
      triageIssueUrl: FORK_TRIAGE_ISSUE_URL,
      triagePlaybookUrl: FORK_TRIAGE_PLAYBOOK_URL,
      multipleAccountsFaqUrl: FORK_MULTIPLE_ACCOUNTS_FAQ_URL,
      compareHead: FORK_COMPARE_HEAD,
      canonicalKey: FORK_REPOSITORY_CANONICAL_KEY,
    }).toEqual({
      owner: "WianVDM",
      name: "t3code",
      repositoryUrl: "https://github.com/WianVDM/t3code",
      issuesUrl: "https://github.com/WianVDM/t3code/issues",
      newIssueUrl: "https://github.com/WianVDM/t3code/issues/new",
      triageIssueUrl: "https://github.com/WianVDM/t3code/issues/new?template=via-triage.yml",
      triagePlaybookUrl:
        "https://raw.githubusercontent.com/WianVDM/t3code/main/.github/triage/PLAYBOOK.md",
      multipleAccountsFaqUrl:
        "https://github.com/WianVDM/t3code/blob/main/docs/user/faq.md#can-i-add-a-bunch-of-accounts-for-one-provider",
      compareHead: "WianVDM:main",
      canonicalKey: "github.com/wianvdm/t3code",
    });
  });

  it("defines fork app links while retaining stock-link compatibility", () => {
    expect({
      production: FORK_APP_LINK_SCHEME,
      development: FORK_APP_LINK_DEVELOPMENT_SCHEME,
      upstream: UPSTREAM_APP_LINK_SCHEME,
      legacyOrigin: LEGACY_DESKTOP_LOCAL_STORAGE_ORIGIN,
      acceptsFork: FORK_APP_LINK_PROTOCOL.test("t3codeplusplus-dev:"),
      acceptsStock: FORK_APP_LINK_PROTOCOL.test("t3code-dev:"),
      acceptsOther: FORK_APP_LINK_PROTOCOL.test("https:"),
    }).toEqual({
      production: "t3codeplusplus",
      development: "t3codeplusplus-dev",
      upstream: "t3code",
      legacyOrigin: "t3code://app",
      acceptsFork: true,
      acceptsStock: true,
      acceptsOther: false,
    });
  });

  it("defines ++ desktop branding and platform identifiers", () => {
    expect({
      displayName: FORK_DESKTOP_DISPLAY_NAME,
      appUserModelId: FORK_DESKTOP_APP_USER_MODEL_ID,
      developmentAppUserModelId: FORK_DESKTOP_DEVELOPMENT_APP_USER_MODEL_ID,
      desktopEntryName: FORK_DESKTOP_LINUX_DESKTOP_ENTRY_NAME,
      developmentDesktopEntryName: FORK_DESKTOP_LINUX_DEVELOPMENT_DESKTOP_ENTRY_NAME,
    }).toEqual({
      displayName: "T3 Code ++",
      appUserModelId: "com.t3tools.t3code.plusplus",
      developmentAppUserModelId: "com.t3tools.t3code.plusplus.dev",
      desktopEntryName: "com.t3tools.t3code.plusplus.desktop",
      developmentDesktopEntryName: "com.t3tools.t3code.plusplus.dev.desktop",
    });
  });

  it("defines optional-fork and default desktop storage identities", () => {
    expect({
      displayName: FORK_DESKTOP_VARIANT_DISPLAY_NAME,
      appUserModelId: FORK_DESKTOP_VARIANT_APP_USER_MODEL_ID,
      homeDirName: FORK_DESKTOP_VARIANT_T3_HOME_DIR_NAME,
      userDataDirName: FORK_DESKTOP_VARIANT_USER_DATA_DIR_NAME,
      windowsIconFileName: FORK_DESKTOP_VARIANT_WINDOWS_ICON_FILE_NAME,
      defaultHomeDirName: DEFAULT_T3_HOME_DIR_NAME,
      defaultUserDataDirName: DEFAULT_DESKTOP_USER_DATA_DIR_NAME,
      legacyUserDataDirName: LEGACY_DESKTOP_USER_DATA_DIR_NAME,
    }).toEqual({
      displayName: "T3 Code (Fork)",
      appUserModelId: "com.wianvdm.t3code.fork",
      homeDirName: ".t3-fork",
      userDataDirName: "t3code-fork",
      windowsIconFileName: "t3-fork-windows.ico",
      defaultHomeDirName: ".t3",
      defaultUserDataDirName: "t3code-v2",
      legacyUserDataDirName: "T3 Code (Alpha)",
    });
  });

  it("defines installed CLI commands and the ++ version channel", () => {
    expect({
      cli: FORK_CLI_COMMAND_NAME,
      triage: FORK_TRIAGE_CLI_COMMAND,
      serve: FORK_SERVE_CLI_COMMAND,
      update: FORK_CLI_UPDATE_COMMAND,
      versionedUpdate: forkCliUpdateCommand("1.2.3-plusplus.4"),
      prereleaseChannel: FORK_VERSION_PRERELEASE_CHANNEL,
    }).toEqual({
      cli: "t3",
      triage: "t3 triage",
      serve: "t3 serve",
      update: "t3 update",
      versionedUpdate: "t3 update 1.2.3-plusplus.4",
      prereleaseChannel: "plusplus",
    });
  });
});

describe("fork release channels", () => {
  it("lists the CLI archive platforms the release workflow publishes", () => {
    expect(FORK_CLI_ARCHIVE_PLATFORM_KEYS).toEqual(["linux-x64", "win32-x64", "darwin-arm64"]);
  });

  it("lists stable, nightly, and preview", () => {
    expect(FORK_CLI_RELEASE_CHANNELS).toEqual(["stable", "nightly", "preview"]);
  });

  it("keeps reading explicitly requested bare versions as stable", () => {
    expect(forkCliReleaseChannelOf("1.2.3")).toBe("stable");
    expect(forkCliReleaseChannelOf("1.2.3-plusplus.4")).toBe("stable");
    expect(forkCliReleaseChannelOf("1.2.4-nightly.20260912.7")).toBe("nightly");
    expect(forkCliReleaseChannelOf("1.2.4-preview.20260912.8")).toBe("preview");
  });

  it("accepts only fork plusplus tags as stable release tags", () => {
    expect(isForkStableReleaseTag("v1.2.3-plusplus.4")).toBe(true);
    for (const tag of [
      "v1.2.3",
      "v1.2.3-rc.1",
      "v1.2.4-nightly.20260912.7",
      "v1.2.4-preview.20260912.8",
      "v1.2.3-plusplus",
      "v1.2.3-plusplus.4.5",
      "release-1.2.3-plusplus.4",
      "1.2.3-plusplus.4",
    ]) {
      expect(isForkStableReleaseTag(tag), tag).toBe(false);
    }
  });
});

describe("fork release discovery", () => {
  it("accepts only fork plusplus tags for stable discovery", () => {
    const releases = [
      { tag_name: "v1.3.0" },
      { tag_name: "v1.3.0-rc.1" },
      { tag_name: "v1.2.9-plusplus.11" },
    ];
    expect(newestForkCliReleaseVersion(releases, "stable")).toBe("1.2.9-plusplus.11");
    expect(newestForkCliReleaseVersion([{ tag_name: "v1.3.0" }], "stable")).toBeUndefined();
    expect(
      newestForkCliReleaseVersion([{ tag_name: "v1.3.0-plusplus.2", draft: true }], "stable"),
    ).toBeUndefined();
  });

  it("picks the newest non-draft release on the requested channel", () => {
    const releases = [
      { tag_name: "v1.2.4-preview.20260912.9", draft: true },
      { tag_name: "v1.2.4-preview.20260912.8" },
      { tag_name: "v1.2.4-nightly.20260912.7" },
      { tag_name: "desktop-preview" },
      { tag_name: "v1.2.3-plusplus.4" },
      { tag_name: "v1.2.3" },
      { tag_name: "v1.2.3-nightly.20260911.2" },
    ];
    expect(newestForkCliReleaseVersion(releases, "preview")).toBe("1.2.4-preview.20260912.8");
    expect(newestForkCliReleaseVersion(releases, "nightly")).toBe("1.2.4-nightly.20260912.7");
    expect(newestForkCliReleaseVersion(releases, "stable")).toBe("1.2.3-plusplus.4");
    expect(newestForkCliReleaseVersion([{ tag_name: "v1.2.3" }], "preview")).toBeUndefined();
  });
});

describe("resolveForkGitHubPublishConfig", () => {
  it.effect("defaults fork and plusplus feeds to the fork repository", () =>
    Effect.gen(function* () {
      for (const variant of ["fork", "plusplus"] as const) {
        const config = yield* resolveForkGitHubPublishConfig("latest", variant).pipe(
          Effect.provide(envLayer({})),
        );
        assert.deepStrictEqual(config, {
          provider: "github",
          owner: "WianVDM",
          repo: "t3code",
          releaseType: "release",
        });
      }
      const nightly = yield* resolveForkGitHubPublishConfig("nightly", "plusplus").pipe(
        Effect.provide(envLayer({})),
      );
      assert.deepStrictEqual(nightly, {
        provider: "github",
        owner: "WianVDM",
        repo: "t3code",
        releaseType: "prerelease",
        channel: "nightly",
      });
    }),
  );

  it.effect("never lets GITHUB_REPOSITORY redirect a fork or plusplus update feed", () =>
    Effect.gen(function* () {
      const ciEnv = envLayer({ GITHUB_REPOSITORY: "pingdotgg/t3code" });
      for (const variant of ["fork", "plusplus"] as const) {
        const config = yield* resolveForkGitHubPublishConfig("latest", variant).pipe(
          Effect.provide(ciEnv),
        );
        assert.deepStrictEqual(config, {
          provider: "github",
          owner: "WianVDM",
          repo: "t3code",
          releaseType: "release",
        });
      }
      // An official build inherits the repository CI checked out.
      const official = yield* resolveForkGitHubPublishConfig("latest").pipe(Effect.provide(ciEnv));
      assert.deepStrictEqual(official, {
        provider: "github",
        owner: "pingdotgg",
        repo: "t3code",
        releaseType: "release",
      });
    }),
  );

  it.effect("ships no official feed for a missing or malformed GITHUB_REPOSITORY", () =>
    Effect.gen(function* () {
      for (const env of [
        {},
        { GITHUB_REPOSITORY: "" },
        { GITHUB_REPOSITORY: "   " },
        { GITHUB_REPOSITORY: "pingdotgg" },
        { GITHUB_REPOSITORY: "pingdotgg/t3code/extra" },
      ]) {
        const config = yield* resolveForkGitHubPublishConfig("latest").pipe(
          Effect.provide(envLayer(env)),
        );
        assert.equal(config, undefined, JSON.stringify(env));
      }
    }),
  );

  it.effect("fails on a malformed explicit update repository instead of falling back", () =>
    Effect.gen(function* () {
      for (const value of ["pingdotgg", "a/b/c", "/t3code", "WianVDM/"]) {
        const error = yield* Effect.flip(
          resolveForkGitHubPublishConfig("latest", "fork").pipe(
            Effect.provide(envLayer({ T3CODE_DESKTOP_UPDATE_REPOSITORY: value })),
          ),
        );
        assert.instanceOf(error, InvalidDesktopUpdateRepositoryError);
        assert.include(error.message, value);
      }
      // A valid explicit repository wins over an inherited one.
      const config = yield* resolveForkGitHubPublishConfig("latest").pipe(
        Effect.provide(
          envLayer({
            T3CODE_DESKTOP_UPDATE_REPOSITORY: " someone/elsewhere ",
            GITHUB_REPOSITORY: "pingdotgg/t3code",
          }),
        ),
      );
      assert.deepStrictEqual(config, {
        provider: "github",
        owner: "someone",
        repo: "elsewhere",
        releaseType: "release",
      });
    }),
  );
});
