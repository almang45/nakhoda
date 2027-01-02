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

  it.each([["claude-opus-5-6", 4, 0.2, 5, 20], ["claude-sonnet-5-6", 2, 0.1, 2.5, 10]])("prices %s at its published rates", (model, input, read, write, output) => {
    const m = 1_000_000;
    const costs = [tokens({ inputTokens: m }), tokens({ cacheReadTokens: m }), tokens({ cacheWriteTokens: m }), tokens({ outputTokens: m })].map((t) => estimateCostUsd(model, t));
    expect(costs).toEqual([input, read, write, output]);
  });

  it("prices Fable 5.1 cache reads at its published 0.025x rate", () => {
    expect(estimateCostUsd("claude-fable-5-1", tokens({ cacheReadTokens: 1_000_000 }))).toBeCloseTo(0.25);
    expect(estimateCostUsd("claude-fable-5", tokens({ cacheReadTokens: 1_000_000 }))).toBeCloseTo(0.25);
  });

  it("prices Haiku 5.5 by prompt size, cache reads and writes included", () => {
    // 100,000 prompt tokens: the short tier (input 0.10, output 0.50, cache read 0.01).
    const short = tokens({ inputTokens: 10_000, cacheReadTokens: 90_000, outputTokens: 1_000 });
    expect(estimateCostUsd("claude-haiku-5-5", short)).toBeCloseTo((10_000 * 0.1 + 90_000 * 0.01 + 1_000 * 0.5) / 1e6);
    // One more cached token tips the whole turn into the long tier (0.50 / 2.50 / 0.05, write 0.625).
    const long = tokens({ inputTokens: 10_000, cacheReadTokens: 90_000, cacheWriteTokens: 1, outputTokens: 1_000 });
    expect(estimateCostUsd("claude-haiku-5-5", long)).toBeCloseTo((10_000 * 0.5 + 90_000 * 0.05 + 0.625 + 1_000 * 2.5) / 1e6);
  });

  it("returns null (unknown) for a model without a price", () => {
    expect(estimateCostUsd("mystery-model", tokens({ inputTokens: 100 }))).toBeNull();
  });
});
