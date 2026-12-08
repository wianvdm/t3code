import { describe, expect, it } from "vite-plus/test";

import { antigravityHubUserAgent } from "./antigravityUsageLimits.ts";

describe("antigravityHubUserAgent", () => {
  it("reports the hub build that unlocks the Gemini and Argon quota groups", () => {
    expect(antigravityHubUserAgent("win32", "x64")).toBe(
      "antigravity/hub/2.25.0 (aidev_client; os_type=win32; arch=x64)",
    );
  });
});
