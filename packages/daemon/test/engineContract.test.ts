import { describe, expect, it } from "vitest";
import type { AgentEngine } from "@nakhoda/shared";
import { ENGINE_ADAPTERS, type EngineFamily, adapterFor } from "../src/engines/index.js";
import { parseEngine } from "../src/runtime/engines.js";

interface Fixture {
  /** Every form an engine of this family can be written in. */
  engines: AgentEngine[];
  agent: boolean;
}

/** One entry per family; a new engine does not compile, or fails below, until it has one. */
const FIXTURES: Record<EngineFamily, Fixture> = {
  claude: { engines: ["claude", "claude:work"], agent: true },
  agy: { engines: ["agy"], agent: true },
  shell: { engines: ["shell"], agent: false },
};

it("has a fixture for every adapter", () => {
  expect(Object.keys(FIXTURES).sort()).toEqual(Object.keys(ENGINE_ADAPTERS).sort());
});

describe.each(Object.entries(FIXTURES))("the %s adapter", (family, { engines, agent }) => {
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
});

it.each(["future", "constructor", "claudex", undefined])("treats %s, as only a state file can hold it, as an agent without an adapter", (engine) => {
  if (engine !== undefined) expect(() => parseEngine(engine)).toThrow(/engine must be one of/);
  const adapter = adapterFor(engine as AgentEngine);
  expect(Object.values(ENGINE_ADAPTERS)).not.toContain(adapter);
  expect(adapter).toMatchObject({ family: "shell", agent: true });
});
