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
const { CrewRoster } = await import("../src/components/CrewRoster");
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
    render(<CrewRoster crew={[]} accounts={["personal", "work"]} defaultAccount={null} />);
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
    render(<CrewRoster crew={[ada]} currentSpaceId="sp-1" {...limited} />);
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
    expect(api.addJob).toHaveBeenLastCalledWith(expect.objectContaining({ space: null }));
  });

  it("a new job outside a viewed space goes by its folder, and to no space only when that is picked", async () => {
    const ada = { id: "crew-1", name: "Ada", role: "dev", engine: "agy", defaultCwd: "/repo" } as CrewMember;
    render(<CrewRoster crew={[ada]} {...limited} />);
    for (const [pick, space] of [[undefined, undefined], ["", null]] as const) {
      fireEvent.click(screen.getByRole("button", { name: /New Job/ }));
      expect(screen.getByRole<HTMLOptionElement>("option", { name: "By its folder" }).selected).toBe(true);
      fireEvent.change(screen.getByPlaceholderText("Job title"), { target: { value: "t" } });
      if (pick !== undefined) fireEvent.change(screen.getByLabelText("Space"), { target: { value: pick } });
      fireEvent.click(screen.getByRole("button", { name: "Dispatch Job" }));
      await waitFor(() => expect(screen.queryByRole("button", { name: "Dispatch Job" })).toBeNull());
      expect(vi.mocked(api.addJob).mock.lastCall![0].space).toBe(space);
    }
  });

  it("the crew form marks engines the viewed space does not allow, but still offers them", () => {
    const board = (currentSpaceId?: string) => (
      <CrewRoster crew={[]} currentSpaceId={currentSpaceId} {...limited} />
    );
    const { rerender } = render(board("sp-2"));
    fireEvent.click(screen.getByRole("button", { name: /Hire Crew/ }));
    expect(optionOf("Engine", "claude:work")?.textContent).toBe("Claude (work) (not allowed here)");
    expect(optionOf("Engine", "claude:work")?.disabled).toBe(false);
    rerender(board());
    expect(optionOf("Engine", "claude:work")?.textContent).toBe("Claude (work)");
  });

  it("does not add a schedule whose engine may not run in the picked space, and says why", async () => {
    render(<SchedulesSkillsView schedules={[]} currentSpaceId="sp-2" {...limited} defaultAccount="work" />);
    await waitFor(() => expect(screen.getByLabelText<HTMLSelectElement>("Engine").value).toBe("claude:work"));
    const add = screen.getByRole<HTMLButtonElement>("button", { name: /Add Schedule/ });
    expect(add.disabled).toBe(true);
    expect(screen.getByText(/not allowed here, so every run/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Space"), { target: { value: "sp-1" } });
    expect(add.disabled).toBe(false);
    expect(screen.queryByText(/not allowed here, so every run/)).toBeNull();
  });

  it("the schedule editor saves the engine before the space, and not a blocked pair", async () => {
    const order: string[] = [];
    vi.mocked(api.moveWorkspaceToSpace).mockImplementationOnce(async () => {
      order.push("move");
      return [];
    });
    const onSubmit = async () => void order.push("patch");
    render(<ScheduleEditor schedule={{ ...schedule, engine: "claude:work", spaceId: "sp-1" }} channels={[]} {...limited} onSubmit={onSubmit} onClose={vi.fn()} />);
    const save = screen.getByRole<HTMLButtonElement>("button", { name: "Save" });
    fireEvent.change(screen.getByLabelText("Space"), { target: { value: "sp-2" } });
    expect(save.disabled).toBe(true);
    expect(screen.getByText(/not allowed here, so every run/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Engine"), { target: { value: "agy" } });
    fireEvent.click(save);
    await waitFor(() => expect(order).toEqual(["patch", "move"]));
  });

  it("the schedule editor still saves a schedule that runs in a workspace or as a crew member", () => {
    const aimed = { ...schedule, engine: "claude:work" as const, targetCrewId: "crew-1" };
    render(<ScheduleEditor schedule={aimed} channels={[]} {...limited} onSubmit={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save" }).disabled).toBe(false);
  });

  it("a space deleted while the form is open counts as no space", async () => {
    const form = (known: typeof spaces) => <SchedulesSkillsView schedules={[]} accounts={["home"]} defaultAccount={null} spaces={known} />;
    const { rerender } = render(form(spaces));
    fireEvent.change(screen.getByLabelText("Space"), { target: { value: "sp-2" } });
    rerender(form(spaces.slice(0, 1)));
    fireEvent.change(screen.getByPlaceholderText(/Schedule name/), { target: { value: "triage" } });
    fireEvent.change(screen.getByPlaceholderText(/Prompt to execute/), { target: { value: "check PRs" } });
    fireEvent.click(screen.getByRole("button", { name: /Add Schedule/ }));
    await waitFor(() => expect(api.addSchedule).toHaveBeenCalledWith(expect.objectContaining({ name: "triage", space: undefined })));
  });

  it("a job and an edited schedule leave out a space deleted meanwhile", async () => {
    const ada = { id: "crew-1", name: "Ada", role: "dev", engine: "agy", defaultCwd: "/repo" } as CrewMember;
    const board = (known: typeof spaces) => (
      <CrewRoster crew={[ada]} currentSpaceId="sp-2" {...limited} spaces={known} />
    );
    const { rerender, unmount } = render(board(spaces));
    fireEvent.click(screen.getByRole("button", { name: /New Job/ }));
    fireEvent.change(screen.getByPlaceholderText("Job title"), { target: { value: "t" } });
    rerender(board(spaces.slice(0, 1)));
    fireEvent.click(screen.getByRole("button", { name: "Dispatch Job" }));
    await waitFor(() => expect(api.addJob).toHaveBeenCalledWith(expect.objectContaining({ space: null })));
    unmount();

    const onClose = vi.fn();
    const editor = (known: typeof spaces) => (
      <ScheduleEditor schedule={{ ...schedule, spaceId: "sp-1" }} channels={[]} {...limited} spaces={known} onSubmit={vi.fn()} onClose={onClose} />
    );
    const { rerender: update } = render(editor(spaces));
    fireEvent.change(screen.getByLabelText("Space"), { target: { value: "sp-2" } });
    update(editor(spaces.slice(0, 1)));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(api.moveWorkspaceToSpace).toHaveBeenCalledWith("sched-1", null);
  });
});
