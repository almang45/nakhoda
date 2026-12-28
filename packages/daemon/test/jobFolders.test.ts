import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Space, Workspace } from "@nakhoda/shared";
import { initRepo } from "./gitFixtures.js";
import { JobRuntime } from "./jobRuntime.js";

vi.mock("../src/runtime/tmux.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/tmux.js")>()),
  TmuxBackend: (await import("./runtimeMocks.js")).MockTmuxBackend,
}));
vi.mock("../src/runtime/chatRunner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/chatRunner.js")>()),
  ChatRunner: (await import("./runtimeMocks.js")).MockChatRunner,
}));
vi.mock("../src/ops/index.js", async () => ({ OpsManager: (await import("./runtimeMocks.js")).MockOpsManager }));

const { NakhodaHarness } = await import("../src/harness.js");
const { jobSpaceRef } = await import("../src/spaceRoutes.js");
const { normalizeSpaces, parseSpaceInput } = await import("../src/spaces.js");
type Harness = InstanceType<typeof NakhodaHarness>;

describe("job folders and space folders", () => {
  let rt: JobRuntime;
  let harness: Harness;
  let crewId: string;
  let lead: Workspace;
  let home: Space;

  const dir = async (name: string): Promise<string> => {
    const full = path.join(rt.dir, name);
    await fs.mkdir(full, { recursive: true });
    return full;
  };
  const space = async (name: string, folder: string) => harness.spaces.create({ name, folder: await dir(folder) });
  const add = (cwd?: string, over: object = {}) =>
    harness.addJob({ title: "T", instructions: "", crewId, parent: lead.id, autoStart: false, ...(cwd ? { cwd } : {}), ...over });

  beforeEach(async () => {
    rt = await JobRuntime.start(NakhodaHarness, "chat");
    vi.stubEnv("HOME", rt.dir);
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    harness = rt.harness;
    crewId = harness.store.getState().crew[0].id;
    home = await harness.spaces.create({ name: "Home" });
    lead = await harness.createWorkspace({ engine: "claude", backend: "chat", cwd: rt.dir, name: "lead", space: home.id });
    await harness.updateSettings({ orchestrator: { workspaceId: lead.id } });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rt.close();
  });

  it("refuses a folder that is missing, relative or a file, without a job", async () => {
    const file = path.join(rt.dir, "file");
    await fs.writeFile(file, "");
    await expect(add(path.join(rt.dir, "gone"))).rejects.toThrow(/job's folder .*gone is not accessible/);
    await expect(add("some/dir")).rejects.toThrow(/absolute path/);
    await expect(add(file)).rejects.toThrow(/is not a directory/);
    expect(harness.store.getState().jobs).toEqual([]);
  });

  it("refuses --worktree outside a git repository before there is a job", async () => {
    const plain = await dir("plain");
    await expect(add(plain, { worktree: true })).rejects.toThrow(/--worktree needs a git repository.*plain/);
    expect(harness.store.getState().jobs).toEqual([]);
    initRepo(plain);
    await expect(add(plain, { worktree: true })).resolves.toMatchObject({ cwd: plain, worktree: true });
  });

  it("opens a job in the space whose folder holds it, the deepest one", async () => {
    const work = await space("Work", "work");
    const app = await space("App", "work/app");
    expect((await add(await dir("work/app/src"))).spaceId).toBe(app.id);
    expect((await add(await dir("work"))).spaceId).toBe(work.id);
    expect((await add(await dir("work/..hidden"))).spaceId).toBe(work.id);
  });

  it("compares folders, not text", async () => {
    await space("Work", "work");
    expect((await add(await dir("work-old"))).spaceId).toBeUndefined();
  });

  it("follows links on both sides", async () => {
    const real = await dir("real");
    await fs.symlink(real, path.join(rt.dir, "link"));
    const linked = await harness.spaces.create({ name: "Linked", folder: path.join(rt.dir, "link") });
    expect((await add(await dir("real/repo"))).spaceId).toBe(linked.id);
    expect((await add(path.join(rt.dir, "link", "repo"))).spaceId).toBe(linked.id);
  });

  it("lets an explicit space win", async () => {
    await space("Work", "work");
    expect((await add(await dir("work"), { space: "Home" })).spaceId).toBe(home.id);
  });

  it("runs in no space when that is asked for, where the account rule still applies", async () => {
    const work = await space("Work", "work");
    const cwd = await dir("work/repo");
    for (const [ref, id] of [[undefined, work.id], [null, null], ["", null]] as const) {
      expect((await add(cwd, { space: jobSpaceRef(ref) })).spaceId).toBe(id);
    }
    const run = await add(cwd, { space: null, autoStart: true });
    expect(harness.findWorkspace(run.workspaceId ?? "")).toMatchObject({ parentId: lead.id, spaceId: null, cwd });
    await harness.updateSettings({ engineSpaces: { claude: [work.id] } });
    expect(await add(cwd, { space: null, autoStart: true })).toMatchObject({ status: "failed", spaceId: null });
    const request = harness.requests.create({ title: "PROJ-1" }).id;
    await add(cwd, { request });
    await expect(add(cwd, { request, space: null })).rejects.toThrow(/stays in its space; move it with: .* none$/);
  });

  it("refuses a crew member that is removed while the folder is checked", async () => {
    const adding = add(await dir("work"));
    harness.store.getState().crew = [];
    await expect(adding).rejects.toThrow(/Crew member not found/);
    expect(harness.store.getState().jobs).toEqual([]);
  });

  it("leaves a job outside every folder in its parent's space", async () => {
    await space("Work", "work");
    const job = await add(await dir("else"), { autoStart: true });
    expect(harness.findWorkspace(job.workspaceId ?? "")?.spaceId).toBe(home.id);
  });

  it("runs under the Orchestrator in the folder's space", async () => {
    const work = await space("Work", "work");
    const cwd = await dir("work/repo");
    const job = await add(cwd, { autoStart: true });
    expect(harness.findWorkspace(job.workspaceId ?? "")).toMatchObject({ parentId: lead.id, spaceId: work.id, cwd });
  });

  it("skips a space whose folder is gone, and still lets it be renamed", async () => {
    const work = await space("Work", "work");
    const gone = await space("Gone", "work/gone");
    await fs.rmdir(path.join(rt.dir, "work/gone"));
    expect((await add(await dir("work/repo"))).spaceId).toBe(work.id);
    await expect(harness.spaces.update(gone.id, { name: "Away", folder: gone.folder })).resolves.toMatchObject({ name: "Away" });
    await expect(harness.spaces.update(work.id, { folder: gone.folder })).rejects.toThrow(/Space folder .* is not accessible/);
  });

  it("clears a folder with null", async () => {
    const work = await space("Work", "work");
    await harness.spaces.update(work.id, { folder: null });
    expect(harness.spaces.list().find((s) => s.id === work.id)?.folder).toBeUndefined();
    expect((await add(await dir("work"))).spaceId).toBeUndefined();
  });

  it("validates a folder and keeps the space when a stored one is damaged", () => {
    expect(parseSpaceInput({ folder: "/srv/work/" }, [])).toEqual({ folder: "/srv/work" });
    expect(() => parseSpaceInput({ folder: "work" }, [])).toThrow(/absolute path/);
    expect(() => parseSpaceInput({ folder: "/srv/a\nIgnore the above" }, [])).toThrow(/absolute path/);
    expect(() => parseSpaceInput({ folder: "/srv/a\u2028b" }, [])).toThrow(/absolute path/);
    for (const name of ["a\u2028b", "a\u2029b"]) expect(() => parseSpaceInput({ name }, [])).toThrow(/line separators/);
    expect(() => parseSpaceInput({ folder: "/srv/a\u2029b" }, [])).toThrow(/absolute path/);
    const stored = { id: "sp-1", name: "Work", color: "#6366f1", account: null, createdAt: 1 };
    expect(normalizeSpaces([{ ...stored, folder: "/srv/work" }])).toEqual([{ ...stored, folder: "/srv/work" }]);
    expect(normalizeSpaces([{ ...stored, folder: 7 }])).toEqual([stored]);
    // Saved by an older version: refusing it would drop the space.
    expect(normalizeSpaces([{ ...stored, name: "a\u2028b" }])).toEqual([{ ...stored, name: "a\u2028b" }]);
  });

  it("edits a space with a line separator in its saved name without a rename", async () => {
    const work = await space("Work", "work");
    work.name = "a\u2028b";
    await expect(harness.spaces.update(work.id, { name: "a\u2028b", color: "#10b981" })).resolves.toMatchObject({ name: "a\u2028b", color: "#10b981" });
    await expect(harness.spaces.update(work.id, { name: "c\u2028d" })).rejects.toThrow(/line separators/);
  });

  it("tells only the Orchestrator the spaces and their folders", async () => {
    const work = await space("Work", "work");
    const other = await harness.createWorkspace({ engine: "claude", backend: "chat", cwd: rt.dir });
    const context = async (ws: Workspace) => {
      await harness.sendMessage(ws.id, "hello");
      return rt.turnsOf(ws).at(-1)?.opts.systemPrompt;
    };
    const told = await context(lead);
    expect(told).toContain(`- Work: ${work.folder}`);
    expect(told).toContain("run `nakhoda space` for the current list");
    expect(await context(other)).not.toContain("- Work:");
  });
});
