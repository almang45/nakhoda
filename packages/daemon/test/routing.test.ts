import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CrewMember, Workspace } from "@nakhoda/shared";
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

type Opts = Parameters<InstanceType<typeof NakhodaHarness>["createWorkspace"]>[0];

let rt: Runtime;
let boss: Workspace;
let coder: CrewMember;
let assistant: CrewMember;

const h = () => rt.harness;
const open = (opts: Opts = {}) => h().createWorkspace({ backend: "chat", cwd: rt.dir, ...opts });
const member = (name: string, templateSlug?: string) => h().hireCrew({ name, engine: "claude", templateSlug, defaultCwd: rt.dir });
const request = (title: string, from: Workspace = boss) => h().requests.create({ title, fromWorkspace: from.id }).id;
const lead = (name: string, requestId?: string, opts: Opts = {}) => open({ name, templateSlug: "lead", parent: boss.id, outliveParent: true, request: requestId, ...opts });
const byId = (id: string | undefined): Workspace => h().findWorkspace(id ?? "")!;
/** A job that is in review. */
const reviewed = async (crewId: string, requestId?: string, parent?: Workspace) => {
  const job = await h().addJob({ title: "T", instructions: "do", crewId, request: requestId, parent: parent?.id });
  await rt.finish(byId(job.workspaceId), "ok");
  await vi.waitFor(() => expect(job.status).toBe("review"));
  if (parent) {
    // The result starts a turn there.
    await vi.waitFor(() => expect(h().chat.isRunning(parent.id)).toBe(true));
    await rt.finish(parent, "noted");
  }
  return job;
};

const agents = {
  new: (from: Workspace, opts: Opts = {}) => open({ creator: from.id, parent: from.id, prompt: "go", ...opts }),
  add: (from: Workspace, crewId: string, requestId?: string) =>
    h().addJob({ title: "N", instructions: "x", crewId, request: requestId, parent: from.id, parentImplicit: true, fromWorkspace: from.id }),
  start: (from: Workspace, jobId: string) => h().startWaitingJob(jobId, false, from.id),
  sendBack: (from: Workspace, jobId: string) => h().reviewJob(jobId, "send_back", "fix", from.id),
  send: (from: Workspace, to: Workspace) => h().sendMessage(to.id, "hello", { fromWorkspace: from.id }),
};

/** Refused with `contact`, and nothing at all changed. */
const refused = async (call: () => Promise<unknown>, ...contact: string[]): Promise<void> => {
  const state = () => {
    const { workspaces, jobs, requests } = h().store.getState();
    return JSON.stringify({ workspaces, jobs, requests, turns: rt.turns.length });
  };
  const before = state();
  const error = await call().then(() => undefined, (err: Error) => err);
  expect(error?.message).toContain("Nothing was started or sent.");
  for (const text of contact) expect(error?.message).toContain(text);
  expect(state()).toBe(before);
};

beforeEach(async () => {
  rt = await JobRuntime.start(NakhodaHarness, "chat");
  await h().templates.save("personal-assistant", { name: "Personal Assistant", engine: "claude", skills: [], body: "Help." }, { create: true });
  boss = await open({ name: "boss", templateSlug: "orchestrator" });
  coder = await member("Coder", "implementer");
  assistant = await member("Pia", "personal-assistant");
  expect(h().orchestrator()?.id).toBe(boss.id);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rt.close();
});

describe("the pinned Orchestrator", () => {
  it("opens and messages Leads, and works with the personal assistant", async () => {
    const id = request("A");
    const l = await agents.new(boss, { templateSlug: "lead", request: id });
    await rt.finish(l, "ok");
    await agents.send(boss, l);
    expect(rt.turnsOf(l)).toHaveLength(2);

    const job = await agents.add(boss, assistant.id, request("Mail"));
    expect(job.status).toBe("in_progress");
    const pia = byId(job.workspaceId);
    await rt.finish(pia, "ok");
    await vi.waitFor(() => expect(job.status).toBe("review"));
    await agents.sendBack(boss, job.id);
    await rt.finish(pia, "ok");
    await agents.send(boss, pia);
    job.status = "failed";
    await rt.finish(pia, "ok");
    await agents.start(boss, job.id);
    expect(job.status).toBe("in_progress");
  });

  it("is sent to the open Lead of the request for crew work", async () => {
    const id = request("A");
    const job = await reviewed(coder.id, id);
    const l = await lead("Lead: A", id);
    const contact = `Lead: A: nakhoda send ${l.id} "<message>"`;
    const other = await member("Other");
    await refused(() => agents.new(boss, { templateSlug: "reviewer", request: id }), contact);
    await refused(() => agents.new(boss, { request: id }), contact);
    await refused(() => agents.add(boss, other.id, id), contact);
    await refused(() => agents.sendBack(boss, job.id), contact);
    await refused(() => agents.send(boss, byId(job.workspaceId)), contact);
    job.status = "failed";
    await refused(() => agents.start(boss, job.id), contact);
  });

  it("is told to open a Lead when the request has none, or only one that is gone", async () => {
    const id = request("A");
    const job = await reviewed(coder.id, id);
    const command = `nakhoda new --template lead --name "Lead: <title>" --cwd <repo> --space <space> --request ${id} --outlive-parent`;
    await refused(() => agents.sendBack(boss, job.id), command, "Leave --space out when no space holds the repo");
    const l = await lead("gone", id);
    l.agentExited = true;
    await refused(() => agents.sendBack(boss, job.id), command);
    const lost = await lead("lost", id, { backend: "tmux" });
    await refused(() => agents.sendBack(boss, job.id), `nakhoda send ${lost.id}`);
    h().hierarchy.observeTmuxLiveness(new Set());
    await refused(() => agents.sendBack(boss, job.id), command);
    h().requests.close(id, "done");
    await refused(() => agents.sendBack(boss, job.id), 'nakhoda request new "<title>", then nakhoda new --template lead', "--request <request-id>");
  });

  it("stays limited when it was adopted earlier", async () => {
    // Its parent closed, which leaves the mark.
    boss.adopted = true;
    const id = request("A");
    await refused(() => agents.add(boss, coder.id, id), "Open a Lead");
  });

  it("cannot hide behind another parent or none", async () => {
    await refused(() => h().addJob({ title: "N", instructions: "", crewId: coder.id, fromWorkspace: boss.id }), "Open a Lead");
    await refused(() => open({ creator: boss.id, templateSlug: "implementer" }), "Open a Lead");
  });
});

describe("a Lead", () => {
  it("runs the crew and role agents of its request, and messages its parent", async () => {
    const id = request("A");
    const l = await lead("Lead: A", id);
    const role = await agents.new(l, { templateSlug: "reviewer" });
    expect(role).toMatchObject({ parentId: l.id, requestId: id });
    await rt.finish(role, "ok");
    await agents.send(l, role);
    const job = await agents.add(l, coder.id);
    expect(job).toMatchObject({ status: "in_progress", parentId: l.id, requestId: id });
    await rt.finish(byId(job.workspaceId), "ok");
    await vi.waitFor(() => expect(job.status).toBe("review"));
    await agents.sendBack(l, job.id);
    await rt.finish(byId(job.workspaceId), "ok");
    await agents.send(l, byId(job.workspaceId));
    await rt.finish(byId(job.workspaceId), "ok");
    job.status = "failed";
    await agents.start(l, job.id);
    expect(job.status).toBe("in_progress");
    await agents.send(l, boss);
    expect(rt.turnsOf(boss)).toHaveLength(1);
  });

  it("does not reach another Lead, its crew or the personal assistant", async () => {
    const [a, b] = [request("A"), request("B")];
    const la = await lead("Lead: A", a);
    const lb = await lead("Lead: B", b);
    const job = await reviewed(coder.id, b, lb);
    const helper = await open({ templateSlug: "reviewer", parent: lb.id });
    const pia = await open({ crewId: assistant.id });
    const parent = 'boss: nakhoda report "<message>"';
    const ledBy = `Lead: B (${lb.id})`;
    await refused(() => agents.new(la, { templateSlug: "lead" }), parent);
    await refused(() => agents.new(la, { templateSlug: "personal-assistant" }), parent);
    await refused(() => agents.new(la), "job add", parent);
    await refused(() => agents.new(la, { templateSlug: "reviewer", request: b }), ledBy, parent);
    await refused(() => agents.new(la, { templateSlug: "reviewer", parent: lb.id }), ledBy, parent);
    await refused(() => agents.add(la, assistant.id), parent);
    await refused(() => agents.add(la, coder.id, b), ledBy, parent);
    await refused(() => agents.sendBack(la, job.id), ledBy, parent);
    await refused(() => agents.send(la, lb), parent);
    await refused(() => agents.send(la, pia), parent);
    await refused(() => agents.send(la, byId(job.workspaceId)), ledBy, parent);
    await refused(() => agents.send(la, helper), ledBy, parent);
    job.status = "failed";
    await refused(() => agents.start(la, job.id), ledBy, parent);
  });

  it("works on a later request that no other Lead leads, which then counts as its own", async () => {
    const l = await lead("Lead: A", request("A"));
    const later = request("Later");
    expect((await agents.add(l, coder.id, later)).requestId).toBe(later);
    const other = await lead("Lead: C", request("C"));
    const second = await member("Second", "reviewer");
    await refused(() => agents.add(other, second.id, later), `Lead: A (${l.id})`);
    await refused(() => agents.add(boss, second.id, later), `nakhoda send ${l.id}`);
    // One opened for it goes before one that only has work in it.
    const own = await lead("Lead: Later", later);
    expect((await agents.add(own, second.id)).requestId).toBe(later);
    await refused(() => agents.add(l, second.id, later), `Lead: Later (${own.id})`);
  });

  it("takes over a request with crew jobs by send-back and start, and their sessions move under it", async () => {
    const id = request("A");
    const old = await lead("old", id);
    const one = await reviewed(coder.id, id, old);
    const two = await reviewed((await member("Two", "reviewer")).id, id, boss);
    const next = await lead("next", id);
    await agents.sendBack(next, one.id);
    expect(one.parentId).toBe(next.id);
    expect(byId(one.workspaceId).parentId).toBe(next.id);
    two.status = "failed";
    await agents.start(next, two.id);
    expect(two.parentId).toBe(next.id);
    expect(byId(two.workspaceId).parentId).toBe(next.id);
  });

  it("starts a job that waited for a cap, which the Orchestrator may not", async () => {
    const id = request("A");
    vi.mocked(h().ops.readAccountGuard).mockResolvedValueOnce({
      accounts: { default: { h5: 99, d7: 99, cap: 90, h5Reset: null, d7Reset: null, updated: Date.now() / 1000 } },
      activeAccount: "default",
      availableAccounts: [],
      migrationAvailable: false,
      defaultAccount: "default",
    });
    const job = await h().addJob({ title: "T", instructions: "x", crewId: coder.id, request: id, parent: boss.id });
    expect(job).toMatchObject({ status: "todo", waitingReason: expect.stringContaining("over cap") as string });
    const l = await lead("Lead: A", id);
    await refused(() => agents.start(boss, job.id), `nakhoda send ${l.id}`);
    await agents.start(l, job.id);
    expect(job).toMatchObject({ status: "in_progress", parentId: l.id });
  });

  it("counts as one also as a crew member with a job, which the Orchestrator reaches through that job", async () => {
    const lea = await member("Lea", "lead");
    const id = request("A");
    const job = await agents.add(boss, lea.id, id);
    const l = byId(job.workspaceId);
    expect((await agents.add(l, coder.id)).parentId).toBe(l.id);
    await refused(() => agents.add(l, assistant.id), "nakhoda report");
    const other = await member("Other");
    const contact = `nakhoda job send-back ${job.id} "<message>"`;
    await refused(() => agents.add(boss, other.id, id), contact);
    await rt.finish(l, "ok");
    await vi.waitFor(() => expect(job.status).toBe("review"));
    await vi.waitFor(() => expect(h().chat.isRunning(boss.id)).toBe(true));
    await rt.finish(boss, "noted");
    await h().settler.sendBack(id, "Rename it");
    expect(rt.turnsOf(boss).at(-1)?.prompt).toContain(contact);
  });

  it("on a job of one request is named by its workspace for another request it has work in", async () => {
    const own = await agents.add(boss, (await member("Lea", "lead")).id, request("A"));
    const l = byId(own.workspaceId);
    const later = request("Later");
    await agents.add(l, coder.id, later);
    const contact = `nakhoda send ${l.id} "<message>"`;
    const other = await member("Other");
    await refused(() => agents.add(boss, other.id, later), contact);
    await h().settler.sendBack(later, "Rename it");
    const hint = rt.turnsOf(boss).at(-1)?.prompt;
    expect(hint).toContain(contact);
    expect(hint).toContain('on its note "status: done"');
  });

  it("that only has work in a later request gets the user's feedback on it", async () => {
    const l = await lead("Lead: A", request("A"));
    const later = request("Later");
    await agents.add(l, coder.id, later);
    await h().settler.sendBack(later, "Rename it");
    expect(rt.turnsOf(boss).at(-1)?.prompt).toContain(`Lead: A: nakhoda send ${l.id} "<message>"`);
  });

  it("is not limited while adopted, nor is the personal assistant, but still leads its request", async () => {
    const id = request("A");
    const mine = await open({ name: "mine", templateSlug: "lead" });
    const pia = await open({ crewId: assistant.id });
    h().adoptWorkspaces({ workspaces: [mine.id], parent: boss.id, request: id });
    h().adoptWorkspaces({ workspaces: [pia.id], parent: boss.id });
    const l = await lead("Lead: B", request("B"));
    const job = await reviewed(coder.id, undefined, l);
    const me = byId(job.workspaceId);
    vi.spyOn(h().hierarchy, "report").mockResolvedValue({ parentId: l.id, queued: false });
    for (const ws of [mine, pia]) {
      await agents.send(ws, l);
      await rt.finish(l, "ok");
      await agents.sendBack(ws, job.id);
      await rt.finish(me, "ok");
      await vi.waitFor(() => expect(job.status).toBe("review"));
      for (const from of [l, me]) {
        await agents.send(from, ws);
        await rt.finish(ws, "ok");
      }
      expect(await h().buildAgentContext(ws)).toContain("Sub-agents:");
    }
    const other = await member("Other");
    await refused(() => agents.add(boss, other.id, id), `nakhoda send ${mine.id}`);
    await refused(() => agents.add(l, other.id, id), `mine (${mine.id})`);
    h().releaseWorkspace(mine.id);
    h().releaseWorkspace(pia.id);
    for (const ws of [mine, pia]) await refused(() => agents.send(ws, l));
  });
});

describe("another crew member", () => {
  it("messages only its parent and starts nothing", async () => {
    const id = request("A");
    const l = await lead("Lead: A", id);
    const job = await reviewed(coder.id, id, l);
    const me = byId(job.workspaceId);
    const other = await reviewed((await member("Two", "reviewer")).id, id, l);
    const contact = 'Lead: A: nakhoda report "<message>"';
    const helper = await open({ templateSlug: "reviewer", parent: l.id });
    for (const from of [me, helper]) {
      await refused(() => agents.new(from), contact);
      await refused(() => agents.new(from, { templateSlug: "lead" }), contact);
      await refused(() => agents.add(from, coder.id), contact);
      await refused(() => agents.sendBack(from, other.id), contact);
      await refused(() => agents.send(from, boss), contact);
      await refused(() => agents.send(from, byId(other.workspaceId)), contact);
    }
    other.status = "failed";
    await refused(() => agents.start(me, other.id), contact);
    await agents.send(me, l);
    expect(rt.turnsOf(l).at(-1)?.prompt).toContain("hello");
    await expect(h().hierarchy.report(me.id, "done")).resolves.toMatchObject({ parentId: l.id });
  });

  it("messages who gave it the job when it could not open there", async () => {
    vi.stubEnv("NAKHODA_MAX_CHILDREN", "1");
    const l = await lead("Lead: A", request("A"));
    await open({ parent: l.id });
    const job = await agents.add(l, coder.id);
    const me = byId(job.workspaceId);
    expect([me.parentId, job.parentId]).toEqual([null, l.id]);
    await refused(() => agents.send(me, boss), `Tell your parent, Lead: A: nakhoda send ${l.id} "<message>"`);
    await agents.send(me, l);
    expect(rt.turnsOf(l)).toHaveLength(1);
    // Taken over: the workspace has a parent, and the job another one.
    me.parentId = boss.id;
    await refused(() => agents.new(me), `nakhoda send ${l.id}`);
  });

  it("without a parent is told to use its reply", async () => {
    const job = await reviewed(coder.id);
    await refused(() => agents.send(byId(job.workspaceId), boss), "put it in your reply");
  });

  it("is not told to start sub-agents", async () => {
    const job = await reviewed(coder.id);
    const pia = await open({ crewId: assistant.id });
    for (const [ws, contact] of [[byId(job.workspaceId), "your parent, or who gave you your job"], [pia, "the pinned Orchestrator"]] as const) {
      const context = await h().buildAgentContext(ws);
      expect(context).toContain(`You start no agents or jobs, and message only ${contact}.`);
      expect(context).not.toMatch(/Sub-agents:|orchestrate other agents|job add|nakhoda new/);
    }
    expect(await h().buildAgentContext(boss)).toMatch(/orchestrate other agents[^]*Sub-agents:/);
  });
});

describe("the personal assistant", () => {
  it("messages the pinned Orchestrator and starts nothing", async () => {
    const id = request("A");
    const l = await lead("Lead: A", id);
    const job = await reviewed(coder.id, id, l);
    const pia = await open({ crewId: assistant.id });
    const contact = `boss: nakhoda send ${boss.id} "<message>"`;
    await refused(() => agents.new(pia), contact);
    await refused(() => agents.new(pia, { templateSlug: "orchestrator" }), contact);
    await refused(() => agents.add(pia, coder.id), contact);
    await refused(() => agents.sendBack(pia, job.id), contact);
    await refused(() => agents.send(pia, l), contact);
    await refused(() => agents.send(pia, byId(job.workspaceId)), contact);
    job.status = "failed";
    await refused(() => agents.start(pia, job.id), contact);
    await agents.send(pia, boss);
    expect(rt.turnsOf(boss)).toHaveLength(1);
    await h().updateSettings({ orchestrator: null });
    await refused(() => agents.send(pia, l), "put it in your reply");
  });

  it("sends work items from its scheduled run", async () => {
    const sched = h().addSchedule({ name: "mail", cron: "0 8 * * *", prompt: "read", engine: "claude", cwd: rt.dir, targetCrewId: assistant.id });
    await h().triggerSchedule(sched.id);
    const run = byId(sched.runWorkspaceId);
    expect(rt.turnsOf(run)).toHaveLength(1);
    await agents.send(run, boss);
    expect(rt.turnsOf(boss)).toHaveLength(1);
    // A schedule is the user's own.
    const l = await lead("Lead: A");
    const aimed = h().addSchedule({ name: "nudge", cron: "0 8 * * *", prompt: "look", engine: "claude", cwd: rt.dir, targetWorkspaceId: l.id });
    await h().triggerSchedule(aimed.id);
    expect(rt.turnsOf(l)).toHaveLength(1);
  });
});

describe("the user", () => {
  it("starts and messages everything, also from a plain shell", async () => {
    const id = request("A");
    const l = await lead("Lead: A", id);
    const shell = await h().createWorkspace({ engine: "shell", cwd: rt.dir });
    let n = 0;
    for (const from of [undefined, "ws-unknown", shell.id]) {
      const job = await h().addJob({ title: "T", instructions: "x", crewId: (await member(`M${n++}`, "implementer")).id, request: id, fromWorkspace: from });
      const ws = byId(job.workspaceId);
      await rt.finish(ws, "ok");
      await vi.waitFor(() => expect(job.status).toBe("review"));
      await h().reviewJob(job.id, "send_back", "fix", from);
      await rt.finish(ws, "ok");
      job.status = "failed";
      await h().startWaitingJob(job.id, false, from);
      await rt.finish(ws, "ok");
      await h().sendMessage(ws.id, "hi", { fromWorkspace: from });
      await h().sendMessage(l.id, "hi", { fromWorkspace: from });
      await rt.finish(l, "ok");
      if (from !== "ws-unknown") await open({ creator: from, templateSlug: "implementer" });
    }
  });

  it("types in a Lead's terminal whose agent exited, until a Claude is started there by hand", async () => {
    const id = request("A");
    const l = await lead("Lead: A", id);
    const pia = await open({ crewId: assistant.id });
    l.agentExited = true;
    await agents.send(l, pia);
    await rt.finish(pia, "ok");
    l.byHand = {};
    await refused(() => agents.send(l, pia), "nakhoda report");
  });

  it("has chats of their own that are not limited, as caller or target", async () => {
    const l = await lead("Lead: A", request("A"));
    const job = await reviewed(coder.id, undefined, l);
    // Its results would start turns of the Lead.
    vi.spyOn(h().hierarchy, "report").mockResolvedValue({ parentId: l.id, queued: false });
    const own = await open({ name: "own" });
    const adopted = await open({ name: "adopted" });
    h().adoptWorkspaces({ workspaces: [adopted.id], parent: boss.id });
    for (const ws of [own, adopted]) {
      for (const from of [boss, l, byId(job.workspaceId)]) {
        await agents.send(from, ws);
        await rt.finish(ws, "ok");
      }
      await agents.send(ws, l);
      await rt.finish(l, "ok");
      await agents.sendBack(ws, job.id);
      await rt.finish(byId(job.workspaceId), "ok");
      await vi.waitFor(() => expect(job.status).toBe("review"));
      const helper = await agents.new(ws, { prompt: undefined });
      await agents.send(helper, l);
      await rt.finish(l, "ok");
    }
  });
});

describe("with the refusal of a busy Lead", () => {
  it("a wrong target makes no promise, an allowed one does", async () => {
    const la = await lead("Lead: A", request("A"));
    const lb = await lead("Lead: B", request("B"));
    await h().sendMessage(lb.id, "plan");
    const promise = vi.spyOn(h().hierarchy, "noteRefused");
    await refused(() => agents.send(la, lb), "nakhoda report");
    expect(promise).not.toHaveBeenCalled();
    await expect(agents.send(boss, lb)).rejects.toThrow("you get a note when its turn has ended");
    expect(promise).toHaveBeenCalledTimes(1);
  });
});
