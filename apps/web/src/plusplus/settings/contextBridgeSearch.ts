import { msg } from "gt-react";

import type { SettingsSearchItem } from "../facade";

export const CONTEXT_BRIDGE_SETTINGS_SEARCH_ITEMS = [
  {
    id: "context-bridge",
    title: msg("Context bridge"),
    to: "/settings/providers",
    searchTerms: [msg("context bridge instructions skills hooks bridging routes")],
    providerSettingsOnly: true,
  },
  {
    id: "context-bridge-enabled",
    title: msg("Enable context bridge"),
    to: "/settings/providers",
    searchTerms: [msg("enable context bridge toggle switch instructions skills hooks")],
    providerSettingsOnly: true,
  },
  {
    id: "context-bridge-default-source",
    title: msg("Default source"),
    to: "/settings/providers",
    searchTerms: [msg("default source context bridge fallback provider driver")],
    providerSettingsOnly: true,
  },
] as const satisfies ReadonlyArray<SettingsSearchItem>;
