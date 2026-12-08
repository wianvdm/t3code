import { describe, expect, it } from "vite-plus/test";

import { buildPairingAppLink, readPairingAppLink } from "./remote.ts";

describe("remote", () => {
  it("round-trips pairing urls through app links on every channel scheme", () => {
    const pairingUrl = "https://vps.example.com/pair#token=ABC123";
    const appLink = buildPairingAppLink(pairingUrl);
    expect(appLink.startsWith("t3codeplusplus://pair?")).toBe(true);
    expect(readPairingAppLink(appLink)).toBe(pairingUrl);
    expect(readPairingAppLink(appLink.replace("t3codeplusplus:", "t3codeplusplus-dev:"))).toBe(
      pairingUrl,
    );
    expect(readPairingAppLink(appLink.replace("t3codeplusplus:", "t3code:"))).toBe(pairingUrl);
    expect(readPairingAppLink("t3codeplusplus://pair")).toBeNull();
    expect(readPairingAppLink("t3code://pair")).toBeNull();
    expect(readPairingAppLink(appLink.replace("//pair?", "//pair/other?"))).toBeNull();
    expect(
      readPairingAppLink(`t3codeplusplus://threads?pairingUrl=${encodeURIComponent(pairingUrl)}`),
    ).toBeNull();
    expect(
      readPairingAppLink(`https://pair?pairingUrl=${encodeURIComponent(pairingUrl)}`),
    ).toBeNull();
  });
});
