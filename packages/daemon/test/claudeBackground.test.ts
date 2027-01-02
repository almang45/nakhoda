import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isBusy, listAccountSessions, parseAgentsJson, parseBackgroundId, stopBackgroundSession } from "../src/claudeBackground.js";

describe("parseAgentsJson", () => {
  it("keeps background sessions and drops interactive or malformed rows", () => {
    const out = JSON.stringify([
      { id: "ef9e1f4f", cwd: "/work", kind: "background", startedAt: 1, name: "✳ JCA build", state: "stopped", pid: 7, sessionId: "ef9e1f4f-58fa-4ac8-aaea-16e6c46071b3" },
      { id: "aaaa1111", cwd: "/work", kind: "interactive", name: "tui" },
      { id: "bad id; rm -rf /", kind: "background" },
      { id: "bbbb2222", kind: "background", cwd: "relative", name: 7, sessionId: "--help" },
      null,
    ]);
    expect(parseAgentsJson(out, "gdn")).toEqual([
      { id: "ef9e1f4f", name: "JCA build", cwd: "/work", state: "stopped", startedAt: 1, sessionId: "ef9e1f4f-58fa-4ac8-aaea-16e6c46071b3", running: true, account: "gdn" },
      { id: "bbbb2222", name: null, cwd: null, state: "unknown", startedAt: null, running: false, account: "gdn" },
    ]);
  });

  it("rejects output that is not an array", () => {
    expect(() => parseAgentsJson("{}", "gdn")).toThrow(/array/);
  });

  it("names every session with a process, interactive ones too", async () => {
    const rows = [{ kind: "interactive", pid: 1, sessionId: "a" }, { kind: "background", id: "b", pid: 2, sessionId: "b" }, { kind: "background", sessionId: "gone" }, { pid: 3 }, null];
    const listed = await listAccountSessions("work", {}, async () => JSON.stringify(rows));
    expect(listed.running).toEqual(new Set(["a", "b"]));
    expect(listed.agents.map((a) => a.id)).toEqual(["b"]);
  });

  it("reads the interactive sessions a process has open, with the state their status means", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const open = { kind: "interactive", pid: 7, sessionId: id, startedAt: 5 };
    const rows = [
      ...["busy", "waiting", "idle", "new-status"].map((status) => ({ ...open, status })),
      { ...open, pid: undefined },
      { ...open, sessionId: "--help" },
      { ...open, startedAt: undefined },
      { ...open, kind: "background" },
    ];
    const { interactive } = await listAccountSessions("work", {}, async () => JSON.stringify(rows));
    expect(interactive).toEqual(["working", "blocked", "done", undefined].map((state) => ({ pid: 7, sessionId: id, startedAt: 5, state })));
  });

  it("passes the account env to the runner", async () => {
    let seen: Record<string, string> | undefined;
    const { agents } = await listAccountSessions("alm", { CLAUDE_CONFIG_DIR: "/h/.claude-alm" }, async (env) => {
      seen = env;
      return "[]";
    });
    expect(agents).toEqual([]);
    expect(seen?.CLAUDE_CONFIG_DIR).toBe("/h/.claude-alm");
  });
});

describe("parseBackgroundId", () => {
  it("accepts ids and rejects anything that could reach a command line", () => {
    expect(parseBackgroundId("ef9e1f4f")).toBe("ef9e1f4f");
    for (const bad of ["", "--help", "a b", "x;y", 5, null]) {
      expect(() => parseBackgroundId(bad)).toThrow();
    }
  });
});

describe("stopBackgroundSession", () => {
  it("runs claude stop with a checked id, without a shell, and reports a failure", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-stop-"));
    try {
      await fs.writeFile(path.join(dir, "claude"), '#!/bin/sh\necho "$CLAUDE_CONFIG_DIR $#:$*" > "$OUT"\nexit "$CODE"\n', { mode: 0o755 });
      const env = { PATH: `${dir}:/usr/bin:/bin`, OUT: path.join(dir, "out"), CLAUDE_CONFIG_DIR: "/cfg", CODE: "0" };
      await stopBackgroundSession("ef9e1f4f", env);
      expect(await fs.readFile(env.OUT, "utf8")).toBe("/cfg 2:stop ef9e1f4f\n");
      await expect(stopBackgroundSession("ef9e1f4f", { ...env, CODE: "3" })).rejects.toThrow();
      await fs.rm(env.OUT);
      await expect(stopBackgroundSession("--all", env)).rejects.toThrow(/background session id/);
      await expect(fs.access(env.OUT)).rejects.toThrow();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("isBusy", () => {
  it("is a running session that is not known to rest", () => {
    expect(["working", "blocked", "unknown", "new-state"].map((state) => isBusy({ running: true, state }))).toEqual([true, true, true, true]);
    expect(["done", "idle", "stopped", "failed"].map((state) => isBusy({ running: true, state }))).toEqual([false, false, false, false]);
    expect(isBusy({ running: false, state: "working" })).toBe(false);
  });
});
