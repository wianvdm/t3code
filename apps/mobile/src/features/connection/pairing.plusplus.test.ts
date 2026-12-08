import { describe, expect, it } from "vite-plus/test";

import { extractPairingUrlFromQrPayload } from "./pairing";

describe("extractPairingUrlFromQrPayload", () => {
  it("unwraps mobile deep links that carry an encoded pairing url", () => {
    expect(
      extractPairingUrlFromQrPayload(
        "t3codeplusplus://pair?pairingUrl=https%3A%2F%2Fremote.example.com%2Fpair%23token%3Dpairing-token",
      ),
    ).toBe("https://remote.example.com/pair#token=pairing-token");
    expect(extractPairingUrlFromQrPayload("https://remote.example.com/pair#token=x")).toBe(
      "https://remote.example.com/pair#token=x",
    );
  });
});
