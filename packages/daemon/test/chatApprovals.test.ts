import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PendingApproval, Workspace } from "@nakhoda/shared";
import { ApprovalBroker } from "../src/agentStatus/approvals.js";
import { describeChatRequest, permissionReply, validateDecisionExtras } from "../src/agentStatus/chatApprovals.js";
import { type AgentStatusDeps, AgentStatusService } from "../src/agentStatus/statusService.js";
import { PROMPT_WITHDRAWN } from "../src/runtime/chatRunner.js";
import { ValidationError } from "../src/runtime/engines.js";

const TIMEOUT_MS = 10_000;

const ask = {
  questions: [
    {
      question: "Which color?",
      header: "Color",
      options: [
        { label: "Red", description: "warm" },
        { label: "Blue", description: "cool" },
      ],
      multiSelect: false,
    },
  ],
};

function approval(overrides: Partial<PendingApproval>): PendingApproval {
  return { id: "ap-1", toolName: "Bash", inputSummary: "", createdAt: 0, expiresAt: 1, ...overrides };
}

describe("describeChatRequest", () => {
  it("turns AskUserQuestion into a question card with sanitized text", () => {
    const input = { questions: [{ ...ask.questions[0], question: "Which\u001b[31m color?" }] };
    expect(describeChatRequest("AskUserQuestion", input)).toEqual({
      kind: "question",
      toolName: "AskUserQuestion",
      inputSummary: "",
      questions: [{ ...ask.questions[0], question: "Which[31m color?" }],
    });
  });

  it("turns ExitPlanMode into a plan card", () => {
    expect(describeChatRequest("ExitPlanMode", { plan: "# Plan\n1. do it", planFilePath: "/x.md" })).toMatchObject({
      kind: "plan",
      plan: "# Plan\n1. do it",
    });
  });

  it("falls back to a permission card for malformed questions and other tools", () => {
    expect(describeChatRequest("AskUserQuestion", { questions: "nope" })).toMatchObject({ kind: "permission" });
    expect(describeChatRequest("Bash", { command: "ls -la" })).toEqual({
      kind: "permission",
      toolName: "Bash",
      inputSummary: "ls -la",
    });
  });
});

describe("validateDecisionExtras", () => {
  const question = approval({ kind: "question", toolName: "AskUserQuestion", questions: ask.questions });
  const plan = approval({ kind: "plan", toolName: "ExitPlanMode", plan: "p" });

  it("requires one answer per asked question", () => {
    expect(validateDecisionExtras(question, "allow", { answers: { "Which color?": "Blue" } })).toEqual({
      answers: { "Which color?": "Blue" },
    });
    expect(() => validateDecisionExtras(question, "allow", {})).toThrow(ValidationError);
    expect(() => validateDecisionExtras(question, "allow", { answers: { "Other?": "x" } })).toThrow(/not asked/);
    expect(() => validateDecisionExtras(question, "allow", { answers: { "Which color?": " " } })).toThrow(ValidationError);
    expect(() => validateDecisionExtras(question, "always", {})).toThrow(ValidationError);
    expect(validateDecisionExtras(question, "deny", {})).toEqual({});
  });

  it("keeps a question named __proto__ as a plain answer key", () => {
    const proto = approval({ kind: "question", questions: [{ question: "__proto__", header: "", options: [], multiSelect: false }] });
    const { answers } = validateDecisionExtras(proto, "allow", { answers: JSON.parse('{"__proto__":"yes"}') as unknown });
    expect(Object.getPrototypeOf(answers)).toBe(Object.prototype);
    expect(Object.keys(answers!)).toEqual(["__proto__"]);
  });

  it("takes a message only when a plan is sent back", () => {
    expect(validateDecisionExtras(plan, "deny", { message: " fewer steps " })).toEqual({ message: "fewer steps" });
    expect(validateDecisionExtras(plan, "allow", {})).toEqual({});
    expect(() => validateDecisionExtras(plan, "allow", { message: "x" })).toThrow(ValidationError);
    expect(() => validateDecisionExtras(approval({}), "allow", { answers: {} })).toThrow(ValidationError);
  });
});

describe("permissionReply", () => {
  const decided = (decision: "allow" | "always" | "deny", extras = {}) => ({ kind: "decided" as const, decision, ...extras });

  it("passes answers back as updated input", () => {
    expect(permissionReply("AskUserQuestion", ask, decided("allow", { answers: { "Which color?": "Red" } }))).toEqual({
      behavior: "allow",
      updatedInput: { ...ask, answers: { "Which color?": "Red" } },
    });
  });

  it("keys answers by Claude's own question text, not the sanitized one", () => {
    const long = `Pick one ${"x".repeat(1200)}`;
    const input = { questions: [{ question: long, header: "H", options: [{ label: "A" }, { label: "B" }], multiSelect: false }] };
    const shown = describeChatRequest("AskUserQuestion", input).questions![0].question;
    expect(shown).not.toBe(long);
    expect(permissionReply("AskUserQuestion", input, decided("allow", { answers: { [shown]: "A" } }))).toEqual({
      behavior: "allow",
      updatedInput: { ...input, answers: { [long]: "A" } },
    });
  });

  it("never forwards Claude's rule suggestions on Always allow", () => {
    expect(permissionReply("Bash", { command: "make" }, decided("always"))).toEqual({
      behavior: "allow",
      updatedInput: { command: "make" },
    });
  });

  it("sends a plan back with the user's reason, and denies on no answer", () => {
    expect(permissionReply("ExitPlanMode", {}, decided("deny", { message: "split step 2" }))).toEqual({
      behavior: "deny",
      message: "The user sent the plan back: split step 2",
    });
    expect(permissionReply("Bash", {}, { kind: "timeout" })).toMatchObject({ behavior: "deny" });
    expect(permissionReply("Bash", {}, decided("deny"))).toMatchObject({ behavior: "deny" });
  });
});

describe("AgentStatusService chat prompts", () => {
  let ws: Workspace;
  let workspaces: Workspace[];
  let publish: ReturnType<typeof vi.fn<AgentStatusDeps["publish"]>>;
  let service: AgentStatusService;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    ws = {
      id: "ws-0000cccc",
      name: "chat",
      engine: "claude",
      backend: "chat",
      cwd: "/tmp",
      status: "working",
      activity: "Running claude…",
      unread: 0,
      needsAttention: false,
      createdAt: 0,
      updatedAt: 0,
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
      messages: [],
    };
    workspaces = [ws];
    publish = vi.fn<AgentStatusDeps["publish"]>();
    service = new AgentStatusService(
      { findWorkspace: (id) => workspaces.find((w) => w.id === id), publish, notify: vi.fn() },
      new ApprovalBroker(TIMEOUT_MS)
    );
    service.setViewerProbe(() => true);
  });

  afterEach(() => {
    service.stop();
    vi.useRealTimers();
  });

  it("blocks on a question until it is answered, then goes back to working", async () => {
    const outcome = service.requestChatDecision(ws, "AskUserQuestion", ask, new AbortController().signal);
    expect(ws).toMatchObject({ status: "blocked", activity: "Question" });
    const [pending] = ws.pendingApprovals!;
    expect(pending.kind).toBe("question");
    expect(() => service.decide(ws.id, pending.id, "allow")).toThrow(ValidationError);
    expect(service.decide(ws.id, pending.id, "allow", { answers: { "Which color?": "Blue" } })).toBe(true);
    await expect(outcome).resolves.toEqual({ kind: "decided", decision: "allow", answers: { "Which color?": "Blue" } });
    expect(ws).toMatchObject({ status: "working", pendingApprovals: undefined });
  });

  it("leaves the status alone when the turn ends with a prompt open", async () => {
    const ac = new AbortController();
    const outcome = service.requestChatDecision(ws, "Bash", { command: "make" }, ac.signal);
    ws.status = "idle";
    ac.abort();
    await expect(outcome).resolves.toEqual({ kind: "cancelled" });
    expect(ws).toMatchObject({ status: "idle", pendingApprovals: undefined });
    expect(publish).toHaveBeenCalled();
  });

  it("remembers Always allow for the exact Bash command in this session only", async () => {
    ws.sessionId = "s1";
    const first = service.requestChatDecision(ws, "Bash", { command: "make test" }, new AbortController().signal);
    service.decide(ws.id, ws.pendingApprovals![0].id, "always");
    await expect(first).resolves.toMatchObject({ kind: "decided", decision: "always" });

    await expect(service.requestChatDecision(ws, "Bash", { command: "make test" }, new AbortController().signal)).resolves.toEqual({
      kind: "decided",
      decision: "allow",
    });
    void service.requestChatDecision(ws, "Bash", { command: "make test; rm -rf ~" }, new AbortController().signal);
    expect(ws.pendingApprovals).toHaveLength(1);

    ws.sessionId = "s2";
    void service.requestChatDecision(ws, "Bash", { command: "make test" }, new AbortController().signal);
    expect(ws.pendingApprovals).toHaveLength(2);
  });

  it("never remembers Always for a malformed question or plan", async () => {
    ws.sessionId = "s1";
    const first = service.requestChatDecision(ws, "ExitPlanMode", {}, new AbortController().signal);
    expect(ws.pendingApprovals![0].kind).toBe("permission");
    service.decide(ws.id, ws.pendingApprovals![0].id, "always");
    await first;
    void service.requestChatDecision(ws, "ExitPlanMode", { plan: "1. rm -rf" }, new AbortController().signal);
    expect(ws.pendingApprovals).toHaveLength(1);
  });

  it("refuses at once with no web UI connected, without a card", async () => {
    service.setViewerProbe(() => false);
    await expect(service.requestChatDecision(ws, "Bash", { command: "make" }, new AbortController().signal)).resolves.toEqual({
      kind: "timeout",
    });
    expect(ws.pendingApprovals).toBeUndefined();
    expect(ws.status).toBe("working");
  });

  it("goes back to working when Claude withdraws a prompt mid-turn", async () => {
    const ac = new AbortController();
    const outcome = service.requestChatDecision(ws, "Bash", { command: "make" }, ac.signal);
    expect(ws.status).toBe("blocked");
    ac.abort(PROMPT_WITHDRAWN);
    await expect(outcome).resolves.toEqual({ kind: "cancelled" });
    expect(ws).toMatchObject({ status: "working", activity: "Bash: withdrawn by Claude", pendingApprovals: undefined });
  });

  it("gives a plan far longer than a permission before it times out", async () => {
    const outcome = service.requestChatDecision(ws, "ExitPlanMode", { plan: "1. go" }, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
    expect(ws.pendingApprovals).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    await expect(outcome).resolves.toEqual({ kind: "timeout" });
  });

  it("keeps chat Always grants across a turn's SessionEnd", async () => {
    ws.sessionId = "s1";
    const first = service.requestChatDecision(ws, "Write", { file_path: "a" }, new AbortController().signal);
    service.decide(ws.id, ws.pendingApprovals![0].id, "always");
    await first;
    await service.handleHook({ workspace: ws.id, event: "SessionEnd", payload: { hook_event_name: "SessionEnd", session_id: "s1" } });
    await expect(service.requestChatDecision(ws, "Write", { file_path: "b" }, new AbortController().signal)).resolves.toEqual({
      kind: "decided",
      decision: "allow",
    });
  });

  it("times out to no answer", async () => {
    const outcome = service.requestChatDecision(ws, "Bash", { command: "make" }, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
    await expect(outcome).resolves.toEqual({ kind: "timeout" });
    expect(ws.activity).toMatch(/no answer in time/);
  });

  it("skips the PermissionRequest hook card for chat workspaces", async () => {
    service.setViewerProbe(() => true);
    const reply = await service.handleHook({
      workspace: ws.id,
      event: "PermissionRequest",
      payload: { hook_event_name: "PermissionRequest", session_id: "s1", tool_name: "Bash", tool_input: { command: "ls" } },
    });
    expect(reply).toEqual({});
    expect(ws.pendingApprovals).toBeUndefined();
    expect(ws.status).toBe("working");
  });
});
