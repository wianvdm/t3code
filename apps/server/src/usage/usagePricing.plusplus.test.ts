import { describe, expect, it } from "@effect/vitest";

import { lookupRate, parseRateTable, priceUsage } from "./usagePricing.ts";

const rate = (input: number) => ({
  input_cost_per_token: input,
  output_cost_per_token: input * 5,
});

const totals = {
  uncachedInputTokens: 1_000_000,
  cachedInputTokens: 0,
  cacheCreationTokens: 0,
  outputTokens: 1_000_000,
  reasoningTokens: 0,
};
const record = (model: string) => ({
  model,
  totals,
  reportedCostUsd: null,
  speed: "standard" as const,
});

describe("usage pricing OpenRouter tags", () => {
  const table = parseRateTable({
    "openrouter/minimax/minimax-m3.1-flash": rate(1e-6),
  });

  it("resolves an OpenRouter execution-tagged model to the base model rate", () => {
    expect(lookupRate(table, "openrouter/minimax/minimax-m3.1-flash:free")).toBe(
      lookupRate(table, "openrouter/minimax/minimax-m3.1-flash"),
    );
    expect(priceUsage(table, record("openrouter/minimax/minimax-m3.1-flash:free"))).toMatchObject({
      costSource: "modelPriced",
    });
  });

  it("keeps unknown tagged and untagged models unpriced", () => {
    expect(lookupRate(table, "openrouter/other-model:free")).toBeNull();
    expect(priceUsage(table, record("openrouter/other-model")).costSource).toBe("unpriced");
  });

  it("leaves subscription models unpriced when the key is absent from the rate table", () => {
    const table = parseRateTable({
      "moonshot/k3-256k": rate(2e-6),
    });

    expect(lookupRate(table, "kimi-coding/k3-256k")).toBeNull();
    expect(priceUsage(table, record("kimi-coding/k3-256k")).costSource).toBe("unpriced");
  });
});
