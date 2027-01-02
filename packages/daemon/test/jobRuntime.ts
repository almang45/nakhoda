import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { vi } from "vitest";
import type { RuntimeBackend, Workspace } from "@nakhoda/shared";
import type { NakhodaHarness } from "../src/harness.js";
import type { MockChatRunner, RecordedTurn } from "./runtimeMocks.js";

/** Each workspace talks to its own Claude session. */
export const sessionOf = (ws: Workspace): string => ws.sessionId ?? `77daff52-58fa-4ac8-aaea-0000${ws.id.slice(3)}`;

/** Opens the jobs of Claude engines in a terminal, as up to v0.3.13 with `childrenBackend: "tmux"`: such a job can still be open. Returns what ends that. */
export function jobsOnTmux(harness: NakhodaHarness): () => void {
  const create = harness.createWorkspace.bind(harness);
  // Not a spy: tests put their own on it.
  harness.createWorkspace = (opts) => create(opts.jobId && opts.engine?.startsWith("claude") ? { ...opts, backend: "tmux" } : opts);
  return () => {
    harness.createWorkspace = create;
  };
}

/** One harness per test with crew jobs and children on the given backend; `finish` ends a job's turn the way that backend reports it. */
export class JobRuntime {
  private constructor(
    readonly harness: NakhodaHarness,
    readonly dir: string,
    readonly backend: RuntimeBackend
  ) {}

  /** Call after the runtime modules are mocked with vi.mock. */
  static async start(Harness: typeof NakhodaHarness, backend: RuntimeBackend): Promise<JobRuntime> {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-requests-"));
    const harness = new Harness({ dataDir: dir, serverUrl: "http://127.0.0.1:0" });
    // No test asks GitHub.
    harness.pulls.fetch = () => Promise.reject(new Error("no gh in tests"));
    await harness.store.init();
    harness.store.getState().settings.childrenBackend = backend;
    if (backend === "tmux") jobsOnTmux(harness);
    vi.spyOn(harness.agentStatus, "claudeSettingsPath", "get").mockReturnValue("/hooks.json");
    return new JobRuntime(harness, dir, backend);
  }

  async close(): Promise<void> {
    this.harness.stop();
    await this.harness.store.flush();
    vi.restoreAllMocks();
    await fs.rm(this.dir, { recursive: true, force: true, maxRetries: 5 });
  }

  get turns(): RecordedTurn[] {
    return (this.harness.chat as unknown as MockChatRunner).turns;
  }

  turnsOf(ws: Workspace): RecordedTurn[] {
    return this.turns.filter((t) => t.workspace.id === ws.id);
  }

  hook(ws: Workspace, event: string, payload: Record<string, unknown> = {}, session = sessionOf(ws)): Promise<unknown> {
    const transcript = path.join(this.dir, `${session}.jsonl`);
    return this.harness.agentStatus.handleHook({
      workspace: ws.id,
      event,
      payload: { hook_event_name: event, session_id: session, transcript_path: transcript, ...payload },
    });
  }

  /** Ends the running turn with `text`, spending 10 input tokens. */
  async finish(ws: Workspace, text: string): Promise<void> {
    if (this.backend === "chat") {
      const turn = this.turnsOf(ws).at(-1);
      if (!turn) throw new Error(`no turn on ${ws.id}`);
      ws.usage = { ...ws.usage, inputTokens: ws.usage.inputTokens + 10 };
      turn.cb.onUpdateWorkspace({ sessionId: sessionOf(ws), status: "done", activity: "Done" });
      turn.cb.onComplete(text);
      return;
    }
    await this.say(ws, text);
    await this.hook(ws, "Stop", { last_assistant_message: text });
  }

  /** Appends one finished API call to the workspace's transcript. */
  async say(ws: Workspace, text: string): Promise<void> {
    const at = Math.max(ws.usageAt ?? 0, Date.now()) + 1;
    const message = { id: `m${at}`, model: "claude-opus-5-5", usage: { input_tokens: 10, output_tokens: 0 }, content: [{ type: "text", text }] };
    const entry = { type: "assistant", isSidechain: false, timestamp: new Date(at).toISOString(), message };
    await fs.appendFile(path.join(this.dir, `${sessionOf(ws)}.jsonl`), `${JSON.stringify(entry)}\n`);
  }

  /** The text the last prompt to this workspace carried. */
  async lastPrompt(ws: Workspace): Promise<string> {
    if (this.backend === "chat") return this.turnsOf(ws).at(-1)?.prompt ?? "";
    const sent = vi.mocked(this.harness.tmux.sendText).mock.calls.filter(([name]) => name === ws.externalRef);
    const last = sent.at(-1);
    return last ? last[1] : fs.readFile(path.join(this.dir, "context", `${ws.id}-prompt.md`), "utf8");
  }
}
