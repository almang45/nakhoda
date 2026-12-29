import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountUsageWindow, AgentEngine } from "@nakhoda/shared";
import { OverCapError, pickCrewEngine } from "../src/crewEngine.js";
import { engineLimit } from "../src/engineSpaces.js";

// External runtimes are replaced wholesale: no tmux or agent CLI is ever spawned.
vi.mock("../src/runtime/tmux.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/tmux.js")>()),
  TmuxBackend: (await import("./runtimeMocks.js")).MockTmuxBackend,
}));
vi.mock("../src/runtime/chatRunner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/chatRunner.js")>()),
  ChatRunner: (await import("./runtimeMocks.js")).MockChatRunner,
}));
vi.mock("../src/ops/index.js", async () => ({ OpsManager: (await import("./runtimeMocks.js")).MockOpsManager }));

const { NakhodaHarness } = await import("../src/harness.js");
const { JobRuntime } = await import("./jobRuntime.js");

const NOW = 1_800_000_000_000;
const NOW_S = NOW / 1000;
const window = (o: Partial<AccountUsageWindow> = {}): AccountUsageWindow => ({
  h5: 10,
  d7: 10,
  h5Reset: null,
  d7Reset: null,
  updated: NOW_S - 60,
  cap: 90,
  ...o,
});

/** What the account guard can say about one account; `none` is an account it has no numbers for. */
const STATES = {
  none: undefined,
  fresh: window(),
  stale: window({ updated: NOW_S - 16 * 60 }),
  partial: window({ h5: null }),
  full: window({ h5: 95, h5Reset: NOW_S + 600 }),
  fullBoth: window({ h5: 95, h5Reset: NOW_S + 600, d7: 90, d7Reset: NOW_S + 1200 }),
  fullNoReset: window({ d7: 95 }),
};
type State = keyof typeof STATES;

const pick = (engines: AgentEngine[], states: Record<string, State>, defaultAccount: string | null = null): string => {
  const accounts = Object.fromEntries(Object.entries(states).flatMap(([name, s]) => (STATES[s] ? [[name, STATES[s]]] : [])));
  try {
    return pickCrewEngine({ engine: engines[0], engines }, { accounts, defaultAccount }, NOW);
  } catch (err) {
    if (!(err instanceof OverCapError)) throw err;
    return `over cap, reset ${err.earliestReset === null ? "unknown" : `+${err.earliestReset - NOW_S}s`}`;
  }
};
const states = Object.keys(STATES) as State[];

describe("the engine a crew member gets", () => {
  // To change with #182: agy without quota numbers must rank after an account with fresh numbers, not as free.
  it("prefers agy, which has no quota numbers, to a Claude account with stale ones", () => {
    expect(pick(["claude:a", "agy"], { a: "stale" })).toBe("agy");
    expect(pick(["agy", "claude:a"], { a: "fresh" })).toBe("agy");
  });

  it("is the same for every state of one account, alone, next to agy, and as the default account", () => {
    const rows = states.map((a) =>
      [
        a,
        pick(["claude:a"], { a }),
        pick(["claude:a", "agy"], { a }),
        pick(["agy", "claude:a"], { a }),
        pick(["claude"], { a }, "a"),
        pick(["claude", "agy"], { a }),
      ].join(" | ")
    );
    expect(rows).toMatchInlineSnapshot(`
      [
        "none | claude:a | agy | agy | claude | agy",
        "fresh | claude:a | claude:a | agy | claude | agy",
        "stale | claude:a | agy | agy | claude | agy",
        "partial | claude:a | agy | agy | claude | agy",
        "full | over cap, reset +600s | agy | agy | over cap, reset +600s | agy",
        "fullBoth | over cap, reset +1200s | agy | agy | over cap, reset +1200s | agy",
        "fullNoReset | over cap, reset unknown | agy | agy | over cap, reset unknown | agy",
      ]
    `);
  });

  it("is the same for every pair of account states", () => {
    const rows = states.flatMap((a) => states.map((b) => `${a}, ${b}: ${pick(["claude:a", "claude:b"], { a, b })}`));
    expect(rows).toMatchInlineSnapshot(`
      [
        "none, none: claude:a",
        "none, fresh: claude:b",
        "none, stale: claude:a",
        "none, partial: claude:a",
        "none, full: claude:a",
        "none, fullBoth: claude:a",
        "none, fullNoReset: claude:a",
        "fresh, none: claude:a",
        "fresh, fresh: claude:a",
        "fresh, stale: claude:a",
        "fresh, partial: claude:a",
        "fresh, full: claude:a",
        "fresh, fullBoth: claude:a",
        "fresh, fullNoReset: claude:a",
        "stale, none: claude:a",
        "stale, fresh: claude:b",
        "stale, stale: claude:a",
        "stale, partial: claude:a",
        "stale, full: claude:a",
        "stale, fullBoth: claude:a",
        "stale, fullNoReset: claude:a",
        "partial, none: claude:a",
        "partial, fresh: claude:b",
        "partial, stale: claude:a",
        "partial, partial: claude:a",
        "partial, full: claude:a",
        "partial, fullBoth: claude:a",
        "partial, fullNoReset: claude:a",
        "full, none: claude:b",
        "full, fresh: claude:b",
        "full, stale: claude:b",
        "full, partial: claude:b",
        "full, full: over cap, reset +600s",
        "full, fullBoth: over cap, reset +600s",
        "full, fullNoReset: over cap, reset +600s",
        "fullBoth, none: claude:b",
        "fullBoth, fresh: claude:b",
        "fullBoth, stale: claude:b",
        "fullBoth, partial: claude:b",
        "fullBoth, full: over cap, reset +600s",
        "fullBoth, fullBoth: over cap, reset +1200s",
        "fullBoth, fullNoReset: over cap, reset +1200s",
        "fullNoReset, none: claude:b",
        "fullNoReset, fresh: claude:b",
        "fullNoReset, stale: claude:b",
        "fullNoReset, partial: claude:b",
        "fullNoReset, full: over cap, reset +600s",
        "fullNoReset, fullBoth: over cap, reset +1200s",
        "fullNoReset, fullNoReset: over cap, reset unknown",
      ]
    `);
  });
});

describe("the limit on an engine", () => {
  let home: string;
  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-accounts-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
    await fs.mkdir(path.join(home, ".claude-work"));
    await fs.symlink(path.join(home, ".claude-work"), path.join(home, ".claude-office"));
  });
  afterEach(() => fs.rm(home, { recursive: true, force: true }));

  it("covers both names of one account, in the spaces they share", () => {
    const limits = { "claude:work": ["s1", "s2"], "claude:office": ["s2"], agy: ["s3"] };
    expect(engineLimit("claude:office", limits)).toEqual({ name: "claude:work", spaceIds: ["s2"] });
    expect(engineLimit("claude:home", limits)).toBeUndefined();
    expect(engineLimit("claude", limits)).toBeUndefined();
  });

  it("goes by the config dir an agent starts with, for Claude only", () => {
    const limits = { "claude:work": ["s1"], agy: ["s3"] };
    const configDir = path.join(home, ".claude-work");
    expect(engineLimit("claude", limits, configDir)).toEqual({ name: "claude:work", spaceIds: ["s1"] });
    expect(engineLimit("agy", limits, configDir)).toEqual({ name: "agy", spaceIds: ["s3"] });
    expect(engineLimit("shell", limits, configDir)).toBeUndefined();
  });
});

describe("a crew member with plain claude in its list", () => {
  let rt: Awaited<ReturnType<typeof JobRuntime.start>>;
  beforeEach(async () => {
    rt = await JobRuntime.start(NakhodaHarness, "chat");
  });
  afterEach(() => rt.close());

  const blocked = async (listed: AgentEngine[], engine: AgentEngine): Promise<string | undefined> => {
    const member = await rt.harness.hireCrew({ name: "Nova", role: "builder", engine: "agy" });
    const job = await rt.harness.addJob({ title: "T", instructions: "x", crewId: member.id, cwd: rt.dir });
    const ws = rt.harness.findWorkspace(job.workspaceId!)!;
    ws.engine = engine;
    member.engines = listed;
    return (rt.harness as unknown as { engineBlocked(j: typeof job, w: typeof ws): Promise<string | undefined> }).engineBlocked(job, ws);
  };

  it.each<[AgentEngine[], AgentEngine, boolean]>([
    [["claude"], "claude:work", true],
    [["claude"], "claude", true],
    [["claude"], "agy", false],
    [["claude:work"], "claude", false],
    [["claude:work"], "claude:home", false],
    [["agy"], "agy", true],
    [["agy"], "claude", false],
  ])("%j lets a session on %s go on: %s", async (listed, engine, allowed) => {
    expect(await blocked(listed, engine)).toBe(allowed ? undefined : `Nova no longer runs on ${engine}`);
  });
});
