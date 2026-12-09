import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  createBuildConfig,
  isDesktopPreviewVersion,
  resolveDesktopUpdateChannel,
  renderMacPasskeyEntitlements,
  resolveMacPasskeySigningConfiguration,
  resolveBuildOptions,
  resolveDesktopBuildIconAssets,
  resolveDesktopProductName,
  resolveForkGitHubPublishConfig as resolveGitHubPublishConfig,
} from "./build-desktop-artifact.ts";
import { BRAND_ASSET_PATHS } from "./lib/brand-assets.ts";
import {
  FORK_DESKTOP_BUILD,
  InvalidDesktopBuildVariantError,
  resolveDesktopBuildVariant,
} from "./lib/desktop-variant.ts";

it.layer(NodeServices.layer)("build-desktop-artifact", (it) => {
  it("resolves the fork and plusplus desktop build variants, rejecting anything else", () => {
    assert.equal(resolveDesktopBuildVariant(undefined), "official");
    assert.equal(resolveDesktopBuildVariant(""), "official");
    assert.equal(resolveDesktopBuildVariant("   "), "official");
    assert.equal(resolveDesktopBuildVariant("fork"), "fork");
    assert.equal(resolveDesktopBuildVariant(" fork "), "fork");
    assert.equal(resolveDesktopBuildVariant("plusplus"), "plusplus");
    assert.equal(resolveDesktopBuildVariant(" plusplus "), "plusplus");
    assert.throws(
      () => resolveDesktopBuildVariant("beta"),
      InvalidDesktopBuildVariantError,
      /"fork", "plusplus"/,
    );
  });

  it("switches desktop packaging identity to the fork for the fork variant", () => {
    assert.equal(resolveDesktopProductName("0.1.0", "fork"), FORK_DESKTOP_BUILD.productName);
    assert.equal(
      resolveDesktopProductName("0.0.17-nightly.20260413.42", "fork"),
      FORK_DESKTOP_BUILD.productName,
    );
    assert.equal(resolveDesktopProductName("0.1.0"), "T3 Code ++");
  });

  it("switches only the Windows icon to the fork artwork for the fork variant", () => {
    assert.deepStrictEqual(resolveDesktopBuildIconAssets("0.0.17", "fork"), {
      macIconPng: BRAND_ASSET_PATHS.productionMacIconPng,
      linuxIconPng: BRAND_ASSET_PATHS.productionLinuxIconPng,
      windowsIconIco: BRAND_ASSET_PATHS.forkWindowsIconIco,
    });
  });

  it.effect("defaults the fork update feed to the fork repository", () =>
    Effect.gen(function* () {
      const emptyEnv = ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }));
      const forkConfig = yield* resolveGitHubPublishConfig("latest", "fork").pipe(
        Effect.provide(emptyEnv),
      );
      assert.deepStrictEqual(forkConfig, {
        provider: "github",
        owner: "WianVDM",
        repo: "t3code",
        releaseType: "release",
      });

      const officialConfig = yield* resolveGitHubPublishConfig("latest").pipe(
        Effect.provide(emptyEnv),
      );
      assert.equal(officialConfig, undefined);

      const overrideConfig = yield* resolveGitHubPublishConfig("latest", "fork").pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: { T3CODE_DESKTOP_UPDATE_REPOSITORY: "someone/elsewhere" },
            }),
          ),
        ),
      );
      assert.deepStrictEqual(overrideConfig, {
        provider: "github",
        owner: "someone",
        repo: "elsewhere",
        releaseType: "release",
      });
    }),
  );

  it.effect("stamps fork identity into the electron-builder config", () =>
    Effect.gen(function* () {
      const config = yield* createBuildConfig(
        "win",
        "nsis",
        "0.0.33",
        false,
        false,
        undefined,
        undefined,
        false,
        "x64",
        "fork",
      ).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))));

      assert.equal(config.appId, FORK_DESKTOP_BUILD.appId);
      assert.equal(config.productName, FORK_DESKTOP_BUILD.productName);
      assert.equal(config.artifactName, FORK_DESKTOP_BUILD.artifactName);
      assert.deepStrictEqual(config.publish, [
        { provider: "github", owner: "WianVDM", repo: "t3code", releaseType: "release" },
      ]);
    }),
  );

  it.effect("omits update feeds for pull request preview builds", () =>
    Effect.gen(function* () {
      const preview = yield* createBuildConfig(
        "mac",
        "dmg",
        "0.0.33-pr.8182.1",
        false,
        false,
        undefined,
        undefined,
      );
      const release = yield* createBuildConfig(
        "mac",
        "dmg",
        "0.0.33",
        false,
        false,
        undefined,
        undefined,
      );

      const previewChannel = yield* createBuildConfig(
        "mac",
        "dmg",
        "0.0.41-preview.20260912.1589",
        false,
        false,
        undefined,
        undefined,
      );
      const signedRelease = yield* createBuildConfig(
        "mac",
        "dmg",
        "0.0.33",
        true,
        false,
        undefined,
        undefined,
      );
      const windowsRelease = yield* createBuildConfig(
        "win",
        "nsis",
        "0.0.33",
        false,
        false,
        undefined,
        undefined,
      );

      assert.isNull(preview.publish);
      assert.isNull(previewChannel.publish);
      assert.isNull(release.publish);
      assert.deepStrictEqual(signedRelease.publish, [
        {
          provider: "github",
          owner: "pingdotgg",
          repo: "t3code",
          releaseType: "release",
        },
      ]);
      assert.deepStrictEqual(windowsRelease.publish, [
        {
          provider: "github",
          owner: "pingdotgg",
          repo: "t3code",
          releaseType: "release",
        },
      ]);
    }).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({ env: { GITHUB_REPOSITORY: "pingdotgg/t3code" } }),
        ),
      ),
    ),
  );

  it.effect("builds the stable -plusplus channel with the plusplus variant identity", () =>
    Effect.gen(function* () {
      const version = "0.0.42-plusplus.7";
      assert.equal(resolveDesktopUpdateChannel(version), "latest");
      assert.isFalse(isDesktopPreviewVersion(version));

      const stable = yield* createBuildConfig(
        "mac",
        "dmg",
        version,
        false,
        false,
        undefined,
        undefined,
        false,
        undefined,
        "plusplus",
      );
      const signedStable = yield* createBuildConfig(
        "mac",
        "dmg",
        version,
        true,
        false,
        undefined,
        undefined,
        false,
        undefined,
        "plusplus",
      );

      assert.equal(stable.appId, "com.t3tools.t3code.plusplus");
      assert.equal(stable.productName, "T3 Code ++");
      assert.deepStrictEqual((stable.mac as Record<string, unknown>).protocols, [
        {
          name: "T3 Code ++",
          schemes: ["t3codeplusplus", "t3codeplusplus-dev"],
        },
        {
          name: "Web site URL",
          schemes: ["http", "https"],
          role: "Viewer",
        },
      ]);

      const linux = yield* createBuildConfig(
        "linux",
        "AppImage",
        version,
        false,
        false,
        undefined,
        undefined,
        false,
        undefined,
        "plusplus",
      );
      const linuxOptions = linux.linux as Record<string, unknown>;
      assert.equal(linuxOptions.executableName, "t3codeplusplus");
      assert.deepStrictEqual(linuxOptions.protocols, [
        {
          name: "T3 Code ++",
          schemes: ["t3codeplusplus", "t3codeplusplus-dev"],
        },
      ]);
      assert.deepStrictEqual((linuxOptions.desktop as Record<string, unknown>).entry, {
        StartupWMClass: "com.t3tools.t3code.plusplus",
      });
      // The deb keeps its own package and file names so stock T3 Code can stay installed beside it.
      const deb = linux.deb as Record<string, unknown>;
      assert.equal(deb.packageName, "t3codeplusplus");
      assert.deepStrictEqual(
        (deb.fpm as string[]).map((mapping) => mapping.slice(mapping.indexOf("=") + 1)),
        [
          "/usr/share/metainfo/com.t3tools.t3code.plusplus.metainfo.xml",
          "/usr/share/doc/t3codeplusplus/copyright",
        ],
      );
      assert.isNull(stable.publish);
      assert.deepStrictEqual(signedStable.publish, [
        {
          provider: "github",
          owner: "WianVDM",
          repo: "t3code",
          releaseType: "release",
        },
      ]);
      assert.deepStrictEqual(linux.publish, [
        {
          provider: "github",
          owner: "WianVDM",
          repo: "t3code",
          releaseType: "release",
        },
      ]);
    }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })))),
  );

  it.effect("names the Electron window class in the Linux desktop entry", () =>
    Effect.gen(function* () {
      const linux = yield* createBuildConfig(
        "linux",
        "AppImage",
        "0.0.33",
        false,
        false,
        undefined,
        undefined,
      );

      assert.nestedPropertyVal(
        linux,
        "linux.desktop.entry.StartupWMClass",
        "com.t3tools.t3code.plusplus",
      );
    }),
  );

  it("derives macOS passkey signing configuration from the Clerk publishable key", () => {
    const configuration = resolveMacPasskeySigningConfiguration({
      T3CODE_APPLE_TEAM_ID: "abc1234567",
      T3CODE_MACOS_PROVISIONING_PROFILE: "/tmp/t3code.provisionprofile",
      T3CODE_CLERK_PUBLISHABLE_KEY: `pk_test_${btoa("example.clerk.accounts.dev$")}`,
    });

    assert.deepStrictEqual(configuration, {
      appId: "com.t3tools.t3code.plusplus",
      teamId: "ABC1234567",
      rpDomains: ["example.clerk.accounts.dev"],
      provisioningProfilePath: "/tmp/t3code.provisionprofile",
    });
  });

  it("normalizes explicit macOS passkey RP domains and renders required entitlements", () => {
    const configuration = resolveMacPasskeySigningConfiguration({
      T3CODE_APPLE_TEAM_ID: "ABC1234567",
      T3CODE_MACOS_PROVISIONING_PROFILE: "/tmp/t3code.provisionprofile",
      T3CODE_CLERK_PASSKEY_RP_DOMAINS:
        " Clerk.Example.com,example.clerk.accounts.dev,clerk.example.com ",
    });
    const entitlements = renderMacPasskeyEntitlements(configuration, {
      touchIdKeychainAccessGroup: undefined,
      browserPasskeys: false,
    });

    assert.deepStrictEqual(configuration.rpDomains, [
      "clerk.example.com",
      "example.clerk.accounts.dev",
    ]);
    assert.include(entitlements, "<string>ABC1234567.com.t3tools.t3code.plusplus</string>");
    assert.include(entitlements, "<string>webcredentials:clerk.example.com</string>");
    assert.include(entitlements, "<string>webcredentials:example.clerk.accounts.dev</string>");
    assert.include(entitlements, "<key>com.apple.security.cs.allow-jit</key>");
    assert.match(
      entitlements,
      /<key>com\.apple\.security\.automation\.apple-events<\/key>\s*<true\/>/u,
    );
    assert.match(entitlements, /<key>com\.apple\.security\.device\.camera<\/key>\s*<true\/>/u);
    assert.match(entitlements, /<key>com\.apple\.security\.device\.audio-input<\/key>\s*<true\/>/u);
    assert.notInclude(entitlements, "keychain-access-groups");
    assert.notInclude(entitlements, "com.apple.developer.web-browser.public-key-credential");
  });

  it.effect("resolves the fork and plusplus variants from the build environment", () =>
    Effect.gen(function* () {
      for (const variant of ["fork", "plusplus"] as const) {
        const resolved = yield* resolveBuildOptions({
          platform: Option.some("win"),
          target: Option.none(),
          arch: Option.some("x64"),
          buildVersion: Option.none(),
          outputDir: Option.none(),
          skipBuild: Option.none(),
          keepStage: Option.none(),
          signed: Option.none(),
          verbose: Option.none(),
          mockUpdates: Option.none(),
          mockUpdateServerPort: Option.none(),
          wslRuntime: Option.none(),
        }).pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({ env: { T3CODE_DESKTOP_VARIANT: variant } }),
            ),
          ),
        );

        assert.equal(resolved.variant, variant);
      }
    }),
  );

  it.effect("rejects an unsupported desktop variant at the build boundary", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        resolveBuildOptions({
          platform: Option.some("win"),
          target: Option.none(),
          arch: Option.some("x64"),
          buildVersion: Option.none(),
          outputDir: Option.none(),
          skipBuild: Option.none(),
          keepStage: Option.none(),
          signed: Option.none(),
          verbose: Option.none(),
          mockUpdates: Option.none(),
          mockUpdateServerPort: Option.none(),
          wslRuntime: Option.none(),
        }),
      ).pipe(
        Effect.provide(
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_DESKTOP_VARIANT: "beta" } })),
        ),
      );

      assert.instanceOf(error, InvalidDesktopBuildVariantError);
    }),
  );
});
