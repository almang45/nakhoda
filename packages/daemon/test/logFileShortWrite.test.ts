import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fail = vi.hoisted(() => ({ write: false, chmod: false }));
// A nearly full disk takes only a part of the bytes, and writeSync says so only in its return value.
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    writeSync: (fd: number, data: Buffer) => real.writeSync(fd, data.subarray(0, 3)),
    writeFileSync: (fd: number, data: Buffer) => {
      if (!fail.write) return real.writeFileSync(fd, data);
      real.writeSync(fd, data.subarray(0, 3));
      throw new Error("ENOSPC");
    },
    chmodSync: (file: string, mode: number) => {
      if (fail.chmod) throw new Error("EPERM");
      real.chmodSync(file, mode);
    },
  };
});
const { LogFile } = await import("../src/logFile.js");

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-log-"));
});
afterEach(async () => {
  Object.assign(fail, { write: false, chmod: false });
  await fs.rm(dir, { recursive: true, force: true });
});

it("writes whole lines although one write may be short", async () => {
  const log = new LogFile(dir);
  log.append("first line\n");
  log.append("second line\n");
  expect(await fs.readFile(log.file, "utf8")).toBe("first line\nsecond line\n");
});

it("leaves no part of a line that could not be written, also right after a rotation", async () => {
  const log = new LogFile(dir, 20);
  log.append("first line\n");
  for (const line of ["second\n", "a line that rotates\n"]) {
    fail.write = true;
    expect(() => log.append(line)).toThrow("ENOSPC");
    fail.write = false;
  }
  log.append("third line\n");
  expect(await fs.readFile(log.file, "utf8")).toBe("third line\n");
  expect(await fs.readFile(`${log.file}.1`, "utf8")).toBe("first line\n");
});

it("keeps logging when the folder's mode cannot be changed", async () => {
  await fs.chmod(dir, 0o755);
  fail.chmod = true;
  const log = new LogFile(dir);
  log.append("a\n");
  expect(await fs.readFile(log.file, "utf8")).toBe("a\n");
});
