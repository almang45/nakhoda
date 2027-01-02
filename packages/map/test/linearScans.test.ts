import { describe, expect, it } from "vitest";
import { receiverType, trimEndChars, trimStartChars } from "../src/lang.js";

describe("linear string scans", () => {
  it("trims only the given characters", () => {
    expect(trimEndChars("fn x() {= ;", "{ =;")).toBe("fn x()");
    expect(trimStartChars("///a/b//", "/")).toBe("a/b//");
    expect(trimEndChars("***", "*")).toBe("");
  });

  it("finds the Go receiver type", () => {
    expect(receiverType("(s *Store)")).toBe("Store");
    expect(receiverType("(Store)")).toBe("Store");
    expect(receiverType("(s *Store[T, U])")).toBe("Store");
    expect(receiverType("( s  *Store  ) ")).toBe("Store");
    expect(receiverType("(s *Store")).toBeNull();
    expect(receiverType("(9x)")).toBeNull();
  });

  it("stays fast on inputs that made the old regexes backtrack", () => {
    const t = Date.now();
    trimEndChars(`${"/".repeat(50_000)}x`, "/");
    receiverType(`(${"[".repeat(512)}`);
    receiverType(`(${"a ".repeat(256)}`);
    expect(Date.now() - t).toBeLessThan(200);
  });
});
