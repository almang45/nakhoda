import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/runtime/tmux.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/tmux.js")>()),
  TmuxBackend: (await import("./runtimeMocks.js")).MockTmuxBackend,
}));
vi.mock("../src/runtime/chatRunner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/chatRunner.js")>()),
  ChatRunner: (await import("./runtimeMocks.js")).MockChatRunner,
}));
vi.mock("@nakhoda/map", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@nakhoda/map")>()),
  gitMissing: vi.fn(() => false),
}));
vi.mock("../src/ops/index.js", async () => ({
  OpsManager: (await import("./runtimeMocks.js")).MockOpsManager,
}));
vi.mock("../src/mapMcp.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/mapMcp.js")>();
  return { ...real, buildMapInChild: vi.fn(real.buildMapInChild) };
});

const { NakhodaHarness } = await import("../src/harness.js");
const { buildMapInChild } = await import("../src/mapMcp.js");
const { assembleAgentContext } = await import("../src/agentContext.js");
const { gitMissing, updateMap } = await import("@nakhoda/map");
const { claudeChatArgs } = await import("../src/runtime/chatRunner.js");

describe("project brief in the agent context", () => {
  let dir: string;
  let repo: string;
  let harness: InstanceType<typeof NakhodaHarness>;
  /** Settles with the usage records under way: under load a git lookup can outlast any polling limit. */
  const recorded = () => Promise.all((harness as unknown as { usageWrites: Set<Promise<void>> }).usageWrites);
  const ws = (engine: "claude" | "agy", cwd: string) => ({ id: "ws-1", name: "alpha", engine, cwd, crewId: undefined, templateSlug: undefined, parentId: null });
  const build = (engine: "claude" | "agy" = "claude", cwd = repo) => harness.buildAgentContext(ws(engine, cwd));

  beforeEach(async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-brief-")));
    repo = path.join(dir, "repo");
    await fs.mkdir(path.join(repo, "src"), { recursive: true });
    for (const f of ["a", "b", "c"]) await fs.writeFile(path.join(repo, "src", `${f}.ts`), `export function ${f}() {}\n`);
    await fs.writeFile(path.join(repo, "package.json"), JSON.stringify({ name: "r", description: "A tiny repository used for brief tests." }));
    execFileSync("git", ["-C", repo, "init", "-q"]);
    harness = new NakhodaHarness({ dataDir: path.join(dir, "data"), serverUrl: "http://127.0.0.1:0" });
    await harness.store.init();
    // init() would resolve the real CLI; the brief only needs to know the MCP server is wired. The child process that
    // builds the map is replaced by an in-process build of the same code.
    (harness as unknown as { mapMcp: object }).mapMcp = { file: "/data/hooks/claude-mcp.json", prefix: "'nakhoda'" };
    vi.spyOn(harness as unknown as { refreshMap: (p: string, r: string) => Promise<boolean> }, "refreshMap").mockImplementation(async (_prefix, root) => {
      await updateMap({ dataDir: path.join(dir, "data"), root });
      return true;
    });
  });
  afterEach(async () => {
    harness.stop();
    // Chat turns schedule a debounced state save; settle it so it cannot write into the folder being removed.
    await harness.store.flush();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("adds the brief for Claude agents, byte-identical on every call", async () => {
    const first = await build();
    expect(first).toContain("<project-brief>");
    expect(first).toContain("A tiny repository used for brief tests.");
    expect(first).toContain("use find_symbol/outline/who_uses");
    expect(await build()).toBe(first);
  });

  it("leaves it out for agy, outside a repository, and when the settings turn it off", async () => {
    expect(await build("agy")).not.toContain("<project-brief>");
    expect(await build("claude", os.homedir())).not.toContain("<project-brief>");
    harness.store.getState().settings.projectBrief = false;
    expect(await build()).not.toContain("<project-brief>");
    harness.store.getState().settings.projectBrief = true;
    harness.store.getState().settings.projectMap = false;
    expect(await build()).not.toContain("<project-brief>");
  });

  it("falls back to what is already indexed when the build fails or is cut off", async () => {
    await updateMap({ dataDir: path.join(dir, "data"), root: repo });
    vi.spyOn(harness as unknown as { refreshMap: () => Promise<boolean> }, "refreshMap").mockResolvedValue(false);
    expect(await build()).toContain("<project-brief>");
    await fs.rm(path.join(dir, "data", "maps"), { recursive: true });
    expect(await build()).not.toContain("<project-brief>");
  });

  it("gives no brief, degraded, until the index has had one full build", async () => {
    vi.spyOn(harness as unknown as { refreshMap: () => Promise<boolean> }, "refreshMap").mockResolvedValue(false);
    // A cut-off first build: rows are written, the end-of-build marker is not.
    await updateMap({ dataDir: path.join(dir, "data"), root: repo });
    const { dbPath, openMap } = await import("@nakhoda/map");
    const db = openMap(dbPath(path.join(dir, "data"), repo));
    db.prepare("DELETE FROM meta WHERE key = 'full_day'").run();
    db.close();
    const read = { degraded: false };
    expect(await harness.buildAgentContext(ws("claude", repo), read)).not.toContain("<project-brief>");
    expect(read.degraded).toBe(true);
    await updateMap({ dataDir: path.join(dir, "data"), root: repo });
    expect(await build()).toContain("<project-brief>");
  });

  it("does not take the empty brief of a read that threw as known by a frozen chat without one", async () => {
    await updateMap({ dataDir: path.join(dir, "data"), root: repo });
    const chat = harness.chat as unknown as { turns: { prompt: string; cb: { onUpdateWorkspace: (p: object) => void; onComplete: (r: string) => void } }[] };
    const chatWs = await harness.createWorkspace({ engine: "claude", cwd: repo });
    const turn = async (text: string): Promise<string> => {
      await harness.sendMessage(chatWs.id, text);
      const t = chat.turns.at(-1)!;
      t.cb.onUpdateWorkspace({ sessionId: "11111111-1111-4111-8111-111111111111" });
      t.cb.onComplete("ok");
      return t.prompt;
    };
    const refresh = vi.spyOn(harness as unknown as { refreshMap: () => Promise<boolean> }, "refreshMap").mockResolvedValue(false);
    // First snapshot degraded (cut-off build): the chat knows no brief yet.
    await fs.rm(path.join(dir, "data", "maps"), { recursive: true });
    await turn("one");
    refresh.mockRejectedValue(new Error("index exploded"));
    expect(await turn("two")).toBe("two");
    refresh.mockResolvedValue(true);
    await updateMap({ dataDir: path.join(dir, "data"), root: repo });
    expect(await turn("three")).toMatch(/changed since this chat started.*\n\nthree$/s);
    expect(await turn("four")).toBe("four");
  });

  it("points a frozen chat to the brief exactly once when the first full build lands after its start", async () => {
    const chat = harness.chat as unknown as { turns: { prompt: string; cb: { onUpdateWorkspace: (p: object) => void; onComplete: (r: string) => void } }[] };
    const chatWs = await harness.createWorkspace({ engine: "claude", cwd: repo });
    const turn = async (text: string): Promise<string> => {
      await harness.sendMessage(chatWs.id, text);
      const t = chat.turns.at(-1)!;
      t.cb.onUpdateWorkspace({ sessionId: "11111111-1111-4111-8111-111111111111" });
      t.cb.onComplete("ok");
      return t.prompt;
    };
    const refresh = vi.spyOn(harness as unknown as { refreshMap: () => Promise<boolean> }, "refreshMap").mockResolvedValue(false);
    await turn("one");
    // Still no full build: the gated "" is not a brief the chat now knows, so nothing to point to.
    expect(await turn("two")).toBe("two");
    refresh.mockResolvedValue(true);
    await updateMap({ dataDir: path.join(dir, "data"), root: repo });
    expect(await turn("three")).toMatch(/changed since this chat started.*\n\nthree$/s);
    expect(await turn("four")).toBe("four");
  });

  it("points a frozen chat to memory changes while its repo never gets a full build, then to the first one once", async () => {
    const refresh = vi.spyOn(harness as unknown as { refreshMap: () => Promise<boolean> }, "refreshMap").mockResolvedValue(false);
    const chat = harness.chat as unknown as { turns: { prompt: string; cb: { onUpdateWorkspace: (p: object) => void; onComplete: (r: string) => void } }[] };
    const chatWs = await harness.createWorkspace({ engine: "claude", cwd: repo });
    const turn = async (text: string): Promise<string> => {
      await harness.sendMessage(chatWs.id, text);
      const t = chat.turns.at(-1)!;
      t.cb.onUpdateWorkspace({ sessionId: "11111111-1111-4111-8111-111111111111" });
      t.cb.onComplete("ok");
      return t.prompt;
    };
    await turn("one");
    expect(await turn("two")).toBe("two");
    await harness.memory.append("MEMORY", "fact from elsewhere", "test");
    expect(await turn("three")).toMatch(/changed since this chat started.*\n\nthree$/s);
    expect(await turn("four")).toBe("four");
    // An own append is no news, with or without a full build.
    await harness.appendOwnMemory("MEMORY", "own fact", chatWs.id);
    expect(await turn("five")).toBe("five");
    refresh.mockResolvedValue(true);
    await updateMap({ dataDir: path.join(dir, "data"), root: repo });
    expect(await turn("six")).toMatch(/changed since this chat started.*\n\nsix$/s);
    expect(await turn("seven")).toBe("seven");
  });

  it("forgets logged incomplete repos past MAX_INCOMPLETE_MAPS instead of growing", async () => {
    vi.spyOn(harness as unknown as { refreshMap: () => Promise<boolean> }, "refreshMap").mockResolvedValue(false);
    const seen = (harness as unknown as { incompleteMaps: Set<string> }).incompleteMaps;
    for (let i = 0; i < 200; i++) seen.add(`/r${i}`);
    await build();
    expect([...seen]).toEqual([repo]);
  });

  it("shares one child build per repo until it exits, while each caller waits 5 s at most", async () => {
    vi.mocked((harness as unknown as { refreshMap: () => Promise<boolean> }).refreshMap).mockRestore();
    let finish!: (ok: boolean) => void;
    vi.mocked(buildMapInChild).mockImplementation(() => new Promise<boolean>((r) => (finish = r)));
    vi.useFakeTimers();
    try {
      const refresh = (harness as unknown as { refreshMap: (p: string, r: string) => Promise<boolean> }).refreshMap.bind(harness);
      const first = refresh("p", "/repo");
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(first).resolves.toBe(false);
      const second = refresh("p", "/repo");
      expect(buildMapInChild).toHaveBeenCalledTimes(1);
      expect(vi.mocked(buildMapInChild).mock.calls[0][3]).toBe(60_000);
      finish(true);
      await expect(second).resolves.toBe(true);
      void refresh("p", "/repo");
      expect(buildMapInChild).toHaveBeenCalledTimes(2);
      finish(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("kills the build children still running when the daemon stops", async () => {
    vi.mocked((harness as unknown as { refreshMap: () => Promise<boolean> }).refreshMap).mockRestore();
    vi.mocked(buildMapInChild).mockImplementation((_p, _d, _r, _t, signal) => new Promise<boolean>((r) => signal?.addEventListener("abort", () => r(false))));
    const refresh = (harness as unknown as { refreshMap: (p: string, r: string) => Promise<boolean> }).refreshMap.bind(harness);
    const pending = refresh("p", "/repo");
    void refresh("p", "/other");
    const signals = vi.mocked(buildMapInChild).mock.calls.map((c) => c[4]);
    harness.stop();
    expect(signals.map((s) => s?.aborted)).toEqual([true, true]);
    await expect(pending).resolves.toBe(false);
    expect((harness as unknown as { mapBuilds: Map<string, unknown> }).mapBuilds.size).toBe(0);
  });

  it("spawns no build child once the daemon has stopped", async () => {
    vi.mocked((harness as unknown as { refreshMap: () => Promise<boolean> }).refreshMap).mockRestore();
    vi.mocked(buildMapInChild).mockClear();
    harness.stop();
    const refresh = (harness as unknown as { refreshMap: (p: string, r: string) => Promise<boolean> }).refreshMap.bind(harness);
    await expect(refresh("p", "/repo")).resolves.toBe(false);
    expect(buildMapInChild).not.toHaveBeenCalled();
  });

  it("flags a cut-off build as degraded, so a frozen chat does not take the partial brief as known", async () => {
    vi.spyOn(harness as unknown as { refreshMap: () => Promise<boolean> }, "refreshMap").mockResolvedValue(false);
    const read = { degraded: false };
    await harness.buildAgentContext(ws("claude", repo), read);
    expect(read.degraded).toBe(true);
  });

  it("still points a frozen chat to role or memory changes when its repo's index never finishes building", async () => {
    await updateMap({ dataDir: path.join(dir, "data"), root: repo });
    vi.spyOn(harness as unknown as { refreshMap: () => Promise<boolean> }, "refreshMap").mockResolvedValue(false);
    const chat = harness.chat as unknown as { turns: { prompt: string; cb: { onUpdateWorkspace: (p: object) => void; onComplete: (r: string) => void } }[] };
    const chatWs = await harness.createWorkspace({ engine: "claude", cwd: repo });
    const turn = async (text: string): Promise<string> => {
      await harness.sendMessage(chatWs.id, text);
      const t = chat.turns.at(-1)!;
      t.cb.onUpdateWorkspace({ sessionId: "11111111-1111-4111-8111-111111111111" });
      t.cb.onComplete("ok");
      return t.prompt;
    };
    await turn("one");
    // The first snapshot held a partial brief, so the first full turn points to the context once.
    expect(await turn("two")).toMatch(/changed since this chat started/);
    expect(await turn("three")).toBe("three");
    await harness.memory.append("MEMORY", "fact from elsewhere", "test");
    expect(await turn("four")).toMatch(/changed since this chat started.*\n\nfour$/s);
    expect(await turn("five")).toBe("five");
    // An own append is still marked known from the chat's brief, with no complete index to read it from.
    await harness.appendOwnMemory("MEMORY", "own fact", chatWs.id);
    expect(await turn("six")).toBe("six");
    const warns = vi.mocked(process.stderr.write).mock.calls.filter(([line]) => String(line).includes("map_build_incomplete"));
    expect(warns).toHaveLength(1);
  });

  it("warns once that git is missing", async () => {
    vi.mocked(gitMissing).mockReturnValue(true);
    await build();
    await build();
    const warns = vi.mocked(process.stderr.write).mock.calls.filter(([line]) => String(line).includes("git_missing"));
    expect(warns).toHaveLength(1);
    expect(String(warns[0][0])).toContain("no ignore rules");
  });

  it("logs an incomplete build again after a build of that repo has finished", async () => {
    const refresh = vi.spyOn(harness as unknown as { refreshMap: () => Promise<boolean> }, "refreshMap").mockResolvedValue(false);
    await build();
    await build();
    refresh.mockResolvedValueOnce(true);
    await build();
    await build();
    const warns = vi.mocked(process.stderr.write).mock.calls.filter(([line]) => String(line).includes("map_build_incomplete"));
    expect(warns).toHaveLength(2);
  });

  it("an own memory append reads the brief once from the index, without building the map", async () => {
    await updateMap({ dataDir: path.join(dir, "data"), root: repo });
    const chatWs = await harness.createWorkspace({ engine: "claude", cwd: repo });
    const ctx = await harness.buildAgentContext(chatWs);
    const contexts = (harness as unknown as { chatContexts: Map<string, { prompt: string; latest: string }> }).chatContexts;
    contexts.set(chatWs.id, { prompt: ctx, latest: ctx });
    const refresh = vi.spyOn(harness as unknown as { refreshMap: () => Promise<boolean> }, "refreshMap");
    refresh.mockClear();
    await harness.appendOwnMemory("MEMORY", "own fact", chatWs.id);
    expect(refresh).not.toHaveBeenCalled();
    expect(contexts.get(chatWs.id)?.latest).toContain("own fact");
    expect(contexts.get(chatWs.id)?.latest).toContain("<project-brief>");
  });

  it("records per turn what the session really had: MCP tools, and the brief it was started with", async () => {
    const chat = harness.chat as unknown as { turns: { cb: { onUpdateWorkspace: (p: object) => void; onComplete: (r: string) => void; onUsage?: (u: object) => void } }[] };
    const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 };
    const turn = async (id: string, text: string) => {
      await harness.sendMessage(id, text);
      const t = chat.turns.at(-1)!;
      t.cb.onUpdateWorkspace({ sessionId: "11111111-1111-4111-8111-111111111111" });
      t.cb.onUsage?.(usage);
      t.cb.onComplete("ok");
    };
    const flags = async (n: number) => {
      await recorded();
      expect(await harness.usage.read(0, Date.now() + 1)).toHaveLength(n);
      return (await harness.usage.read(0, Date.now() + 1)).map((r) => ({ mapTools: r.mapTools, mapBrief: r.mapBrief, mapEnabled: r.mapEnabled }));
    };
    const on = await harness.createWorkspace({ engine: "claude", cwd: repo });
    await turn(on.id, "one");
    // The setting flips mid-session: the frozen chat still has the brief it started with.
    harness.store.getState().settings.projectBrief = false;
    await turn(on.id, "two");
    const off = await harness.createWorkspace({ engine: "claude", cwd: repo });
    await turn(off.id, "three");
    expect(await flags(3)).toEqual([
      { mapTools: true, mapBrief: true, mapEnabled: true },
      { mapTools: true, mapBrief: true, mapEnabled: true },
      { mapTools: true, mapBrief: false, mapEnabled: false },
    ]);
  });

  it("logs turns in the order they ended, at the time they ended, when git answers the later one first", async () => {
    const chat = harness.chat as unknown as { turns: { cb: { onUsage: (u: object) => void } }[] };
    const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 };
    const first = await harness.createWorkspace({ engine: "claude", cwd: repo });
    // No such folder: answered without running git, so ahead of the first turn's lookup.
    const second = await harness.createWorkspace({ engine: "claude", cwd: path.join(dir, "gone") });
    await harness.sendMessage(first.id, "one");
    await harness.sendMessage(second.id, "two");
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    for (const t of chat.turns) t.cb.onUsage(usage);
    clock.mockReturnValue(2_000);
    await recorded();
    expect((await harness.usage.read(0, 3_000)).map((r) => [r.workspaceId, r.ts])).toEqual([[first.id, 1_000], [second.id, 1_000]]);
  });

  describe("usage of a turn whose repo lookup is slow", () => {
    const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 };
    const chat = () => harness.chat as unknown as { turns: { cb: { onUsage: (u: object) => void } }[] };
    /** A chat with one sent turn in a folder whose stat answers only when `answer` does. */
    const slowTurn = async (answer: Promise<void>) => {
      const cwd = path.join(dir, "stalled");
      const slowWs = await harness.createWorkspace({ engine: "claude", cwd });
      await harness.sendMessage(slowWs.id, "slow");
      const stat = fs.stat;
      const spy = vi.spyOn(fs, "stat").mockImplementation((async (p: string) => {
        if (p === cwd) await answer;
        return stat(p);
      }) as typeof fs.stat);
      return { id: slowWs.id, spy };
    };

    it("looks other workspaces up meanwhile, and logs their turns after a lookup that never returns", async () => {
      const slow = await slowTurn(new Promise(() => undefined));
      const other = await harness.createWorkspace({ engine: "claude", cwd: path.join(dir, "gone") });
      await harness.sendMessage(other.id, "two");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        for (const t of chat().turns) t.cb.onUsage(usage);
        await vi.advanceTimersByTimeAsync(0);
        expect(slow.spy).toHaveBeenCalledWith(path.join(dir, "gone"));
        await vi.advanceTimersByTimeAsync(5_000);
      } finally {
        vi.useRealTimers();
      }
      await recorded();
      expect((await harness.usage.read(0, Date.now() + 1)).map((r) => [r.workspaceId, r.repo])).toEqual([[slow.id, null], [other.id, null]]);
    });

    const logged = async () => {
      const logs = await fs.readdir(path.join(dir, "data", "usage")).catch(() => []);
      return (await Promise.all(logs.map((f) => fs.readFile(path.join(dir, "data", "usage", f), "utf8")))).join("");
    };

    it("writes a turn still being recorded before the daemon exits", async () => {
      const slow = await slowTurn(new Promise((r) => setTimeout(r, 300)));
      chat().turns[0].cb.onUsage(usage);
      harness.stop();
      await harness.flushAfterStop();
      expect(await logged()).toContain(slow.id);
    });

    it("gives up on a hung record after a second, and still writes the state", async () => {
      await slowTurn(new Promise(() => undefined));
      chat().turns[0].cb.onUsage(usage);
      harness.stop();
      const flush = vi.spyOn(harness.store, "flush");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const closed = harness.flushAfterStop();
        await vi.advanceTimersByTimeAsync(999);
        expect(flush).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await closed;
      } finally {
        vi.useRealTimers();
      }
      expect(flush).toHaveBeenCalledTimes(1);
      expect(vi.mocked(process.stderr.write).mock.calls.some(([line]) => String(line).includes("usage_drain_timeout"))).toBe(true);
    });
  });

  it("launches tmux and chat Claude with --mcp-config=<path> as one argument, ahead of --settings", () => {
    Object.assign((harness as unknown as { agentStatus: object }).agentStatus, { settingsPath: "/data/hooks/claude-settings.json" });
    const agentCommand = (harness as unknown as { agentCommand: (w: object, c: string, e?: string[]) => string[] }).agentCommand.bind(harness);
    const tmux = agentCommand({ engine: "claude" }, "/ctx.md", ["--resume=abc"]);
    expect(tmux.slice(3)).toEqual([
      "nakhoda-context", "/ctx.md", "claude", "--mcp-config=/data/hooks/claude-mcp.json", "--settings", "/data/hooks/claude-settings.json", "--resume=abc",
    ]);
    // the wrapper appends its own flag last, so nothing after the config can be taken for another config
    expect(tmux[2]).toContain('--append-system-prompt');
    expect(agentCommand({ engine: "agy" }, "/ctx.md")).toEqual(["agy"]);
    harness.store.getState().settings.projectMap = false;
    expect(agentCommand({ engine: "claude" }, "/ctx.md").join(" ")).not.toContain("--mcp-config");

    const chat = claudeChatArgs("do it", "sess-1", { systemPrompt: "SYS", claudeSettingsPath: "/s.json", claudeMcpConfigPath: "/m.json" });
    expect(chat).toEqual(["-p", "do it", "--output-format", "stream-json", "--verbose", "--resume", "sess-1", "--append-system-prompt", "SYS", "--mcp-config=/m.json", "--settings", "/s.json"]);
    expect(claudeChatArgs("x", undefined, {}).join(" ")).not.toContain("--mcp-config");
    // Both list-valued flags use the `=` form, so neither can swallow the other or what follows.
    const granted = claudeChatArgs("x", undefined, { readGrant: "--allowedTools=Read(//d/ctx.md)", claudeMcpConfigPath: "/m.json" });
    expect(granted.slice(-2)).toEqual(["--allowedTools=Read(//d/ctx.md)", "--mcp-config=/m.json"]);
  });

  it("goes before the memory files so memory edits do not move it", () => {
    const ctx = assembleAgentContext({
      workspace: { id: "w", name: "n" },
      sharedMemory: "- fact",
      userProfile: "- me",
      projectBrief: "# Project brief: x",
    });
    expect(ctx.indexOf("<project-brief>")).toBeGreaterThan(0);
    expect(ctx.indexOf("<project-brief>")).toBeLessThan(ctx.indexOf("<shared-memory>"));
    expect(assembleAgentContext({ workspace: { id: "w", name: "n" }, sharedMemory: "", userProfile: "" })).not.toContain("project-brief");
  });
});
