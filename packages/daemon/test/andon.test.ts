import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Workspace } from "@nakhoda/shared";
import { andonLamp, andonState } from "../src/ops/andon.js";
import { OpsManager } from "../src/ops/index.js";

const ws = (id: string, over: Partial<Workspace> = {}): Workspace =>
  ({ id, name: id, status: "idle", needsAttention: false, spaceId: "sp-1", updatedAt: 100, cwd: "/", engine: "claude", backend: "tmux", ...over }) as Workspace;
const failed = (over: Partial<Workspace> = {}): Workspace =>
  ws("w", { status: "error", needsAttention: true, statusSource: { kind: "runtime", detail: "x", at: 100 }, ...over });
const counted = (workspaces: Workspace[]) => andonState(workspaces, "").needsYou;

describe("andon count", () => {
  afterEach(() => vi.restoreAllMocks());

  it("counts a new error with or without a space", () => {
    expect(counted([failed({ spaceId: null }), failed({ id: "s" })])).toEqual(["w", "s"]);
  });

  it("always counts a question, with or without a space", () => {
    expect(counted([ws("q", { status: "blocked", spaceId: null }), ws("n", { needsAttention: true, spaceId: null })])).toEqual(["q", "n"]);
  });

  it("stops counting an error once it was opened, and counts the next one", () => {
    const w = failed({ errorSeenAt: 150 });
    expect(counted([w])).toEqual([]);
    w.statusSource = { kind: "runtime", detail: "again", at: 200 };
    expect(counted([w])).toEqual(["w"]);
  });

  it("counts an agent whose pane cannot be read also once it was opened, unlike one whose pane was closed", () => {
    const lost = (detail: string) => failed({ errorSeenAt: 150, statusSource: { kind: "runtime", detail, at: 100 } });
    expect(counted([lost("no agent pane, was working")])).toEqual(["w"]);
    expect(counted([lost("agent pane closed, was working")])).toEqual([]);
  });

  it("gives the bridge files the same set", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-andon-"));
    vi.spyOn(os, "homedir").mockReturnValue(home);
    try {
      const i = [failed({ id: "seen", errorSeenAt: 150 }), failed({ id: "fresh" }), ws("busy", { status: "working" })];
      const state = await new OpsManager().syncAndonBridge(i);
      const dir = path.join(home, ".cache", "claude-andon", "sessions");
      const lamps = await Promise.all(
        i.map(async (w) => (JSON.parse(await fs.readFile(path.join(dir, `nakhoda-${w.id}.json`), "utf8")) as { state: string }).state)
      );
      expect(lamps).toEqual(["green", "red", "yellow"]);
      expect(state).toMatchObject({ lamp: "red", blockedCount: 1, needsYou: ["fresh"] });
      expect(andonLamp(i[0])).toBe("green");
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });
});
