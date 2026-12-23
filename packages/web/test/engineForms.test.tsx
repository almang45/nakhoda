import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CrewMember, ScheduledPrompt } from "@nakhoda/shared";

vi.mock("../src/api", () => ({
  api: {
    listTemplates: vi.fn(async () => []),
    getSettings: vi.fn(async () => ({ defaultClaudeAccount: null, workdirs: [], disabledMods: [] })),
    hireCrew: vi.fn(async () => ({})),
    getSkills: vi.fn(async () => []),
    getSkillManager: vi.fn(async () => ({ skillshare: false, nakhodaSkillsDir: "/data/skills" })),
    getChannels: vi.fn(async () => ({ channels: [], configPath: "/x/channels.json", errors: [] })),
    addSchedule: vi.fn(async () => ({})),
    updateSchedule: vi.fn(async () => ({})),
    addJob: vi.fn(async () => ({})),
    moveWorkspaceToSpace: vi.fn(async () => []),
  },
}));

const { api } = await import("../src/api");
const { CrewBoard } = await import("../src/components/CrewBoard");
const { SchedulesSkillsView } = await import("../src/components/SchedulesSkillsView");
const { ScheduleEditor } = await import("../src/components/ScheduleEditor");

const schedule: ScheduledPrompt = {
  id: "sched-1",
  name: "nightly",
  cron: "0 3 * * *",
  prompt: "p",
  engine: "claude:old",
  cwd: "/repo",
  enabled: true,
};

const spaces = ["Work", "Home"].map((name, i) => ({ id: `sp-${i + 1}`, name, color: "#6366f1", account: null, createdAt: 0 }));
const engineSpaces = { "claude:work": ["sp-1"] };
const optionOf = (label: string, value: string) =>
  screen.getByLabelText(label).querySelector<HTMLOptionElement>(`option[value="${value}"]`);

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe("account choices in engine forms", () => {
  it("Hire Crew offers each profile and hires on the picked one", async () => {
    render(<CrewBoard crew={[]} jobs={[]} onOpenWorkspace={vi.fn()} workspaceIds={new Set()} accounts={["personal", "work"]} defaultAccount={null} />);
    fireEvent.click(screen.getByRole("button", { name: /Hire Crew/ }));
    const engine = screen.getByLabelText("Engine");
    expect([...engine.querySelectorAll("option")].map((o) => o.getAttribute("value"))).toEqual([
      "claude:personal",
      "claude:work",
      "agy",
    ]);
    fireEvent.change(engine, { target: { value: "claude:work" } });
    fireEvent.change(screen.getByPlaceholderText(/Name/), { target: { value: "Budi" } });
    fireEvent.click(screen.getByRole("button", { name: "Hire Crew Member" }));
    await waitFor(() => expect(api.hireCrew).toHaveBeenCalledWith(expect.objectContaining({ name: "Budi", engine: "claude:work" })));
  });

  it("the schedule form adds on the picked profile", async () => {
    render(<SchedulesSkillsView schedules={[]} accounts={["personal"]} defaultAccount={null} />);
    fireEvent.change(screen.getByPlaceholderText(/Schedule name/), { target: { value: "triage" } });
    fireEvent.change(screen.getByPlaceholderText(/Prompt to execute/), { target: { value: "check PRs" } });
    fireEvent.change(screen.getByLabelText("Engine"), { target: { value: "claude:personal" } });
    fireEvent.click(screen.getByRole("button", { name: /Add Schedule/ }));
    await waitFor(() =>
      expect(api.addSchedule).toHaveBeenCalledWith(expect.objectContaining({ name: "triage", engine: "claude:personal" }))
    );
  });

  it("the schedule editor keeps a vanished profile and sends a changed engine", async () => {
    const onSubmit = vi.fn(async () => undefined);
    render(<ScheduleEditor schedule={schedule} channels={[]} accounts={["personal"]} defaultAccount={null} onSubmit={onSubmit} onClose={vi.fn()} />);
    const engine = screen.getByLabelText("Engine");
    expect((engine as HTMLSelectElement).value).toBe("claude:old");
    fireEvent.change(engine, { target: { value: "claude:personal" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ engine: "claude:personal" }));
  });
});

describe("spaces in engine forms", () => {
  const limited = { accounts: ["home", "work"], defaultAccount: null, spaces, engineSpaces };

  it("a new schedule starts in the viewed space and greys out what may not run in the picked one", async () => {
    render(<SchedulesSkillsView schedules={[]} currentSpaceId="sp-1" {...limited} />);
    expect(optionOf("Engine", "claude:work")?.disabled).toBe(false);
    fireEvent.change(screen.getByPlaceholderText(/Schedule name/), { target: { value: "triage" } });
    fireEvent.change(screen.getByPlaceholderText(/Prompt to execute/), { target: { value: "check PRs" } });
    fireEvent.click(screen.getByRole("button", { name: /Add Schedule/ }));
    await waitFor(() => expect(api.addSchedule).toHaveBeenCalledWith(expect.objectContaining({ space: "sp-1" })));
    fireEvent.change(screen.getByLabelText("Space"), { target: { value: "" } });
    expect(optionOf("Engine", "claude:work")?.disabled).toBe(true);
  });

  it("the schedule editor moves the schedule, and sends no patch when only the space changed", async () => {
    const onSubmit = vi.fn(async () => undefined);
    const onClose = vi.fn();
    render(<ScheduleEditor schedule={{ ...schedule, spaceId: "sp-1" }} channels={[]} {...limited} onSubmit={onSubmit} onClose={onClose} />);
    expect(optionOf("Engine", "claude:work")?.disabled).toBe(false);
    fireEvent.change(screen.getByLabelText("Space"), { target: { value: "" } });
    expect(optionOf("Engine", "claude:work")?.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(api.moveWorkspaceToSpace).toHaveBeenCalledWith("sched-1", null);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("a new job goes to the viewed space unless another one is picked", async () => {
    const ada = { id: "crew-1", name: "Ada", role: "dev", engine: "agy", defaultCwd: "/repo" } as CrewMember;
    render(<CrewBoard crew={[ada]} jobs={[]} onOpenWorkspace={vi.fn()} workspaceIds={new Set()} currentSpaceId="sp-1" {...limited} />);
    const dispatch = async (space: string) => {
      fireEvent.click(screen.getByRole("button", { name: /New Job/ }));
      expect(screen.getByLabelText<HTMLSelectElement>("Space").value).toBe("sp-1");
      fireEvent.change(screen.getByPlaceholderText("Job title"), { target: { value: "t" } });
      fireEvent.change(screen.getByLabelText("Space"), { target: { value: space } });
      fireEvent.click(screen.getByRole("button", { name: "Dispatch Job" }));
      await waitFor(() => expect(screen.queryByRole("button", { name: "Dispatch Job" })).toBeNull());
    };
    await dispatch("sp-1");
    expect(api.addJob).toHaveBeenLastCalledWith(expect.objectContaining({ space: "sp-1" }));
    await dispatch("");
    expect(api.addJob).toHaveBeenLastCalledWith(expect.objectContaining({ space: undefined }));
  });

  it("the crew form marks engines the viewed space does not allow, but still offers them", () => {
    const board = (currentSpaceId?: string) => (
      <CrewBoard crew={[]} jobs={[]} onOpenWorkspace={vi.fn()} workspaceIds={new Set()} currentSpaceId={currentSpaceId} {...limited} />
    );
    const { rerender } = render(board("sp-2"));
    fireEvent.click(screen.getByRole("button", { name: /Hire Crew/ }));
    expect(optionOf("Engine", "claude:work")?.textContent).toBe("Claude (work) (not allowed here)");
    expect(optionOf("Engine", "claude:work")?.disabled).toBe(false);
    rerender(board());
    expect(optionOf("Engine", "claude:work")?.textContent).toBe("Claude (work)");
  });
});
