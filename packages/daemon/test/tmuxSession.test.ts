import { describe, expect, it, vi } from "vitest";
import { TmuxBackend } from "../src/runtime/tmux.js";

describe("TmuxBackend.createSession", () => {
  it("sets the agent PATH on the command, since tmux overrides -e PATH with the client's", async () => {
    const backend = new TmuxBackend();
    const run = vi
      .spyOn(backend as unknown as { run: (args: string[]) => Promise<string> }, "run")
      .mockResolvedValue("");
    await backend.createSession({
      sessionName: "s",
      cwd: "/tmp",
      command: ["claude"],
      sessionEnv: { PATH: "/home/me/.local/bin:/usr/bin", NAKHODA_WORKSPACE: "ws-1" },
    });
    const args = run.mock.calls[0][0];
    expect(args).toContain("PATH=/home/me/.local/bin:/usr/bin");
    expect(args.slice(args.indexOf("env"))).toEqual(expect.arrayContaining(["PATH=/home/me/.local/bin:/usr/bin", "claude"]));
    expect(args.indexOf("PATH=/home/me/.local/bin:/usr/bin", args.indexOf("env"))).toBeLessThan(args.lastIndexOf("claude"));
  });

  it("escapes a trailing ; so tmux does not read it as a command separator", async () => {
    const backend = new TmuxBackend();
    const run = vi
      .spyOn(backend as unknown as { run: (args: string[]) => Promise<string> }, "run")
      .mockResolvedValue("");
    await backend.createSession({ sessionName: "s", cwd: "/tmp", command: ["claude", "--name", "fix a; then b;", "last"] });
    expect(run.mock.calls[0][0].slice(-3)).toEqual(["--name", String.raw`fix a; then b\;`, "last"]);
  });
});

describe("TmuxBackend.sessionGone", () => {
  it.each([
    ["can't find session: jd-1", true],
    ["no server running on /tmp/tmux-501/nakhoda", true],
    ["error connecting to /tmp/tmux-501/nakhoda (No such file or directory)", true],
    ["error connecting to /tmp/tmux-501/nakhoda (Permission denied)", false],
    ["", false],
  ])("reads tmux's %j as gone=%s", async (stderr, gone) => {
    const backend = new TmuxBackend();
    const run = vi.spyOn(backend as unknown as { run: (args: string[]) => Promise<string> }, "run");
    run.mockRejectedValueOnce(new Error(`Command failed: tmux has-session\n${stderr}`));
    expect(await backend.sessionGone("jd-1")).toBe(gone);
    run.mockResolvedValueOnce("");
    expect(await backend.sessionGone("jd-1")).toBe(false);
  });
});
