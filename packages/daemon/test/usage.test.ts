import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UsageRecord } from "@nakhoda/shared";
import { UsageLog, monthsBetween, parseUsageRange, summarizeUsage } from "../src/usage.js";
import { primaryModel } from "../src/runtime/chatRunner.js";

const rec = (ts: number, extra: Partial<UsageRecord> = {}): UsageRecord => ({
  ts,
  kind: "turn",
  workspaceId: "ws-1",
  engine: "claude",
  inputTokens: 1,
  outputTokens: 2,
  cacheReadTokens: 3,
  cacheWriteTokens: 4,
  costUsd: 0.5,
  ...extra,
});

describe("UsageLog", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-usage-"));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("appends one line per record into the month's file and reads a range back", async () => {
    const log = new UsageLog(path.join(dir, "usage"));
    const jan = Date.UTC(2026, 0, 31, 23);
    const feb = Date.UTC(2026, 1, 1, 1);
    await Promise.all([log.append(rec(jan)), log.append(rec(feb)), log.append(rec(feb + 1))]);
    expect((await fs.readFile(path.join(dir, "usage", "2026-02.jsonl"), "utf8")).trim().split("\n")).toHaveLength(2);
    expect((await log.read(jan, feb + 1)).map((r) => r.ts)).toEqual([jan, feb]);
    expect(await log.read(Date.UTC(2025, 0, 1), Date.UTC(2025, 5, 1))).toEqual([]);
    expect((await fs.stat(path.join(dir, "usage"))).mode & 0o777).toBe(0o700);
  });

  it("remembers that a chat has no turn yet until one is appended", async () => {
    const log = new UsageLog(dir);
    const read = vi.spyOn(log, "read");
    expect(await log.lastTurn("ws-1")).toBeUndefined();
    expect(await log.lastTurn("ws-1")).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(1);
    await log.append(rec(Date.now(), { contextTokens: 7 }));
    expect(await log.lastTurn("ws-1")).toMatchObject({ contextTokens: 7 });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("skips lines that do not parse", async () => {
    const log = new UsageLog(dir);
    const ts = Date.UTC(2026, 3, 2);
    await fs.writeFile(path.join(dir, "2026-04.jsonl"), `not json\n${JSON.stringify(rec(ts))}\n{"no":"ts"}\n`);
    expect(await log.read(ts, ts + 1)).toHaveLength(1);
  });

  it("logs a failed write as a warning and never rejects", async () => {
    const blocker = path.join(dir, "file");
    await fs.writeFile(blocker, "");
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    await expect(new UsageLog(path.join(blocker, "usage")).append(rec(Date.now()))).resolves.toBeUndefined();
    expect(stderr.mock.calls.map(String).join("")).toContain("usage_write_failed");
  });

  it("lists the months a range touches", () => {
    expect(monthsBetween(Date.UTC(2025, 11, 15), Date.UTC(2026, 1, 1))).toEqual(["2025-12", "2026-01"]);
  });
});

describe("primaryModel", () => {
  it("picks the model that cost the most in a turn", () => {
    expect(primaryModel({ "claude-haiku-4-5": { costUSD: 0.01 }, "claude-opus-5-5": { costUSD: 0.4 } })).toBe("claude-opus-5-5");
    expect(primaryModel(undefined)).toBeUndefined();
  });
});

describe("summarizeUsage", () => {

  it("groups turns, keeps avoided turns apart, and compares map on/off per repo", () => {
    const report = summarizeUsage(
      [
        rec(1, { account: "work", crewId: "crew-a", jobId: "job-1", repo: "/r", mapEnabled: true, inputTokens: 10, cacheReadTokens: 90, cacheWriteTokens: 0 }),
        rec(2, { account: "work", repo: "/r", mapEnabled: true, inputTokens: 30, cacheReadTokens: 70, cacheWriteTokens: 0 }),
        rec(3, { engine: "claude:alt", repo: "/r", mapEnabled: false, inputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: null }),
        rec(4, { kind: "avoided", costUsd: 0.02 }),
      ],
      0,
      10
    );
    expect(report.used).toMatchObject({ turns: 3, costUsd: 1, unpricedTurns: 1 });
    expect(Object.keys(report.byEngine)).toEqual(["claude", "claude:alt"]);
    expect(report.byAccount).toMatchObject({ work: { turns: 2 }, default: { turns: 1 } });
    expect(report.byCrew).toMatchObject({ "crew-a": { turns: 1 } });
    expect(report.byJob).toMatchObject({ "job-1": { turns: 1 } });
    expect(report.avoided).toMatchObject({ turns: 1, costUsd: 0.02 });
    expect(report.bareCliUsd).toBeCloseTo(1.02);
    expect(report.mapAbNote).toMatch(/^Not controlled/);
    expect(report.mapAb).toEqual([{ repo: "/r", on: { turns: 2, promptTokensPerTurn: 100 }, off: { turns: 1, promptTokensPerTurn: 300 } }]);
  });

  it("parses UTC date ranges with an inclusive end and a 30-day default", () => {
    expect(parseUsageRange("2026-01-01", "2026-01-31")).toEqual({ from: Date.UTC(2026, 0, 1), to: Date.UTC(2026, 1, 1) });
    expect(parseUsageRange(undefined, undefined, 31 * 86_400_000)).toEqual({ from: 86_400_000, to: 31 * 86_400_000 });
    expect(() => parseUsageRange("2026-1-1", undefined)).toThrow(/date/);
    expect(parseUsageRange("2023-01-01", "2025-12-31").from).toBe(Date.UTC(2023, 0, 1));
    expect(() => parseUsageRange("2020-01-01", "2026-01-01")).toThrow(/3 years/);
  });
});
