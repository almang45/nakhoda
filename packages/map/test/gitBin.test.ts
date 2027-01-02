import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { tmp } from "./fixtures.js";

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

  it("drops a resolved git that has gone, reports it missing, and resolves anew after the retry window", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const realPath = process.env.PATH ?? "";
    const bin = tmp("fake-git");
    fs.writeFileSync(path.join(bin, "git"), "#!/bin/sh\necho fake git\n", { mode: 0o755 });
    vi.stubEnv("PATH", bin);
    const { git, gitMissing } = await import("../src/git.js");
    expect(await git(process.cwd(), ["--version"])).toBe("fake git\n");
    expect(gitMissing()).toBe(false);
    fs.rmSync(path.join(bin, "git"));
    expect(await git(process.cwd(), ["--version"])).toBeNull();
    expect(gitMissing()).toBe(true);
    vi.stubEnv("PATH", realPath);
    expect(await git(process.cwd(), ["--version"])).toBeNull(); // inside the retry window
    vi.setSystemTime(Date.now() + 61_000);
    expect(await git(process.cwd(), ["--version"])).toMatch(/^git version/);
    expect(gitMissing()).toBe(false);
  });
});
