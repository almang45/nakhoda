import { afterEach, describe, expect, it, vi } from "vitest";
import type { Space, Workspace } from "@nakhoda/shared";
import {
  countBySpace,
  filterBySpace,
  filterFor,
  filterForDigit,
  groupRowsBySpace,
  isQuietCrewJob,
  needsYou,
  isSpaceFilter,
  loadCollapsedSpaces,
  loadExpandedTrees,
  loadShowCrewJobs,
  loadSpaceFilter,
  saveCollapsedSpaces,
  saveExpandedTrees,
  saveShowCrewJobs,
  saveSpaceFilter,
} from "../src/spaceView";
import { flattenWorkspaceTree, foldWorkspaceTree } from "../src/workspaceTree";

const work: Space = { id: "sp-1", name: "Work", color: "#6366f1", account: null, createdAt: 0 };
const pro: Space = { id: "sp-2", name: "Pro", color: "#10b981", account: null, createdAt: 0 };

const ws = (id: string, over: Partial<Workspace> = {}): Workspace =>
  ({ id, name: id, status: "idle", needsAttention: false, unread: 0, parentId: null, spaceId: null, ...over }) as Workspace;

const list = [
  ws("a", { spaceId: "sp-1" }),
  ws("a1", { spaceId: "sp-1", parentId: "a", status: "blocked" }),
  ws("b", { spaceId: "sp-2", unread: 2 }),
  ws("c"),
  ws("d", { spaceId: "sp-gone" }),
];

afterEach(() => {
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe("space filtering", () => {
  it("filters by space, treating unknown ids as No space", () => {
    const spaces = [work, pro];
    expect(filterBySpace(list, "all", spaces)).toBe(list);
    expect(filterBySpace(list, "sp-1", spaces).map((w) => w.id)).toEqual(["a", "a1"]);
    expect(filterBySpace(list, "none", spaces).map((w) => w.id)).toEqual(["c", "d"]);
  });

  it("counts members and the ones that need you", () => {
    expect(countBySpace(list, "sp-1", [work, pro])).toEqual({ total: 2, attention: 1 });
    expect(countBySpace(list, "sp-2", [work, pro])).toEqual({ total: 1, attention: 1 });
    expect(countBySpace(list, "all", [work, pro])).toEqual({ total: 5, attention: 2 });
  });

  it("groups tree rows by space in order, No space last, skipping empty spaces", () => {
    const sections = groupRowsBySpace(flattenWorkspaceTree(list), [pro, work, { ...work, id: "sp-3", name: "Empty" }]);
    expect(sections.map((s) => s.key)).toEqual(["sp-2", "sp-1", "none"]);
    expect(sections[1].rows.map((r) => [r.workspace.id, r.depth])).toEqual([
      ["a", 0],
      ["a1", 1],
    ]);
    expect(sections[2].space).toBeNull();
  });

  it("finds the filter that shows a workspace", () => {
    expect(filterFor(list[0], [work])).toBe("sp-1");
    expect(filterFor(list[4], [work])).toBe("none");
    expect(filterFor(list[3], [work])).toBe("none");
  });

  it("maps Alt+digits to All and the first nine spaces", () => {
    expect(filterForDigit(0, [work])).toBe("all");
    expect(filterForDigit(1, [work])).toBe("sp-1");
    expect(filterForDigit(2, [work])).toBeNull();
  });
});

describe("filter persistence", () => {
  it("validates what it loads", () => {
    expect(isSpaceFilter("sp-abc123")).toBe(true);
    expect(isSpaceFilter("sp-<script>")).toBe(false);
    expect(loadSpaceFilter()).toBe("all");
    saveSpaceFilter("sp-1a");
    expect(loadSpaceFilter()).toBe("sp-1a");
    window.localStorage.setItem("nakhoda.spaceFilter", "bogus");
    expect(loadSpaceFilter()).toBe("all");
  });

  it("survives disabled storage", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("denied");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(loadSpaceFilter()).toBe("all");
    saveSpaceFilter("none");
    expect(warn).toHaveBeenCalled();
  });
});

describe("sidebar folding and crew jobs", () => {
  it("treats a crew job as quiet unless it waits on a decision", () => {
    expect(isQuietCrewJob(ws("j", { jobId: "job-1", status: "done" }))).toBe(true);
    expect(isQuietCrewJob(ws("j", { jobId: "job-1", status: "done", unread: 1 }))).toBe(true);
    expect(needsYou(ws("plain", { unread: 1 }))).toBe(true);
    expect(isQuietCrewJob(ws("j", { jobId: "job-1", status: "blocked" }))).toBe(false);
    expect(isQuietCrewJob(ws("j", { jobId: "job-1", needsAttention: true }))).toBe(false);
    expect(isQuietCrewJob(ws("j", { jobId: "job-1", pendingApprovals: [{ id: "p" } as never] }))).toBe(false);
    expect(isQuietCrewJob(ws("plain"))).toBe(false);
    const failed = (over: Partial<Workspace>) => ws("j", { status: "error", statusSource: { kind: "runtime", detail: "x", at: 100 }, ...over });
    expect(needsYou(failed({ jobId: "job-1" }))).toBe(true);
    expect(needsYou(failed({ jobId: "job-1", errorSeenAt: 100 }))).toBe(false);
    expect(needsYou(failed({}))).toBe(false);
  });

  it("round-trips collapsed sections and the crew job toggle, tolerating bad storage", () => {
    expect(loadCollapsedSpaces()).toEqual(new Set());
    saveCollapsedSpaces(new Set(["sp-1", "none"]));
    expect(loadCollapsedSpaces()).toEqual(new Set(["sp-1", "none"]));
    window.localStorage.setItem("nakhoda.collapsedSpaces", '{"x":1}');
    expect(loadCollapsedSpaces()).toEqual(new Set());
    window.localStorage.setItem("nakhoda.collapsedSpaces", "[1,\"sp-2\"]");
    expect(loadCollapsedSpaces()).toEqual(new Set(["sp-2"]));
    window.localStorage.setItem("nakhoda.collapsedSpaces", "{");
    expect(loadCollapsedSpaces()).toEqual(new Set());

    expect(loadShowCrewJobs()).toBe(false);
    saveShowCrewJobs(true);
    expect(loadShowCrewJobs()).toBe(true);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    saveCollapsedSpaces(new Set(["sp-1"]));
    saveShowCrewJobs(false);
    expect(warn).toHaveBeenCalledTimes(2);
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    expect(loadShowCrewJobs()).toBe(false);
  });
});

describe("folding child agents", () => {
  const tree = [
    ws("root"),
    ws("kid", { parentId: "root" }),
    ws("grandkid", { parentId: "kid" }),
    ws("kid2", { parentId: "root" }),
    ws("other"),
  ];
  const ids = (expanded: string[]) => foldWorkspaceTree(flattenWorkspaceTree(tree), new Set(expanded)).map((r) => r.workspace.id);

  it("hides every subtree by default and shows only the levels that are expanded", () => {
    expect(ids([])).toEqual(["root", "other"]);
    expect(ids(["root"])).toEqual(["root", "kid", "kid2", "other"]);
    expect(ids(["root", "kid"])).toEqual(["root", "kid", "grandkid", "kid2", "other"]);
    expect(ids(["kid"])).toEqual(["root", "other"]);
  });

  it("keeps every folded descendant on the visible ancestor", () => {
    const hidden = (expanded: string[]) =>
      foldWorkspaceTree(flattenWorkspaceTree(tree), new Set(expanded)).map((r) => [r.workspace.id, r.hidden.map((w) => w.id)]);
    expect(hidden([])).toEqual([["root", ["kid", "grandkid", "kid2"]], ["other", []]]);
    expect(hidden(["root"])).toEqual([["root", []], ["kid", ["grandkid"]], ["kid2", []], ["other", []]]);
  });

  it("persists expanded parents", () => {
    saveExpandedTrees(new Set(["ws-1"]));
    expect(loadExpandedTrees()).toEqual(new Set(["ws-1"]));
  });
});
