import {
  FORK_APP_LINK_DEVELOPMENT_SCHEME,
  FORK_APP_LINK_PROTOCOL,
  FORK_APP_LINK_SCHEME,
} from "@t3tools/plusplus/forkIdentity";

// T3 Code ++ owns the t3codeplusplus schemes so stock T3 Code can stay installed beside it.
export const APP_LINK_SCHEME = FORK_APP_LINK_SCHEME;
const APP_LINK_DEVELOPMENT_SCHEME = FORK_APP_LINK_DEVELOPMENT_SCHEME;

export const appLinkScheme = (development: boolean): string =>
  development ? APP_LINK_DEVELOPMENT_SCHEME : APP_LINK_SCHEME;

// Stock T3 Code and mobile builds still exchange t3code:// links, so parsing accepts both families.
export const APP_LINK_PROTOCOL = FORK_APP_LINK_PROTOCOL;

export const isAppLinkProtocol = (protocol: string): boolean => APP_LINK_PROTOCOL.test(protocol);
