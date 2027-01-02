import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import { estimateCostUsd, type AgentEngine, type ChatMessage, type ChatPermissionMode, type TokenCounts, type UsageRecord, type Workspace } from "@nakhoda/shared";
import type { ChatImage } from "../chatImages.js";
import { adapterFor } from "../engines/index.js";
import { errorMessage, logEvent } from "../log.js";
import { TurnCosts, type SessionCost } from "../sessionCosts.js";
import { type CrewLaunch, buildAgentEnv, claudeMcpArgs, claudeNameArgs, claudeSettingsArgs, claudeToolArgs, isClaudeEngine } from "./engines.js";

/**
 * Claude chat turns answer permission prompts over stdin/stdout (`--permission-prompt-tool stdio`, the
 * stream-json control protocol). NAKHODA_CHAT_RUNTIME=legacy goes back to `claude -p <prompt>`, where
 * tools that need a permission are refused.
 */
export function chatPromptsViaStdio(): boolean {
  return process.env.NAKHODA_CHAT_RUNTIME !== "legacy";
}

/** Why a chat on this engine takes no images; undefined when it does. */
export function chatImagesRefusal(engine: AgentEngine): string | undefined {
  if (!adapterFor(engine).chatImages) return `Images are not supported on ${engine}`;
  // The prompt is a command-line argument there, which holds text only.
  if (!chatPromptsViaStdio()) return "Images are not supported by the legacy chat runtime (NAKHODA_CHAT_RUNTIME=legacy)";
  return undefined;
}

/** The `content` of the user message: a plain string without images, else blocks with the images first. */
function userContent(prompt: string, images: ChatImage[] = []): unknown {
  if (images.length === 0) return prompt;
  return [
    ...images.map(({ mediaType, bytes }) => ({ type: "image", source: { type: "base64", media_type: mediaType, data: bytes.toString("base64") } })),
    // The API refuses an empty text block.
    ...(prompt.trim() ? [{ type: "text", text: prompt }] : []),
  ];
}

/** Abort reason when Claude itself withdraws a prompt (control_cancel_request) while the turn goes on. */
export const PROMPT_WITHDRAWN = "withdrawn";

/** The `response` of a control_response answering a can_use_tool request. */
export type PermissionReply =
  | { behavior: "allow"; updatedInput: Record<string, unknown> }
  | { behavior: "deny"; message: string };

/** Asks the user about one tool call; resolves with Claude's answer. `signal` aborts when the turn ends. */
export type PermissionRequestHandler = (
  toolName: string,
  input: Record<string, unknown>,
  signal: AbortSignal
) => Promise<PermissionReply>;

export interface ChatTurnCallbacks {
  /** The process runs. An onError without it means that it never started. */
  onStarted?: () => void;
  onMessage: (msg: ChatMessage) => void;
  onUpdateWorkspace: (patch: Partial<Workspace>) => void;
  onComplete: (finalText: string) => void;
  /** Nakhoda stopped the turn (interrupt, removal, shutdown); partialText may be empty. Any other signal is an error. */
  onInterrupted: (partialText: string) => void;
  onError: (err: string) => void;
  /** The turn's `result` event: tokens as Claude reported them, the cost of this turn alone, model from `modelUsage`. */
  onUsage?: (usage: ChatTurnUsage) => void;
  /** With `suggest`: a guess at the next prompt. Comes after onComplete, or not at all. */
  onSuggestion?: (text: string) => void;
}

export interface TurnUsage extends TokenCounts {
  model?: string;
  costUsd: number;
  /** Prompt size of the turn's last main-chain API call; absent when no assistant event carried usage. */
  contextTokens?: number;
}

/** As in the usage log, a null cost is unknown. */
export type ChatTurnUsage = Omit<TurnUsage, "costUsd"> & Pick<UsageRecord, "costUsd">;

/** The model that cost the most in a turn's `modelUsage` (subagents may run on a cheaper one). */
export function primaryModel(modelUsage: unknown): string | undefined {
  if (!modelUsage || typeof modelUsage !== "object") return undefined;
  let best: string | undefined;
  let bestCost = -1;
  for (const [model, u] of Object.entries(modelUsage as Record<string, { costUSD?: unknown }>)) {
    const cost = Number(u?.costUSD ?? 0) || 0;
    if (cost > bestCost) [best, bestCost] = [model, cost];
  }
  return best;
}

/** A second turn on a workspace would race the first for sessionId, messages and status. */
export class ChatBusyError extends Error {
  constructor(readonly workspaceId: string, message = `Workspace ${workspaceId} is already running a turn; wait for it to finish or interrupt it`) {
    super(message);
    this.name = "ChatBusyError";
  }
}

/** The receiver is being closed by the user's decision. */
export class ReceiverClosingError extends ChatBusyError {}

const MAX_STDERR_CHARS = 64 * 1024;
const MAX_SUGGESTION_CHARS = 500;
/** How long the exit of a process that could not be signalled may take to arrive before it counts as a refusal. */
const REFUSAL_SETTLE_MS = 500;
/** Claude needs up to 3 s to end on SIGTERM. */
const LINGER_KILL_MS = 5000;
/** A suggestion takes seconds; a process that stays longer hangs. */
const LINGER_MAX_MS = 30_000;

/** Null for what is no usable prompt; a cut one would be half a sentence. */
function parseSuggestion(value: unknown): string | null {
  const text = typeof value === "string" ? value.trim() : "";
  return text && text.length <= MAX_SUGGESTION_CHARS ? text : null;
}

interface ActiveTurn {
  child: ChildProcess;
  /** Also set on a finished turn whose process is told to end: what it still says is dropped. */
  interrupted: boolean;
}

/** True when the signal was delivered. False alone is no refusal: the process may have exited (see `afterUndelivered`). */
function signalTurn(child: ChildProcess, signal: NodeJS.Signals): boolean {
  if (child.exitCode !== null || child.signalCode !== null) return false;
  // Turns run in their own process group so a signal reaches the whole tree (shell pipelines,
  // tool subprocesses), not just the direct child, which may ignore it while waiting.
  if (child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch (err) {
      // ESRCH, or EPERM on macOS while an exited child is not reaped yet: the group is already gone; fall through
      // to the direct child just in case.
      const { code } = err as NodeJS.ErrnoException;
      if (code !== "ESRCH" && code !== "EPERM") throw err;
    }
  }
  return child.kill(signal);
}

/** `claude -p` arguments for one chat turn. */
export function claudeChatArgs(
  prompt: string,
  sessionId: string | undefined,
  opts: {
    systemPrompt?: string;
    readGrant?: string;
    claudeSettingsPath?: string | null;
    claudeMcpConfigPath?: string | null;
    crew?: CrewLaunch;
    sessionName?: string;
    permissionMode?: ChatPermissionMode;
    /** Prompts answered over stdin/stdout; the prompt itself is then written to stdin. */
    stdio?: boolean;
  }
): string[] {
  const args = opts.stdio
    ? ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--permission-prompt-tool", "stdio"]
    : ["-p", prompt, "--output-format", "stream-json", "--verbose"];
  // Only a mode picked in Nakhoda; otherwise the user's own Claude settings (defaultMode) apply.
  if (opts.stdio && opts.permissionMode) args.push("--permission-mode", opts.permissionMode);
  if (sessionId) args.push("--resume", sessionId);
  if (opts.systemPrompt) args.push("--append-system-prompt", opts.systemPrompt);
  if (opts.readGrant) args.push(opts.readGrant);
  args.push(...claudeMcpArgs(opts.claudeMcpConfigPath), ...claudeSettingsArgs(opts.claudeSettingsPath), ...claudeToolArgs(opts.crew), ...claudeNameArgs(opts.sessionName));
  return args;
}

export class ChatRunner {
  private active = new Map<string, ActiveTurn>();

  /** Finished turns whose process still works on a suggestion. */
  private lingering = new Map<string, ActiveTurn>();

  isRunning(workspaceId: string): boolean {
    return this.active.has(workspaceId);
  }

  /** Also true for a finished turn whose process still holds the session. */
  hasProcess(workspaceId: string): boolean {
    return this.active.has(workspaceId) || this.lingering.has(workspaceId);
  }

  /** Ends a process that only stays for its suggestion, so two never run on one session. */
  async endLingering(workspaceId: string): Promise<void> {
    const turn = this.stopLingering(workspaceId);
    if (!turn) return;
    const { child } = turn;
    // Not "close": a tool's leftover process can hold the pipes open.
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    const kill = setTimeout(() => signalTurn(child, "SIGKILL"), LINGER_KILL_MS);
    if (child.exitCode === null && child.signalCode === null) await exited;
    clearTimeout(kill);
  }

  private stopLingering(workspaceId: string): ActiveTurn | undefined {
    const turn = this.lingering.get(workspaceId);
    if (!turn) return undefined;
    turn.interrupted = true;
    signalTurn(turn.child, "SIGTERM");
    return turn;
  }

  /**
   * True when a running turn got the signal. One that did not reports its real result when it ends, unless its
   * workspace is `closing`.
   */
  interrupt(workspaceId: string, closing = false): boolean {
    this.stopLingering(workspaceId);
    const turn = this.active.get(workspaceId);
    if (!turn) return false;
    if (closing) turn.interrupted = true;
    const delivered = signalTurn(turn.child, "SIGINT");
    if (delivered) turn.interrupted = true;
    return delivered;
  }

  /**
   * After an `interrupt` that was not delivered: what became of the turn. EPERM also means an exited process that is
   * not reaped yet, whose end arrives within moments; only a turn that outlasts that time did not stop.
   * - `ended`: it ended by itself.
   * - `exited`: its process did, and it counts as interrupted, but one it started holds the output open and runs on.
   * - `interrupted`: an earlier signal was delivered.
   * - `refused`: its process runs on.
   */
  async afterUndelivered(workspaceId: string): Promise<"ended" | "exited" | "interrupted" | "refused"> {
    const turn = this.active.get(workspaceId);
    const until = Date.now() + REFUSAL_SETTLE_MS;
    while (turn && this.active.get(workspaceId) === turn && Date.now() < until) await delay(20, undefined, { ref: false });
    if (!turn || this.active.get(workspaceId) !== turn) return "ended";
    const { child } = turn;
    if (child.exitCode === null && child.signalCode === null) return turn.interrupted ? "interrupted" : "refused";
    // No signal to what is left: without its leader the group may be empty, and its id someone else's.
    turn.interrupted = true;
    return "exited";
  }

  /** Terminate every running turn; used on daemon shutdown so agents are not orphaned. */
  killAll(): void {
    for (const [workspaceId, turn] of [...this.active, ...this.lingering]) {
      turn.interrupted = true;
      try {
        signalTurn(turn.child, "SIGTERM");
      } catch (err) {
        // One failure must not keep the other agents running, nor the daemon from saving its state.
        logEvent("warn", "chat", "signal_failed", { workspaceId, error: errorMessage(err) });
      }
    }
  }

  runTurn(
    workspace: Workspace,
    prompt: string,
    opts: {
      socketPath: string;
      serverUrl: string;
      systemPrompt?: string;
      /** `--allowedTools` permission to read this chat's context file (outside the cwd), from contextReadGrant. */
      readGrant?: string;
      /** Nakhoda hook settings for `claude --settings`; absent when hooks are off. */
      claudeSettingsPath?: string | null;
      /** MCP config with the project map server; absent when the setting is off. */
      claudeMcpConfigPath?: string | null;
      /** Directory with the bundled `nakhoda` CLI, put first on the agent's PATH. */
      cliBinDir?: string;
      /** Launch settings of the crew member this workspace runs for. */
      crew?: CrewLaunch;
      /** Claude engines: the session's name in `claude agents` and /resume. */
      sessionName?: string;
      /** Claude engines: the mode the turn starts in. */
      permissionMode?: ChatPermissionMode;
      /** Claude engines: answers permission prompts; without it (or in legacy mode) they are refused. */
      onPermissionRequest?: PermissionRequestHandler;
      /** Ask for a suggested next prompt (engines with `promptSuggestions`); not in legacy mode. */
      suggest?: boolean;
      /** Sent with the prompt; only where chatImagesRefusal has no objection. */
      images?: ChatImage[];
      /** Last reported total per Claude session; updated in place. */
      sessionCosts?: SessionCost[];
    },
    cb: ChatTurnCallbacks
  ): void {
    if (this.active.has(workspace.id)) throw new ChatBusyError(workspace.id);

    const env = buildAgentEnv({
      engine: workspace.engine,
      accountEnv: adapterFor(workspace.engine).launch.env(workspace.engine),
      workspaceId: workspace.id,
      parentId: workspace.parentId,
      socketPath: opts.socketPath,
      serverUrl: opts.serverUrl,
      cliBinDir: opts.cliBinDir,
      crewEnv: opts.crew?.env,
    });

    let bin: string;
    let args: string[];
    const permissionHandler = isClaudeEngine(workspace.engine) && chatPromptsViaStdio() ? opts.onPermissionRequest : undefined;

    if (isClaudeEngine(workspace.engine)) {
      bin = "claude";
      args = claudeChatArgs(prompt, workspace.sessionId, { ...opts, stdio: Boolean(permissionHandler) });
    } else if (workspace.engine === "agy") {
      bin = "agy";
      args = ["-p", prompt];
    } else {
      bin = process.env.SHELL || "/bin/zsh";
      args = ["-lc", prompt];
    }

    cb.onUpdateWorkspace({
      status: "working",
      activity: `Running ${bin}…`,
      needsAttention: false,
      updatedAt: Date.now(),
    });

    const child = spawn(bin, args, {
      cwd: workspace.cwd,
      env,
      stdio: [permissionHandler ? "pipe" : "ignore", "pipe", "pipe"],
      // Own process group, so signalTurn reaches the whole tree.
      detached: true,
    });
    child.once("spawn", () => cb.onStarted?.());
    const turn: ActiveTurn = { child, interrupted: false };
    this.active.set(workspace.id, turn);
    // Open permission prompts by request id; all are aborted once the process is gone.
    const prompts = new Map<string, AbortController>();
    const writeLine = (msg: unknown): void => {
      if (child.stdin && !child.stdin.destroyed && child.stdin.writable) child.stdin.write(`${JSON.stringify(msg)}\n`);
    };
    // stdin errors (EPIPE once the process died) surface through "close"; unhandled they would crash the daemon.
    child.stdin?.on("error", () => undefined);
    const suggest = Boolean(permissionHandler && opts.suggest);
    if (permissionHandler) {
      // Not --prompt-suggestions: an older CLI refuses to start with it, but ignores this field.
      if (suggest) writeLine({ type: "control_request", request_id: "init", request: { subtype: "initialize", promptSuggestions: true } });
      writeLine({ type: "user", message: { role: "user", content: userContent(prompt, opts.images) }, parent_tool_use_id: null });
    }
    const answerPrompt = (requestId: string, request: Record<string, unknown>): void => {
      // After the turn nobody waits for a prompt, and stdin is closed, so not even a denial could be sent.
      if (!permissionHandler || settled) return;
      if (request.subtype !== "can_use_tool" || typeof request.tool_name !== "string") {
        writeLine({ type: "control_response", response: { subtype: "error", request_id: requestId, error: `unsupported control request: ${String(request.subtype)}` } });
        return;
      }
      const input = request.input && typeof request.input === "object" ? (request.input as Record<string, unknown>) : {};
      const controller = new AbortController();
      prompts.set(requestId, controller);
      void permissionHandler(request.tool_name, input, controller.signal)
        .catch((err: unknown): PermissionReply => ({
          behavior: "deny",
          message: `Nakhoda could not ask the user: ${err instanceof Error ? err.message : String(err)}`,
        }))
        .then((reply) => {
          // A cancelled prompt (turn over, or Claude withdrew it) must not be answered.
          if (prompts.delete(requestId) && !controller.signal.aborted) {
            writeLine({ type: "control_response", response: { subtype: "success", request_id: requestId, response: reply } });
          }
        });
    };
    // Only clear our own entry: a late event must never evict a newer turn.
    const release = (): void => {
      if (this.active.get(workspace.id) === turn) this.active.delete(workspace.id);
    };
    let settled = false;
    let backgroundTasks = false;
    const complete = (): void => {
      settled = true;
      cb.onUpdateWorkspace({
        status: "done",
        activity: "Ready",
        needsAttention: false,
        unread: workspace.unread + 1,
        updatedAt: Date.now(),
      });
      cb.onComplete(fullReply);
    };
    const parseStreamJson = isClaudeEngine(workspace.engine);

    let buffer = "";
    let fullReply = "";
    let stderrText = "";

    const assistantMsgId = crypto.randomUUID();
    let emittedAssistant = false;
    let contextTokens: number | undefined;
    let lastModel: string | undefined;
    const costs = new TurnCosts(opts.sessionCosts ?? [], workspace.sessionId);

    const appendPlainLine = (line: string): void => {
      fullReply += (fullReply ? "\n" : "") + line;
      emittedAssistant = true;
      cb.onMessage({
        id: assistantMsgId,
        role: "assistant",
        content: fullReply,
        timestamp: Date.now(),
      });
    };

    const handleLine = (line: string): void => {
      // Only Claude speaks stream-json; other engines may print JSON that is real output.
      if (!parseStreamJson) {
        appendPlainLine(line);
        return;
      }
      let evt: Record<string, unknown>;
      try {
        evt = JSON.parse(line) as Record<string, unknown>;
      } catch {
        appendPlainLine(line);
        return;
      }
      if (evt.type === "control_request" && typeof evt.request_id === "string" && evt.request && typeof evt.request === "object") {
        answerPrompt(evt.request_id, evt.request as Record<string, unknown>);
        return;
      }
      if (evt.type === "control_cancel_request" && typeof evt.request_id === "string") {
        prompts.get(evt.request_id)?.abort(PROMPT_WITHDRAWN);
        prompts.delete(evt.request_id);
        return;
      }
      if (evt.type === "control_response") return;
      // A newer turn, or a close, has taken over.
      if (settled && turn.interrupted) return;
      if (evt.type === "prompt_suggestion") {
        const text = parseSuggestion(evt.suggestion);
        // Output can still arrive after the process ended and a newer turn began.
        if (settled && text && !this.active.has(workspace.id)) cb.onSuggestion?.(text);
        return;
      }
      if (evt.subtype === "background_tasks_changed") backgroundTasks = Array.isArray(evt.tasks) && evt.tasks.length > 0;
      const sessionId = evt.session_id && typeof evt.session_id === "string" ? evt.session_id : undefined;
      if (sessionId) {
        costs.sessionSeen(sessionId);
        cb.onUpdateWorkspace({ sessionId });
      }

      if (evt.type === "assistant" && evt.message && typeof evt.message === "object") {
        const message = evt.message as { model?: unknown; content?: Array<Record<string, unknown>>; usage?: Record<string, unknown> };
        // The result event sums every call; one call's prompt is the context a next turn would re-read. Subagent calls carry parent_tool_use_id.
        if (message.usage && !evt.parent_tool_use_id) {
          const u = message.usage;
          contextTokens = Number(u.input_tokens ?? 0) + Number(u.cache_read_input_tokens ?? 0) + Number(u.cache_creation_input_tokens ?? 0);
          // "<synthetic>" is Claude Code's own text, such as an API error.
          if (typeof message.model === "string" && message.model !== "<synthetic>") lastModel = message.model;
        }
        for (const block of message.content ?? []) {
          if (block.type === "text" && typeof block.text === "string") {
            fullReply = block.text;
            emittedAssistant = true;
            cb.onMessage({
              id: assistantMsgId,
              role: "assistant",
              content: fullReply,
              timestamp: Date.now(),
            });
          } else if (block.type === "tool_use") {
            const toolName = String(block.name ?? "tool");
            cb.onUpdateWorkspace({ activity: `Using ${toolName}…` });
            cb.onMessage({
              id: crypto.randomUUID(),
              role: "tool",
              toolName,
              toolInput: JSON.stringify(block.input ?? {}, null, 2),
              content: `Tool call: ${toolName}`,
              timestamp: Date.now(),
            });
          }
        }
      } else if (evt.type === "result") {
        // One prompt per process: closing stdin lets Claude exit once the turn is over.
        if (permissionHandler) child.stdin?.end();
        const usage = (evt.usage ?? {}) as Record<string, number>;
        const tokens: TokenCounts = {
          inputTokens: Number(usage.input_tokens ?? 0),
          outputTokens: Number(usage.output_tokens ?? 0),
          cacheReadTokens: Number(usage.cache_read_input_tokens ?? 0),
          cacheWriteTokens: Number(usage.cache_creation_input_tokens ?? 0),
        };
        const model = primaryModel(evt.modelUsage);
        // shortcut: the long-prompt tier (Haiku 5.5) is picked by the turn's summed prompt, not per request, so a turn of many
        // calls is estimated too high; upgrade when assistant events carry each call's final output tokens.
        // modelUsage covers the whole session, so the model of this turn's own calls goes first.
        const cost = costs.turnCost(evt.total_cost_usd, sessionId ?? workspace.sessionId, () => estimateCostUsd(lastModel ?? model, tokens));
        if (typeof evt.result === "string" && evt.result && !emittedAssistant) {
          fullReply = evt.result;
          emittedAssistant = true;
          cb.onMessage({
            id: assistantMsgId,
            role: "assistant",
            content: fullReply,
            timestamp: Date.now(),
            usage: { ...tokens, costUsd: cost ?? 0 },
          });
        }
        cb.onUsage?.({ model, ...tokens, costUsd: cost, ...(contextTokens === undefined ? {} : { contextTokens }) });
        cb.onUpdateWorkspace({
          usage: {
            inputTokens: workspace.usage.inputTokens + tokens.inputTokens,
            outputTokens: workspace.usage.outputTokens + tokens.outputTokens,
            cacheReadTokens: (workspace.usage.cacheReadTokens ?? 0) + tokens.cacheReadTokens,
            cacheWriteTokens: (workspace.usage.cacheWriteTokens ?? 0) + tokens.cacheWriteTokens,
            costUsd: workspace.usage.costUsd + (cost ?? 0),
          },
        });
        // The process stays seconds longer for the suggestion; the turn must not. A background task still brings
        // another answer, and a failed turn is told by its exit code: both wait for the end of the process.
        const alive = child.exitCode === null && child.signalCode === null;
        if (suggest && alive && !settled && !turn.interrupted && !backgroundTasks && evt.subtype === "success" && !evt.is_error) {
          release();
          this.lingering.set(workspace.id, turn);
          const deadline = setTimeout(() => void this.endLingering(workspace.id), LINGER_MAX_MS).unref();
          child.once("exit", () => clearTimeout(deadline));
          complete();
        }
      }
    };

    const stdoutDecoder = new StringDecoder("utf8");
    child.stdout?.on("data", (chunk: Buffer) => {
      buffer += stdoutDecoder.write(chunk);
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim()) handleLine(line);
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      // Only the tail is ever reported; keep memory bounded for chatty agents.
      stderrText = (stderrText + chunk.toString("utf8")).slice(-MAX_STDERR_CHARS);
    });

    const abortPrompts = (): void => {
      for (const controller of prompts.values()) controller.abort();
      prompts.clear();
    };

    child.on("error", (err) => {
      // With a pid it did start, and this is a refused signal (sudo): the turn ends with the process, through "close".
      if (child.pid !== undefined) {
        logEvent("warn", "chat", "signal_failed", { workspaceId: workspace.id, error: errorMessage(err) });
        return;
      }
      abortPrompts();
      release();
      if (settled) return;
      settled = true;
      cb.onUpdateWorkspace({
        status: "error",
        activity: `Failed to start ${bin}`,
        needsAttention: true,
        updatedAt: Date.now(),
      });
      cb.onError(`Could not spawn ${bin}: ${err.message}`);
    });

    child.on("exit", () => {
      if (this.lingering.get(workspace.id) === turn) this.lingering.delete(workspace.id);
    });

    child.on("close", (code, signal) => {
      abortPrompts();
      release();
      if (settled) return;
      settled = true;
      buffer += stdoutDecoder.end();
      if (buffer.trim()) handleLine(buffer.trim());

      if (turn.interrupted) {
        cb.onUpdateWorkspace({
          status: "idle",
          activity: "Interrupted",
          needsAttention: false,
          updatedAt: Date.now(),
        });
        cb.onInterrupted(fullReply);
      } else if (code !== 0) {
        // Partial output does not make a failed run a success.
        const detail = stderrText.trim().slice(-2000);
        const end = signal ? `was stopped by ${signal}` : `exited with code ${code}`;
        const msg = detail ? `${bin} ${end}: ${detail}` : `${bin} ${end}`;
        cb.onUpdateWorkspace({
          status: "error",
          activity: `Exited (${signal ?? code})`,
          needsAttention: true,
          updatedAt: Date.now(),
        });
        cb.onError(msg);
      } else {
        complete();
      }
    });
  }
}
