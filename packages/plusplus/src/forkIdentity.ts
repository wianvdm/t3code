import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const FORK_REPOSITORY_OWNER = "WianVDM";
export const FORK_REPOSITORY_NAME = "t3code";

export const FORK_REPOSITORY = `${FORK_REPOSITORY_OWNER}/${FORK_REPOSITORY_NAME}`;
export const FORK_REPOSITORY_URL = `https://github.com/${FORK_REPOSITORY}`;
export const FORK_RELEASES_URL = `${FORK_REPOSITORY_URL}/releases`;
export const FORK_RELEASE_DOWNLOAD_BASE_URL = `${FORK_RELEASES_URL}/download`;
export const FORK_ISSUES_URL = `${FORK_REPOSITORY_URL}/issues`;
export const FORK_NEW_ISSUE_URL = `${FORK_ISSUES_URL}/new`;
export const FORK_TRIAGE_ISSUE_URL = `${FORK_NEW_ISSUE_URL}?template=via-triage.yml`;
export const FORK_MULTIPLE_ACCOUNTS_FAQ_URL = `${FORK_REPOSITORY_URL}/blob/main/docs/user/faq.md#can-i-add-a-bunch-of-accounts-for-one-provider`;
export const FORK_COMPARE_HEAD = `${FORK_REPOSITORY_OWNER}:main`;
export const FORK_REPOSITORY_CANONICAL_KEY = `github.com/${FORK_REPOSITORY.toLowerCase()}`;

export const FORK_APP_LINK_SCHEME = "t3codeplusplus";
export const FORK_APP_LINK_DEVELOPMENT_SCHEME = "t3codeplusplus-dev";
export const FORK_DESKTOP_RENDERER_ORIGINS = [
  `${FORK_APP_LINK_SCHEME}://app`,
  `${FORK_APP_LINK_DEVELOPMENT_SCHEME}://app`,
] as const;
export const UPSTREAM_APP_LINK_SCHEME = "t3code";
export const FORK_APP_LINK_PROTOCOL = /^(?:t3codeplusplus|t3code)(?:-[a-z]+)?:$/;
export const LEGACY_DESKTOP_LOCAL_STORAGE_ORIGIN = `${UPSTREAM_APP_LINK_SCHEME}://app`;

export const FORK_DESKTOP_DISPLAY_NAME = "T3 Code ++";
export const FORK_DESKTOP_APP_USER_MODEL_ID = "com.t3tools.t3code.plusplus";
export const FORK_DESKTOP_DEVELOPMENT_APP_USER_MODEL_ID = "com.t3tools.t3code.plusplus.dev";
export const FORK_DESKTOP_LINUX_DESKTOP_ENTRY_NAME = `${FORK_DESKTOP_APP_USER_MODEL_ID}.desktop`;
export const FORK_DESKTOP_LINUX_DEVELOPMENT_DESKTOP_ENTRY_NAME = `${FORK_DESKTOP_DEVELOPMENT_APP_USER_MODEL_ID}.desktop`;

export const FORK_DESKTOP_VARIANT_DISPLAY_NAME = "T3 Code (Fork)";
export const FORK_DESKTOP_VARIANT_APP_USER_MODEL_ID = "com.wianvdm.t3code.fork";
export const FORK_DESKTOP_VARIANT_T3_HOME_DIR_NAME = ".t3-fork";
export const FORK_DESKTOP_VARIANT_USER_DATA_DIR_NAME = "t3code-fork";
export const FORK_DESKTOP_VARIANT_WINDOWS_ICON_FILE_NAME = "t3-fork-windows.ico";
export const DEFAULT_T3_HOME_DIR_NAME = ".t3";
export const DEFAULT_DESKTOP_USER_DATA_DIR_NAME = "t3code-v2";
export const LEGACY_DESKTOP_USER_DATA_DIR_NAME = "T3 Code (Alpha)";

export const FORK_CLI_COMMAND_NAME = "t3";
export const FORK_TRIAGE_CLI_COMMAND = `${FORK_CLI_COMMAND_NAME} triage`;
export const FORK_SERVE_CLI_COMMAND = `${FORK_CLI_COMMAND_NAME} serve`;
export const FORK_CLI_UPDATE_COMMAND = `${FORK_CLI_COMMAND_NAME} update`;
export const FORK_VERSION_PRERELEASE_CHANNEL = "plusplus";

export function forkCliUpdateCommand(targetVersion: string): string {
  return `${FORK_CLI_UPDATE_COMMAND} ${targetVersion}`;
}

// The browser sandbox setup needs the installed fork CLI; npx would fetch upstream's `t3`.
export const FORK_BROWSER_SETUP_COMMAND = "sudo t3 browser setup";

// plusplus-release.yml publishes these CLI archives and none for ARM64 Windows or Linux.
export const FORK_CLI_ARCHIVE_PLATFORM_KEYS = ["linux-x64", "win32-x64", "darwin-arm64"] as const;

export type ForkCliReleaseChannel = "stable" | "nightly" | "preview";
export const FORK_CLI_RELEASE_CHANNELS: ReadonlyArray<ForkCliReleaseChannel> = [
  "stable",
  "nightly",
  "preview",
];

export function forkCliReleaseChannelOf(version: string): ForkCliReleaseChannel {
  const channel = /^[^-+]+-(nightly|preview)\.\d{8}\.\d+$/.exec(version)?.[1];
  return channel === "nightly" || channel === "preview" ? channel : "stable";
}

// Fork stable releases are always cut as vX.Y.Z-plusplus.N, so a bare or otherwise suffixed
// tag can never win stable discovery; an explicitly requested bare version still reads as
// stable through forkCliReleaseChannelOf.
const FORK_STABLE_RELEASE_TAG = /^v(\d+\.\d+\.\d+-plusplus\.\d+)$/;

export function isForkStableReleaseTag(tagName: string): boolean {
  return FORK_STABLE_RELEASE_TAG.test(tagName);
}

export interface ForkRelease {
  readonly tag_name: string;
  readonly draft?: boolean | undefined;
}

/** Page until the channel matches; nightlies can push preview/stable releases past the first page. */
export function forkCliReleaseIndexPageUrl(page: number, pageSize = 100): string {
  return `https://api.github.com/repos/${FORK_REPOSITORY}/releases?per_page=${pageSize}&page=${page}`;
}

/** Draft assets are not downloadable. Stable discovery accepts only fork plusplus tags. */
export function newestForkCliReleaseVersion(
  releases: ReadonlyArray<ForkRelease>,
  channel: ForkCliReleaseChannel,
): string | undefined {
  for (const release of releases) {
    if (release.draft) continue;
    if (channel === "stable") {
      const stable = FORK_STABLE_RELEASE_TAG.exec(release.tag_name)?.[1];
      if (stable !== undefined) return stable;
      continue;
    }
    const version = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(release.tag_name)?.[1];
    if (version === undefined) continue;
    if (forkCliReleaseChannelOf(version) === channel) return version;
  }
  return undefined;
}

export class InvalidDesktopUpdateRepositoryError extends Schema.TaggedError<InvalidDesktopUpdateRepositoryError>()(
  "InvalidDesktopUpdateRepositoryError",
  { value: Schema.String },
) {
  override get message(): string {
    return `T3CODE_DESKTOP_UPDATE_REPOSITORY must be exactly owner/repo, got '${this.value}'.`;
  }
}

function parseDesktopUpdateRepository(
  value: string,
): { readonly owner: string; readonly repo: string } | undefined {
  const [owner, repo, ...rest] = value.split("/");
  if (!owner || !repo || rest.length > 0) return undefined;
  return { owner, repo };
}

function forkGitHubPublishConfig(
  repository: { readonly owner: string; readonly repo: string },
  updateChannel: "latest" | "nightly",
) {
  return {
    provider: "github",
    owner: repository.owner,
    repo: repository.repo,
    releaseType: updateChannel === "nightly" ? "prerelease" : "release",
    ...(updateChannel === "nightly" ? { channel: "nightly" as const } : {}),
  };
}

// The variant union mirrors DesktopBuildVariant in scripts/lib/desktop-variant.ts, which
// packages/plusplus cannot import (scripts is a separate package that depends on shared, not ++).
export const resolveForkGitHubPublishConfig = Effect.fn("resolveForkGitHubPublishConfig")(
  function* (
    updateChannel: "latest" | "nightly",
    variant: "official" | "fork" | "plusplus" = "official",
  ) {
    const env = yield* Config.all({
      updateRepository: Config.String("T3CODE_DESKTOP_UPDATE_REPOSITORY").pipe(Config.option),
      githubRepository: Config.String("GITHUB_REPOSITORY").pipe(Config.option),
    });
    const explicit = Option.getOrUndefined(env.updateRepository)?.trim();
    if (explicit) {
      const repository = parseDesktopUpdateRepository(explicit);
      if (repository === undefined) {
        return yield* new InvalidDesktopUpdateRepositoryError({ value: explicit });
      }
      return forkGitHubPublishConfig(repository, updateChannel);
    }
    // GITHUB_REPOSITORY is CI plumbing an official upstream build may inherit; fork and ++
    // builds must never read it, or a workflow run in another repository would silently
    // point their updater at that repository.
    if (variant !== "official") {
      return forkGitHubPublishConfig(
        { owner: FORK_REPOSITORY_OWNER, repo: FORK_REPOSITORY_NAME },
        updateChannel,
      );
    }
    // An official build with no usable repository ships no feed; electron-builder must not infer one.
    const inherited = Option.getOrUndefined(env.githubRepository)?.trim() ?? "";
    const repository = inherited === "" ? undefined : parseDesktopUpdateRepository(inherited);
    return repository === undefined
      ? undefined
      : forkGitHubPublishConfig(repository, updateChannel);
  },
);
