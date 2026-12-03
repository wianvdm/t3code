import { msg } from "gt-react";

import type { SettingsSearchItem } from "../facade";

export const TOKEN_EFFICIENCY_SETTINGS_SEARCH_ITEMS = [
  {
    id: "token-efficiency",
    title: msg("Token efficiency"),
    to: "/settings/projects",
  },
] as const satisfies ReadonlyArray<SettingsSearchItem>;
