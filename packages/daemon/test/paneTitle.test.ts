import { afterEach, describe, expect, it, vi } from "vitest";
import type { Workspace } from "@nakhoda/shared";
import { applyPaneTitles, cleanPaneTitle, endsWithUserShell, isInteractiveShell } from "../src/runtime/paneTitle.js";

const hosts = new Set(["box.local", "box", "localhost"]);

describe("isInteractiveShell", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ["/bin/zsh", true],
    ["-bash", true],
    ["fish -l", true],
    ["/bin/sh /opt/agent/claude --x", false],
    ["/bin/sh -e /opt/agent/claude", false],
    ["claude --resume=1", false],
  ])("%j: %s", (command, shell) => {
    expect(isInteractiveShell(command)).toBe(shell);
  });

  it.each([
    ["/bin/sh /opt/my shell", true, true],
    ["/bin/bash -e /opt/my shell", true, true],
    ["/opt/my shell", true, false],
    ["python3 /opt/my shell", false, true],
    ["claude --tool /opt/my shell", false, true],
    ["/bin/sh /opt/agent/claude /opt/my shell", false, true],
    ["/bin/sh /opt/my shell-agent", false, false],
    ["claude --append-system-prompt use /opt/my shell for scripts", false, false],
  ])("with a script as $SHELL, %j: shell %s, ends with it %s", (command, shell, last) => {
    vi.stubEnv("SHELL", "/opt/my shell");
    expect(isInteractiveShell(command)).toBe(shell);
    expect(endsWithUserShell(command)).toBe(last);
  });
});

describe("cleanPaneTitle", () => {
  it.each([
    ["✳ Orchestrator plugin for alm-plugins", "Orchestrator plugin for alm-plugins"],
    ["⠂ Fix the build", "Fix the build"],
    ["Plain title", "Plain title"],
    ["  ✳  ", null],
    ["box", null],
    ["BOX.local", null],
    ["✳ Claude Code", null],
    ["", null],
    [undefined, null],
    ["a\u0007b\u001b", "ab"],
  ] as const)("%j -> %j", (raw, expected) => {
    expect(cleanPaneTitle(raw, hosts)).toBe(expected);
  });

  it("caps the length", () => {
    expect(cleanPaneTitle("x".repeat(500), hosts)).toHaveLength(120);
  });

  it("treats the real host name as a placeholder by default", async () => {
    const os = await import("node:os");
    expect(cleanPaneTitle(os.hostname())).toBeNull();
  });
});

describe("applyPaneTitles", () => {
  const ws = (id: string, over: Partial<Workspace> = {}): Workspace =>
    ({ id, name: id, backend: "tmux", externalRef: `jd-${id}`, ...over }) as Workspace;

  it("sets changed titles on tmux workspaces and reports only those", () => {
    const a = ws("a");
    const b = ws("b", { title: "Same" });
    const c = ws("c", { title: "Kept" });
    const chat = ws("d", { backend: "chat" });
    const changed = applyPaneTitles(
      [a, b, c, chat],
      [
        { name: "jd-a", title: "✳ New session" },
        { name: "jd-b", title: "Same" },
        { name: "jd-c", title: "box" },
        { name: "jd-d", title: "Ignored" },
      ],
      hosts
    );
    expect(changed).toEqual([a]);
    expect(a.title).toBe("New session");
    expect(c.title).toBe("Kept");
    expect(chat.title).toBeUndefined();
  });

  it("names a raw shell after its foreground program and by its own name back at the prompt", () => {
    const shell = ws("s", { engine: "shell" });
    expect(applyPaneTitles([shell], [{ name: "jd-s", currentCommand: "caffeinate" }], hosts)).toEqual([shell]);
    expect(shell.title).toBe("caffeinate");

    expect(applyPaneTitles([shell], [{ name: "jd-s", currentCommand: "caffeinate" }], hosts)).toEqual([]);

    expect(applyPaneTitles([shell], [{ name: "jd-s", currentCommand: "-bash" }], hosts)).toEqual([shell]);
    expect(shell.title).toBeUndefined();
  });

  it("names a raw shell running Claude Code after its session, not its version", () => {
    const shell = ws("s", { engine: "shell" });
    const poll = (title: string, currentCommand = "2.1.348") =>
      applyPaneTitles([shell], [{ name: "jd-s", title, currentCommand }], hosts);
    poll("✳ Claude Code");
    expect(shell.title).toBe("claude");
    poll("✳ Fix login");
    expect(shell.title).toBe("Fix login");
    // A placeholder between turns keeps the last real name.
    expect(poll("✳ Claude Code")).toEqual([]);
    poll("✳ Fix login", "bash");
    expect(shell.title).toBeUndefined();
  });

  it("keeps a raw shell's own name but titles a Herdr import of an agent", () => {
    const shell = ws("s", { engine: "shell" });
    const herdrShell = ws("z", { engine: "shell", herdr: { address: "t5", shell: true } });
    const herdr = ws("h", { engine: "shell", herdr: { address: "t2t" } });
    const changed = applyPaneTitles(
      [shell, herdrShell, herdr],
      [
        { name: "jd-s", title: "me@box: ~/repo", currentCommand: "zsh" },
        { name: "jd-z", title: "me@box: ~/repo", currentCommand: "bash" },
        { name: "jd-h", title: "✳ Orchestrator plugin" },
      ],
      hosts
    );
    expect(changed).toEqual([herdr]);
    expect(shell.title).toBeUndefined();
    expect(herdrShell.title).toBeUndefined();
    expect(herdr.title).toBe("Orchestrator plugin");
  });

  it("skips workspaces without a live session", () => {
    const a = ws("a");
    expect(applyPaneTitles([a, ws("x", { externalRef: undefined })], [], hosts)).toEqual([]);
  });
});
