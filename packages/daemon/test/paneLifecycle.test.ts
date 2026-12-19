import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PaneMarkers, paneCommand } from "../src/runtime/paneLifecycle.js";

// Runs the real wrapper under /bin/sh; only the tty handling needs a terminal and is skipped here.
describe("pane wrapper", () => {
  let dir: string;
  let markers: PaneMarkers;
  let shell: string;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "nakhoda-pane-"));
    markers = new PaneMarkers(path.join(dir, "panes"));
    await markers.reset("ws-1");
    // Stands in for the user's shell: shows the phase it was started in.
    shell = path.join(dir, "shell.sh");
    fs.writeFileSync(shell, `#!/bin/sh\necho "shell:$(cat '${markers.fileFor("ws-1")}' 2>/dev/null)"\n`, { mode: 0o755 });
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const run = (agent: string[]) => {
    const [bin, ...args] = paneCommand(markers.fileFor("ws-1"), shell, agent);
    return spawnSync(bin, args, { encoding: "utf8" });
  };

  it("marks the pane before the shell starts, then as closed when the shell exits", async () => {
    const res = run(["/bin/sh", "-c", 'echo "agent:$1"; exit 3', "x", "a b $HOME"]);
    expect(res.stdout).toBe("agent:a b $HOME\nshell:shell\n");
    expect(markers.read("ws-1")).toBe("closed");
  });

  it("runs a raw shell without calling it an exited agent", async () => {
    expect(run([]).stdout).toBe("shell:\n");
    expect(markers.read("ws-1")).toBe("closed");
  });

  it("starts no shell when the marker cannot be written, so prompts can never reach one", () => {
    fs.rmSync(markers.dir, { recursive: true });
    expect(run(["true"]).stdout).toBe("");
  });

  it("leaves no closed marker when the session is killed", async () => {
    const [bin, ...args] = paneCommand(markers.fileFor("ws-1"), shell, ["sleep", "2"]);
    const child = spawn(bin, args, { detached: true, stdio: "ignore" });
    const exited = new Promise((resolve) => child.once("exit", resolve));
    await vi.waitFor(() => expect(child.pid).toBeDefined());
    process.kill(-child.pid!, "SIGHUP");
    await exited;
    expect(markers.read("ws-1")).toBeNull();
  });

  it("reads a half-written marker as an exited agent and rejects unsafe ids", async () => {
    fs.writeFileSync(markers.fileFor("ws-1"), "");
    expect(markers.read("ws-1")).toBe("shell");
    expect(() => markers.fileFor("../x")).toThrow(/Unsafe/);
  });
});
