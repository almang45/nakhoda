import { describe, expect, it } from "vitest";
import type { CrewMember } from "@nakhoda/shared";
import { applyCrewPatch, parseCrewPatch } from "../src/crewEdit.js";
import { ValidationError } from "../src/runtime/engines.js";

const member = (overrides: Partial<CrewMember> = {}): CrewMember => ({
  id: "crew-1",
  name: "Lopa",
  role: "reviewer",
  avatarColor: "#10b981",
  engine: "claude:work",
  defaultCwd: "/work",
  personality: { verbosity: 3, formality: 3, warmth: 3, directness: 4, humor: 2 },
  memoryPath: "/data/memory/lopa-crew-1.md",
  templateSlug: "pr-reviewer",
  skills: ["code-review"],
  createdAt: 1,
  usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
  ...overrides,
});

describe("parseCrewPatch", () => {
  it("accepts and normalizes every editable field", () => {
    expect(
      parseCrewPatch({
        name: "  Simaris ",
        role: " personal PR reviewer ",
        engine: "claude:personal",
        defaultCwd: "/home/me/src",
        avatarColor: "#F59E0B",
        personality: { humor: 1 },
        templateSlug: "reviewer",
      })
    ).toEqual({
      name: "Simaris",
      role: "personal PR reviewer",
      engine: "claude:personal",
      defaultCwd: "/home/me/src",
      avatarColor: "#F59E0B",
      personality: { humor: 1 },
      templateSlug: "reviewer",
    });
  });

  it("accepts an ordered engines allowlist", () => {
    expect(parseCrewPatch({ engines: ["claude:work", "claude:personal", "agy"] })).toEqual({
      engines: ["claude:work", "claude:personal", "agy"],
    });
  });

  it.each([
    [[], "non-empty"],
    ["claude", "non-empty array"],
    [["claude:a", "claude:a"], "duplicates"],
    [["claude:a", "shell"], "shell is for workspaces only"],
    [["claude:a", "gemini"], "engine must be one of"],
  ])("rejects engines %j", (engines, message) => {
    expect(() => parseCrewPatch({ engines })).toThrow(ValidationError);
    expect(() => parseCrewPatch({ engines })).toThrow(message);
  });

  it("maps an empty or null template to detach", () => {
    expect(parseCrewPatch({ templateSlug: "" })).toEqual({ templateSlug: null });
    expect(parseCrewPatch({ templateSlug: null })).toEqual({ templateSlug: null });
  });

  it.each([
    [{}, "Nothing to update"],
    [{ memoryPath: "/etc/passwd" }, "Unknown crew field(s): memoryPath"],
    [{ name: "  " }, "name must be a non-empty string"],
    [{ engine: "shell" }, "shell is for workspaces only"],
    [{ engine: "" }, "engine must not be empty"],
    [{ defaultCwd: "relative/dir" }, "absolute path"],
    [{ avatarColor: "red" }, "#rrggbb"],
    [{ personality: { humor: 9 } }, "integer 1-5"],
    [{ personality: null }, "at least one trait"],
    [{ name: "X", personality: {} }, "at least one trait"],
    [{ templateSlug: "../x" }, "template slug"],
  ])("rejects %j", (body, message) => {
    expect(() => parseCrewPatch(body)).toThrow(ValidationError);
    expect(() => parseCrewPatch(body)).toThrow(message);
  });
});

describe("applyCrewPatch", () => {
  it("merges personality and keeps the memory path", () => {
    const m = member();
    expect(applyCrewPatch(m, { name: "Simaris", personality: { humor: 1 } })).toBe(true);
    expect(m).toMatchObject({ name: "Simaris", memoryPath: "/data/memory/lopa-crew-1.md" });
    expect(m.personality).toEqual({ verbosity: 3, formality: 3, warmth: 3, directness: 4, humor: 1 });
  });

  it("replaces skills with the new template's and clears both on detach", () => {
    const m = member();
    applyCrewPatch(m, { templateSlug: "reviewer" }, ["security-review"]);
    expect(m).toMatchObject({ templateSlug: "reviewer", skills: ["security-review"] });
    applyCrewPatch(m, { templateSlug: null });
    expect(m.templateSlug).toBeUndefined();
    expect(m.skills).toBeUndefined();
  });

  it("keeps engine as engines[0] for old clients", () => {
    const m = member();
    applyCrewPatch(m, { engines: ["claude:personal", "claude:work"] });
    expect(m).toMatchObject({ engine: "claude:personal", engines: ["claude:personal", "claude:work"] });
    applyCrewPatch(m, { engine: "agy" });
    expect(m).toMatchObject({ engine: "agy", engines: ["agy"] });
  });

  it("leaves a legacy engine-only member without engines", () => {
    const m = member();
    applyCrewPatch(m, { engine: "agy" });
    expect(m.engines).toBeUndefined();
  });

  it("reports no change for a no-op patch", () => {
    expect(applyCrewPatch(member(), { name: "Lopa" })).toBe(false);
  });
});
