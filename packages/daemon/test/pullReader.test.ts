import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PullReading, RequestLink, WorkRequest } from "@nakhoda/shared";
import { handleRequestRoute } from "../src/requestRoutes.js";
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
vi.mock("../src/claudeBackground.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/claudeBackground.js")>()),
  listAccountSessions: async () => ({ agents: [], interactive: [], running: new Set<string>() }),
}));

const { NakhodaHarness } = await import("../src/harness.js");
const { MAX_AT_ONCE, MIN_GAP_MS, PullReader } = await import("../src/github/pullReader.js");

type Pull = Omit<PullReading, "readAt">;
const settled = () => new Promise((resolve) => setImmediate(resolve));
const link = (n: number, over: Partial<RequestLink> = {}): RequestLink => ({ kind: "pr", ref: `acme/app#${n}`, url: `https://github.com/acme/app/pull/${n}`, ...over });

let now: number;
let lines: string[];
beforeEach(() => {
  now = Date.UTC(2027, 0, 2);
  vi.spyOn(Date, "now").mockImplementation(() => now);
  lines = [];
});
const warnings = () => lines.filter((line) => line.includes("pull_state_unread")).length;

describe("the reader", () => {
  const record = vi.fn();
  const fetch = vi.fn<(ref: { number: number }) => Promise<Pull>>();
  let reader: InstanceType<typeof PullReader>;
  beforeEach(() => {
    record.mockReset();
    fetch.mockReset().mockResolvedValue({ state: "open", ci: "pass" });
    reader = new PullReader(record);
    reader.fetch = fetch;
    vi.spyOn(process.stderr, "write").mockImplementation((line) => lines.push(String(line)) > 0);
  });

  it("asks once a minute per PR, however often and by whomever it is wanted", async () => {
    reader.want([link(7), link(7), link(7, { ref: "Acme/App#7", url: "https://github.com/Acme/App/pull/7" })]);
    reader.want([link(7)]);
    await settled();
    now += MIN_GAP_MS - 1;
    reader.want([link(7)]);
    await settled();
    expect(fetch).toHaveBeenCalledTimes(1);
    now += 1;
    reader.want([link(7)]);
    await settled();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("counts a read by a watch or the side panel, and never asks about a merged one or another link", async () => {
    reader.want([
      link(1, { pull: { state: "open", readAt: now - 1000 } }),
      link(2, { pull: { state: "merged", readAt: 0 } }),
      { kind: "branch", ref: "feat/x" },
      { kind: "issue", ref: "acme/app#3", url: "https://github.com/acme/app/issues/3" },
    ]);
    await settled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reads a few at the same time, and all in the end", async () => {
    const open: Array<(pull: Pull) => void> = [];
    fetch.mockImplementation(() => new Promise((resolve) => open.push(resolve)));
    reader.want(Array.from({ length: 10 }, (_, i) => link(i + 1)));
    expect(open).toHaveLength(MAX_AT_ONCE);
    for (let i = 0; i < 10; i++) {
      open[i]({ state: "open" });
      await settled();
      expect(open.length - i - 1).toBeLessThanOrEqual(MAX_AT_ONCE);
    }
    expect(record).toHaveBeenCalledTimes(10);
  });

  it("logs a failure once, for all that fail alike, and again only after it worked", async () => {
    fetch.mockRejectedValue(new Error("offline"));
    for (let i = 0; i < 3; i++) {
      reader.want([link(1), link(2), link(3)]);
      await settled();
      now += MIN_GAP_MS;
    }
    expect([fetch.mock.calls.length, warnings(), record.mock.calls.length]).toEqual([9, 1, 0]);
    fetch.mockResolvedValue({ state: "open" });
    reader.want([link(1), link(2), link(3)]);
    await settled();
    now += MIN_GAP_MS;
    fetch.mockRejectedValue(new Error("offline"));
    reader.want([link(1)]);
    await settled();
    expect(warnings()).toBe(2);
  });

  it("starts and records nothing after the daemon stopped", async () => {
    reader.want([link(1)]);
    reader.stop();
    reader.want([link(2)]);
    await settled();
    expect([fetch.mock.calls.length, record.mock.calls.length]).toEqual([1, 0]);
  });
});

describe("what makes the daemon read", () => {
  let rt: JobRuntime;
  let goal: WorkRequest;
  let piece: WorkRequest;
  const read = vi.fn<(ref: { number: number }) => Promise<Pull>>();
  const numbers = () => read.mock.calls.map(([ref]) => ref.number).sort((a, b) => a - b);
  const opened = (id: string) => handleRequestRoute(rt.harness, "POST", new URL(`http://x/api/requests/${id}/opened`), async () => ({}));
  beforeEach(async () => {
    read.mockReset().mockResolvedValue({ state: "open", ci: "pending" });
    rt = await JobRuntime.start(NakhodaHarness, "chat");
    rt.harness.pulls.fetch = read;
    goal = rt.harness.requests.create({ title: "goal" });
    piece = rt.harness.requests.create({ title: "part", parentRequestId: goal.id });
  });
  afterEach(() => rt.close());
  /** The next daemon on the same folder. */
  const reload = async (): Promise<void> => {
    rt.harness.stop();
    await rt.harness.store.flush();
    const next = new NakhodaHarness({ dataDir: rt.dir, serverUrl: "http://127.0.0.1:0" });
    await next.init();
    next.pulls.fetch = read;
    (rt as { harness: typeof next }).harness = next;
    const { requests } = next.store.getState();
    [goal, piece] = [goal, piece].map(({ id }) => requests.find((r) => r.id === id)!);
  };

  it("a new link, which does not wait for it", async () => {
    read.mockReturnValue(new Promise(() => undefined));
    rt.harness.requests.link(piece.id, "pr:acme/app#7");
    expect(piece.links).toEqual([link(7)]);
    rt.harness.requests.link(piece.id, "pr:acme/app#7");
    rt.harness.requests.link(piece.id, "branch:feat/x");
    expect(numbers()).toEqual([7]);
  });

  it("an opened card or page, for all parts of the goal; reading the goal again does not", async () => {
    rt.harness.requests.link(goal.id, "pr:acme/app#1");
    rt.harness.requests.link(piece.id, "pr:acme/app#2");
    await settled();
    now += MIN_GAP_MS;
    rt.harness.goals.page(goal.id);
    rt.harness.requests.detail(piece.id);
    await settled();
    expect(numbers()).toEqual([1, 2]);
    await expect(opened(piece.id)).resolves.toMatchObject({ status: 202 });
    await opened(goal.id);
    await settled();
    expect(numbers()).toEqual([1, 1, 2, 2]);
    await expect(opened("req-none")).resolves.toMatchObject({ status: 202 });
  });

  it("the end of a round, for its own request", async () => {
    rt.harness.requests.link(goal.id, "pr:acme/app#1");
    const { id: crewId } = await rt.harness.hireCrew({ name: "Rina", engine: "claude" });
    const job = await rt.harness.addJob({ title: "T", instructions: "I", crewId, cwd: rt.dir, request: piece.id });
    rt.harness.requests.link(piece.id, "pr:acme/app#2");
    await settled();
    now += MIN_GAP_MS;
    read.mockResolvedValue({ state: "merged", ci: "pass" });
    await rt.finish(rt.harness.store.getState().workspaces.find((w) => w.jobId === job.id)!, "done");
    await settled();
    expect(numbers()).toEqual([1, 2, 2]);
    expect(piece.links[0].pull).toEqual({ state: "merged", ci: "pass", readAt: now });
  });

  it("keeps the old state and its time when a read fails", async () => {
    rt.harness.requests.link(goal.id, "pr:acme/app#1");
    await settled();
    const before = goal.links[0].pull;
    expect(before).toMatchObject({ state: "open", ci: "pending", readAt: now });
    now += MIN_GAP_MS;
    read.mockRejectedValue(new Error("offline"));
    await opened(goal.id);
    await settled();
    expect(read).toHaveBeenCalledTimes(2);
    expect(goal.links[0].pull).toEqual(before);
  });

  it("does not replace what was read while a slow one was on its way", async () => {
    let answer: (pull: Pull) => void = () => undefined;
    read.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    rt.harness.requests.link(goal.id, "pr:acme/app#1");
    now += 2000;
    rt.harness.requests.recordPull({ owner: "acme", repo: "app", number: 1 }, { state: "closed" }, now);
    now += 2000;
    answer({ state: "open", ci: "fail" });
    await settled();
    expect(goal.links[0].pull).toEqual({ state: "closed", readAt: now - 2000, ci: "fail", ciReadAt: now - 4000 });
  });

  it("treats a number with leading zeros as the same PR, also one that is stored already", async () => {
    read.mockResolvedValue({ state: "merged", ci: "pass" });
    const old = (n: string): RequestLink => link(7, { ref: `acme/app#${n}`, url: `https://github.com/acme/app/pull/${n}` });
    goal.links = [old("007"), { kind: "branch", ref: "feat/x" }, { kind: "branch", ref: "Feat/x" }, link(7), old("07")];
    piece.links = [old("0007"), old("07")];
    await reload();
    expect([goal.links.map((l) => l.ref), piece.links]).toEqual([["feat/x", "Feat/x", "acme/app#7"], [link(7)]]);
    await opened(piece.id);
    await settled();
    expect([piece.links[0].pull?.state, goal.links[2].pull?.state]).toEqual(["merged", "merged"]);
    now += MIN_GAP_MS;
    await opened(goal.id);
    rt.harness.requests.link(piece.id, "pr:acme/app#007");
    await settled();
    expect(piece.links).toHaveLength(1);
    expect(read).toHaveBeenCalledOnce();
  });

  it("gives a second link what the first one knows, also once it is merged and never read again", async () => {
    read.mockResolvedValue({ state: "merged", ci: "pass" });
    rt.harness.requests.link(goal.id, "pr:acme/app#1");
    await settled();
    now += MIN_GAP_MS;
    rt.harness.requests.link(piece.id, "pr:Acme/app#1");
    await settled();
    expect(read).toHaveBeenCalledTimes(1);
    expect(piece.links[0].pull).toMatchObject({ state: "merged" });
  });
});
