import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CrewMember, RoleTemplate } from "@nakhoda/shared";

vi.mock("../src/api", () => ({
  api: {
    listTemplates: vi.fn(async () => []),
    getSettings: vi.fn(async () => ({ defaultClaudeAccount: null, workdirs: [], disabledMods: [] })),
    updateCrew: vi.fn(async () => ({})),
    removeCrew: vi.fn(async () => ({ ok: true })),
    saveTemplate: vi.fn(async (t: RoleTemplate) => ({ ...t, updatedAt: 2 })),
    removeTemplate: vi.fn(async () => ({ ok: true })),
  },
}));

const { api } = await import("../src/api");
const { CrewRoster } = await import("../src/components/CrewRoster");
const { TemplateEditor } = await import("../src/components/TemplateEditor");

const member: CrewMember = {
  id: "crew-1",
  name: "Lopa",
  role: "Reviews personal PRs",
  avatarColor: "#10b981",
  engine: "claude:work",
  defaultCwd: "/src",
  personality: { verbosity: 2, formality: 4, warmth: 3, directness: 5, humor: 1 },
  memoryPath: "/data/memory/lopa.md",
  templateSlug: "pr-reviewer",
  createdAt: 1,
  usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
};

const template: RoleTemplate = {
  slug: "pr-reviewer",
  name: "PR Reviewer",
  description: "Reviews PRs",
  engine: "claude:work",
  skills: ["code-review"],
  personality: { directness: 5 },
  body: "Review the PR.",
  updatedAt: 1,
};

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe("crew edit", () => {
  const renderBoard = () =>
    render(<CrewRoster crew={[member]} accounts={["personal", "work"]} defaultAccount={null} />);

  it("renames and moves a member to another account", async () => {
    renderBoard();
    fireEvent.click(screen.getByRole("button", { name: "Edit Lopa" }));
    fireEvent.change(screen.getByDisplayValue("Lopa"), { target: { value: "Simaris" } });
    fireEvent.change(screen.getByLabelText("Engine"), { target: { value: "claude:personal" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() =>
      expect(api.updateCrew).toHaveBeenCalledWith("crew-1", {
        name: "Simaris",
        role: "Reviews personal PRs",
        engine: "claude:personal",
        defaultCwd: "/src",
      })
    );
  });

  it("saves an ordered engines list with a fallback", async () => {
    renderBoard();
    fireEvent.click(screen.getByRole("button", { name: "Edit Lopa" }));
    fireEvent.click(screen.getByRole("button", { name: "+ Add fallback engine" }));
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() =>
      expect(api.updateCrew).toHaveBeenCalledWith("crew-1", expect.objectContaining({ engines: ["claude:work", "claude:personal"] }))
    );
  });

  it("refuses a duplicate fallback engine", () => {
    renderBoard();
    fireEvent.click(screen.getByRole("button", { name: "Edit Lopa" }));
    fireEvent.click(screen.getByRole("button", { name: "+ Add fallback engine" }));
    const row = screen.getByLabelText<HTMLSelectElement>("Fallback engine 1");
    fireEvent.change(row, { target: { value: "claude:work" } });
    expect(row.value).toBe("claude:personal");
  });

  it("disables Add fallback once every engine is used", () => {
    renderBoard();
    fireEvent.click(screen.getByRole("button", { name: "Edit Lopa" }));
    const add = screen.getByRole<HTMLButtonElement>("button", { name: "+ Add fallback engine" });
    fireEvent.click(add); // claude:work, claude:personal
    fireEvent.click(add); // agy
    expect(add.disabled).toBe(true);
  });

  it("keeps a plain-claude engine and a deleted template untouched on rename", async () => {
    render(
      <CrewRoster
        crew={[{ ...member, engine: "claude", templateSlug: "deleted-role" }]}
        accounts={["personal", "work"]}
        defaultAccount="work"
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit Lopa" }));
    fireEvent.change(screen.getByDisplayValue("Lopa"), { target: { value: "Simaris" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() =>
      expect(api.updateCrew).toHaveBeenCalledWith("crew-1", { name: "Simaris", role: "Reviews personal PRs", defaultCwd: "/src" })
    );
  });

  it("re-sends an existing template so its current skills are copied again", async () => {
    vi.mocked(api.listTemplates).mockResolvedValueOnce([template]);
    renderBoard();
    fireEvent.click(screen.getByRole("button", { name: "Edit Lopa" }));
    await screen.findByRole("option", { name: "From template: PR Reviewer" });
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() =>
      expect(api.updateCrew).toHaveBeenCalledWith("crew-1", {
        name: "Lopa",
        role: "Reviews personal PRs",
        defaultCwd: "/src",
        templateSlug: "pr-reviewer",
      })
    );
  });

  it("adds, changes and removes a story", async () => {
    const save = async (from: string | undefined, to: string) => {
      render(<CrewRoster crew={[{ ...member, story: from }]} accounts={["work"]} defaultAccount={null} />);
      fireEvent.click(screen.getByRole("button", { name: "Edit Lopa" }));
      const box = screen.getByLabelText<HTMLTextAreaElement>(/Background story/);
      expect(box.value).toBe(from ?? "");
      expect(box.maxLength).toBe(1000);
      fireEvent.change(box, { target: { value: to } });
      fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
      await waitFor(() => expect(api.updateCrew).toHaveBeenLastCalledWith("crew-1", expect.objectContaining({ story: to })));
      cleanup();
    };
    await save(undefined, "Example story text.");
    await save("Example story text.", "Example story text, changed.");
    await save("Example story text, changed.", "");
  });

  it("shows a story as plain text, in full on demand, and nothing without one", () => {
    const story = "Example <b>story</b> **text**.";
    const { rerender } = render(<CrewRoster crew={[{ ...member, story }]} accounts={["work"]} defaultAccount={null} />);
    const text = screen.getByText(story);
    expect(text.children).toHaveLength(0);
    expect(text.className).toContain("line-clamp-2");
    fireEvent.click(screen.getByRole("button", { name: "Show full story: Lopa" }));
    expect(text.className).not.toContain("line-clamp-2");
    fireEvent.click(screen.getByRole("button", { name: "Show less: Lopa" }));
    expect(text.className).toContain("line-clamp-2");
    rerender(<CrewRoster crew={[member]} accounts={["work"]} defaultAccount={null} />);
    expect(screen.queryByText(story)).toBeNull();
    expect(screen.queryByRole("button", { name: /full story/ })).toBeNull();
  });

  it("removes only on the second click", async () => {
    renderBoard();
    fireEvent.click(screen.getByRole("button", { name: "Edit Lopa" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove Crew Member" }));
    expect(api.removeCrew).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Click again to remove Lopa/ }));
    await waitFor(() => expect(api.removeCrew).toHaveBeenCalledWith("crew-1"));
  });
});

describe("TemplateEditor", () => {
  it("saves every field, keeping the personality it does not edit", async () => {
    const onSaved = vi.fn();
    render(
      <TemplateEditor template={template} accounts={["work"]} defaultAccount={null} onClose={vi.fn()} onSaved={onSaved} onRemoved={vi.fn()} />
    );
    fireEvent.change(screen.getByLabelText("Skills"), { target: { value: "code-review, ponytail:ponytail-review" } });
    fireEvent.click(screen.getByRole("button", { name: /Save template/ }));
    await waitFor(() =>
      expect(api.saveTemplate).toHaveBeenCalledWith(
        {
          slug: "pr-reviewer",
          name: "PR Reviewer",
          description: "Reviews PRs",
          engine: "claude:work",
          skills: ["code-review", "ponytail:ponytail-review"],
          personality: { directness: 5 },
          body: "Review the PR.",
        },
        false
      )
    );
    expect(onSaved).toHaveBeenCalled();
  });

  it("needs a valid slug to create", async () => {
    render(<TemplateEditor template={null} accounts={[]} defaultAccount={null} onClose={vi.fn()} onSaved={vi.fn()} onRemoved={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Docs" } });
    const create = screen.getByRole("button", { name: /Create template/ });
    fireEvent.change(screen.getByPlaceholderText(/slug/), { target: { value: "-bad" } });
    expect((create as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByPlaceholderText(/slug/), { target: { value: "docs-writer" } });
    fireEvent.click(create);
    await waitFor(() => expect(api.saveTemplate).toHaveBeenCalledWith(expect.objectContaining({ slug: "docs-writer" }), true));
  });
});
