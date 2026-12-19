import { describe, expect, it } from "vitest";
import type { AccountUsageWindow } from "@nakhoda/shared";
import { pickCrewEngine } from "../src/crewEngine.js";
import { ValidationError } from "../src/runtime/engines.js";

const NOW = 1_800_000_000_000;
const win = (o: Partial<AccountUsageWindow> = {}): AccountUsageWindow => ({
  h5: 10,
  d7: 10,
  h5Reset: null,
  d7Reset: null,
  updated: NOW / 1000 - 60,
  cap: 90,
  ...o,
});
const guard = (accounts: Record<string, AccountUsageWindow>) => ({ accounts, defaultAccount: null });
const member = (engines?: string[]) => ({ engine: (engines?.[0] ?? "claude:a") as never, engines: engines as never });

describe("pickCrewEngine", () => {
  it("picks the first eligible engine in allowlist order", () => {
    expect(pickCrewEngine(member(["claude:a", "claude:b"]), guard({ a: win(), b: win() }), NOW)).toBe("claude:a");
  });

  it("skips a profile whose h5 or d7 is at the cap", () => {
    const g = guard({ a: win({ h5: 90 }), b: win({ d7: 95 }), c: win() });
    expect(pickCrewEngine(member(["claude:a", "claude:b", "claude:c"]), g, NOW)).toBe("claude:c");
  });

  it("ranks stale data after fresh eligible profiles", () => {
    const g = guard({ a: win({ updated: NOW / 1000 - 16 * 60 }), b: win() });
    expect(pickCrewEngine(member(["claude:a", "claude:b"]), g, NOW)).toBe("claude:b");
  });

  it.each([[{ h5: null }], [{ d7: null }], [{ updated: null }]])(
    "treats %j as unknown, never as 0%%",
    (nulls) => {
      const g = guard({ a: win(nulls), b: win() });
      expect(pickCrewEngine(member(["claude:a", "claude:b"]), g, NOW)).toBe("claude:b");
    }
  );

  it("still uses an unknown profile when nothing fresh is left, but not one known over cap", () => {
    const g = guard({ a: win({ h5: null }), b: win({ h5: 99 }) });
    expect(pickCrewEngine(member(["claude:b", "claude:a"]), g, NOW)).toBe("claude:a");
  });

  it("treats a partly null profile with the known window over cap as over cap", () => {
    expect(() => pickCrewEngine(member(["claude:a"]), guard({ a: win({ h5: null, d7: 99 }) }), NOW)).toThrow(ValidationError);
  });

  it("ranks plain claude without a default profile as unknown, after fresh and before nothing", () => {
    const g = guard({ b: win(), c: win({ updated: NOW / 1000 - 16 * 60 }) });
    expect(pickCrewEngine(member(["claude", "claude:b"]), g, NOW)).toBe("claude:b");
    expect(pickCrewEngine(member(["claude:c", "claude"]), g, NOW)).toBe("claude:c");
  });

  it("always allows agy", () => {
    expect(pickCrewEngine(member(["claude:a", "agy"]), guard({ a: win({ h5: 99 }) }), NOW)).toBe("agy");
  });

  it("reports the earliest reset when every profile is over cap", () => {
    const g = guard({ a: win({ h5: 95, h5Reset: 1_800_003_600 }), b: win({ d7: 95, d7Reset: 1_800_000_600 }) });
    expect(() => pickCrewEngine(member(["claude:a", "claude:b"]), g, NOW)).toThrow(
      `all profiles over cap; earliest reset ${new Date(1_800_000_600_000).toISOString()}`
    );
  });

  it("falls back to engine for a legacy member", () => {
    expect(pickCrewEngine(member(), guard({ a: win() }), NOW)).toBe("claude:a");
  });
});
