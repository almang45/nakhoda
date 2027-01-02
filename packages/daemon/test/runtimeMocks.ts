import { vi } from "vitest";
import type { Workspace } from "@nakhoda/shared";
import { andonState } from "../src/ops/andon.js";
import type { ChatRunner, ChatTurnCallbacks } from "../src/runtime/chatRunner.js";

// The real module, not the mock: importing it normally from inside its own vi.mock factory deadlocks.
const { ChatBusyError } = await vi.importActual<typeof import("../src/runtime/chatRunner.js")>(
  "../src/runtime/chatRunner.js"
);

/** Stand-ins for the process-spawning runtimes; wire them in with vi.mock in each test file. */
export class MockTmuxBackend {
  listSessions = vi.fn(async (): Promise<Array<{ name: string; currentCommand: string; activity: number; panePid?: number }>> => []);
  adoptLegacySocket = vi.fn(async (): Promise<boolean> => false);
  createSession = vi.fn(async (_options: {
    sessionName: string;
    cwd: string;
    command: string[];
    sessionEnv?: Record<string, string>;
  }): Promise<void> => undefined);
  ensureSession = vi.fn(async (_options: {
    sessionName: string;
    cwd: string;
    command: string[];
    sessionEnv?: Record<string, string>;
  }): Promise<boolean> => false);
  ensureSupported = vi.fn(async (): Promise<string> => "tmux");
  hasSession = vi.fn(async (_name: string): Promise<boolean> => false);
  sessionGone = vi.fn(async (_name: string): Promise<boolean> => false);
  sendText = vi.fn(async (_name: string, _text: string, _enter?: boolean, assertMayType?: () => void): Promise<void> => assertMayType?.());
  agentTarget = vi.fn(async (name: string): Promise<string> => name);
  exitMark = vi.fn(async (_name: string) => ({ panePid: 1, value: "" }));
  interrupt = vi.fn(async (_name: string): Promise<void> => undefined);
  killSession = vi.fn(async (_name: string): Promise<void> => undefined);
  captureScreen = vi.fn(async (_name: string, _lines?: number): Promise<string> => "tmux screen");
  captureHistory = vi.fn(async (_name: string): Promise<string> => "tmux history");
}

export interface RecordedTurn {
  workspace: Workspace;
  prompt: string;
  opts: { systemPrompt?: string; readGrant?: string; suggest?: boolean };
  cb: ChatTurnCallbacks;
}

/** Mirrors ChatRunner's one-turn-per-workspace contract; tests end turns through the recorded callbacks. */
export class MockChatRunner {
  readonly turns: RecordedTurn[] = [];
  private readonly active = new Set<string>();

  isRunning = vi.fn((workspaceId: string): boolean => this.active.has(workspaceId));
  interrupt = vi.fn((workspaceId: string): boolean => this.active.has(workspaceId));
  afterUndelivered = vi.fn(async (workspaceId: string): ReturnType<ChatRunner["afterUndelivered"]> => (this.isRunning(workspaceId) ? "refused" : "ended"));
  hasProcess = vi.fn((workspaceId: string): boolean => this.isRunning(workspaceId));
  endLingering = vi.fn(async (_workspaceId: string): Promise<void> => undefined);
  killAll = vi.fn((): void => undefined);
  runTurn = vi.fn(
    (workspace: Workspace, prompt: string, opts: { systemPrompt?: string; suggest?: boolean }, cb: ChatTurnCallbacks): void => {
      if (this.active.has(workspace.id)) throw new ChatBusyError(workspace.id);
      this.active.add(workspace.id);
      const settle = <A extends unknown[]>(fn: (...args: A) => void) => (...args: A): void => {
        this.active.delete(workspace.id);
        fn(...args);
      };
      this.turns.push({
        workspace,
        prompt,
        opts,
        cb: {
          ...cb,
          onComplete: settle(cb.onComplete),
          onInterrupted: settle(cb.onInterrupted),
          onError: settle(cb.onError),
        },
      });
      // The real runner flips the workspace to working before spawning.
      cb.onUpdateWorkspace({ status: "working", activity: "Running claude…" });
      cb.onStarted?.();
    }
  );
}

export class MockOpsManager {
  snapshot = vi.fn(async (_workspaces: unknown): Promise<unknown> => ({ stub: true, accountGuard: await this.readAccountGuard() }));
  readWorktrees = vi.fn(async (_force?: boolean): Promise<unknown[]> => []);
  discoverAccounts = vi.fn(async (): Promise<string[]> => []);
  readAccountGuard = vi.fn(async (_defaultAccount?: string | null): Promise<import("@nakhoda/shared").AccountGuardState> => ({
    accounts: {},
    activeAccount: "",
    availableAccounts: [],
    migrationAvailable: false,
    defaultAccount: null,
  }));
  andonState = vi.fn((workspaces: Workspace[]) => andonState(workspaces, ""));
  syncAndonBridge = vi.fn(async (workspaces: Workspace[]) => this.andonState(workspaces));
}
