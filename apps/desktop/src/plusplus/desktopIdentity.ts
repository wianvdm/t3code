import type { DesktopAppBranding, DesktopAppStageLabel } from "@t3tools/contracts";
import {
  DEFAULT_DESKTOP_USER_DATA_DIR_NAME,
  DEFAULT_T3_HOME_DIR_NAME,
  FORK_APP_LINK_DEVELOPMENT_SCHEME,
  FORK_APP_LINK_SCHEME,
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
  FORK_RELEASES_URL,
  LEGACY_DESKTOP_LOCAL_STORAGE_ORIGIN,
  LEGACY_DESKTOP_USER_DATA_DIR_NAME,
} from "@t3tools/plusplus/forkIdentity";
import { isAppLinkProtocol } from "@t3tools/shared/appLinkSchemes";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export { FORK_DESKTOP_DISPLAY_NAME, FORK_RELEASES_URL, LEGACY_DESKTOP_LOCAL_STORAGE_ORIGIN };
export const APP_LINK_SCHEME = FORK_APP_LINK_SCHEME;
export const APP_LINK_DEVELOPMENT_SCHEME = FORK_APP_LINK_DEVELOPMENT_SCHEME;

// Keep in sync with DESKTOP_VARIANT_ENV_VAR in scripts/lib/desktop-variant.ts;
// the desktop runtime cannot import from the build scripts.
const DESKTOP_VARIANT_ENV_VAR = "T3CODE_DESKTOP_VARIANT";

export type DesktopVariant = "official" | "fork" | "plusplus";

export const FORK_DESKTOP_APP = {
  displayName: FORK_DESKTOP_VARIANT_DISPLAY_NAME,
  appUserModelId: FORK_DESKTOP_VARIANT_APP_USER_MODEL_ID,
  t3HomeDirName: FORK_DESKTOP_VARIANT_T3_HOME_DIR_NAME,
  userDataDirName: FORK_DESKTOP_VARIANT_USER_DATA_DIR_NAME,
  windowsIconFileName: FORK_DESKTOP_VARIANT_WINDOWS_ICON_FILE_NAME,
} as const;

/** Unknown values fall back to the official identity; the build script is the gate that rejects them. */
export const normalizeDesktopVariant = (value: string | undefined): DesktopVariant =>
  value?.trim() === "fork" ? "fork" : value?.trim() === "plusplus" ? "plusplus" : "official";

const StampedVariantJson = Schema.Struct({
  t3codeDesktopVariant: Schema.optional(Schema.String),
});
const decodeStampedVariantJson = Schema.decodeEffect(Schema.fromJsonString(StampedVariantJson));

/**
 * Packaged builds carry the variant in the staged app package.json next to
 * t3codeCommitHash; unpackaged runs fall back to the environment variable.
 */
export const resolveDesktopVariant = Effect.fn("desktop.variant.resolve")(function* (input: {
  readonly isPackaged: boolean;
  readonly appPath: string;
  readonly envVariant: string | undefined;
}) {
  if (!input.isPackaged) {
    return normalizeDesktopVariant(input.envVariant);
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const raw = yield* fs
    .readFileString(path.join(input.appPath, "package.json"))
    .pipe(Effect.option);
  return yield* Option.match(raw, {
    onNone: () => Effect.succeed(normalizeDesktopVariant(undefined)),
    onSome: (contents) =>
      decodeStampedVariantJson(contents).pipe(
        Effect.map((parsed) => normalizeDesktopVariant(parsed.t3codeDesktopVariant)),
        Effect.orElseSucceed(() => normalizeDesktopVariant(undefined)),
      ),
  });
});

export const resolveDesktopVariantFromMetadata = Effect.fn("desktop.variant.resolveFromMetadata")(
  function* (input: { readonly isPackaged: boolean; readonly appPath: string }) {
    const envVariant = Option.getOrUndefined(
      yield* Config.String(DESKTOP_VARIANT_ENV_VAR).pipe(Config.option),
    );
    return yield* resolveDesktopVariant({ ...input, envVariant });
  },
);

export function resolveForkSourceTreeIconPath(
  environment: {
    readonly desktopVariant: DesktopVariant;
    readonly rootDir: string;
    readonly path: Pick<Path.Path, "join">;
  },
  ext: "ico" | "icns" | "png",
): string | null | undefined {
  if (environment.desktopVariant !== "fork") return null;
  // Fork artwork ships as a Windows .ico only; other formats fall through to
  // resource probing and simply resolve to none in the source tree.
  return ext === "ico"
    ? environment.path.join(
        environment.rootDir,
        "assets",
        "fork",
        FORK_DESKTOP_APP.windowsIconFileName,
      )
    : undefined;
}

export const resolveLinuxDesktopEntryName = (isDevelopment: boolean): string =>
  isDevelopment
    ? FORK_DESKTOP_LINUX_DEVELOPMENT_DESKTOP_ENTRY_NAME
    : FORK_DESKTOP_LINUX_DESKTOP_ENTRY_NAME;

export function resolveForkDesktopAppBranding(
  desktopVariant: DesktopVariant | undefined,
  stageLabel: DesktopAppStageLabel,
): DesktopAppBranding | undefined {
  if (desktopVariant !== "fork") return undefined;
  return {
    baseName: FORK_DESKTOP_APP.displayName,
    stageLabel,
    displayName: FORK_DESKTOP_APP.displayName,
  };
}

export function resolveDesktopAppUserModelId(
  desktopVariant: DesktopVariant,
  isDevelopment: boolean,
): string {
  if (desktopVariant === "fork") return FORK_DESKTOP_APP.appUserModelId;
  return isDevelopment
    ? FORK_DESKTOP_DEVELOPMENT_APP_USER_MODEL_ID
    : FORK_DESKTOP_APP_USER_MODEL_ID;
}

export const resolveDesktopHomeDirName = (desktopVariant: DesktopVariant | undefined): string =>
  desktopVariant === "fork" ? FORK_DESKTOP_APP.t3HomeDirName : DEFAULT_T3_HOME_DIR_NAME;

export function resolveDesktopUserDataNames(desktopVariant: DesktopVariant | undefined): {
  readonly current: string;
  readonly legacy: string;
} {
  return desktopVariant === "fork"
    ? { current: FORK_DESKTOP_APP.userDataDirName, legacy: FORK_DESKTOP_APP.userDataDirName }
    : {
        current: DEFAULT_DESKTOP_USER_DATA_DIR_NAME,
        legacy: LEGACY_DESKTOP_USER_DATA_DIR_NAME,
      };
}

export const shouldSkipDesktopUserDataMigration = (
  desktopVariant: DesktopVariant | undefined,
): boolean => desktopVariant === "fork";

function isAppLinkArgument(argument: string): boolean {
  const schemeEnd = argument.indexOf(":");
  if (schemeEnd <= 0) return false;
  return isAppLinkProtocol(argument.slice(0, schemeEnd + 1).toLowerCase());
}

export function filterAppLinkArguments(
  args: ReadonlyArray<string>,
  currentSchemePrefix: string,
): string[] {
  const prefix = currentSchemePrefix.toLowerCase();
  return args.filter((argument) => {
    if (argument.toLowerCase().startsWith(prefix)) return false;
    return !isAppLinkArgument(argument);
  });
}
