import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

// A nearly full disk takes only a part of the bytes, and writeSync says so only in its return value.
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return { ...real, writeSync: (fd: number, data: Buffer) => real.writeSync(fd, data.subarray(0, 3)) };
});
const { LogFile } = await import("../src/logFile.js");

it("writes whole lines although one write may be short", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-log-"));
  try {
    const log = new LogFile(dir);
    log.append("first line\n");
    log.append("second line\n");
    expect(await fs.readFile(log.file, "utf8")).toBe("first line\nsecond line\n");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
