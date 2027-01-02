import type { UsageReport, UsageTotals } from "@nakhoda/shared";
import { describe, expect, it, vi } from "vitest";
import { formatUsageReport, runUsage } from "../src/usageCommands.js";

const totals = (turns: number, costUsd: number, unpricedTurns = 0): UsageTotals => ({
  turns,
  inputTokens: 1000,
  outputTokens: 200,
  cacheReadTokens: 5000,
  cacheWriteTokens: 300,
  costUsd,
  unpricedTurns,
});

const report: UsageReport = {
  from: Date.UTC(2026, 0, 1),
  to: Date.UTC(2026, 1, 1),
  used: totals(4, 3, 1),
  byEngine: { claude: totals(4, 3, 1) },
  byAccount: { default: totals(4, 3, 1) },
  byCrew: {},
  byJob: {},
  avoided: totals(2, 1),
  bareCliUsd: 4,
  mapAb: [{ repo: "/r", on: { turns: 3, promptTokensPerTurn: 1200 }, off: { turns: 1, promptTokensPerTurn: 2000 } }],
  mapAbNote: "Not controlled: grouped by setting.",
};

describe("nakhoda usage", () => {
  it("prints totals, breakdowns, estimates and the map A/B with sample sizes", () => {
    const text = formatUsageReport(report).join("\n");
    expect(text).toContain("Usage 2026-01-01 .. 2026-01-31 (UTC)");
    expect(text).toContain("$3.00 + 1 unknown");
    expect(text).toContain("By engine:");
    expect(text).not.toContain("By crew:");
    expect(text).toContain("Avoided by watches (estimate): 2 turns, $1.00");
    expect(text).toContain("vs bare CLI (estimate): $4.00 without watches, $3.00 spent (25% saved)");
    expect(text).toContain("/r  on 1,200 (n=3)  off 2,000 (n=1)");
    expect(text).toContain("Not controlled: grouped by setting.");
  });

  it("passes the range to the daemon and can print JSON", async () => {
    const call = vi.fn(async () => report);
    const out: string[] = [];
    await runUsage(["--from", "2026-01-01", "--json"], call, { log: (l) => out.push(l), error: () => undefined });
    expect(call).toHaveBeenCalledWith("usage", { from: "2026-01-01" });
    expect(JSON.parse(out[0])).toEqual(report);
    await expect(runUsage(["--bogus"], call, { log: () => undefined, error: () => undefined })).rejects.toThrow(/Usage/);
  });
});
