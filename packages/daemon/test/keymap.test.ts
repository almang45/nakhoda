import fs from "node:fs/promises";
import { EventEmitter } from "node:events";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { KeymapState, ServerEvent } from "@nakhoda/shared";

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
// The real opener would launch Finder or a desktop app from the test run.
vi.mock("../src/openPath.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/openPath.js")>()),
  openPath: vi.fn(async (candidates: string[]) => ({ target: candidates[0], revealed: true })),
}));

const { KEYMAP_DEBOUNCE_MS, KeymapChangedError, KeymapFileProblemsError, KeymapInvalidError, KeymapStore, MAX_KEYMAP_BYTES } = await import("../src/keymap.js");
const { startServer } = await import("../src/server.js");
const { openPath } = await import("../src/openPath.js");

let dir: string;

beforeEach(async () => {
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-keymap-"));
});

afterEach(async () => {
  vi.useRealTimers();
  await fs.rm(dir, { recursive: true, force: true });
});

const file = () => path.join(dir, "keymap.json");

describe("KeymapStore.load", () => {
  it("treats a missing or blank file as no overrides", async () => {
    const onChange = vi.fn();
    const store = new KeymapStore(dir, onChange);
    expect(await store.load()).toEqual({ bindings: {}, issues: [] });
    await fs.writeFile(file(), "  \n");
    expect(await store.load()).toEqual({ bindings: {}, issues: [] });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("reports invalid JSON, keeps the defaults and leaves the file untouched", async () => {
    await fs.writeFile(file(), "{ nope");
    const store = new KeymapStore(dir, vi.fn());
    const state = await store.load();
    expect(state.bindings).toEqual({});
    expect(state.issues).toHaveLength(1);
    expect(state.issues[0].error).toMatch(/^keymap.json is not valid JSON: /);
    expect(await fs.readFile(file(), "utf8")).toBe("{ nope");
    expect(process.stderr.write).toHaveBeenCalledWith(expect.stringContaining('"invalid_binding"'));
  });

  it("keeps valid entries and reports the invalid ones of a mixed file", async () => {
    await fs.writeFile(file(), JSON.stringify({ "ctrl-j": "workspace.next", "ctrl-k": "nope", "alt-u": null }));
    const onChange = vi.fn();
    const state = await new KeymapStore(dir, onChange).load();
    expect(state.bindings).toEqual({ "ctrl-j": "workspace.next", "alt-u": null });
    expect(state.issues).toEqual([{ chord: "ctrl-k", value: "nope", error: 'unknown action "nope"' }]);
    expect(onChange).toHaveBeenCalledExactlyOnceWith(state);
  });

  it("refuses an oversized file, a directory or a symlink", async () => {
    await fs.writeFile(file(), " ".repeat(MAX_KEYMAP_BYTES + 1));
    expect((await new KeymapStore(dir, vi.fn()).load()).issues[0].error).toMatch(/larger than/);
    await fs.rm(file());
    await fs.mkdir(file());
    const notRegular = /^keymap.json is a symlink or not a regular file/;
    expect((await new KeymapStore(dir, vi.fn()).load()).issues[0].error).toMatch(notRegular);
    await fs.rm(file(), { recursive: true });
    await fs.writeFile(path.join(dir, "real.json"), '{"ctrl-j":"workspace.next"}');
    await fs.symlink(path.join(dir, "real.json"), file());
    const store = new KeymapStore(dir, vi.fn());
    expect((await store.load()).issues[0].error).toMatch(notRegular);
    // A save never renames a regular file over the user's link.
    await expect(store.save({})).rejects.toThrow(/has problems/);
    expect((await fs.lstat(file())).isSymbolicLink()).toBe(true);
  });

  it("reports a file it cannot open", async () => {
    await fs.writeFile(file(), "{}", { mode: 0o000 });
    const state = await new KeymapStore(dir, vi.fn()).load();
    // Root can read anything; elsewhere the read fails and is reported.
    if (process.getuid?.() !== 0) expect(state.issues[0].error).toMatch(/^keymap.json could not be read: /);
  });
});

describe("KeymapStore.save", () => {
  it("writes canonical chords with mode 0600 and broadcasts once", async () => {
    const onChange = vi.fn();
    const store = new KeymapStore(dir, onChange);
    const state = await store.save({ "Shift-Cmd-J": "workspace.next" });
    expect(state).toEqual({ bindings: { "cmd-shift-j": "workspace.next" }, issues: [] });
    expect(JSON.parse(await fs.readFile(file(), "utf8"))).toEqual({ "cmd-shift-j": "workspace.next" });
    expect((await fs.stat(file())).mode & 0o777).toBe(0o600);
    await store.save({ "cmd-shift-j": "workspace.next" });
    expect(onChange).toHaveBeenCalledOnce();
  });

  it("rejects any issue and writes nothing", async () => {
    await fs.writeFile(file(), '{"ctrl-j":"workspace.next"}');
    const store = new KeymapStore(dir, vi.fn());
    const err = await store.save({ "ctrl-j": "workspace.prev", bogus: "x" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KeymapInvalidError);
    expect((err as InstanceType<typeof KeymapInvalidError>).issues).toHaveLength(1);
    expect((err as Error).message).toBe("keymap has 1 invalid entry");
    expect(new KeymapInvalidError([]).message).toBe("keymap has 0 invalid entries");
    expect(await fs.readFile(file(), "utf8")).toBe('{"ctrl-j":"workspace.next"}');
  });
});

describe("KeymapStore.save over a file with problems", () => {
  it("refuses, keeps every hand-written entry and reports the problems", async () => {
    const broken = '{ "ctrl-j": "workspace.next", "ctrl-k": "workspace.prev", }';
    await fs.writeFile(file(), broken);
    const onChange = vi.fn();
    const store = new KeymapStore(dir, onChange);
    const err = await store.save({ "ctrl-l": "nav.crew" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KeymapFileProblemsError);
    expect((err as InstanceType<typeof KeymapFileProblemsError>).status).toBe(409);
    expect(await fs.readFile(file(), "utf8")).toBe(broken);
    // The client learns why, even if it had loaded the file before the bad edit.
    expect(onChange.mock.calls[0][0].issues[0].error).toMatch(/not valid JSON/);

    await fs.writeFile(file(), '{"ctrl-j":"workspace.next","ctrl-k":"pane.zoom"}');
    await expect(store.save({ "ctrl-j": "workspace.next" })).rejects.toBeInstanceOf(KeymapFileProblemsError);
    expect(await fs.readFile(file(), "utf8")).toContain("pane.zoom");
  });
});

describe("KeymapStore.save over an edit not loaded yet", () => {
  it("refuses once, keeps the hand-written entries and broadcasts them", async () => {
    await fs.writeFile(file(), '{"ctrl-j":"workspace.next"}');
    const onChange = vi.fn();
    const store = new KeymapStore(dir, onChange);
    await store.load();
    const edited = { "ctrl-j": "workspace.next", "ctrl-k": "workspace.prev", "ctrl-l": "nav.crew" };
    await fs.writeFile(file(), JSON.stringify(edited));
    const err = await store.save({ "ctrl-j": "workspace.prev" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KeymapChangedError);
    expect(err).toMatchObject({ status: 409, message: "keymap.json changed on disk; try again" });
    expect(JSON.parse(await fs.readFile(file(), "utf8"))).toEqual(edited);
    expect(onChange).toHaveBeenLastCalledWith({ bindings: edited, issues: [] });
    // The retry builds on the adopted entries.
    await store.save({ ...edited, "ctrl-j": "workspace.prev" });
    expect(JSON.parse(await fs.readFile(file(), "utf8"))).toEqual({ ...edited, "ctrl-j": "workspace.prev" });
  });
});

describe("KeymapStore load and save order", () => {
  it("never lets a reload that read before a save put the old keymap back after it", async () => {
    await fs.writeFile(file(), '{"ctrl-j":"workspace.next"}');
    const store = new KeymapStore(dir, vi.fn());
    const old: KeymapState = { bindings: { "ctrl-j": "workspace.next" }, issues: [] };
    let release: (state: KeymapState) => void = () => undefined;
    const reader = store as unknown as { read: () => Promise<KeymapState> };
    const realRead = reader.read.bind(store);
    vi.spyOn(reader, "read")
      .mockImplementationOnce(() => new Promise((resolve) => (release = resolve)))
      .mockImplementation(realRead);
    const reload = store.load();
    const saved = store.save({ "ctrl-l": "nav.crew" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    release(old);
    await reload;
    await saved;
    expect(store.current().bindings).toEqual({ "ctrl-l": "nav.crew" });
    // A failed task does not stall the next one.
    await expect(store.save({ bogus: "x" })).rejects.toBeInstanceOf(KeymapInvalidError);
    expect((await store.load()).bindings).toEqual({ "ctrl-l": "nav.crew" });
  });
});

describe("KeymapStore.watch", () => {
  it("reloads after an edit, debounced, and only for keymap.json", async () => {
    const onChange = vi.fn();
    const store = new KeymapStore(dir, onChange);
    await store.load();
    store.watch();
    try {
      await fs.writeFile(path.join(dir, "state.json"), "{}");
      await fs.writeFile(file(), '{"ctrl-j":"workspace.next"}');
      await vi.waitFor(() => expect(onChange).toHaveBeenCalledOnce(), { timeout: 3000 });
      expect(onChange.mock.calls[0][0]).toEqual({ bindings: { "ctrl-j": "workspace.next" }, issues: [] });
    } finally {
      store.stop();
    }
  });

  it("collapses a burst of events into one reload", async () => {
    vi.useFakeTimers();
    const watcher = Object.assign(new EventEmitter(), { close: vi.fn(), unref: vi.fn() });
    let listener: ((event: string, name: string | null) => void) | undefined;
    const nodeFs = await import("node:fs");
    vi.spyOn(nodeFs.default, "watch").mockImplementation(((_dir: string, fn: typeof listener) => {
      listener = fn;
      return watcher;
    }) as unknown as typeof nodeFs.default.watch);
    const store = new KeymapStore(dir, vi.fn());
    const load = vi.spyOn(store, "load");
    store.watch();
    listener?.("change", "keymap.json");
    listener?.("rename", null);
    listener?.("change", "state.json");
    vi.advanceTimersByTime(KEYMAP_DEBOUNCE_MS - 1);
    expect(load).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(load).toHaveBeenCalledOnce();

    watcher.emit("error", new Error("EMFILE"));
    expect(watcher.close).toHaveBeenCalled();
    expect(process.stderr.write).toHaveBeenCalledWith(expect.stringContaining('"watch_failed"'));
  });

  it("logs a watch it cannot start", async () => {
    const store = new KeymapStore(path.join(dir, "missing"), vi.fn());
    store.watch();
    expect(process.stderr.write).toHaveBeenCalledWith(expect.stringContaining('"watch_failed"'));
    store.stop();
  });
});

describe("keymap routes and events", () => {
  let server: Awaited<ReturnType<typeof startServer>>;
  let baseUrl: string;

  const api = (pathname: string, init: RequestInit = {}) =>
    fetch(`${baseUrl}${pathname}`, {
      ...init,
      headers: { authorization: `Bearer ${server.harness.store.getToken()}`, "content-type": "application/json", ...init.headers },
    });

  beforeEach(async () => {
    vi.stubEnv("NAKHODA_TOKEN", "");
    await fs.writeFile(file(), '{"ctrl-j":"workspace.next","ctrl-k":"nope"}');
    server = await startServer({ host: "127.0.0.1", port: 0, dataDir: dir });
    baseUrl = `http://127.0.0.1:${(server.httpServer.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await server.close();
  });

  it("serves the keymap in the snapshot and from GET, reloading on request", async () => {
    const snap = await server.harness.getSnapshot();
    expect(snap.keymap?.bindings).toEqual({ "ctrl-j": "workspace.next" });
    expect(snap.keymap?.issues).toHaveLength(1);

    await fs.writeFile(file(), "{}");
    const reloaded = (await (await api("/api/keymap?reload=1")).json()) as KeymapState;
    expect(reloaded).toEqual({ bindings: {}, issues: [] });
    expect(await (await api("/api/keymap")).json()).toEqual(reloaded);
  });

  it("PUT saves and broadcasts; an invalid PUT answers 400 with the issues and writes nothing", async () => {
    const events: ServerEvent[] = [];
    server.harness.subscribe((e) => events.push(e));
    expect((await api("/api/keymap", { method: "PUT" })).status).toBe(400);
    const bad = await api("/api/keymap", { method: "PUT", body: JSON.stringify({ "ctrl-j": "nope" }) });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({
      error: "keymap has 1 invalid entry",
      issues: [{ chord: "ctrl-j", value: "nope", error: 'unknown action "nope"' }],
    });
    expect(await fs.readFile(file(), "utf8")).toBe('{"ctrl-j":"workspace.next","ctrl-k":"nope"}');

    // The file on disk still has the "nope" entry: saving now would drop it.
    const refused = await api("/api/keymap", { method: "PUT", body: JSON.stringify({ "ctrl-l": "nav.crew" }) });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as KeymapState).issues).toHaveLength(1);
    expect(await fs.readFile(file(), "utf8")).toBe('{"ctrl-j":"workspace.next","ctrl-k":"nope"}');

    await fs.writeFile(file(), '{"ctrl-j":"workspace.next"}');
    await api("/api/keymap?reload=1");
    const ok = await api("/api/keymap", { method: "PUT", body: JSON.stringify({ "ctrl-l": "nav.crew" }) });
    expect(ok.status).toBe(200);
    expect(events).toContainEqual({ type: "keymap_updated", bindings: { "ctrl-l": "nav.crew" }, issues: [] });
    expect(JSON.parse(await fs.readFile(file(), "utf8"))).toEqual({ "ctrl-l": "nav.crew" });
  });

  it("reveals keymap.json only for requests from this machine", async () => {
    const res = await api("/api/keymap/reveal", { method: "POST" });
    expect(res.status).toBe(200);
    expect(openPath).toHaveBeenCalledWith([server.harness.keymap.file, server.harness.store.dataDir], true);
    expect((await api("/api/keymap/reveal", { method: "POST", headers: { "x-forwarded-for": "100.64.0.7" } })).status).toBe(403);
  });
});
