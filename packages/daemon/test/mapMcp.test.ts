import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildMapInChild, buildMapMcpConfig, prepareMapMcp } from "../src/mapMcp.js";
import { engineCommand } from "../src/runtime/engines.js";
import { defaultSettings, normalizeSettings, parseSettingsPatch } from "../src/settings.js";

describe("project map MCP injection", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-mapmcp-")));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("writes an owner-only config that runs `<cli> mcp` through sh", async () => {
    const cli = path.join(dir, "nakhoda");
    await fs.writeFile(cli, "#!/bin/sh\n", { mode: 0o755 });
    vi.stubEnv("NAKHODA_HOOK_COMMAND", cli);
    const prepared = await prepareMapMcp(dir);
    const file = prepared?.file;
    expect(prepared?.prefix).toBe(`'${cli}'`);
    expect(file).toBe(path.join(dir, "hooks", "claude-mcp.json"));
    const handle = await fs.open(file!, "r");
    try {
      expect((await handle.stat()).mode & 0o077).toBe(0);
      expect(JSON.parse(await handle.readFile("utf8"))).toEqual(buildMapMcpConfig(`'${cli}'`, dir));
    } finally {
      await handle.close();
    }
    expect(buildMapMcpConfig("'x'", "/d", "").mcpServers["nakhoda-map"]).toEqual({ command: "/bin/sh", args: ["-c", "exec 'x' mcp"], env: { NAKHODA_DATA: "/d" } });
  });

  it("pins the daemon's data dir and grammar folder in the server env", async () => {
    const cli = path.join(dir, "nakhoda");
    await fs.writeFile(cli, "#!/bin/sh\n", { mode: 0o755 });
    vi.stubEnv("NAKHODA_HOOK_COMMAND", cli);
    vi.stubEnv("NAKHODA_MAP_WASM_DIR", "/Applications/Nakhoda.app/Contents/Resources/map-wasm");
    const prepared = await prepareMapMcp(dir);
    const config = JSON.parse(await fs.readFile(prepared!.file, "utf8")) as ReturnType<typeof buildMapMcpConfig>;
    expect(config.mcpServers["nakhoda-map"].env).toEqual({ NAKHODA_DATA: dir, NAKHODA_MAP_WASM_DIR: "/Applications/Nakhoda.app/Contents/Resources/map-wasm" });
  });

  it("returns null instead of throwing when the CLI cannot be found", async () => {
    vi.stubEnv("NAKHODA_HOOK_COMMAND", "/nonexistent/nakhoda");
    expect(await prepareMapMcp(dir)).toBeNull();
  });

  it("builds the map in a child process with the daemon's data dir, and gives up (false) on timeout or failure", async () => {
    const script = path.join(dir, "fake-nakhoda");
    await fs.writeFile(script, `#!/bin/sh\nprintf '%s|%s' "$*" "$NAKHODA_DATA" > '${dir}/ran'\n`, { mode: 0o755 });
    expect(await buildMapInChild(`'${script}'`, "/the/data", "/some repo", 5_000)).toBe(true);
    expect(await fs.readFile(path.join(dir, "ran"), "utf8")).toBe("map build --root /some repo|/the/data");
    const slow = path.join(dir, "slow-nakhoda");
    await fs.writeFile(slow, "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
    const started = Date.now();
    expect(await buildMapInChild(`'${slow}'`, "/d", "/r", 150)).toBe(false);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(await buildMapInChild("'/nonexistent/nakhoda'", "/d", "/r", 5_000)).toBe(false);
  });

  it("kills the build child on abort, without logging it as a failed build", async () => {
    const slow = path.join(dir, "slow-nakhoda");
    await fs.writeFile(slow, `#!/bin/sh\necho $$ > '${dir}/pid'\nexec sleep 30\n`, { mode: 0o755 });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const abort = new AbortController();
    const build = buildMapInChild(`'${slow}'`, "/d", "/r", 60_000, abort.signal);
    await vi.waitFor(async () => expect(await fs.readFile(path.join(dir, "pid"), "utf8")).toMatch(/^\d+\n$/));
    const pid = Number((await fs.readFile(path.join(dir, "pid"), "utf8")).trim());
    abort.abort();
    expect(await build).toBe(false);
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
    expect(stderr.mock.calls.map(([l]) => String(l)).join("")).not.toMatch(/map_build_failed/);
    stderr.mockRestore();
  });

  it("logs a parser that cannot load once per reason, other build failures every time", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const down = path.join(dir, "down-nakhoda");
    await fs.writeFile(down, "#!/bin/sh\necho 'map unavailable: the parser could not load (ENOENT x)' >&2\nexit 1\n", { mode: 0o755 });
    const broken = path.join(dir, "broken-nakhoda");
    await fs.writeFile(broken, "#!/bin/sh\necho boom >&2\nexit 2\n", { mode: 0o755 });
    for (let i = 0; i < 3; i++) expect(await buildMapInChild(`'${down}'`, "/d", "/r", 5_000)).toBe(false);
    for (let i = 0; i < 2; i++) expect(await buildMapInChild(`'${broken}'`, "/d", "/r", 5_000)).toBe(false);
    const events = stderr.mock.calls.map(([line]) => JSON.parse(String(line)) as { event: string; error: string });
    expect(events.filter((e) => e.event === "map_parser_unavailable")).toEqual([
      expect.objectContaining({ error: "map unavailable: the parser could not load (ENOENT x)" }),
    ]);
    expect(events.filter((e) => e.event === "map_build_failed")).toHaveLength(2);
  });

  it("adds --mcp-config for Claude engines only, before --settings", () => {
    const opts = { claudeSettingsPath: "/d/s.json", claudeMcpConfigPath: "/d/m.json" };
    expect(engineCommand("claude", opts)).toEqual(["claude", "--mcp-config=/d/m.json", "--settings", "/d/s.json"]);
    expect(engineCommand("claude:work", opts).slice(-4)).toEqual(["claude", "--mcp-config=/d/m.json", "--settings", "/d/s.json"]);
    expect(engineCommand("claude", { claudeSettingsPath: "/d/s.json" })).toEqual(["claude", "--settings", "/d/s.json"]);
    expect(engineCommand("agy", opts)).toEqual(["agy"]);
  });
});

describe("projectMap / projectBrief settings", () => {
  it("default on, normalize and validate booleans", () => {
    expect(defaultSettings()).toMatchObject({ projectMap: true, projectBrief: true });
    expect(normalizeSettings({ projectMap: false, projectBrief: "no" })).toMatchObject({ projectMap: false, projectBrief: true });
    expect(parseSettingsPatch({ projectMap: false }, [])).toEqual({ projectMap: false });
    expect(() => parseSettingsPatch({ projectBrief: "off" }, [])).toThrow(/true or false/);
  });
});
