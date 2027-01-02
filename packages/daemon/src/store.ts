import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { resolveLegacyDataDir, resolveLegacySocketPath, resolveNakhodaPaths } from "@nakhoda/shared/paths";
import { adoptLegacyDataDir, rewriteLegacyPaths } from "./legacyDataDir.js";
import { assertValidToken } from "./auth.js";
import { addLogSecret, errorMessage, logEvent, openLogFile } from "./log.js";
import { migrateLegacyState, migrationChanged } from "./stateMigration.js";
import { normalizeHierarchy } from "./hierarchy.js";
import { writeFileAtomic } from "./safeFs.js";
import { defaultSettings, dropLostOrchestrator, normalizeSettings } from "./settings.js";
import { normalizeClosed, normalizeClosedOrchestrators, type ClosedOrchestrator } from "./closedWorkspaces.js";
import { isFields, repairJobs, repairRecords } from "./goalRecord.js";
import { linkGoals, migrateRequests, repairLinks, requestsMigrated } from "./requests.js";
import { normalizeSessionCosts, type SessionCost } from "./sessionCosts.js";
import { normalizeSpaces, normalizeWorkspaceSpaces } from "./spaces.js";
import type {
  ClosedWorkspace,
  CrewJob,
  CrewMember,
  NakhodaSettings,
  ScheduledPrompt,
  Space,
  WatchInfo,
  WorkRequest,
  Workspace,
} from "@nakhoda/shared";

const SAVE_DEBOUNCE_MS = 250;
const SAVE_RETRY_MS = 5000;

export interface PersistedState {
  workspaces: Workspace[];
  spaces: Space[];
  crew: CrewMember[];
  jobs: CrewJob[];
  schedules: ScheduledPrompt[];
  settings: NakhodaSettings;
  watches: WatchInfo[];
  requests: WorkRequest[];
  /** Recently closed workspaces, newest first. */
  closed: ClosedWorkspace[];
  /** Orchestrators that were closed, newest first, with the children that stayed open: the next one started from a crew card takes over. */
  closedOrchestrators?: ClosedOrchestrator[];
  /** Least recently used first. */
  sessionCosts: SessionCost[];
  /** Set once errors carry `errorSeenAt`; false for a state from a version that never cleared them. */
  errorsTracked: boolean;
}

/** What is no object cannot be repaired. */
function usableEntries<T>(list: string, value: T[] | undefined): T[] {
  const kept = Array.isArray(value) ? value.filter(isFields) : [];
  if (value !== undefined && kept.length !== value?.length) logEvent("warn", "store", "damaged_entries_dropped", { list });
  return kept;
}

/** Errors from before they could be acknowledged would otherwise all light the lamp on the first start. */
function settleOldErrors(state: PersistedState): boolean {
  if (state.errorsTracked) return false;
  state.errorsTracked = true;
  const old = state.workspaces.filter((w) => w.status === "error");
  for (const ws of old) {
    ws.errorSeenAt = Date.now();
    ws.needsAttention = false;
  }
  if (old.length > 0) logEvent("info", "store", "old_errors_settled", { count: old.length });
  return true;
}

export class DataStore {
  readonly dataDir: string;
  readonly socketPath: string;
  readonly privateSocketDir: string | null;
  readonly memoryDir: string;
  readonly avatarsDir: string;
  readonly chatImagesDir: string;
  /** Control socket of a 0.2 daemon on the same data; it must not be live while the data is adopted. */
  readonly legacySocketPath: string;
  /** The 0.2 data dir, adopted on first start; null for a pinned data dir. */
  private readonly legacyDataDir: string | null;
  private state: PersistedState = {
    workspaces: [],
    spaces: [],
    crew: [],
    jobs: [],
    schedules: [],
    settings: defaultSettings(),
    watches: [],
    requests: [],
    closed: [],
    sessionCosts: [],
    errorsTracked: true,
  };
  private token = "";
  private saveTimer: NodeJS.Timeout | null = null;
  private saveDue = 0;
  private flushChain: Promise<void> = Promise.resolve();

  constructor(dataDir?: string) {
    const paths = resolveNakhodaPaths(dataDir);
    this.dataDir = paths.dataDir;
    this.socketPath = paths.socketPath;
    this.privateSocketDir = paths.privateSocketDir;
    this.memoryDir = path.join(this.dataDir, "memory");
    this.avatarsDir = path.join(this.dataDir, "avatars");
    this.chatImagesDir = path.join(this.dataDir, "chat-images");
    this.legacyDataDir = resolveLegacyDataDir(dataDir);
    this.legacySocketPath = resolveLegacySocketPath(dataDir);
  }

  async init(): Promise<void> {
    const movedFrom = await adoptLegacyDataDir(this.legacyDataDir, this.dataDir);
    await fs.mkdir(this.dataDir, { recursive: true });
    openLogFile(this.dataDir);
    await fs.mkdir(this.memoryDir, { recursive: true });

    this.token = await this.loadToken();
    addLogSecret(this.token);

    const stateFile = path.join(this.dataDir, "state.json");
    const loaded = await this.loadState(stateFile);
    if (loaded) {
      this.state = loaded;
      const moved = movedFrom ? rewriteLegacyPaths(this.state, movedFrom, this.dataDir) : null;
      if (moved && moved.rewritten > 0) this.state = moved.value;
      // Persist right away so the migration (and its warning) runs once, not on every start.
      const legacyChanged = migrationChanged(migrateLegacyState(this.state));
      // Before anything reads them.
      const recordsRepaired = repairRecords(this.state.requests);
      const jobsRepaired = repairJobs(this.state.jobs);
      const linksRepaired = repairLinks(this.state.requests);
      const requestsChanged = requestsMigrated(migrateRequests(this.state));
      const tree = normalizeHierarchy(this.state.workspaces);
      // After the tree repair, so children follow the root they are attached to now.
      const spacesFixed = normalizeWorkspaceSpaces(this.state.workspaces, this.state.spaces, this.state.settings.orchestrator?.workspaceId);
      const unpinned = dropLostOrchestrator(this.state.settings, this.state.workspaces);
      // After both: it goes by the children's ids and by who is the Orchestrator.
      const goalsLinked = linkGoals(this.state);
      const errorsSeen = settleOldErrors(this.state);
      if (goalsLinked || recordsRepaired || jobsRepaired || linksRepaired || errorsSeen || unpinned || legacyChanged || requestsChanged || (moved?.rewritten ?? 0) > 0 || tree.defaulted > 0 || tree.detached.length > 0 || spacesFixed > 0) await this.flush();
    } else {
      // Seed default crew member if brand new
      const defaultCrewId = "crew-concierge";
      const memPath = path.join(this.memoryDir, "nakhoda-lead.md");
      await fs.writeFile(
        memPath,
        "# Nakhoda Lead Memory\n\n- Coordinates multi-agent tasks across Claude, Antigravity, and shell agents.\n",
        "utf8"
      );
      this.state.crew = [
        {
          id: defaultCrewId,
          name: "Rina",
          role: "Tech Lead & Code Reviewer — careful, thorough, verifies every change.",
          avatarColor: "#6366f1",
          engine: "claude",
          defaultCwd: os.homedir(),
          personality: {
            verbosity: 3,
            formality: 3,
            warmth: 4,
            directness: 4,
            humor: 2,
          },
          memoryPath: memPath,
          createdAt: Date.now(),
          usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
        },
      ];
      await this.flush();
    }
  }

  /** NAKHODA_TOKEN wins so a supervisor (e.g. the desktop shell) can pin the secret without touching disk. */
  private async loadToken(): Promise<string> {
    const override = process.env.NAKHODA_TOKEN?.trim();
    if (override) {
      assertValidToken(override, "NAKHODA_TOKEN");
      return override;
    }

    const tokenFile = path.join(this.dataDir, "token");
    try {
      const existing = (await fs.readFile(tokenFile, "utf8")).trim();
      assertValidToken(existing, `Token file ${tokenFile}`);
      await fs.chmod(tokenFile, 0o600);
      return existing;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }

    const generated = crypto.randomBytes(32).toString("hex");
    // "wx" fails instead of clobbering a token another daemon instance just wrote.
    await fs.writeFile(tokenFile, `${generated}\n`, { mode: 0o600, flag: "wx" });
    return generated;
  }

  /**
   * Returns the persisted state, or null when there is none to load (first run, or a corrupt
   * file that has been moved aside). Other read errors propagate so state is never overwritten.
   */
  private async loadState(stateFile: string): Promise<PersistedState | null> {
    let raw: string;
    try {
      raw = await fs.readFile(stateFile, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }

    let parsed: unknown;
    let parseError: string | null = null;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      parseError = err instanceof Error ? err.message : String(err);
    }
    if (parseError === null && (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))) {
      parseError = "top-level value is not an object";
    }
    if (parseError !== null) {
      // Keep the unreadable file for manual recovery; reseeding over it would be silent data loss.
      const backupPath = `${stateFile}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      await fs.rename(stateFile, backupPath);
      logEvent("error", "store", "state_corrupt_backed_up", { error: parseError, backupPath });
      return null;
    }

    const state = parsed as Partial<PersistedState>;
    return {
      workspaces: state.workspaces ?? [],
      spaces: normalizeSpaces(state.spaces),
      crew: state.crew ?? [],
      jobs: usableEntries("jobs", state.jobs),
      schedules: state.schedules ?? [],
      settings: normalizeSettings(state.settings),
      // Entries are validated when the harness resumes them.
      watches: Array.isArray(state.watches) ? state.watches : [],
      requests: usableEntries("requests", state.requests),
      closed: normalizeClosed(state.closed),
      closedOrchestrators: normalizeClosedOrchestrators(state.closedOrchestrators),
      sessionCosts: normalizeSessionCosts(state.sessionCosts),
      errorsTracked: state.errorsTracked === true,
    };
  }

  getToken(): string {
    return this.token;
  }

  getState(): PersistedState {
    return this.state;
  }

  scheduleSave(delayMs = SAVE_DEBOUNCE_MS): void {
    const due = Date.now() + delayMs;
    // An earlier save covers this one; a pending retry of a failed save must not hold it back.
    if (this.saveTimer && this.saveDue <= due) return;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveDue = due;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveNow();
    }, delayMs);
  }

  /** For changes a kill within the debounce must not lose. A failed save is retried: nothing else may change for hours. */
  saveNow(): void {
    this.flush().catch((err: unknown) => {
      logEvent("error", "store", "state_save_failed", { error: errorMessage(err) });
      this.scheduleSave(SAVE_RETRY_MS);
    });
  }

  /**
   * Writes are serialized so overlapping flushes (debounced save, shutdown) land in call order and an
   * older snapshot can never rename over a newer one.
   * Each write serializes the state current at its turn, so a pending debounced save is redundant.
   */
  flush(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    const run = this.flushChain.then(() => this.writeState());
    // A failed write rejects its own caller's promise; the chain only waits for it to settle.
    this.flushChain = Promise.allSettled([run]).then(() => undefined);
    return run;
  }

  /** When an unreadable state was last moved aside, in epoch ms; 0 for never. What is older may belong to that state. */
  async damagedStateAt(): Promise<number> {
    const backups = (await fs.readdir(this.dataDir)).filter((f) => f.startsWith("state.json.corrupt-"));
    const times = await Promise.all(backups.map(async (f) => (await fs.stat(path.join(this.dataDir, f))).ctimeMs));
    return Math.max(0, ...times);
  }

  private async writeState(): Promise<void> {
    const stateFile = path.join(this.dataDir, "state.json");
    await writeFileAtomic(stateFile, JSON.stringify(this.state, null, 2));
  }
}
