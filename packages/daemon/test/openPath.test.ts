import { describe, expect, it } from "vitest";
import { PathNotFoundError, openCommand, openPath, resolveOpenTarget } from "../src/openPath.js";
import { ValidationError } from "../src/runtime/engines.js";

describe("resolveOpenTarget", () => {
  it("expands ~, resolves relative paths against cwd and strips :line:col", () => {
    expect(resolveOpenTarget("~/.local/a.md", "/w", "/home/u")).toBe("/home/u/.local/a.md");
    expect(resolveOpenTarget("~", "/w", "/home/u")).toBe("/home/u");
    expect(resolveOpenTarget("src/app.ts:12:4", "/w")).toBe("/w/src/app.ts");
    expect(resolveOpenTarget("../x.go:3", "/w/sub")).toBe("/w/x.go");
    expect(resolveOpenTarget("/etc/hosts", "/w")).toBe("/etc/hosts");
  });

  it("rejects non-strings, empty and NUL-bearing paths", () => {
    for (const bad of [undefined, 3, "  ", "a\0b", "x".repeat(5000)]) {
      expect(() => resolveOpenTarget(bad, "/w")).toThrow(ValidationError);
    }
  });
});

describe("openCommand", () => {
  it("uses open -R on macOS and the parent folder on Linux to reveal", () => {
    expect(openCommand("/a/b.md", true, "darwin")).toEqual(["open", ["-R", "/a/b.md"]]);
    expect(openCommand("/a/b.md", false, "darwin")).toEqual(["open", ["/a/b.md"]]);
    expect(openCommand("/a/b.md", true, "linux")).toEqual(["xdg-open", ["/a"]]);
    expect(openCommand("/a/b.md", false, "linux")).toEqual(["xdg-open", ["/a/b.md"]]);
  });
});

describe("openPath", () => {
  it("refuses a missing path before running any opener", async () => {
    await expect(openPath("/nonexistent/nakhoda-open-test", false)).rejects.toThrow(PathNotFoundError);
  });
});
