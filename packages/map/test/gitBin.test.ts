import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.resetModules();
});

describe("git binary lookup", () => {
  it("retries a missing git after a minute instead of caching the miss forever", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const realPath = process.env.PATH ?? "";
    vi.stubEnv("PATH", "/nonexistent");
    const { git } = await import("../src/git.js");
    expect(await git(process.cwd(), ["--version"])).toBeNull();
    vi.stubEnv("PATH", realPath);
    expect(await git(process.cwd(), ["--version"])).toBeNull();
    vi.setSystemTime(Date.now() + 61_000);
    expect(await git(process.cwd(), ["--version"])).toMatch(/^git version/);
  });
});
