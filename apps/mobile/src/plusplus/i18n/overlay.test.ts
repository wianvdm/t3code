import { describe, expect, it } from "vite-plus/test";

import { withPlusplusOverlay } from "./overlay";

const TRANSLATED_KEY = "015f325d30ad6192";

describe("withPlusplusOverlay", () => {
  it.each([
    { locale: "de", translation: "Jetzt aktualisieren" },
    { locale: "ja", translation: "今すぐ更新" },
  ])("merges the translated ++ catalog over upstream messages in $locale", (row) => {
    const messages = withPlusplusOverlay({ upstreamKey: "Upstream" }, row.locale);

    expect(messages).toMatchObject({
      upstreamKey: "Upstream",
      [TRANSLATED_KEY]: row.translation,
    });
  });
});
