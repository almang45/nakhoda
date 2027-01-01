import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Workspace } from "@nakhoda/shared";
import { ApprovalBroker, approvalKey, approvalTimeoutMs } from "../src/agentStatus/approvals.js";
import { mayBeInTurn } from "../src/agentStatus/statusMapping.js";
import crypto from "node:crypto";
import {
  type AgentStatusDeps,
  AgentStatusService,
  HOOK_STALE_MS,
  SCREEN_QUIET_MS,
} from "../src/agentStatus/statusService.js";
import { ValidationError } from "../src/runtime/engines.js";

const TIMEOUT_MS = 10_000;

const sha256 = (text: string): string => crypto.createHash("sha256").update(text, "utf8").digest("hex");
/** A Bash PermissionRequest payload as the CLI sends it: display command plus the hash of the full one. */
const bash = (command: string, fullCommand = command) => ({
  tool_name: "Bash",
  tool_input: { command },
  command_sha256: sha256(fullCommand),
});

function workspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: "ws-0000aaaa",
    name: "agent",
    engine: "claude",
    backend: "tmux",
    cwd: "/tmp",
    status: "idle",
    activity: "tmux · claude",
    unread: 0,
    needsAttention: false,
    externalRef: "jd-00aaaa",
    createdAt: 0,
    updatedAt: 0,
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    messages: [],
    ...overrides,
  };
}

describe("AgentStatusService", () => {
  let workspaces: Workspace[];
  let publish: ReturnType<typeof vi.fn<AgentStatusDeps["publish"]>>;
  let notify: ReturnType<typeof vi.fn<AgentStatusDeps["notify"]>>;
  let service: AgentStatusService;
  let ws: Workspace;

  const hook = (event: string, payload: Record<string, unknown> = {}, signal?: AbortSignal) =>
    service.handleHook({ workspace: ws.id, event, payload: { hook_event_name: event, session_id: "s1", ...payload } }, signal);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    ws = workspace();
    workspaces = [ws];
    publish = vi.fn<AgentStatusDeps["publish"]>();
    notify = vi.fn<AgentStatusDeps["notify"]>();
    service = new AgentStatusService(
      { findWorkspace: (id) => workspaces.find((w) => w.id === id), publish, notify },
      new ApprovalBroker(TIMEOUT_MS)
    );
    service.setViewerProbe(() => true);
  });

  afterEach(() => {
    service.stop();
    vi.useRealTimers();
  });

  describe("hooks", () => {
    it("records a tmux workspace's Claude session id so it can be resumed, publishing once", async () => {
      const id = "77daff52-58fa-4ac8-aaea-16e6c46071b3";
      await hook("Notification", { notification_type: "auth_success", session_id: id });
      expect(ws.sessionId).toBe(id);
      expect(publish).toHaveBeenCalledTimes(1);

      await hook("Notification", { notification_type: "auth_success", session_id: id });
      expect(publish).toHaveBeenCalledTimes(1);
    });

    it("ignores a session id that is not a UUID, so it can never become a claude flag", async () => {
      await hook("Notification", { notification_type: "auth_success", session_id: "--dangerously-skip-permissions" });
      expect(ws.sessionId).toBeUndefined();
      expect(publish).not.toHaveBeenCalled();
    });

    it("keeps the new session id when the cleared session's SessionEnd arrives late", async () => {
      const cleared = "11111111-1111-4111-8111-111111111111";
      const current = "22222222-2222-4222-8222-222222222222";
      await hook("SessionStart", { source: "clear", session_id: current });
      await hook("SessionEnd", { reason: "clear", session_id: cleared });
      expect(ws.sessionId).toBe(current);
    });

    it("keeps the recorded session through one nobody spoke in, and marks the terminal until someone does", async () => {
      const spoken = "11111111-1111-4111-8111-111111111111";
      const empty = "22222222-2222-4222-8222-222222222222";
      const other = "33333333-3333-4333-8333-333333333333";
      await hook("UserPromptSubmit", { session_id: spoken });
      for (const [event, payload] of [["SessionStart", { source: "clear" }], ["Notification", { notification_type: "idle_prompt" }]] as const) {
        await hook(event, { ...payload, session_id: empty });
        expect(ws).toMatchObject({ sessionId: spoken, sessionUnused: true });
      }
      await hook("UserPromptSubmit", { session_id: empty });
      expect(ws.sessionId).toBe(empty);
      expect(ws.sessionUnused).toBeUndefined();
      await hook("Notification", { notification_type: "idle_prompt", session_id: other });
      expect(ws).toMatchObject({ sessionId: empty, sessionUnused: true });
      await hook("SessionStart", { source: "resume", session_id: empty });
      expect(ws.sessionUnused).toBeUndefined();
    });

    it("leaves a chat workspace's session id to the chat runner", async () => {
      ws.backend = "chat";
      await hook("Notification", { notification_type: "auth_success", session_id: "77daff52-58fa-4ac8-aaea-16e6c46071b3" });
      expect(ws.sessionId).toBeUndefined();
    });

    it("rejects hooks for unknown workspaces, even by name", async () => {
      await expect(
        service.handleHook({ workspace: "ws-ffffffff", event: "Stop", payload: {} })
      ).rejects.toThrow(ValidationError);
      expect(publish).not.toHaveBeenCalled();
    });

    it("maps events to status, records the source and notifies once per transition", async () => {
      await hook("UserPromptSubmit");
      await hook("PreToolUse", { tool_name: "Bash" });
      await hook("PostToolUse", { tool_name: "Bash" });
      expect(ws).toMatchObject({ status: "working", activity: "Used Bash" });
      expect(notify).not.toHaveBeenCalled();

      await hook("Notification", { notification_type: "permission_prompt", message: "Claude needs permission" });
      await hook("Notification", { notification_type: "permission_prompt" });
      expect(ws).toMatchObject({ status: "blocked", needsAttention: true });
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenLastCalledWith("agent needs you", "Claude needs permission", "warning", ws.id);

      await hook("PreToolUse", { tool_name: "Bash" });
      expect(ws.needsAttention).toBe(false);
      await hook("Stop");
      await hook("Stop");
      expect(ws).toMatchObject({ status: "done", unread: 1 });
      expect(notify).toHaveBeenCalledTimes(2);
      expect(notify).toHaveBeenLastCalledWith("agent finished", "Turn finished", "success", ws.id);
      expect(ws.statusSource).toMatchObject({ kind: "hook", event: "Stop" });
      expect(service.usesHooks(ws)).toBe(true);
    });

    it("names the workspace by the session title the agent set", async () => {
      ws.title = "fix notification names";
      await hook("UserPromptSubmit");
      await hook("Stop");
      expect(notify).toHaveBeenLastCalledWith("fix notification names finished", "Turn finished", "success", ws.id);
    });

    it("leaves chat completion notifications to the chat runner", async () => {
      ws.backend = "chat";
      ws.status = "working";
      await hook("Stop");
      expect(ws.status).toBe("done");
      expect(notify).not.toHaveBeenCalled();
    });

    it("keeps status and source for informational events", async () => {
      await hook("Stop");
      const source = ws.statusSource;
      await hook("Notification", { notification_type: "auth_success" });
      expect(ws.statusSource).toBe(source);
    });
  });

  describe("permission approvals", () => {
    it("allows when the web UI allows, then returns to working", async () => {
      const reply = hook("PermissionRequest", { tool_name: "Bash", tool_input: { command: "ls\u001b[2J" } });
      await vi.waitFor(() => expect(ws.pendingApprovals).toHaveLength(1));
      const [pending] = ws.pendingApprovals!;
      expect(pending).toMatchObject({ toolName: "Bash", inputSummary: "ls[2J" });
      expect(ws.status).toBe("blocked");
      expect(notify).toHaveBeenCalledTimes(1);

      expect(service.decide(ws.id, pending.id, "allow")).toBe(true);
      await expect(reply).resolves.toEqual({ decision: { behavior: "allow" } });
      expect(ws).toMatchObject({ status: "working", pendingApprovals: undefined });
      expect(service.decide(ws.id, pending.id, "allow")).toBe(false);
    });

    it("denies with a message", async () => {
      const reply = hook("PermissionRequest", { tool_name: "Write", tool_input: { file_path: "/etc/hosts" } });
      await vi.waitFor(() => expect(ws.pendingApprovals).toHaveLength(1));
      service.decide(ws.id, ws.pendingApprovals![0].id, "deny");
      const result = await reply;
      expect(result.decision).toMatchObject({ behavior: "deny" });
      expect(ws.statusSource).toMatchObject({ kind: "hook", detail: "decision: deny" });
    });

    it("times out to no decision (Claude asks in the terminal), never auto-allowing", async () => {
      const reply = hook("PermissionRequest", { tool_name: "Bash", tool_input: { command: "make" } });
      await vi.waitFor(() => expect(ws.pendingApprovals).toHaveLength(1));
      await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
      await expect(reply).resolves.toEqual({});
      expect(ws).toMatchObject({ status: "blocked", pendingApprovals: undefined });
      expect(ws.activity).toMatch(/timed out/);
      // Still blocked: no second "needs you" notification for the same episode.
      expect(notify).toHaveBeenCalledTimes(1);
    });

    it("cancels when the hook process disconnects", async () => {
      const ac = new AbortController();
      const reply = hook("PermissionRequest", { tool_name: "Bash", tool_input: { command: "make" } }, ac.signal);
      await vi.waitFor(() => expect(ws.pendingApprovals).toHaveLength(1));
      ac.abort();
      await expect(reply).resolves.toEqual({});
      expect(ws.pendingApprovals).toBeUndefined();
    });

    it("remembers always-allow for the same command in the same session only", async () => {
      const first = hook("PermissionRequest", bash("pnpm test"));
      await vi.waitFor(() => expect(ws.pendingApprovals).toHaveLength(1));
      service.decide(ws.id, ws.pendingApprovals![0].id, "always");
      await first;

      await expect(hook("PermissionRequest", bash("pnpm test"))).resolves.toEqual({
        decision: { behavior: "allow" },
      });

      // A different command still asks.
      const other = hook("PermissionRequest", bash("rm -rf /"));
      await vi.waitFor(() => expect(ws.pendingApprovals).toHaveLength(1));
      service.decide(ws.id, ws.pendingApprovals![0].id, "deny");
      await other;

      // A new Claude session starts with nothing allowed.
      const nextSession = service.handleHook({
        workspace: ws.id,
        event: "PermissionRequest",
        payload: { session_id: "s2", ...bash("pnpm test") },
      });
      await vi.waitFor(() => expect(ws.pendingApprovals).toHaveLength(1));
      service.decide(ws.id, ws.pendingApprovals![0].id, "allow");
      await nextSession;
    });

    it("keys always-allow on the full command, not its trimmed display prefix", async () => {
      const prefix = "x".repeat(4000);
      const first = hook("PermissionRequest", bash(`${prefix}…`, `${prefix} && echo safe`));
      await vi.waitFor(() => expect(ws.pendingApprovals).toHaveLength(1));
      service.decide(ws.id, ws.pendingApprovals![0].id, "always");
      await first;

      // Same display text, different full command: must ask again.
      const other = hook("PermissionRequest", bash(`${prefix}…`, `${prefix} && rm -rf ~`));
      await vi.waitFor(() => expect(ws.pendingApprovals).toHaveLength(1));
      service.decide(ws.id, ws.pendingApprovals![0].id, "deny");
      await expect(other).resolves.toMatchObject({ decision: { behavior: "deny" } });
    });

    it("never remembers always-allow for a Bash command without its hash", async () => {
      const payload = { tool_name: "Bash", tool_input: { command: "pnpm test" } };
      const first = hook("PermissionRequest", payload);
      await vi.waitFor(() => expect(ws.pendingApprovals).toHaveLength(1));
      service.decide(ws.id, ws.pendingApprovals![0].id, "always");
      await expect(first).resolves.toEqual({ decision: { behavior: "allow" } });

      const again = hook("PermissionRequest", payload);
      await vi.waitFor(() => expect(ws.pendingApprovals).toHaveLength(1));
      service.decide(ws.id, ws.pendingApprovals![0].id, "deny");
      await again;
    });

    it("stays blocked on the next request while other approvals are pending", async () => {
      const first = hook("PermissionRequest", bash("make"));
      await vi.waitFor(() => expect(ws.pendingApprovals).toHaveLength(1));
      const second = hook("PermissionRequest", { tool_name: "Write", tool_input: { file_path: "/tmp/x" } });
      await vi.waitFor(() => expect(ws.pendingApprovals).toHaveLength(2));
      const [a, b] = ws.pendingApprovals!;

      service.decide(ws.id, a.id, "allow");
      await first;
      expect(ws).toMatchObject({ status: "blocked", activity: "Needs approval: Write", needsAttention: true });
      expect(ws.pendingApprovals).toHaveLength(1);

      service.decide(ws.id, b.id, "allow");
      await second;
      expect(ws).toMatchObject({ status: "working", needsAttention: false, pendingApprovals: undefined });
      expect(notify).toHaveBeenCalledTimes(1);
    });

    it("skips the long-poll when no web UI is connected", async () => {
      service.setViewerProbe(() => false);
      await expect(hook("PermissionRequest", { tool_name: "Bash" })).resolves.toEqual({});
      expect(ws.status).toBe("blocked");
      expect(ws.pendingApprovals).toBeUndefined();
    });

    it("validates decisions", () => {
      expect(() => service.decide(ws.id, "ap-1", "yolo")).toThrow(ValidationError);
      expect(service.decide(ws.id, "ap-unknown", "allow")).toBe(false);
    });

    it("cancels pending approvals when the workspace is forgotten", async () => {
      const reply = hook("PermissionRequest", { tool_name: "Bash" });
      await vi.waitFor(() => expect(ws.pendingApprovals).toHaveLength(1));
      workspaces = [];
      service.forget(ws.id);
      await expect(reply).resolves.toEqual({});
    });
  });

  describe("screen rules", () => {
    const capture = vi.fn(async (_name: string) => "");

    it("judges quiet tmux panes once per burst of output", async () => {
      ws.engine = "shell";
      ws.status = "working";
      const now = Date.now();
      const sessions = [{ name: "jd-00aaaa", windows: 1, attached: false, activity: now - SCREEN_QUIET_MS, currentCommand: "zsh" }];
      capture.mockResolvedValue("~ $");

      await service.pollScreens(workspaces, sessions, capture, now);
      expect(ws).toMatchObject({ status: "idle", statusSource: { kind: "screen", rule: "shell:prompt" } });
      await service.pollScreens(workspaces, sessions, capture, now + 5000);
      expect(capture).toHaveBeenCalledTimes(1);
    });

    it("follows Claude Code started by hand in a raw shell from its screen", async () => {
      ws.engine = "shell";
      const now = Date.now();
      const poll = (activity: number, screen: string) => {
        capture.mockResolvedValue(screen);
        const session = { name: "jd-00aaaa", windows: 1, attached: false, activity, currentCommand: "2.1.348" };
        return service.pollScreens(workspaces, [session], capture, now);
      };
      // Sitting at its prompt is not work, although it holds the terminal.
      await poll(now - 5000, "❯ ");
      expect(ws.status).toBe("idle");
      // A running turn repaints all the time, so it must be seen without waiting for quiet.
      await poll(now - 100, "❯ \n auto mode on · esc to interrupt");
      expect(ws.status).toBe("working");
      // A half-drawn frame does not end the turn; a quiet screen does.
      await poll(now - 50, "❯ ");
      expect(ws.status).toBe("working");
      await poll(now - 2000, "❯ ");
      expect(ws.status).toBe("done");
    });

    it("takes the same error again as a new one only after Enter, not after a redraw", async () => {
      ws.engine = "agy";
      const start = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(start);
      const poll = (now: number) => {
        clock.mockReturnValue(now);
        const session = { name: "jd-00aaaa", windows: 1, attached: true, activity: now - SCREEN_QUIET_MS, currentCommand: "agy" };
        return service.pollScreens(workspaces, [session], capture, now);
      };
      capture.mockResolvedValue("API Error: overloaded");
      await poll(start);
      expect(ws).toMatchObject({ status: "error", statusSource: { kind: "screen", at: start } });
      await poll(start + 10_000);
      expect(ws.statusSource?.at).toBe(start);
      service.noteEnter(ws.id);
      await poll(start + 20_000);
      expect(ws.statusSource?.at).toBe(start + 20_000);
      await poll(start + 30_000);
      expect(ws.statusSource?.at).toBe(start + 20_000);
      // A retry that succeeds leaves a quiet screen: no new error, however often.
      capture.mockResolvedValue("All good");
      for (const later of [40_000, 50_000]) {
        service.noteEnter(ws.id);
        await poll(start + later);
        expect(ws.statusSource?.at).toBe(start + 20_000);
      }
      capture.mockResolvedValue("API Error: overloaded");
      service.noteEnter(ws.id);
      await poll(start + 60_000);
      expect(ws.statusSource?.at).toBe(start + 60_000);
      clock.mockRestore();
    });

    it("is an error once, without hooks, when the agent's pane is unknown, until it is found", async () => {
      ws.engine = "agy";
      ws.status = "working";
      const now = Date.now();
      const session = { name: "jd-00aaaa", windows: 1, attached: false, activity: now - 3000, currentCommand: "agy" };
      const poll = (missing?: "unknown") => service.pollScreens(workspaces, [{ ...session, noAgentPane: missing }], capture, now);
      await poll("unknown");
      await poll("unknown");
      expect(ws).toMatchObject({ status: "error", activity: expect.stringContaining("cannot tell which pane") as string });
      expect(publish).toHaveBeenCalledTimes(1);
      expect(capture).not.toHaveBeenCalled();
      // Still printing: the turn runs on.
      await service.pollScreens(workspaces, [{ ...session, activity: now }], capture, now);
      expect(ws.status).toBe("working");
      capture.mockResolvedValue("All done");
      await poll();
      expect(ws.status).toBe("done");
    });

    it.each([false, true])("is a final error, without hooks, once the agent's pane was closed (unknown before: %s)", async (before) => {
      Object.assign(ws, { engine: "agy", status: "blocked" });
      const poll = (noAgentPane: "gone" | "unknown") =>
        service.pollScreens(workspaces, [{ name: "jd-00aaaa", windows: 1, attached: false, activity: 1, currentCommand: "", noAgentPane }], capture);
      if (before) await poll("unknown");
      expect(mayBeInTurn(ws)).toBe(true);
      publish.mockClear();
      for (let i = 0; i < 2; i++) await poll("gone");
      expect(ws).toMatchObject({ status: "error", activity: expect.stringMatching(/last known: blocked.*was closed/) as string });
      expect(mayBeInTurn(ws)).toBe(false);
      expect(publish).toHaveBeenCalledTimes(1);
    });

    it("keeps its status while several Claudes started by hand run side by side", async () => {
      Object.assign(ws, { engine: "shell", status: "working", byHand: {} });
      await service.pollScreens(workspaces, [{ name: "jd-00aaaa", windows: 1, attached: false, activity: 1, currentCommand: "", noAgentPane: "unknown" }], capture);
      expect(ws.status).toBe("working");
      expect(publish).not.toHaveBeenCalled();
    });

    it("still says that the pane was closed after a failed listing", async () => {
      Object.assign(ws, { status: "working", claudeBg: { id: "x" } });
      await service.pollScreens(workspaces, [{ name: "jd-00aaaa", windows: 1, attached: false, activity: 1, currentCommand: "", noAgentPane: "gone" }], capture);
      service.applyListed(ws, undefined, Date.now() + 60_000);
      expect(ws).toMatchObject({ status: "error", activity: expect.stringContaining("was closed") as string, statusSource: { kind: "runtime" } });
      service.applyListed(ws, "working", Date.now() + 60_000);
      expect(ws.status).toBe("working");
    });

    it("is blocked again when the pane of a blocked agent without hooks is found", async () => {
      Object.assign(ws, { engine: "agy", status: "blocked" });
      const now = Date.now();
      const session = { name: "jd-00aaaa", windows: 1, attached: false, activity: now, currentCommand: "agy" };
      await service.pollScreens(workspaces, [{ ...session, noAgentPane: "unknown" }], capture, now);
      expect(ws.status).toBe("error");
      await service.pollScreens(workspaces, [session], capture, now);
      expect(ws).toMatchObject({ status: "blocked", needsAttention: true });
    });

    it.each(["working", "blocked"] as const)("keeps %s with hooks while the agent's pane is unknown, and only says so", async (status) => {
      await hook("UserPromptSubmit");
      Object.assign(ws, { status, needsAttention: status === "blocked" });
      const session = { name: "jd-00aaaa", windows: 1, attached: false, activity: Date.now(), currentCommand: "", noAgentPane: "unknown" as const };
      await service.pollScreens(workspaces, [session], capture);
      expect(ws.activity).not.toContain("cannot tell");
      publish.mockClear();
      for (let i = 0; i < 2; i++) await service.pollScreens(workspaces, [session], capture, Date.now() + HOOK_STALE_MS);
      const said = { status, needsAttention: status === "blocked", statusSource: { kind: "hook" } };
      expect(ws).toMatchObject({ ...said, activity: expect.stringContaining("cannot tell which pane") as string });
      expect(publish).toHaveBeenCalledTimes(1);
      await service.pollScreens(workspaces, [{ ...session, noAgentPane: undefined }], capture);
      expect(ws).toMatchObject(said);
      expect(ws.activity).not.toContain("cannot tell");
    });

    it("waits for output to go quiet", async () => {
      ws.engine = "agy";
      const now = Date.now();
      await service.pollScreens(
        workspaces,
        [{ name: "jd-00aaaa", windows: 1, attached: false, activity: now - 100, currentCommand: "agy" }],
        capture,
        now
      );
      expect(capture).not.toHaveBeenCalled();
    });

    it("marks a finished agent turn done but never turns a fresh pane done", async () => {
      ws.engine = "agy";
      const now = Date.now();
      const session = (activity: number) => [{ name: "jd-00aaaa", windows: 1, attached: false, activity, currentCommand: "agy" }];
      capture.mockResolvedValue("All done");
      await service.pollScreens(workspaces, session(now - 3000), capture, now);
      expect(ws.status).toBe("idle");

      ws.status = "working";
      await service.pollScreens(workspaces, session(now - 2500), capture, now);
      expect(ws.status).toBe("done");
      expect(notify).toHaveBeenCalledWith("agent finished", expect.any(String), "success", ws.id);
    });

    it("replaces the blocked activity when the screen leaves blocked", async () => {
      ws.engine = "shell";
      ws.status = "blocked";
      ws.activity = "Needs you: Confirmation prompt";
      ws.needsAttention = true;
      const now = Date.now();
      capture.mockResolvedValue("~ $");
      await service.pollScreens(
        workspaces,
        [{ name: "jd-00aaaa", windows: 1, attached: false, activity: now - 3000, currentCommand: "zsh" }],
        capture,
        now
      );
      expect(ws).toMatchObject({ status: "idle", activity: "Waiting for input", needsAttention: false });
    });

    it("re-judges a hook pane only after a long quiet spell while working", async () => {
      await hook("PreToolUse", { tool_name: "Bash" });
      const session = (activity: number) => [
        { name: "jd-00aaaa", windows: 1, attached: false, activity, currentCommand: "claude" },
      ];
      capture.mockClear();
      capture.mockResolvedValue("All done");

      // Quiet, but not for long: hooks stay in charge.
      const t0 = Date.now();
      await service.pollScreens(workspaces, session(t0 - 3000), capture, t0);
      expect(capture).not.toHaveBeenCalled();

      // Pane output is old but the last hook is recent: still hooks.
      await service.pollScreens(workspaces, session(t0 - HOOK_STALE_MS), capture, t0 + 1000);
      expect(capture).not.toHaveBeenCalled();

      // No hook and no output for HOOK_STALE_MS: the missed Stop is corrected from the screen.
      const later = t0 + HOOK_STALE_MS;
      await service.pollScreens(workspaces, session(t0), capture, later);
      expect(capture).toHaveBeenCalledTimes(1);
      expect(ws).toMatchObject({ status: "done", statusSource: { kind: "screen" } });
      expect(service.usesHooks(ws)).toBe(true);

      // Hooks resume control as soon as one arrives.
      await hook("UserPromptSubmit");
      expect(ws).toMatchObject({ status: "working", statusSource: { kind: "hook" } });
    });

    it("keeps the hook source when a stale pane's screen agrees, and waits on web approvals", async () => {
      await hook("PreToolUse", { tool_name: "Bash" });
      const t0 = Date.now();
      const sessions = [{ name: "jd-00aaaa", windows: 1, attached: false, activity: t0, currentCommand: "claude" }];
      capture.mockClear();
      capture.mockResolvedValue("✻ Thinking… (esc to interrupt)");
      await service.pollScreens(workspaces, sessions, capture, t0 + HOOK_STALE_MS);
      expect(capture).toHaveBeenCalledTimes(1);
      expect(ws.statusSource).toMatchObject({ kind: "hook", event: "PreToolUse" });

      const reply = hook("PermissionRequest", bash("make"));
      await vi.waitFor(() => expect(ws.pendingApprovals).toHaveLength(1));
      capture.mockClear();
      const late = Date.now() + 2 * HOOK_STALE_MS;
      await service.pollScreens(workspaces, [{ ...sessions[0], activity: late - HOOK_STALE_MS }], capture, late);
      expect(capture).not.toHaveBeenCalled();
      service.decide(ws.id, ws.pendingApprovals![0].id, "deny");
      await reply;
    });

    it("leaves a quiet pane alone while Claude waits for its background agents", async () => {
      await hook("Stop", { agents_running: true });
      expect(ws).toMatchObject({ status: "working", activity: "Waiting for background agents" });
      const t0 = Date.now();
      capture.mockClear();
      const sessions = [{ name: "jd-00aaaa", windows: 1, attached: false, activity: t0, currentCommand: "claude" }];
      await service.pollScreens(workspaces, sessions, capture, t0 + 2 * HOOK_STALE_MS);
      expect(capture).not.toHaveBeenCalled();
      expect(ws.status).toBe("working");
    });

    it("keeps a transcript path only when it is this session's file", async () => {
      const id = "77daff52-58fa-4ac8-aaea-16e6c46071b3";
      await hook("UserPromptSubmit", { session_id: id, transcript_path: "/p/other.jsonl" });
      await hook("UserPromptSubmit", { session_id: id, transcript_path: `p/${id}.jsonl` });
      expect(ws.transcriptPath).toBeUndefined();
      await hook("UserPromptSubmit", { session_id: id, transcript_path: `/p/${id}.jsonl` });
      expect(ws.transcriptPath).toBe(`/p/${id}.jsonl`);
    });

    it("skips Claude panes once hooks report, and survives capture failures", async () => {
      const now = Date.now();
      const sessions = [{ name: "jd-00aaaa", windows: 1, attached: false, activity: now - 3000, currentCommand: "claude" }];
      capture.mockRejectedValueOnce(new Error("tmux gone"));
      await service.pollScreens(workspaces, sessions, capture, now);
      expect(publish).not.toHaveBeenCalled();

      await hook("Stop");
      capture.mockClear();
      await service.pollScreens(workspaces, sessions, capture, now + 1);
      expect(capture).not.toHaveBeenCalled();
    });
  });

  it("clears attention when the runtime moves a blocked workspace on", async () => {
    await hook("Notification", { notification_type: "permission_prompt" });
    expect(ws.needsAttention).toBe(true);
    publish.mockClear();
    service.runtimeTransition(ws, { status: "idle", activity: "Interrupted" }, "interrupted by user");
    expect(ws).toMatchObject({ status: "idle", needsAttention: false, statusSource: { kind: "runtime" } });
    // The runtime caller broadcasts itself.
    expect(publish).not.toHaveBeenCalled();
  });

  it("explains the current status", async () => {
    expect(service.explain(ws)).toMatchObject({ status: "idle", source: null, hooksEnabled: false, pendingApprovals: [] });
    await hook("PreToolUse", { tool_name: "Grep" });
    expect(service.explain(ws)).toMatchObject({
      status: "working",
      source: { kind: "hook", event: "PreToolUse", detail: "Grep" },
      hooksEnabled: true,
    });
  });
});

describe("approval helpers", () => {
  it("scopes always-allow keys to the hash of the full Bash command", () => {
    expect(approvalKey("Bash", { command: "ls" }, sha256("ls"))).not.toBe(approvalKey("Bash", { command: "ls" }, sha256("rm")));
    expect(approvalKey("Bash", { command: "ls" })).toBeNull();
    expect(approvalKey("Bash", undefined, sha256("ls"))).toBeNull();
    expect(approvalKey("Edit", { file_path: "/a" })).toBe(approvalKey("Edit", { file_path: "/b" }));
  });

  it("never matches or remembers a null key", () => {
    const broker = new ApprovalBroker(1000);
    broker.rememberAlwaysAllow("ws-1", "s1", null);
    expect(broker.isAlwaysAllowed("ws-1", "s1", null)).toBe(false);
  });

  it("bounds the configured approval timeout", () => {
    vi.stubEnv("NAKHODA_APPROVAL_TIMEOUT_SEC", "30");
    expect(approvalTimeoutMs()).toBe(30_000);
    vi.stubEnv("NAKHODA_APPROVAL_TIMEOUT_SEC", "100000");
    expect(approvalTimeoutMs()).toBe(60_000);
  });

  it("refuses more than the per-workspace pending cap", () => {
    const broker = new ApprovalBroker(1000);
    const made = Array.from({ length: 9 }, () => broker.request("ws-1", { toolName: "Bash", inputSummary: "" }));
    expect(made.filter(Boolean)).toHaveLength(8);
    broker.cancelAll();
  });
});
