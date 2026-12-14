import { describe, expect, it } from "vitest";
import { findPathLinks } from "../src/terminalLinks";

const texts = (line: string) => findPathLinks(line).map((m) => m.text);

describe("findPathLinks", () => {
  it("finds home, absolute and dot-relative paths with their offsets", () => {
    const line = "Rina's is ~/.local/share/nakhoda/memory/nakhoda-lead.md). Use /etc/hosts or ./a/b";
    expect(findPathLinks(line)[0]).toEqual({
      start: 10,
      end: 10 + "~/.local/share/nakhoda/memory/nakhoda-lead.md".length,
      text: "~/.local/share/nakhoda/memory/nakhoda-lead.md",
    });
    expect(texts(line)).toEqual(["~/.local/share/nakhoda/memory/nakhoda-lead.md", "/etc/hosts", "./a/b"]);
  });

  it("keeps line:col suffixes and drops sentence punctuation", () => {
    expect(texts("see src/app.ts:12:4, then (../x/y.go).")).toEqual(["src/app.ts:12:4", "../x/y.go"]);
  });

  it("ignores prose, URLs and bare slashes", () => {
    expect(texts("and/or it / https://example.com/a/b.html ~/")).toEqual([]);
  });
});
