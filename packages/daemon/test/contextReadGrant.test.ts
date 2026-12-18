import { describe, expect, it } from "vitest";
import { contextReadGrant } from "../src/agentContext.js";

describe("contextReadGrant", () => {
  it("grants reading one absolute file", () => {
    expect(contextReadGrant("/home/u/.local/share/nakhoda/context/ws-1.md")).toBe(
      "--allowedTools=Read(//home/u/.local/share/nakhoda/context/ws-1.md)"
    );
  });

  it("grants a path with spaces (checked against claude -p: the rule stays one file)", () => {
    expect(contextReadGrant("/Users/u/Library/Application Support/nakhoda/context/ws-1.md")).toBe(
      "--allowedTools=Read(//Users/u/Library/Application Support/nakhoda/context/ws-1.md)"
    );
  });

  it.each(["context/ws-1.md", "/data (old)/context/ws-1.md", "/data/*/ws-1.md", "/data/ws-?.md", "/data/[a]/ws-1.md", "/data/{a}/ws-1.md"])(
    "refuses %s, which a rule cannot hold safely",
    (file) => expect(contextReadGrant(file)).toBeUndefined()
  );
});
