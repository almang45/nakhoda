import fs from "node:fs/promises";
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

describe("nakhoda new --crew", () => {
  let rt: Runtime;
  let boss: Workspace;
  let lea: CrewMember;
  let coder: CrewMember;

  const h = () => rt.harness;
  const state = () => h().store.getState();
  const hire = (name: string, templateSlug?: string, over: Partial<Parameters<InstanceType<typeof NakhodaHarness>["hireCrew"]>[0]> = {}) =>
    h().hireCrew({ name, engine: "claude", templateSlug, defaultCwd: rt.dir, ...over });
  const open = (opts: Opts = {}) => h().createWorkspace({ cwd: rt.dir, ...opts });
  /** As the socket command does for an agent. */
  const from = (asker: Workspace, member: CrewMember, opts: Opts = {}) => open({ creator: asker.id, parent: asker.id, crewId: member.id, ...opts });
  const refused = async (call: () => Promise<unknown>, why: string | RegExp) => {
    const before = JSON.stringify(state().workspaces);
    const sessions = vi.mocked(h().tmux.createSession).mock.calls.length;
    await expect(call()).rejects.toThrow(why);
    expect(JSON.stringify(state().workspaces)).toBe(before);
    expect(h().tmux.createSession).toHaveBeenCalledTimes(sessions);
  };

  beforeEach(async () => {
    vi.stubEnv("NAKHODA_MAX_CHILDREN", undefined);
    rt = await JobRuntime.start(NakhodaHarness, "chat");
    boss = await open({ name: "boss", templateSlug: "orchestrator" });
    lea = await hire("Lea", "lead", { personality: { verbosity: 2, formality: 3, warmth: 5, directness: 4, humor: 1 } });
    coder = await hire("Coder", "implementer");
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rt.close();
  });

  it("opens the member as a child with its name, role, personality and memory", async () => {
    await fs.writeFile(lea.memoryPath, "Prefers short lists.");
    const ws = await from(boss, lea);
    expect(ws).toMatchObject({ crewId: lea.id, name: "Lea", parentId: boss.id, engine: "claude", backend: "tmux" });
    expect(ws.jobId).toBeUndefined();
    const context = await h().buildAgentContext(ws);
    for (const text of ["You are crew member Lea", "warmth=5", "Prefers short lists.", (await h().templates.require("lead")).body.trim().slice(0, 60)]) expect(context).toContain(text);
    expect((await from(boss, lea, { name: "Lead: A" })).name).toBe("Lead: A");
  });

  it("adds the end of the id to the name of a member that is already open, also when both open at once", async () => {
    const names = async (...opens: Promise<Workspace>[]) => (await Promise.all(opens)).map((w) => w.name.replace(w.id.slice(-4), "<id>"));
    // On tmux, so that both wait for their terminal.
    expect(await names(from(boss, lea), from(boss, lea))).toEqual(["Lea", "Lea-<id>"]);
    expect(await names(from(boss, lea), from(boss, lea, { name: "Lea" }))).toEqual(["Lea-<id>", "Lea"]);
    await open({ name: "CODER" });
    expect(await names(open({ crewId: coder.id }))).toEqual(["Coder-<id>"]);
  });

  it("gives the plain name again after a launch that failed", async () => {
    vi.mocked(h().tmux.createSession).mockRejectedValueOnce(new Error("no tmux"));
    await expect(from(boss, lea)).rejects.toThrow("no tmux");
    expect((await from(boss, lea)).name).toBe("Lea");
  });

  it("takes tmux for a Lead only; others follow childrenBackend, and explicit choices win", async () => {
    expect((await open({ crewId: coder.id, parent: boss.id })).backend).toBe("chat");
    state().settings.childrenBackend = "tmux";
    expect((await open({ crewId: coder.id, parent: boss.id })).backend).toBe("tmux");
    expect((await from(boss, lea, { backend: "chat" })).backend).toBe("chat");
    expect((await from(boss, lea, { engine: "agy" })).engine).toBe("agy");
  });

  it("follows the routing rule", async () => {
    const pa = await h().templates.save("personal-assistant", { name: "Personal Assistant", engine: "claude", skills: [], body: "Help." }, { create: true });
    expect((await from(boss, await hire("Pia", pa.slug))).name).toBe("Pia");
    await refused(() => from(boss, coder), "The Orchestrator starts and messages only Leads");
    const request = h().requests.create({ title: "A", fromWorkspace: boss.id }).id;
    const lead = await from(boss, lea, { request });
    const child = await from(lead, coder);
    expect(child).toMatchObject({ parentId: lead.id, requestId: request });
    const plain = await hire("Plain");
    expect(await from(lead, plain)).toMatchObject({ parentId: lead.id, crewId: plain.id });
    await refused(() => from(boss, plain), "The Orchestrator starts and messages only Leads");
    await refused(() => from(lead, lea), "A Lead starts and messages only the crew members");
    const other = await from(boss, lea, { request: h().requests.create({ title: "B", fromWorkspace: boss.id }).id });
    await refused(() => from(other, coder, { request }), "That work is led by");
    await refused(() => from(child, coder), "A crew member starts no agents or jobs");
    expect((await open({ crewId: lea.id, parent: lead.id })).parentId).toBe(lead.id);
  });

  it("counts toward the child limit", async () => {
    vi.stubEnv("NAKHODA_MAX_CHILDREN", "1");
    await from(boss, lea);
    await refused(() => from(boss, lea), /already has 1 children/);
  });

  it("gives an agent with limits another member only as job add does: on that member's engines", async () => {
    const limited = await hire("Nova", "lead", { disallowedTools: ["WebSearch"] });
    const free = await hire("Free", "implementer", { engines: ["claude:one", "claude:two"], env: { REGION: "x1" } });
    const asker = await from(boss, limited);
    for (const engine of ["shell", "agy"] as const) await refused(() => from(asker, free, { engine }), /limits of Nova, so it can open Free only on that member's engines \(claude:one, claude:two\), not on (shell|agy)\. Leave --engine out/);
    const ws = await from(asker, free, { engine: "claude:two" });
    expect(ws).toMatchObject({ crewId: free.id, engine: "claude:two" });
    expect(ws.launchCrewId).toBeUndefined();
    expect((await from(asker, free)).engine).toBe("claude:one");
    // The user, and an agent without limits, may choose any engine.
    expect((await open({ crewId: free.id, engine: "agy", parent: asker.id })).engine).toBe("agy");
    expect((await from(await from(boss, lea), free, { engine: "agy" })).engine).toBe("agy");
  });

  it("pins no second Orchestrator, nor a first one", async () => {
    const orla = await hire("Orla", "orchestrator");
    await refused(() => from(boss, orla), "The Orchestrator starts and messages only Leads");
    const ws = await open({ crewId: orla.id });
    expect(ws.backend).toBe("chat");
    expect(h().orchestrator()?.id).toBe(boss.id);
    state().settings.orchestrator = undefined;
    await open({ crewId: orla.id });
    expect(h().orchestrator()).toBeNull();
    // Its member takes no jobs, but the user can open one more chat of it.
    const pinned = await h().startOrchestrator(orla.id);
    await open({ crewId: orla.id });
    expect(h().orchestrator()?.id).toBe(pinned.id);
  });
});
