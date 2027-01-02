import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CrewMember, UsageReport, UsageTotals } from "@nakhoda/shared";

vi.mock("../src/api", () => ({
  api: { getUsage: vi.fn() },
}));

const { api } = await import("../src/api");
const { UsageView } = await import("../src/components/UsageView");

const totals = (turns: number, costUsd: number, unpricedTurns = 0): UsageTotals => ({
  turns,
  inputTokens: 1200,
  outputTokens: 300,
  cacheReadTokens: 50_000,
  cacheWriteTokens: 4000,
  costUsd,
  unpricedTurns,
});

const report: UsageReport = {
  from: Date.UTC(2026, 0, 1),
  to: Date.UTC(2026, 1, 1),
  used: totals(5, 2.5, 1),
  byEngine: { claude: totals(5, 2.5, 1) },
  byAccount: { work: totals(5, 2.5, 1) },
  byCrew: {},
  byJob: { "job-1": totals(2, 1) },
  avoided: totals(3, 0.5),
  bareCliUsd: 3,
  mapAb: [{ repo: "/src/app", on: { turns: 4, promptTokensPerTurn: 9000 }, off: { turns: 1, promptTokensPerTurn: 14000 } }],
  mapAbNote: "Not controlled: grouped by setting.",
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.getUsage).mockResolvedValue(report);
});
afterEach(cleanup);

describe("UsageView", () => {
  it("shows totals, breakdowns, labelled estimates and the map A/B with sample sizes", async () => {
    render(<UsageView />);
    expect(await screen.findByText("All Claude chat turns")).toBeTruthy();
    expect(screen.getAllByText("$2.50 + 1 unknown").length).toBeGreaterThan(0);
    expect(screen.getByText("By engine")).toBeTruthy();
    expect(screen.getByText("job-1")).toBeTruthy();
    expect(screen.queryByText("By crew")).toBeNull();
    expect(screen.getByText("Avoided turns (estimate)")).toBeTruthy();
    expect(screen.getByText(/vs bare CLI \(estimate\)/).textContent).toContain("(17% saved)");
    expect(screen.getByText("Project map on vs off (not controlled)")).toBeTruthy();
    expect(screen.getByText(/Not controlled: grouped by setting\./)).toBeTruthy();
    expect(screen.getByText("9,000 (n=4)")).toBeTruthy();
    expect(screen.getByText("14,000 (n=1)")).toBeTruthy();
  });

  it("names jobs and crews, falls back to the id, and sorts by cost", async () => {
    vi.mocked(api.getUsage).mockResolvedValue({
      ...report,
      byCrew: { "crew-a": totals(1, 0.5), "crew-gone": totals(1, 2) },
      byJob: { "job-a": totals(1, 0.5), "job-b": totals(1, 3), "job-gone": totals(1, 1) },
      labels: { jobs: { "job-a": "Fix login", "job-b": "Add search" }, crews: { "crew-a": "Reviewer" } },
    });
    render(<UsageView crew={[{ id: "crew-a", name: "Reviewer", avatarColor: "#000000" } as CrewMember]} />);
    const names = async (title: string) =>
      within((await screen.findByText(title)).closest("section")!)
        .getAllByRole("row")
        .slice(1)
        .map((r) => [...r.querySelectorAll("td:first-child .truncate")].map((d) => d.textContent).join("|") || r.querySelector("td")!.textContent);
    expect(await names("By job")).toEqual(["Add search|job-b", "job-gone", "Fix login|job-a"]);
    expect(await names("By crew")).toEqual(["crew-gone", "Reviewer|crew-a"]);
    expect(screen.getAllByRole("img", { name: "Reviewer" })).toHaveLength(1);
    expect(screen.getByTitle("Add search (job-b)")).toBeTruthy();
  });

  it("refetches for a chosen range and shows a daemon error", async () => {
    render(<UsageView />);
    await screen.findByText("All Claude chat turns");
    vi.mocked(api.getUsage).mockRejectedValueOnce(new Error("from must be before to"));
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-03-01" } });
    await waitFor(() => expect(api.getUsage).toHaveBeenLastCalledWith("2026-03-01", undefined));
    expect((await screen.findByRole("alert")).textContent).toBe("from must be before to");
  });
});
