import { afterEach, describe, expect, it, vi } from "vitest";

// Simulates a runtime without node:sqlite: importing @nakhoda/map throws.
vi.mock("@nakhoda/map", () => {
  throw new Error("node:sqlite unavailable");
});

const argv = process.argv;
afterEach(() => {
  process.argv = argv;
  vi.resetModules();
});

describe("cli entry point without @nakhoda/map", () => {
  it("still runs non-map commands", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    process.argv = ["node", "nakhoda", "--help"];
    await import("../src/index.js");
    await vi.waitFor(() => expect(log.mock.calls.flat().join("\n")).toContain("nakhoda list"));
  });

  it("reports the load failure only for map commands", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    process.argv = ["node", "nakhoda", "map", "stats"];
    await import("../src/index.js");
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
    expect(error.mock.calls.flat().join("\n")).toMatch(/mock|sqlite/);
  });
});
