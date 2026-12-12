import { msg } from "gt-react";

import type { SettingsSearchItem } from "../facade";

const CONTEXT_BRIDGE_SETTINGS_SEARCH_ITEMS = [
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

export function withContextBridgeSettingsSearchItems<
  const Items extends ReadonlyArray<SettingsSearchItem>,
  const TokenEfficiencyItems extends ReadonlyArray<SettingsSearchItem>,
>(
  items: Items,
  tokenEfficiencyItems: TokenEfficiencyItems,
): Array<
  | Items[number]
  | (typeof CONTEXT_BRIDGE_SETTINGS_SEARCH_ITEMS)[number]
  | TokenEfficiencyItems[number]
> {
  return items.flatMap((item) => {
    if (item.id === "storage-artifacts") {
      return [item, ...CONTEXT_BRIDGE_SETTINGS_SEARCH_ITEMS];
    }
    if (item.id === "project-defaults") {
      return [item, ...tokenEfficiencyItems];
    }
    return [item];
  });
}
