import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "../../i18n/locales";
import { withPlusplusOverlay } from "./overlay";

const TRANSLATED_KEY = "735e040ec79375bb";

describe("withPlusplusOverlay", () => {
  it("adds overlay messages to the upstream catalog", async () => {
    const messages = await withPlusplusOverlay({ upstreamKey: "Upstream" }, "de");

    expect(messages).toMatchObject({ upstreamKey: "Upstream" });
    expect(messages).toHaveProperty(TRANSLATED_KEY, "Fork-Version");
  });

  it("has an overlay catalog for every non-default locale", async () => {
    const locales = SUPPORTED_LOCALES.filter((locale) => locale !== DEFAULT_LOCALE);

    for (const locale of locales) {
      await expect(withPlusplusOverlay({}, locale)).resolves.toHaveProperty(TRANSLATED_KEY);
    }
  });
});
