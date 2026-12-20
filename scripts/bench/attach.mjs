#!/usr/bin/env node
// Headless stand-in for visible panes: opens /ws/terminal/:id for the named workspaces and drains the output, so
// the daemon pays its real fan-out cost (tmux -C client, %output parsing, JSON frames) with no renderer attached.
// Usage: attach.mjs --port PORT --data DATA_DIR NAME [NAME ...]
// Prints `ready` on stdout once every socket is open, exits 1 if any socket errors or closes before SIGTERM/SIGINT
// (a run that silently went headless would feed the wrong row), and prints frame/char counts on SIGTERM/SIGINT.
import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

function parseArgs(argv) {
  const opts = { names: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--port") opts.port = argv[++i];
    else if (argv[i] === "--data") opts.data = argv[++i];
    else opts.names.push(argv[i]);
  }
  if (!opts.port || !opts.data || opts.names.length === 0) throw new Error("usage: attach.mjs --port PORT --data DIR NAME...");
  return opts;
}

async function main() {
  const { port, data, names } = parseArgs(process.argv.slice(2));
  const token = readFileSync(path.join(data, "token"), "utf8").trim();
  const res = await fetch(`http://127.0.0.1:${port}/api/workspaces`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`GET /api/workspaces: HTTP ${res.status}`);
  const workspaces = await res.json();
  const stats = { frames: 0, bytes: 0 };
  let open = 0;
  let stopping = false;
  const fail = (msg) => {
    if (stopping) return;
    process.stderr.write(`attach.mjs: ${msg}\n`);
    process.exit(1);
  };
  for (const name of names) {
    const ws = workspaces.find((w) => w.name === name);
    if (!ws) throw new Error(`no workspace named ${name}`);
    const sock = new WebSocket(`ws://127.0.0.1:${port}/ws/terminal/${encodeURIComponent(ws.id)}`, ["nakhoda.v1", `token.${token}`]);
    // Same first message as TerminalPane, so tmux sizes the client like a real pane.
    sock.onopen = () => {
      sock.send(JSON.stringify({ type: "resize", cols: 120, rows: 40 }));
      if (++open === names.length) process.stdout.write("ready\n");
    };
    sock.onmessage = (evt) => {
      stats.frames++;
      stats.bytes += String(evt.data).length;
    };
    sock.onerror = () => fail(`socket error on ${name}`);
    sock.onclose = (evt) => fail(`socket for ${name} closed (code ${evt.code})`);
  }
  const report = () => {
    stopping = true;
    process.stderr.write(`attach.mjs: ${names.length} panes, ${stats.frames} frames, ${stats.bytes} chars received\n`);
    process.exit(0);
  };
  process.on("SIGTERM", report);
  process.on("SIGINT", report);
}

main().catch((err) => {
  process.stderr.write(`attach.mjs: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
