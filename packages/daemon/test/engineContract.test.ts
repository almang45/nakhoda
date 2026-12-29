import { describe, expect, it, vi } from "vitest";
import type { AccountUsageWindow, AgentEngine } from "@nakhoda/shared";
import { ENGINE_ADAPTERS, type EngineFamily, type Quota, adapterFor } from "../src/engines/index.js";
import { parseEngine } from "../src/runtime/engines.js";

const NOW = 1_800_000_000_000;
const NOW_S = NOW / 1000;
const window = (o: Partial<AccountUsageWindow> = {}): AccountUsageWindow => ({
  h5: 10,
  d7: 10,
  h5Reset: NOW_S + 600,
  d7Reset: NOW_S + 1200,
  updated: NOW_S,
  cap: 90,
  ...o,
});

interface Fixture {
  /** Every form an engine of this family can be written in. */
  engines: AgentEngine[];
  agent: boolean;
  /** Per engine name: the account it picks and that account's folder under the home folder, where it has them. */
  accounts: Record<string, { account?: string; dir?: string }>;
  /** Pairs of a crew list entry and a session's engine, besides equal ones, that belong together. */
  covers: Array<[AgentEngine, AgentEngine]>;
  /** Quota for each state of the account guard; null: the engine reads none of it and always answers `withoutNumbers`. */
  quota: { engine: AgentEngine; account: string } | null;
  withoutNumbers: Quota["state"];
}

/** One entry per family; a new engine does not compile, or fails below, until it has one. */
const FIXTURES: Record<EngineFamily, Fixture> = {
  claude: {
    engines: ["claude", "claude:work"],
    agent: true,
    accounts: { claude: { dir: ".claude" }, "claude:work": { account: "work", dir: ".claude-work" } },
    covers: [["claude", "claude:work"]],
    quota: { engine: "claude:work", account: "work" },
    withoutNumbers: "unknown",
  },
  agy: {
    engines: ["agy"],
    agent: true,
    accounts: { agy: {} },
    covers: [],
    quota: null,
    // The one exception to "no numbers is unknown"; #182 reads agy's quota and ends it.
    withoutNumbers: "under",
  },
  shell: { engines: ["shell"], agent: false, accounts: { shell: {} }, covers: [], quota: null, withoutNumbers: "under" },
};

it("has a fixture for every adapter", () => {
  expect(Object.keys(FIXTURES).sort()).toEqual(Object.keys(ENGINE_ADAPTERS).sort());
});

describe.each(Object.entries(FIXTURES))("the %s adapter", (family, { engines, agent, accounts, covers, quota, withoutNumbers }) => {
  const adapter = ENGINE_ADAPTERS[family as EngineFamily];

  it("is found by each of its engine names, which requests may use", () => {
    expect(adapter.family).toBe(family);
    for (const engine of engines) {
      expect(parseEngine(engine)).toBe(engine);
      expect(adapterFor(engine)).toBe(adapter);
    }
  });

  it("says whether it runs an agent", () => {
    expect(adapter.agent).toBe(agent);
  });

  it("names the account and its folder, or neither", () => {
    vi.stubEnv("HOME", "/home/u");
    vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
    for (const engine of engines) {
      const { account, dir } = accounts[engine];
      expect(adapter.account(engine)).toBe(account);
      expect(adapter.accountDir(engine)).toBe(dir && `/home/u/${dir}`);
    }
  });

  it("covers itself, the declared pairs and nothing else", () => {
    const all = Object.values(FIXTURES).flatMap((f) => f.engines);
    for (const listed of engines) {
      for (const engine of all) {
        const expected = listed === engine || covers.some(([l, e]) => l === listed && e === engine);
        expect(adapter.covers(listed, engine), `${listed} covers ${engine}`).toBe(expected);
      }
    }
  });

  it("answers under, over or unknown for its quota, and never throws", () => {
    const none = { accounts: {}, defaultAccount: null };
    for (const engine of engines) expect(adapter.quota(engine, none, NOW)).toEqual({ state: withoutNumbers });
    if (!quota) return;
    const cases: Array<[Partial<AccountUsageWindow>, Quota]> = [
      [{}, { state: "under" }],
      [{ updated: NOW_S - 16 * 60 }, { state: "unknown" }],
      [{ updated: null }, { state: "unknown" }],
      [{ d7: null }, { state: "unknown" }],
      [{ h5: 90 }, { state: "over", reset: NOW_S + 600 }],
      [{ h5: 90, d7: 90 }, { state: "over", reset: NOW_S + 1200 }],
      [{ d7: 95, d7Reset: null }, { state: "over", reset: null }],
    ];
    for (const [numbers, expected] of cases) {
      const guard = { accounts: { [quota.account]: window(numbers) }, defaultAccount: null };
      expect(adapter.quota(quota.engine, guard, NOW), JSON.stringify(numbers)).toEqual(expected);
    }
  });
});

it.each(["future", "constructor", "claudex", undefined])("treats %s, as only a state file can hold it, as an agent without an adapter", (engine) => {
  if (engine !== undefined) expect(() => parseEngine(engine)).toThrow(/engine must be one of/);
  const adapter = adapterFor(engine as AgentEngine);
  expect(Object.values(ENGINE_ADAPTERS)).not.toContain(adapter);
  expect(adapter).toMatchObject({ family: "shell", agent: true });
});
