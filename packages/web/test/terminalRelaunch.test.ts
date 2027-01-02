import { describe, expect, it } from "vitest";
import { NO_RELAUNCH, launchFor, nextRelaunch, terminalQuery } from "../src/terminalRelaunch";

describe("terminal relaunch", () => {
  it("attaches with auto until a choice is made", () => {
    expect(launchFor(NO_RELAUNCH, "ws-a")).toBe("auto");
    expect(terminalQuery("auto")).toBe("");
  });

  it("applies a choice only to the workspace it was made in", () => {
    const req = nextRelaunch(NO_RELAUNCH, "ws-a", "shell");
    expect(launchFor(req, "ws-a")).toBe("shell");
    expect(launchFor(req, "ws-b")).toBe("auto");
    expect(terminalQuery("shell")).toBe("?launch=shell");
  });

  it("changes the attach counter even when the same choice is picked again", () => {
    const first = nextRelaunch(NO_RELAUNCH, "ws-a", "resume");
    expect(nextRelaunch(first, "ws-a", "resume").n).not.toBe(first.n);
  });
});
