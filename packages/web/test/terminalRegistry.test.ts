import { afterEach, describe, expect, it } from "vitest";
import type { Terminal } from "@xterm/xterm";
import { getTerminal, nextRegistration, registerTerminal, terminalIds } from "../src/terminalRegistry";

const fake = () => ({}) as Terminal;
let cleanups: (() => void)[] = [];
const register = (id: string, term: Terminal) => {
  const off = registerTerminal(id, term);
  cleanups.push(off);
  return off;
};
afterEach(() => {
  for (const off of cleanups) off();
  cleanups = [];
});

describe("terminal registry", () => {
  it("maps a workspace id to its mounted terminal until it unregisters", () => {
    const term = fake();
    const off = register("ws-a", term);
    expect(getTerminal("ws-a")).toBe(term);
    expect(terminalIds()).toEqual(["ws-a"]);
    off();
    expect(getTerminal("ws-a")).toBeUndefined();
  });

  it("keeps a newer terminal when the older one unregisters late", () => {
    const older = register("ws-a", fake());
    const newer = fake();
    register("ws-a", newer);
    older();
    expect(getTerminal("ws-a")).toBe(newer);
  });

  it("resolves the next registration for the id and ignores other ids", async () => {
    const pending = nextRegistration("ws-b", 1000);
    register("ws-a", fake());
    const term = fake();
    register("ws-b", term);
    await expect(pending).resolves.toBe(term);
  });

  it("resolves null when nothing registers in time", async () => {
    await expect(nextRegistration("ws-c", 5)).resolves.toBeNull();
  });
});
