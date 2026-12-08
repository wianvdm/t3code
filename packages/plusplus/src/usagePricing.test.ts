import { describe, expect, it } from "vite-plus/test";

import { rateWithOpenRouterFallback } from "./usagePricing.ts";

describe("rateWithOpenRouterFallback", () => {
  const table = new Map([["openrouter/minimax/minimax-m3.1-flash", 1]]);

  it("returns the exact entry first", () => {
    const exact = new Map([
      ["openrouter/minimax/minimax-m3.1-flash:free", 0],
      ["openrouter/minimax/minimax-m3.1-flash", 1],
    ]);
    expect(rateWithOpenRouterFallback(exact, "openrouter/minimax/minimax-m3.1-flash:free")).toBe(0);
  });

  it("retries without an execution tag after the last slash", () => {
    expect(rateWithOpenRouterFallback(table, "openrouter/minimax/minimax-m3.1-flash:free")).toBe(1);
  });

  it("leaves untagged and unknown keys unresolved", () => {
    expect(rateWithOpenRouterFallback(table, "openrouter/other-model")).toBeUndefined();
    expect(rateWithOpenRouterFallback(table, "openrouter/other-model:free")).toBeUndefined();
  });

  it("ignores a colon that belongs to the provider prefix", () => {
    expect(rateWithOpenRouterFallback(table, "provider:model")).toBeUndefined();
  });
});
