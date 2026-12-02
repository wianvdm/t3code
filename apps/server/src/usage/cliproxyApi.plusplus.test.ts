import { expect, it } from "@effect/vitest";

import { antigravityUserAgent } from "../provider/antigravityUsageLimits.ts";

it("identifies as the Antigravity hub build the quota endpoint serves Gemini groups to", () => {
  expect(antigravityUserAgent("linux", "x64")).toBe(
    "antigravity/hub/2.25.0 (aidev_client; os_type=linux; arch=x64)",
  );
});
