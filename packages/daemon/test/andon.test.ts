import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CrewJob, Space, Workspace } from "@nakhoda/shared";
import { andonLamp, andonState, type AndonInput } from "../src/ops/andon.js";
import { OpsManager } from "../src/ops/index.js";

const work = { id: "sp-1", name: "Work" } as Space;
const ws = (id: string, over: Partial<Workspace> = {}): Workspace =>
  ({ id, name: id, status: "idle", needsAttention: false, spaceId: work.id, updatedAt: 100, cwd: "/", engine: "claude", backend: "tmux", ...over }) as Workspace;
const failed = (over: Partial<Workspace> = {}): Workspace =>
  ws("w", { status: "error", needsAttention: true, statusSource: { kind: "runtime", detail: "x", at: 100 }, ...over });
const job = (over: Partial<CrewJob> = {}): CrewJob => ({ id: "j", status: "failed", workspaceId: "w", ...over }) as CrewJob;
const input = (workspaces: Workspace[], over: Partial<AndonInput> = {}): AndonInput => ({ workspaces, spaces: [work], jobs: [], ...over });
const counted = (i: AndonInput) => andonState(i, "").needsYou;

describe("andon count", () => {
  afterEach(() => vi.restoreAllMocks());

  it("leaves out an error without a space once spaces are in use", () => {
    expect(counted(input([failed({ spaceId: null })]))).toEqual([]);
    expect(counted(input([failed({ spaceId: null })], { spaces: [] }))).toEqual(["w"]);
    expect(counted(input([failed()]))).toEqual(["w"]);
  });

  it("always counts a question, with or without a space", () => {
    expect(counted(input([ws("q", { status: "blocked", spaceId: null }), ws("n", { needsAttention: true, spaceId: null })]))).toEqual(["q", "n"]);
  });

  it("stops counting an error once it was opened, and counts the next one", () => {
    const w = failed({ errorSeenAt: 150 });
    expect(counted(input([w]))).toEqual([]);
    w.statusSource = { kind: "runtime", detail: "again", at: 200 };
    expect(counted(input([w]))).toEqual(["w"]);
  });

  it.each([
    ["is archived", [job({ archivedAt: 1 })]],
    ["was removed", []],
    ["was retried in another workspace", [job({ status: "in_progress", workspaceId: "w2" })]],
    ["was approved", [job({ status: "done" })]],
  ])("stops counting a failed job's workspace when the job %s", (_n, jobs) => {
    const w = failed({ jobId: "j" });
    expect(counted(input([w], { jobs: [job()] }))).toEqual(["w"]);
    expect(counted(input([w], { jobs }))).toEqual([]);
  });

  it("gives the bridge files the same set", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-andon-"));
    vi.spyOn(os, "homedir").mockReturnValue(home);
    try {
      const i = input([failed({ id: "seen", errorSeenAt: 150 }), failed({ id: "fresh" }), ws("busy", { status: "working" })]);
      const state = await new OpsManager().syncAndonBridge(i);
      const dir = path.join(home, ".cache", "claude-andon", "sessions");
      const lamps = await Promise.all(
        i.workspaces.map(async (w) => (JSON.parse(await fs.readFile(path.join(dir, `nakhoda-${w.id}.json`), "utf8")) as { state: string }).state)
      );
      expect(lamps).toEqual(["green", "red", "yellow"]);
      expect(state).toMatchObject({ lamp: "red", blockedCount: 1, needsYou: ["fresh"] });
      expect(andonLamp(i.workspaces[0], i)).toBe("green");
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });
});
