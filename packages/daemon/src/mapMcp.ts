import { logEvent, errorMessage } from "./log.js";
import { resolveHookCommand, writeHookSettings } from "./agentStatus/claudeHooks.js";

export const MAP_MCP_FILE = "claude-mcp.json";
export const MAP_SERVER_NAME = "nakhoda-map";

/** `prefix` is the shell-quoted CLI command; `sh -c exec` runs it with stdio untouched, so the MCP channel stays clean. */
export function buildMapMcpConfig(prefix: string): { mcpServers: Record<string, { command: string; args: string[] }> } {
  return { mcpServers: { [MAP_SERVER_NAME]: { command: "/bin/sh", args: ["-c", `exec ${prefix} mcp`] } } };
}

/** Writes the MCP config for `claude --mcp-config` and returns its path; null (logged) when the CLI cannot be found. Never stops the daemon. */
export async function prepareMapMcp(dataDir: string): Promise<string | null> {
  try {
    const prefix = await resolveHookCommand(dataDir);
    if (!prefix) {
      logEvent("warn", "map", "map_mcp_unavailable", { reason: "nakhoda CLI not found; set NAKHODA_HOOK_COMMAND or put nakhoda on PATH" });
      return null;
    }
    return await writeHookSettings(dataDir, buildMapMcpConfig(prefix), MAP_MCP_FILE);
  } catch (err) {
    logEvent("error", "map", "map_mcp_setup_failed", { error: errorMessage(err) });
    return null;
  }
}
