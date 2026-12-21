import { execFile } from "node:child_process";
import { errorMessage, logEvent } from "./log.js";
import { resolveHookCommand, writeHookSettings } from "./agentStatus/claudeHooks.js";

export const MAP_MCP_FILE = "claude-mcp.json";
export const MAP_SERVER_NAME = "nakhoda-map";

interface McpServerEntry {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/**
 * `prefix` is the shell-quoted CLI command; `sh -c exec` runs it with stdio untouched, so the MCP channel stays clean.
 * The env pins the daemon's data dir and grammar folder: the server must not re-guess them from Claude's environment
 * (a desktop sidecar's grammars sit in Contents/Resources, not next to the executable).
 */
export function buildMapMcpConfig(prefix: string, dataDir: string, wasmDir = process.env.NAKHODA_MAP_WASM_DIR): { mcpServers: Record<string, McpServerEntry> } {
  const env: Record<string, string> = { NAKHODA_DATA: dataDir };
  if (wasmDir) env.NAKHODA_MAP_WASM_DIR = wasmDir;
  return { mcpServers: { [MAP_SERVER_NAME]: { command: "/bin/sh", args: ["-c", `exec ${prefix} mcp`], env } } };
}

export interface MapMcp {
  /** The MCP config for `claude --mcp-config`. */
  file: string;
  /** The shell-quoted `nakhoda` command, also used to build maps in a child process. */
  prefix: string;
}

/** Writes the MCP config and returns it with the CLI command; null (logged) when the CLI cannot be found. Never stops the daemon. */
export async function prepareMapMcp(dataDir: string): Promise<MapMcp | null> {
  try {
    const prefix = await resolveHookCommand(dataDir);
    if (!prefix) {
      logEvent("warn", "map", "map_mcp_unavailable", { reason: "nakhoda CLI not found; set NAKHODA_HOOK_COMMAND or put nakhoda on PATH" });
      return null;
    }
    return { file: await writeHookSettings(dataDir, buildMapMcpConfig(prefix, dataDir), MAP_MCP_FILE), prefix };
  } catch (err) {
    logEvent("error", "map", "map_mcp_setup_failed", { error: errorMessage(err) });
    return null;
  }
}

const reportedUnavailable = new Set<string>();

/** A parser that cannot load fails every build the same way: log each distinct reason once, other failures every time. */
function logBuildFailure(err: Error, stderr: string): void {
  const unavailable = /^map unavailable: .*/m.exec(stderr)?.[0];
  if (!unavailable) {
    logEvent("warn", "map", "map_build_failed", { error: errorMessage(err) });
    return;
  }
  if (reportedUnavailable.has(unavailable)) return;
  reportedUnavailable.add(unavailable);
  logEvent("warn", "map", "map_parser_unavailable", { error: unavailable });
}

/**
 * Builds or updates a repository's map in a child `nakhoda map build`, so parsing never runs on the daemon's event
 * loop (HTTP, WebSocket and terminal streaming stay responsive). A build cut off by the timeout keeps what it has
 * committed (it writes in batches) and continues on the next call. Resolves false when it did not finish cleanly.
 * `signal` kills the child (the daemon stopping), so no build outlives the daemon that started it.
 */
export function buildMapInChild(prefix: string, dataDir: string, root: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      "/bin/sh",
      ["-c", `exec ${prefix} map build --root "$1"`, "nakhoda-map", root],
      { env: { ...process.env, NAKHODA_DATA: dataDir }, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 1024 * 1024, signal },
      (err, _stdout, stderr) => {
        // An abort is the daemon stopping, not a build failure.
        if (err && !signal?.aborted) logBuildFailure(err, String(stderr));
        resolve(!err);
      }
    );
  });
}
