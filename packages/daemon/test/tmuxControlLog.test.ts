import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { attachTmuxControl } from "../src/runtime/tmuxControl.js";

// Stands in for `tmux -C`: the capture works and shows the screen, the pane-state query after it fails.
const FAKE_TMUX = `#!/bin/sh
n=0
reply() { n=$((n+1)); printf '%%begin 1 %s 1\\n%s\\n%%%s 1 %s 1\\n' "$n" "$1" "$2" "$n"; }
while read -r line; do
  case "$line" in
    *capture-pane*) reply 'my prompt on screen' end; reply 'no such pane' error ;;
    display-message*) reply '%1 @1' end ;;
    *) reply '' end ;;
  esac
done
`;

let dir = "";
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});

it("reports Enter, and logs why a snapshot failed without the captured screen", async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-ctl-"));
  const tmuxBin = path.join(dir, "tmux");
  await fs.writeFile(tmuxBin, FAKE_TMUX, { mode: 0o755 });
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const logged = (): string => stderr.mock.calls.map(([l]) => String(l)).join("");
  const ws = Object.assign(new EventEmitter(), { OPEN: 1, CONNECTING: 0, readyState: 1, bufferedAmount: 0, send: vi.fn(), close: vi.fn() });

  const onEnter = vi.fn();
  const bridge = attachTmuxControl(ws as unknown as WebSocket, { tmuxBin, socketName: "none", sessionName: "s", env: process.env, onEnter });
  try {
    expect(() => ws.emit("message", "null")).not.toThrow();
    ws.emit("message", JSON.stringify({ type: "input", data: "retry" }));
    expect(onEnter).not.toHaveBeenCalled();
    ws.emit("message", JSON.stringify({ type: "input", data: "\r" }));
    expect(onEnter).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(logged()).toContain("snapshot_failed"), 3000);
    expect(logged()).toContain("no such pane");
    expect(logged()).not.toContain("my prompt");
  } finally {
    bridge.dispose();
  }
});
