import * as Option from "effect/Option";

import { CLI_RELEASES_PAGE_URL } from "@t3tools/shared/cliRelease";

import { DesktopHomeOwner } from "./facade.ts";

export const readLiveHomeOwner = DesktopHomeOwner.readLiveHomeOwner;

// The fork publishes no `t3` npm package, so upstream's `npx t3@latest` hint would install upstream's CLI.
export const unknownHomeOwnerMessage = (baseDir: string | null): string => {
  const baseDirFlag = baseDir === null ? "`--base-dir`" : `\`--base-dir "${baseDir}"\``;
  const baseDirGuidance =
    baseDir === null
      ? `pass ${baseDirFlag} with the service's T3 home to each command`
      : `pass ${baseDirFlag} to each command`;
  return `Another T3 Code server, such as the background service, is using this data directory, or an older background service is set up for it. Stop that server or try \`t3 update\`. If the older launcher cannot update, run \`t3 service uninstall\` and optionally reinstall with \`t3 service install\` from a current CLI. If \`t3\` is missing or outdated, install a current CLI from ${CLI_RELEASES_PAGE_URL}, and ${baseDirGuidance}. Then reopen T3 Code. You can also set a separate T3CODE_HOME and pair with the running server.`;
};

export const homeOwnedMessage = (
  owner: Option.Option<DesktopHomeOwner.HomeOwner>,
  baseDir: string,
): string =>
  Option.isSome(owner)
    ? DesktopHomeOwner.homeOwnedMessage(owner, baseDir)
    : unknownHomeOwnerMessage(baseDir);
