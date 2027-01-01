import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CrewJob, CrewMember, WorkRequest } from "@nakhoda/shared";
import type { MockChatRunner } from "./runtimeMocks.js";

vi.mock("../src/runtime/tmux.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/tmux.js")>()),
  TmuxBackend: (await import("./runtimeMocks.js")).MockTmuxBackend,
}));
vi.mock("../src/runtime/chatRunner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/chatRunner.js")>()),
  ChatRunner: (await import("./runtimeMocks.js")).MockChatRunner,
}));
vi.mock("../src/ops/index.js", async () => ({ OpsManager: (await import("./runtimeMocks.js")).MockOpsManager }));

const { startServer } = await import("../src/server.js");

const STORY = "Example story text.";

describe("crew story", { timeout: 30_000 }, () => {
  let tmp: string;
  let server: Awaited<ReturnType<typeof startServer>>;

  const start = async () => {
    server = await startServer({ host: "127.0.0.1", port: 0, dataDir: path.join(tmp, "data") });
  };
  const api = async <T>(method: string, pathname: string, body?: unknown): Promise<{ status: number; body: T }> => {
    const res = await fetch(`http://127.0.0.1:${(server.httpServer.address() as AddressInfo).port}${pathname}`, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: { authorization: `Bearer ${server.harness.store.getToken()}`, "content-type": "application/json" },
    });
    return { status: res.status, body: (await res.json()) as T };
  };
  /** The raw reply line, which is all that the `nakhoda` CLI gets. */
  const sock = (cmd: string, args: Record<string, unknown> = {}): Promise<string> =>
    new Promise((resolve, reject) => {
      const conn = net.createConnection(server.harness.store.socketPath);
      let buf = "";
      conn.on("error", reject);
      conn.on("connect", () => conn.write(`${JSON.stringify({ cmd, args })}\n`));
      conn.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        if (!buf.includes("\n")) return;
        conn.end();
        resolve(buf);
      });
    });
  const crewId = () => server.harness.store.getState().crew[0].id;
  const patch = (story: unknown) => api<CrewMember & { error?: string }>("PATCH", `/api/crew/${crewId()}`, { story });
  const listed = async () => (await api<CrewMember[]>("GET", "/api/crew")).body[0];

  beforeEach(async () => {
    vi.stubEnv("NAKHODA_TOKEN", "");
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-story-")));
    await start();
  });
  afterEach(async () => {
    await server.close();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it("is added, changed and removed, also across restarts", async () => {
    // A state file without the field is what the first start wrote.
    expect(await listed()).not.toHaveProperty("story");
    const restart = async () => {
      await server.close();
      await start();
    };
    expect((await patch(STORY)).body.story).toBe(STORY);
    await restart();
    expect((await listed()).story).toBe(STORY);
    await patch(`${STORY} <b>More.</b>`);
    await restart();
    expect((await listed()).story).toBe(`${STORY} <b>More.</b>`);
    await patch("");
    await restart();
    expect(await listed()).not.toHaveProperty("story");
  });

  it("refuses one that is too long or not a text, and keeps the old one", async () => {
    await patch(STORY);
    for (const [bad, error] of [["x".repeat(1001), "story must be at most 1000 characters"], [5, "story must be a text"]] as const) {
      const res = await patch(bad);
      expect(res.status).toBe(400);
      expect(res.body.error).toContain(error);
    }
    expect((await listed()).story).toBe(STORY);
    expect((await patch("x".repeat(1000))).status).toBe(200);
  });

  it("never reaches an agent", async () => {
    await patch(STORY);
    const { harness } = server;
    // Its background build adds and removes files while the data dir is read below.
    harness.store.getState().settings.projectMap = false;
    const request = (await api<WorkRequest>("POST", "/api/requests", { title: "A" })).body;
    const job = (await api<CrewJob>("POST", "/api/jobs", { title: "Build", instructions: "Do it", crewId: crewId(), cwd: tmp, request: request.id })).body;
    const onTmux = await harness.createWorkspace({ crewId: crewId(), engine: "claude", backend: "tmux", cwd: tmp });

    // Agent context and job instructions, as the agent got them.
    const turns = (harness.chat as unknown as MockChatRunner).turns;
    const turn = turns.find((t) => t.workspace.jobId === job.id);
    expect(turn?.prompt).toContain("Do it");
    expect(turn?.opts.systemPrompt).toContain("You are crew member");
    expect(JSON.stringify(turns)).not.toContain(STORY);
    expect(await harness.buildAgentContext(onTmux)).not.toContain(STORY);
    expect(JSON.stringify(vi.mocked(harness.tmux.createSession).mock.calls)).not.toContain(STORY);

    // `nakhoda crew`, and the other commands that return crew, job or request data.
    const crew = await sock("crew", { all: true });
    expect(crew).toContain(crewId());
    expect(crew).toContain(job.id);
    for (const reply of [crew, await sock("list"), await sock("request.show", { id: request.id }), await sock("request.list"), await sock("ops")]) {
      expect(reply).toContain('"ok":true');
      expect(reply).not.toContain(STORY);
    }

    // Every file but the state: crew memory, tmux context files, transcripts.
    await harness.store.flush();
    const data = path.join(tmp, "data");
    const files = (await fs.readdir(data, { recursive: true, withFileTypes: true })).filter((f) => f.isFile()).map((f) => path.join(f.parentPath, f.name));
    expect(files).toContain(harness.store.getState().crew[0].memoryPath);
    expect(files.some((f) => f.includes(`${path.sep}context${path.sep}`))).toBe(true);
    const holding: string[] = [];
    for (const f of files) if ((await fs.readFile(f, "utf8")).includes(STORY)) holding.push(path.relative(data, f));
    expect(holding).toEqual(["state.json"]);
  });
});
