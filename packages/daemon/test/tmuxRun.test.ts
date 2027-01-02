import { describe, expect, it, vi } from "vitest";

const execFile = vi.fn((_bin: string, _args: string[], _opts: unknown, cb: (e: null, r: { stdout: string }) => void) =>
  cb(null, { stdout: "" })
);
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: (...args: Parameters<typeof execFile>) => execFile(...args),
}));
const { TmuxBackend, TmuxDeliveryUnknownError, tmuxQuote } = await import("../src/runtime/tmux.js");
const { ReceiverClosingError } = await import("../src/runtime/chatRunner.js");

describe("TmuxBackend.run", () => {
  it("passes -u, so tmux keeps tabs and UTF-8 in -F output when the daemon has no UTF-8 locale (launchd)", async () => {
    const backend = new TmuxBackend();
    vi.spyOn(backend, "ensureSupported").mockResolvedValue("/usr/bin/tmux");
    await backend.listSessions();
    expect(execFile.mock.calls[0][1].slice(0, 2)).toEqual(["-u", "-L"]);
  });
});

describe("TmuxBackend.sendText", () => {
  it("submits single- and multi-line text with a separate, later Enter", async () => {
    vi.useFakeTimers();
    const backend = new TmuxBackend();
    vi.spyOn(backend, "ensureSupported").mockResolvedValue("/usr/bin/tmux");
    vi.spyOn(backend, "agentTarget").mockResolvedValue("s1");
    execFile.mockClear();
    const done = backend.sendText("s1", "a\nb", true);
    await vi.advanceTimersByTimeAsync(500);
    await expect(done).resolves.toBe(true);
    const calls = execFile.mock.calls.map((c) => c[1].join(" "));
    expect(calls).toHaveLength(2);
    expect(calls[0]).not.toContain("Enter");
    expect(calls[1]).toMatch(/send-keys -t .s1. Enter/);

    execFile.mockClear();
    const single = backend.sendText("s1", "x".repeat(600), true);
    await vi.advanceTimersByTimeAsync(500);
    await expect(single).resolves.toBe(true);
    const singleCalls = execFile.mock.calls.map((c) => c[1]);
    expect(singleCalls).toHaveLength(2);
    expect(singleCalls[0]).toContain("if-shell");
    expect(singleCalls[0].join(" ")).not.toContain("Enter");
    expect(singleCalls[1]).toContain("if-shell");
    expect(singleCalls[1].join(" ")).toMatch(/send-keys -t .s1. Enter/);

    execFile.mockClear();
    await expect(backend.sendText("s1", "no submit", false)).resolves.toBe(true);
    expect(execFile.mock.calls).toHaveLength(1);
    expect(execFile.mock.calls[0][1].join(" ")).not.toContain("Enter");
    vi.useRealTimers();
  });
});

describe("TmuxBackend.sendText guards", () => {
  const backend = () => {
    const b = new TmuxBackend();
    vi.spyOn(b, "ensureSupported").mockResolvedValue("/usr/bin/tmux");
    vi.spyOn(b, "agentTarget").mockResolvedValue("s1");
    return b;
  };
  const reply = (stdout: string) => (_b: string, _a: string[], _o: unknown, cb: (e: null, r: { stdout: string }) => void) =>
    cb(null, { stdout });

  it("guards the delayed Enter with the same agent-exited check and refuses when the agent left meanwhile", async () => {
    vi.useFakeTimers();
    execFile.mockClear();
    execFile.mockImplementationOnce(reply("")).mockImplementationOnce(reply("nakhoda-send-refused"));
    const done = backend().sendText("s1", "a\nb", true);
    await vi.advanceTimersByTimeAsync(500);
    await expect(done).resolves.toBe(false);
    const enter = execFile.mock.calls[1][1];
    expect(enter).toContain("if-shell");
    expect(enter.join(" ")).toMatch(/send-keys -t .s1. Enter/);
    vi.useRealTimers();
  });

  it("sends no Enter after a single-line paste when the agent exited during the settle", async () => {
    vi.useFakeTimers();
    execFile.mockClear();
    execFile.mockImplementationOnce(reply("")).mockImplementationOnce(reply("nakhoda-send-refused"));
    const done = backend().sendText("s1", "one line", true);
    await vi.advanceTimersByTimeAsync(500);
    await expect(done).resolves.toBe(false);
    expect(execFile.mock.calls).toHaveLength(2);
    expect(execFile.mock.calls[1][1]).toContain("if-shell");
    vi.useRealTimers();
  });

  type Cb = (e: null, r: { stdout: string }) => void;
  const failWith = (err: Error) => (_b: string, _a: string[], _o: unknown, cb: Cb) =>
    (cb as unknown as (e: Error) => void)(err);
  const fail = failWith(new Error("tmux failed"));
  const timedOut = failWith(Object.assign(new Error("tmux timed out"), { killed: true, signal: "SIGTERM" }));
  const isEnter = (c: string) => /send-keys -t .s1. Enter/.test(c);
  const isClear = (c: string, n: number) => new RegExp(`send-keys -t .s1. -N ${n} BSpace`).test(c);

  it("drops the delayed Enter and clears the text when the session is interrupted during the settle", async () => {
    vi.useFakeTimers();
    execFile.mockClear();
    const b = backend();
    const done = b.sendText("s1", "one line", true);
    await vi.advanceTimersByTimeAsync(50);
    await b.interrupt("s1");
    await vi.advanceTimersByTimeAsync(500);
    await expect(done).resolves.toBe("dropped");
    const cmds = execFile.mock.calls.map((c) => c[1].join(" "));
    expect(cmds).toHaveLength(3);
    expect(cmds[1]).toContain("C-c");
    expect(cmds.some(isEnter)).toBe(false);
    expect(execFile.mock.calls[2][1]).toContain("if-shell");
    expect(isClear(cmds[2], 8)).toBe(true);

    execFile.mockClear();
    const next = b.sendText("s1", "after stop", true);
    await vi.advanceTimersByTimeAsync(500);
    await expect(next).resolves.toBe(true);
    expect(execFile.mock.calls).toHaveLength(2);
    expect(isEnter(execFile.mock.calls[1][1].join(" "))).toBe(true);
    vi.useRealTimers();
  });

  it("asks right before the paste and again before the Enter whether it may still type", async () => {
    vi.useFakeTimers();
    const refused = new Error("dialog");
    execFile.mockClear();
    await expect(backend().sendText("s1", "one line", true, () => { throw refused; })).rejects.toBe(refused);
    expect(execFile).not.toHaveBeenCalled();

    const may = vi.fn().mockImplementationOnce(() => undefined).mockImplementation(() => { throw refused; });
    const done = expect(backend().sendText("s1", "one line", true, may)).rejects.toBeInstanceOf(TmuxDeliveryUnknownError);
    await vi.advanceTimersByTimeAsync(500);
    await done;
    // Neither an Enter nor backspaces: both would go to the dialog.
    expect(execFile.mock.calls).toHaveLength(1);
    vi.useRealTimers();
  });

  it("clears the text and presses no Enter when the receiver begins to close after the paste", async () => {
    vi.useFakeTimers();
    execFile.mockClear();
    const may = vi.fn().mockImplementationOnce(() => undefined).mockImplementation(() => { throw new ReceiverClosingError("w"); });
    const done = expect(backend().sendText("s1", "one line", true, may)).rejects.toBeInstanceOf(ReceiverClosingError);
    await vi.advanceTimersByTimeAsync(500);
    await done;
    const cmds = execFile.mock.calls.map((c) => c[1].join(" "));
    expect([cmds.length, isClear(cmds[1], 8), cmds.some(isEnter)]).toEqual([2, true, false]);
    vi.useRealTimers();
  });

  it("clears the text when a C-c reaches tmux before the paste it raced", async () => {
    vi.useFakeTimers();
    execFile.mockClear();
    const b = backend();
    // Stop is pressed after sendText read the counter, and its C-c (another tmux client) lands first.
    execFile.mockImplementationOnce((_bin, _args, _opts, cb) => {
      void b.interrupt("s1");
      cb(null, { stdout: "" });
    });
    const done = b.sendText("s1", "a\nb", true);
    await vi.advanceTimersByTimeAsync(500);
    await expect(done).resolves.toBe("dropped");
    const cmds = execFile.mock.calls.map((c) => c[1].join(" "));
    expect(cmds.some(isEnter)).toBe(false);
    expect(isClear(cmds.at(-1) ?? "", 3)).toBe(true);
    vi.useRealTimers();
  });

  it("retries a failed Enter once, then clears the typed text and reports delivery as unknown", async () => {
    vi.useFakeTimers();
    execFile.mockClear();
    execFile.mockImplementationOnce(reply("")).mockImplementationOnce(fail);
    const retried = backend().sendText("s1", "one line", true);
    await vi.advanceTimersByTimeAsync(500);
    await expect(retried).resolves.toBe(true);
    expect(execFile.mock.calls).toHaveLength(3);
    expect(isEnter(execFile.mock.calls[2][1].join(" "))).toBe(true);

    execFile.mockClear();
    execFile.mockImplementationOnce(reply("")).mockImplementationOnce(fail).mockImplementationOnce(fail);
    const failed = backend().sendText("s1", "one line", true);
    const settled = expect(failed).rejects.toSatisfy((err) => err instanceof TmuxDeliveryUnknownError && err.message.includes("tmux failed"));
    await vi.advanceTimersByTimeAsync(500);
    await settled;
    const cmds = execFile.mock.calls.map((c) => c[1]);
    expect(cmds).toHaveLength(4);
    expect(cmds[3]).toContain("if-shell");
    expect(isClear(cmds[3].join(" "), 8)).toBe(true);
    vi.useRealTimers();
  });

  it("does not retry or clear an Enter that timed out, and reports delivery as unknown", async () => {
    vi.useFakeTimers();
    execFile.mockClear();
    execFile.mockImplementationOnce(reply("")).mockImplementationOnce(timedOut);
    const done = backend().sendText("s1", "one line", true);
    const settled = expect(done).rejects.toBeInstanceOf(TmuxDeliveryUnknownError);
    await vi.advanceTimersByTimeAsync(500);
    await settled;
    const cmds = execFile.mock.calls.map((c) => c[1].join(" "));
    expect(cmds).toHaveLength(2);
    expect(cmds.filter(isEnter)).toHaveLength(1);
    expect(cmds.some((c) => c.includes("BSpace"))).toBe(false);
    vi.useRealTimers();
  });

  it("reports delivery as unknown only for a paste that may have run", async () => {
    // execFile puts the whole command in its message, and so the text.
    execFile.mockImplementationOnce(failWith(Object.assign(new Error("Command failed: tmux send-keys command too long"), { killed: true, stderr: "" })));
    await expect(backend().sendText("s1", "command too long", true)).rejects.toBeInstanceOf(TmuxDeliveryUnknownError);
    execFile.mockImplementationOnce(failWith(Object.assign(new Error("cut off"), { killed: false, signal: "SIGKILL" })));
    await expect(backend().sendText("s1", "one line", true)).rejects.toBeInstanceOf(TmuxDeliveryUnknownError);
    for (const stderr of ["command too long\n", "can't find pane: %1\n"]) {
      execFile.mockImplementationOnce(failWith(Object.assign(new Error("failed"), { killed: false, code: 1, signal: null, stderr })));
      await expect(backend().sendText("s1", "one line", true)).rejects.not.toBeInstanceOf(TmuxDeliveryUnknownError);
    }
    execFile.mockImplementationOnce(failWith(Object.assign(new Error("spawn tmux EAGAIN"), { code: "EAGAIN" })));
    await expect(backend().sendText("s1", "one line", true)).rejects.not.toBeInstanceOf(TmuxDeliveryUnknownError);
    const b = backend();
    vi.spyOn(b, "agentTarget").mockRejectedValue(Object.assign(new Error("timed out"), { killed: true }));
    await expect(b.sendText("s1", "one line", true)).rejects.not.toBeInstanceOf(TmuxDeliveryUnknownError);
  });

  it("does not clear when the retried Enter times out after a plain failure", async () => {
    vi.useFakeTimers();
    execFile.mockClear();
    execFile.mockImplementationOnce(reply("")).mockImplementationOnce(fail).mockImplementationOnce(timedOut);
    const done = backend().sendText("s1", "one line", true);
    const settled = expect(done).rejects.toBeInstanceOf(TmuxDeliveryUnknownError);
    await vi.advanceTimersByTimeAsync(500);
    await settled;
    const cmds = execFile.mock.calls.map((c) => c[1].join(" "));
    expect(cmds).toHaveLength(3);
    expect(cmds.filter(isEnter)).toHaveLength(2);
    expect(cmds.some((c) => c.includes("BSpace"))).toBe(false);
    vi.useRealTimers();
  });

  it("clears one backspace per grapheme, not per code point", async () => {
    vi.useFakeTimers();
    execFile.mockClear();
    const b = backend();
    // 4 graphemes: a family emoji (5 code points), an e with a combining accent (2), a flag (2) and "x".
    const done = b.sendText("s1", "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}e\u0301\u{1F1EE}\u{1F1E9}x", true);
    await vi.advanceTimersByTimeAsync(50);
    await b.interrupt("s1");
    await vi.advanceTimersByTimeAsync(500);
    await expect(done).resolves.toBe("dropped");
    expect(isClear(execFile.mock.calls.at(-1)?.[1].join(" ") ?? "", 4)).toBe(true);
    vi.useRealTimers();
  });

  it("does not retry the Enter when Stop comes while the first attempt fails", async () => {
    vi.useFakeTimers();
    execFile.mockClear();
    const b = backend();
    execFile.mockImplementationOnce(reply("")).mockImplementationOnce((_bin, _args, _opts, cb) => {
      void b.interrupt("s1");
      fail(_bin, _args, _opts, cb);
    });
    const done = b.sendText("s1", "one line", true);
    await vi.advanceTimersByTimeAsync(500);
    await expect(done).resolves.toBe("dropped");
    const cmds = execFile.mock.calls.map((c) => c[1].join(" "));
    expect(cmds.filter(isEnter)).toHaveLength(1);
    expect(cmds.some((c) => c.includes("C-c"))).toBe(true);
    expect(isClear(cmds.at(-1) ?? "", 8)).toBe(true);
    vi.useRealTimers();
  });

  it("says so when Stop dropped the Enter and the text could not be cleared", async () => {
    vi.useFakeTimers();
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const b = backend();
    const done = b.sendText("s1", "one line", true);
    await vi.advanceTimersByTimeAsync(50);
    await b.interrupt("s1");
    execFile.mockImplementationOnce(fail);
    await vi.advanceTimersByTimeAsync(500);
    await expect(done).resolves.toBe("left");
    vi.useRealTimers();
  });

  it("forgets a killed session's interrupts, so a send whose session is killed during the settle sends no Enter", async () => {
    vi.useFakeTimers();
    const b = backend();
    await b.interrupt("s1");
    execFile.mockClear();
    const done = b.sendText("s1", "one line", true);
    await vi.advanceTimersByTimeAsync(50);
    await b.killSession("s1");
    await vi.advanceTimersByTimeAsync(500);
    await done;
    expect(execFile.mock.calls.map((c) => c[1].join(" ")).some(isEnter)).toBe(false);
    vi.useRealTimers();
  });

  it("serializes sends per session so a second paste cannot land between a paste and its Enter", async () => {
    vi.useFakeTimers();
    execFile.mockClear();
    const b = backend();
    const first = b.sendText("s1", "a\nb", true);
    const second = b.sendText("s1", "c\nd", true);
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.all([first, second]);
    const cmds = execFile.mock.calls.map((c) => c[1].join(" "));
    expect(cmds).toHaveLength(4);
    expect(cmds[0]).toContain(`'a'"\\n"'b'`);
    expect(cmds[1]).toContain("Enter");
    expect(cmds[2]).toContain(`'c'"\\n"'d'`);
    expect(cmds[3]).toContain("Enter");
    vi.useRealTimers();
  });
});

describe("TmuxBackend.sendKeys", () => {
  it("waits for an in-flight paste's delayed Enter instead of landing between them", async () => {
    vi.useFakeTimers();
    execFile.mockClear();
    const b = new TmuxBackend();
    vi.spyOn(b, "ensureSupported").mockResolvedValue("/usr/bin/tmux");
    vi.spyOn(b, "agentTarget").mockResolvedValue("s1");
    const paste = b.sendText("s1", "a\nb", true);
    const keys = b.sendKeys("s1", ["Escape"]);
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.all([paste, keys]);
    const cmds = execFile.mock.calls.map((c) => c[1].join(" "));
    expect(cmds).toHaveLength(3);
    expect(cmds[1]).toContain("Enter");
    expect(cmds[2]).toContain("Escape");
    vi.useRealTimers();
  });
});

describe("tmuxQuote", () => {
  it("keeps raw newlines and quotes away from tmux's command parser", () => {
    expect(tmuxQuote("it's\n  # x")).toBe(`'it'"'"'s'"\\n"'  # x'`);
  });
});
