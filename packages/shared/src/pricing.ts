/** USD per million tokens. `cacheRead` is set where the published rate differs from 0.1x input. */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead?: number;
  /** Rates for a prompt (input + cache read + cache write) over LONG_PROMPT_TOKENS; the tier covers the whole turn. */
  longPrompt?: ModelPrice;
}

export const LONG_PROMPT_TOKENS = 100_000;

export const CACHE_WRITE_MULTIPLIER = 1.25;
export const CACHE_READ_MULTIPLIER = 0.1;

// Anthropic first-party list prices (2026-11; the 5.6 models 2027-01). Keys are model id prefixes; the longest match wins.
export const MODEL_PRICES: Record<string, ModelPrice> = {
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2 },
  "claude-fable-5-1": { input: 10, output: 50, cacheRead: 0.25 },
  "claude-fable-5": { input: 10, output: 50, cacheRead: 0.25 },
  "claude-opus-5-6": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-opus-5": { input: 5, output: 25 },
  "claude-opus-4-8": { input: 5, output: 25 },
  "claude-opus-4-7": { input: 5, output: 25 },
  "claude-opus-4-6": { input: 5, output: 25 },
  "claude-opus-4-5": { input: 5, output: 25 },
  "claude-sonnet-5-6": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-sonnet-5": { input: 2, output: 10 },
  "claude-sonnet-4-6": { input: 3, output: 15 },
  "claude-sonnet-4-5": { input: 3, output: 15 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, longPrompt: { input: 0.5, output: 2.5 } },
  "claude-haiku-4-5": { input: 1, output: 5 },
};

export interface TokenCounts {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/** Price of a model id such as `claude-opus-4-5-20251101`; null when the table does not know it. */
export function modelPrice(model: string | undefined): ModelPrice | null {
  if (!model) return null;
  let best: string | undefined;
  for (const key of Object.keys(MODEL_PRICES)) {
    // A prefix must end at a segment boundary, so "claude-opus-5" does not price "claude-opus-5x".
    const boundary = model.length === key.length || /[-[@]/.test(model[key.length] ?? "");
    if (model.startsWith(key) && boundary && (!best || key.length > best.length)) best = key;
  }
  return best ? MODEL_PRICES[best] : null;
}

/** Estimated USD for the tokens; null ("unknown") when the model has no price. */
export function estimateCostUsd(model: string | undefined, t: TokenCounts): number | null {
  const base = modelPrice(model);
  if (!base) return null;
  const promptTokens = t.inputTokens + t.cacheReadTokens + t.cacheWriteTokens;
  const p = base.longPrompt && promptTokens > LONG_PROMPT_TOKENS ? base.longPrompt : base;
  const cacheRead = p.cacheRead ?? p.input * CACHE_READ_MULTIPLIER;
  return (
    (t.inputTokens * p.input +
      t.outputTokens * p.output +
      t.cacheReadTokens * cacheRead +
      t.cacheWriteTokens * p.input * CACHE_WRITE_MULTIPLIER) /
    1_000_000
  );
}
