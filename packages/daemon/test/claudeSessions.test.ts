import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findClaudeSessions } from "../src/claudeSessions.js";

const id = (n: number): string => `77daff52-58fa-4ac8-aaea-${String(n).padStart(12, "0")}`;
const T0 = Date.now() - 60_000;

describe("findClaudeSessions", () => {
  let home: string;
  let cwd: string;

  beforeEach(async () => {
    home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-sessions-")));
    cwd = path.join(home, "work");
    await fs.mkdir(cwd);
    vi.stubEnv("HOME", home);
    vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await fs.rm(home, { recursive: true, force: true });
  });

  const user = (content: unknown, at = T0 + 1000, extra: object = {}): object => ({
    type: "user", cwd, timestamp: new Date(at).toISOString(), message: { content }, ...extra,
  });
  const write = async (n: number, lines: object[], account = ".claude"): Promise<string> => {
    const dir = path.join(home, account, "projects", "-slug");
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, `${id(n)}.jsonl`);
    await fs.writeFile(file, lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
    return file;
  };
  const ids = async (engine: "claude" | "claude:work" = "claude"): Promise<string[]> =>
    (await findClaudeSessions(engine, cwd, T0)).map((s) => s.id);

  it("finds what was started in the folder since then, newest first, with the first typed prompt", async () => {
    const older = await write(1, [
      { type: "mode" },
      user("<command-name>/clear</command-name>"),
      user("injected", T0 + 1000, { isMeta: true }),
      user([{ type: "tool_result" }, { type: "text", text: "Fix\n the \u001b[31mbug" }]),
      user("later prompt"),
    ]);
    await fs.utimes(older, new Date(T0 + 2000), new Date(T0 + 2000));
    await write(2, [user("x".repeat(500))]);
    const found = await findClaudeSessions("claude", cwd, T0);
    expect(found.map((s) => s.id)).toEqual([id(2), id(1)]);
    expect(found[1]).toEqual({ id: id(1), startedAt: T0 + 1000, updatedAt: T0 + 2000, prompt: "Fix the [31mbug" });
    expect(found[0].prompt).toHaveLength(120);
  });

  it("leaves out other folders, earlier sessions, sessions nobody spoke in and files that are no session", async () => {
    await write(1, [user("elsewhere", T0 + 1000, { cwd: path.join(home, "other") })]);
    // Touched since, but begun before the workspace existed.
    await write(2, [user("earlier", T0 - 1000), user("again")]);
    await write(3, [{ type: "mode", cwd, timestamp: new Date(T0 + 1000).toISOString() }]);
    const file = await write(4, [user("not a uuid")]);
    await fs.rename(file, path.join(path.dirname(file), "--help.jsonl"));
    expect(await ids()).toEqual([]);
  });

  it("matches a folder reached through a link, as Claude records the real one", async () => {
    await write(1, [user("hi")]);
    await fs.symlink(cwd, path.join(home, "link"));
    expect(await findClaudeSessions("claude", path.join(home, "link"), T0)).toHaveLength(1);
  });

  it("never looks into another account, not even through a link", async () => {
    await write(1, [user("private")], ".claude-other");
    expect(await ids()).toEqual([]);
    await fs.mkdir(path.join(home, ".claude", "projects"), { recursive: true });
    await fs.symlink(path.join(home, ".claude-other", "projects", "-slug"), path.join(home, ".claude", "projects", "-slug"));
    expect(await ids()).toEqual([]);
    await fs.mkdir(path.join(home, ".claude-work"));
    await fs.symlink(path.join(home, ".claude-other", "projects"), path.join(home, ".claude-work", "projects"));
    expect(await ids("claude:work")).toEqual([]);
  });
});
