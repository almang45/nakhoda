import fs, { type FSWatcher } from "node:fs";
import path from "node:path";
import { validateKeymap, type KeymapIssue, type KeymapState } from "@nakhoda/shared";
import { errorCode, errorMessage, logEvent } from "./log.js";
import { readRegularFile, writeFileAtomic } from "./safeFs.js";

export const KEYMAP_FILE = "keymap.json";
/** A keymap is a few dozen lines; anything near this is not one. */
export const MAX_KEYMAP_BYTES = 64 * 1024;
export const KEYMAP_DEBOUNCE_MS = 200;

/** A PUT whose keymap has issues: nothing was written. */
export class KeymapInvalidError extends Error {
  readonly status: number = 400;
  constructor(readonly issues: KeymapIssue[]) {
    super(`keymap has ${issues.length} invalid ${issues.length === 1 ? "entry" : "entries"}`);
  }
}

/** keymap.json on disk has problems: a save would drop what the daemon could not read, so nothing was written. */
export class KeymapFileProblemsError extends KeymapInvalidError {
  override readonly status = 409;
  constructor(issues: KeymapIssue[]) {
    super(issues);
    this.message = "keymap.json has problems; fix it by hand, then save again";
  }
}

/** keymap.json holds a valid edit the daemon had not loaded: the client's overrides do not include it. */
export class KeymapChangedError extends KeymapInvalidError {
  override readonly status = 409;
  constructor() {
    super([]);
    this.message = "keymap.json changed on disk; try again";
  }
}

// Not followed (a symlink could point anywhere) and, through save's check, never replaced.
const NOT_REGULAR: KeymapState = {
  bindings: {},
  issues: [{ chord: "", value: null, error: "keymap.json is a symlink or not a regular file; not loaded" }],
};

const ignore = (): void => undefined;

const sameState = (a: KeymapState, b: KeymapState): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * `<data dir>/keymap.json`: the user's overrides of the web UI keymap, hand-editable while the daemon runs
 * (unlike state.json). The daemon only writes it on an explicit save; a failed load never touches the file.
 */
export class KeymapStore {
  readonly file: string;
  private state: KeymapState = { bindings: {}, issues: [] };
  private watcher: FSWatcher | null = null;
  private timer: NodeJS.Timeout | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly dataDir: string,
    private readonly onChange: (state: KeymapState) => void
  ) {
    this.file = path.join(dataDir, KEYMAP_FILE);
  }

  current(): KeymapState {
    return this.state;
  }

  /** Reads the file again; broadcasts when the result changed. Missing file = no overrides. */
  load(): Promise<KeymapState> {
    return this.serial(async () => {
      const next = await this.read();
      for (const issue of next.issues) {
        logEvent("warn", "keymap", "invalid_binding", { chord: issue.chord, error: issue.error });
      }
      this.adopt(next);
      return next;
    });
  }

  /** One load or save at a time: a reload that read before a save's rename must not assign after it. */
  private serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task);
    // The queue only orders the next task; the caller gets this one's result or error.
    this.queue = run.then(ignore, ignore);
    return run;
  }

  private adopt(next: KeymapState): void {
    const changed = !sameState(this.state, next);
    this.state = next;
    if (changed) this.onChange(next);
  }

  private async read(): Promise<KeymapState> {
    let file;
    try {
      file = await readRegularFile(this.file, MAX_KEYMAP_BYTES + 1);
    } catch (err) {
      return { bindings: {}, issues: [{ chord: "", value: null, error: `keymap.json could not be read: ${errorMessage(err)}` }] };
    }
    if (file === null) return (await this.exists()) ? NOT_REGULAR : { bindings: {}, issues: [] };
    if (file.size > MAX_KEYMAP_BYTES) {
      return { bindings: {}, issues: [{ chord: "", value: null, error: `keymap.json is larger than ${MAX_KEYMAP_BYTES} bytes` }] };
    }
    if (file.text.trim() === "") return { bindings: {}, issues: [] };
    let raw: unknown;
    try {
      raw = JSON.parse(file.text);
    } catch (err) {
      return { bindings: {}, issues: [{ chord: "", value: null, error: `keymap.json is not valid JSON: ${errorMessage(err)}` }] };
    }
    return validateKeymap(raw);
  }

  /** True when something is at the path: readRegularFile answers null for a symlink or a directory too. */
  private async exists(): Promise<boolean> {
    try {
      await fs.promises.lstat(this.file);
      return true;
    } catch (err) {
      if (errorCode(err) === "ENOENT") return false;
      throw err;
    }
  }

  /**
   * Replaces the whole file; any issue rejects the save and leaves the file as it was. So does a file on disk
   * with problems or with an edit not loaded yet: the overrides a client sends hold only what the daemon had read.
   */
  save(raw: unknown): Promise<KeymapState> {
    return this.serial(async () => {
      const next = validateKeymap(raw);
      if (next.issues.length > 0) throw new KeymapInvalidError(next.issues);
      const onDisk = await this.read();
      if (onDisk.issues.length > 0) {
        this.adopt(onDisk);
        throw new KeymapFileProblemsError(onDisk.issues);
      }
      if (!sameState(this.state, onDisk)) {
        this.adopt(onDisk);
        throw new KeymapChangedError();
      }
      await writeFileAtomic(this.file, `${JSON.stringify(next.bindings, null, 2)}\n`, { mode: 0o600 });
      logEvent("info", "keymap", "saved", { bindings: Object.keys(next.bindings).length });
      this.adopt(next);
      return next;
    });
  }

  /** Watches the data dir (editors replace the file by rename, which a watch on the file itself would miss). */
  watch(): void {
    try {
      this.watcher = fs.watch(this.dataDir, (_event, name) => {
        // Some platforms give no name; reloading then is cheap.
        if (name === null || name === KEYMAP_FILE) this.scheduleReload();
      });
      // The HTTP server keeps the daemon alive, never this watcher.
      this.watcher.unref();
      this.watcher.on("error", (err) => {
        logEvent("warn", "keymap", "watch_failed", { error: errorMessage(err) });
        this.stop();
      });
    } catch (err) {
      // Network homes and some Linux filesystems: Settings has a Reload button for this.
      logEvent("warn", "keymap", "watch_failed", { error: errorMessage(err) });
    }
  }

  private scheduleReload(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.load().catch((err: unknown) => logEvent("warn", "keymap", "reload_failed", { error: errorMessage(err) }));
    }, KEYMAP_DEBOUNCE_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.watcher?.close();
    this.watcher = null;
  }
}
