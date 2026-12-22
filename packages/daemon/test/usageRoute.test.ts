import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UsageReport } from "@nakhoda/shared";
import type { MockChatRunner } from "./runtimeMocks.js";

vi.mock("../src/runtime/tmux.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/tmux.js")>()),
  TmuxBackend: (await import("./runtimeMocks.js")).MockTmuxBackend,
}));
vi.mock("../src/runtime/chatRunner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/chatRunner.js")>()),
  ChatRunner: (await import("./runtimeMocks.js")).MockChatRunner,
}));
vi.mock("../src/ops/index.js", async () => ({
  OpsManager: (await import("./runtimeMocks.js")).MockOpsManager,
}));

const { startServer } = await import("../src/server.js");

describe("GET /api/usage", () => {
  let dir: string;
  let server: Awaited<ReturnType<typeof startServer>>;
  let baseUrl: string;

  const get = (query = "", token = server.harness.store.getToken()) =>
    fetch(`${baseUrl}/api/usage${query}`, { headers: { authorization: `Bearer ${token}` } });

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-srv-usage-"));
    server = await startServer({ host: "127.0.0.1", port: 0, dataDir: dir });
    baseUrl = `http://127.0.0.1:${(server.httpServer.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await server.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("totals match the sum of a chat's result events", async () => {
    const chat = server.harness.chat as unknown as MockChatRunner;
    const ws = await server.harness.createWorkspace({ engine: "claude", backend: "chat" });
    const results = [
      { model: "claude-opus-5-5", inputTokens: 12, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 9000, costUsd: 0.051 },
      { model: "claude-opus-5-5", inputTokens: 4, outputTokens: 120, cacheReadTokens: 9000, cacheWriteTokens: 150, costUsd: 0.0049 },
    ];
    for (const [i, r] of results.entries()) {
      await server.harness.sendMessage(ws.id, `turn ${i}`);
      await vi.waitFor(() => expect(chat.turns).toHaveLength(i + 1));
      chat.turns[i].cb.onUsage?.(r);
      chat.turns[i].cb.onComplete("ok");
    }
    await vi.waitFor(async () => expect((await server.harness.usage.read(0, Date.now() + 1)).length).toBe(2));

    const res = await get();
    expect(res.status).toBe(200);
    const report = (await res.json()) as UsageReport;
    const sum = (k: keyof (typeof results)[number]) => results.reduce((n, r) => n + (r[k] as number), 0);
    expect(report.used).toMatchObject({
      turns: 2,
      inputTokens: sum("inputTokens"),
      outputTokens: sum("outputTokens"),
      cacheReadTokens: sum("cacheReadTokens"),
      cacheWriteTokens: sum("cacheWriteTokens"),
      unpricedTurns: 0,
    });
    expect(report.used.costUsd).toBeCloseTo(sum("costUsd"));
    expect(report.byEngine.claude.turns).toBe(2);
    expect(report.bareCliUsd).toBeCloseTo(sum("costUsd"));
  });

  it("labels the jobs and crews in the report, leaving out deleted and unused ones", async () => {
    const { harness } = server;
    const crew = await harness.hireCrew({ name: "Reviewer", role: "Reviews", engine: "claude", defaultCwd: dir });
    const job = await harness.addJob({ title: "Fix login", instructions: "x", crewId: crew.id, autoStart: false });
    await harness.addJob({ title: "No turns yet", instructions: "x", crewId: crew.id, autoStart: false });
    const turn = { ts: Date.now() - 1000, kind: "turn" as const, workspaceId: "ws-1", engine: "claude" as const, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 1 };
    await harness.usage.append({ ...turn, crewId: crew.id, jobId: job.id });
    await harness.usage.append({ ...turn, crewId: "crew-gone", jobId: "job-gone" });

    const report = (await (await get()).json()) as UsageReport;
    expect(Object.keys(report.byJob).sort()).toEqual([job.id, "job-gone"].sort());
    expect(report.labels).toEqual({ jobs: { [job.id]: "Fix login" }, crews: { [crew.id]: "Reviewer" } });

    job.status = "done";
    harness.archiveJobs([job.id]);
    expect(((await (await get()).json()) as UsageReport).labels?.jobs).toEqual({ [job.id]: "Fix login" });
  });

  it("rejects a bad range and a missing token", async () => {
    expect((await get("?from=yesterday")).status).toBe(400);
    expect((await get("?from=2026-02-01&to=2026-01-01")).status).toBe(400);
    expect((await get("", "x".repeat(40))).status).toBe(401);
  });
});
