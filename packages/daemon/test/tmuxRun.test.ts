import { describe, expect, it, vi } from "vitest";

const execFile = vi.fn((_bin: string, _args: string[], _opts: unknown, cb: (e: null, r: { stdout: string }) => void) =>
  cb(null, { stdout: "" })
);
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: (...args: Parameters<typeof execFile>) => execFile(...args),
}));
const { TmuxBackend, tmuxQuote } = await import("../src/runtime/tmux.js");

describe("TmuxBackend.run", () => {
  it("passes -u, so tmux keeps tabs and UTF-8 in -F output when the daemon has no UTF-8 locale (launchd)", async () => {
    const backend = new TmuxBackend();
    vi.spyOn(backend, "ensureSupported").mockResolvedValue("/usr/bin/tmux");
    await backend.listSessions();
    expect(execFile.mock.calls[0][1].slice(0, 2)).toEqual(["-u", "-L"]);
  });
});

describe("tmuxQuote", () => {
  it("keeps raw newlines and quotes away from tmux's command parser", () => {
    expect(tmuxQuote("it's\n  # x")).toBe(`'it'"'"'s'"\\n"'  # x'`);
  });
});
