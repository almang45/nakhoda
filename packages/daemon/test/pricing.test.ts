import { describe, expect, it } from "vitest";
import { estimateCostUsd, modelPrice } from "@nakhoda/shared";

const tokens = (t: Partial<Record<"inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens", number>>) => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  ...t,
});

describe("model pricing", () => {
  it("matches dated and suffixed ids to the longest prefix at a segment boundary", () => {
    expect(modelPrice("claude-opus-5-5")).toMatchObject({ input: 4, output: 20 });
    expect(modelPrice("claude-opus-5-20260101")).toMatchObject({ input: 5 });
    expect(modelPrice("claude-sonnet-4-5-20250929")).toMatchObject({ input: 3 });
    expect(modelPrice("claude-opus-5-5[1m]")).toMatchObject({ input: 4 });
    expect(modelPrice("claude-opus-55")).toBeNull();
    expect(modelPrice("gpt-5")).toBeNull();
    expect(modelPrice(undefined)).toBeNull();
  });

  it("prices cache writes at 1.25x input and cache reads at 0.1x unless the model lists its own rate", () => {
    const m = 1_000_000;
    expect(estimateCostUsd("claude-sonnet-4-5", tokens({ inputTokens: m, outputTokens: m }))).toBeCloseTo(18);
    expect(estimateCostUsd("claude-sonnet-4-5", tokens({ cacheWriteTokens: m }))).toBeCloseTo(3.75);
    expect(estimateCostUsd("claude-sonnet-4-5", tokens({ cacheReadTokens: m }))).toBeCloseTo(0.3);
    expect(estimateCostUsd("claude-opus-5-5", tokens({ cacheReadTokens: m }))).toBeCloseTo(0.2);
  });

  it("returns null (unknown) for a model without a price", () => {
    expect(estimateCostUsd("mystery-model", tokens({ inputTokens: 100 }))).toBeNull();
  });
});
