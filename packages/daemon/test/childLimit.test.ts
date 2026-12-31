import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Workspace } from "@nakhoda/shared";
import type { JobRuntime as Runtime } from "./jobRuntime.js";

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
const { JobRuntime } = await import("./jobRuntime.js");
const { DEFAULT_MAX_CHILDREN } = await import("../src/hierarchy.js");

describe("the child limit and closed requests", () => {
  let rt: Runtime;
  let boss: Workspace;

  const h = () => rt.harness;
  const request = () => h().requests.create({ title: "A" });
  const child = (parent: Workspace, requestId?: string, prompt?: string) =>
    h().createWorkspace({ backend: "chat", cwd: rt.dir, templateSlug: "lead", parent: parent.id, outliveParent: true, request: requestId, prompt });
  const full = /already has \d+ children/;
  /** As many children as the limit allows, each in a request of its own. */
  const fill = async (parent: Workspace) => {
    const requests = Array.from({ length: DEFAULT_MAX_CHILDREN }, request);
    for (const r of requests) await child(parent, r.id);
    return requests;
  };
  const jobUnder = async (parent: Workspace) => {
    const { id: crewId } = await h().hireCrew({ name: "Coder", engine: "claude", defaultCwd: rt.dir });
    const job = await h().addJob({ title: "T", instructions: "x", crewId, parent: parent.id, request: request().id });
    return { job, ws: h().findWorkspace(job.workspaceId ?? "")! };
  };

  beforeEach(async () => {
    vi.stubEnv("NAKHODA_MAX_CHILDREN", undefined);
    rt = await JobRuntime.start(NakhodaHarness, "chat");
    boss = await h().createWorkspace({ backend: "chat", cwd: rt.dir, templateSlug: "orchestrator" });
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rt.close();
  });

  it("lets an Orchestrator with finished Leads open one more, but not with Leads of open requests", async () => {
    const requests = await fill(boss);
    await expect(child(boss, request().id)).rejects.toThrow(full);
    requests.forEach((r, i) => h().requests.close(r.id, i % 2 ? "done" : "cancelled"));
    expect((await child(boss, request().id)).parentId).toBe(boss.id);
    expect(h().store.getState().workspaces.filter((w) => w.parentId === boss.id)).toHaveLength(DEFAULT_MAX_CHILDREN + 1);
  });

  it("gives a Lead its next job as a child once the requests of the others are closed", async () => {
    const lead = await child(boss);
    for (const r of await fill(lead)) h().requests.close(r.id, "done");
    expect((await jobUnder(lead)).ws.parentId).toBe(lead.id);
  });

  it("still counts children without a real request", async () => {
    vi.stubEnv("NAKHODA_MAX_CHILDREN", "1");
    const closed = await child(boss, request().id);
    h().requests.close(closed.requestId!, "done");
    const plain = await child(boss);
    expect(plain.requestId).toBeUndefined();
    await expect(child(boss)).rejects.toThrow(full);
    // Older jobs are only grouped, and such a group ends by itself.
    const group = request();
    Object.assign(group, { synthetic: true, status: "done" });
    plain.requestId = group.id;
    await expect(child(boss)).rejects.toThrow(full);
  });

  it("counts a child of a closed request while a turn or its job runs", async () => {
    vi.stubEnv("NAKHODA_MAX_CHILDREN", "1");
    const { job, ws } = await jobUnder(boss);
    h().requests.close(job.requestId!, "done");
    await expect(child(boss)).rejects.toThrow(full);
    await rt.finish(ws, "built");
    await vi.waitFor(() => expect(job.status).toBe("review"));
    // The request stays closed, so only the round itself counts.
    await h().reviewJob(job.id, "send_back", "fix");
    await expect(child(boss)).rejects.toThrow(full);
    await rt.finish(ws, "fixed");
    await vi.waitFor(() => expect(job.status).toBe("review"));
    const lead = await child(boss, request().id, "plan");
    h().requests.close(lead.requestId!, "done");
    await expect(child(boss)).rejects.toThrow(full);
    lead.status = "blocked";
    vi.spyOn(h().chat, "isRunning").mockReturnValue(false);
    await expect(child(boss)).rejects.toThrow(full);
    await rt.finish(lead, "planned");
    expect((await child(boss)).parentId).toBe(boss.id);
  });

  it("leaves a new session of a finished job under its parent, though others took the places", async () => {
    vi.stubEnv("NAKHODA_MAX_CHILDREN", "1");
    const { job, ws } = await jobUnder(boss);
    await rt.finish(ws, "built");
    await vi.waitFor(() => expect(job.status).toBe("review"));
    h().requests.close(job.requestId!, "done");
    await child(boss);
    job.status = "failed";
    await h().startWaitingJob(job.id, true);
    expect(job.workspaceId).not.toBe(ws.id);
    expect(h().findWorkspace(job.workspaceId!)?.parentId).toBe(boss.id);
  });

  it("gives a full Lead no place for a new session of another Lead's job", async () => {
    vi.stubEnv("NAKHODA_MAX_CHILDREN", "2");
    const [mine, other] = [await child(boss), await child(boss)];
    vi.stubEnv("NAKHODA_MAX_CHILDREN", "1");
    const { job, ws } = await jobUnder(other);
    await rt.finish(ws, "built");
    await vi.waitFor(() => expect(job.status).toBe("review"));
    await child(mine);
    job.status = "failed";
    // A session the user adopted may start any job.
    mine.adopted = true;
    await h().startWaitingJob(job.id, true, mine.id);
    expect(job.parentId).toBe(mine.id);
    expect(job.workspaceId).not.toBe(ws.id);
    expect(h().findWorkspace(job.workspaceId!)?.parentId).toBeNull();
  });

  it("counts children again once their request is open again, and leaves them where they are", async () => {
    vi.stubEnv("NAKHODA_MAX_CHILDREN", "1");
    const r = request();
    const first = await child(boss, r.id);
    h().requests.close(r.id, "done");
    const second = await child(boss, request().id);
    h().requests.close(second.requestId!, "done");
    r.status = "active";
    await expect(child(boss)).rejects.toThrow(full);
    expect([first.parentId, second.parentId]).toEqual([boss.id, boss.id]);
  });

  it("goes by the request a Lead was opened for, not by a later one it leads", async () => {
    vi.stubEnv("NAKHODA_MAX_CHILDREN", "1");
    const lead = await child(boss, request().id);
    h().requests.close(lead.requestId!, "done");
    h().requests.create({ title: "Later", fromWorkspace: lead.id });
    expect((await child(boss)).parentId).toBe(boss.id);
  });
});
