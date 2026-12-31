import { afterEach, describe, expect, it, vi } from "vitest";

const request = vi.hoisted(() => vi.fn(async () => ({ id: "ws-1", name: "Lea", engine: "claude", backend: "tmux" })));
vi.mock("../src/socketClient.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/socketClient.js")>()), request }));

const argv = process.argv;
const run = async (...args: string[]) => {
  vi.resetModules();
  process.argv = ["node", "nakhoda", "new", ...args];
  await import("../src/index.js");
};

afterEach(() => {
  process.argv = argv;
  vi.restoreAllMocks();
  request.mockClear();
});

describe("nakhoda new --crew", () => {
  it("sends the member and keeps its id out of the prompt", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await run("--crew", "crew-lea", "Lead this");
    await vi.waitFor(() => expect(log).toHaveBeenCalled());
    expect(request).toHaveBeenCalledWith(expect.anything(), "new", expect.objectContaining({ crewId: "crew-lea", prompt: "Lead this", name: undefined, cwd: process.cwd() }), expect.anything());
  });

  it.each([[["--crew"]], [["Lead this", "--crew"]], [["--crew", "--name", "x"]], [["--crew", ""]]])("needs an id: %j", async (args) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    await run(...args);
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
    expect(error).toHaveBeenCalledWith("--crew needs an ID (see nakhoda crew)");
    expect(request).not.toHaveBeenCalled();
  });
});
