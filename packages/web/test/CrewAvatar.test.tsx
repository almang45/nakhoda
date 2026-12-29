import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CrewMember, Workspace } from "@nakhoda/shared";

vi.mock("../src/api", () => ({
  api: {
    getCrewAvatar: vi.fn(),
    setCrewAvatar: vi.fn(async () => ({})),
    updateCrew: vi.fn(),
    hireCrew: vi.fn(),
    listTemplates: vi.fn(async () => []),
    getSettings: vi.fn(async () => ({ defaultClaudeAccount: null, workdirs: [], disabledMods: [] })),
  },
}));

const { api } = await import("../src/api");
const { CrewAvatar } = await import("../src/components/CrewAvatar");
const { CrewRoster } = await import("../src/components/CrewRoster");
const { WorkspaceList } = await import("../src/components/WorkspaceList");

const URL_A = "data:image/png;base64,AAAA";
let count = 0;
/** A new id each time: pictures are remembered per member. */
const makeMember = (patch: Partial<CrewMember> = {}): CrewMember => ({
  id: `crew-${++count}`,
  name: "Sari",
  role: "Reviewer",
  avatarColor: "#10b981",
  engine: "claude",
  defaultCwd: "/src",
  personality: { verbosity: 3, formality: 3, warmth: 3, directness: 3, humor: 3 },
  memoryPath: "/data/memory/sari.md",
  createdAt: 1,
  usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
  ...patch,
});
const withPicture = (patch: Partial<CrewMember> = {}): CrewMember => makeMember({ avatar: "x.png", avatarVersion: "v1", ...patch });
const image = (): Promise<HTMLImageElement> => waitFor(() => {
  const img = document.querySelector("img");
  if (!img) throw new Error("no picture yet");
  return img;
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.getCrewAvatar).mockResolvedValue(URL_A);
});
afterEach(cleanup);

describe("CrewAvatar", () => {
  it("shows the picture, round and pixelated, with the name as alt text", async () => {
    render(<CrewAvatar member={withPicture()} size={48} />);
    const img = await image();
    expect(img.getAttribute("src")).toBe(URL_A);
    expect(img.alt).toBe("Sari");
    expect(img.className).toContain("rounded-full");
    expect(img.className).toContain("[image-rendering:pixelated]");
  });

  it("shows the initial on the member's colour without a picture", () => {
    render(<CrewAvatar member={makeMember()} size={32} />);
    const initial = screen.getByRole("img", { name: "Sari" });
    expect(initial.textContent).toBe("S");
    expect(initial.style.backgroundColor).toBe("rgb(16, 185, 129)");
    expect(api.getCrewAvatar).not.toHaveBeenCalled();
  });

  it("falls back to the initial when the picture is broken", async () => {
    render(<CrewAvatar member={withPicture()} size={24} />);
    fireEvent.error(await image());
    expect(document.querySelector("img")).toBeNull();
    expect(screen.getByRole("img", { name: "Sari" }).textContent).toBe("S");
  });

  it("falls back to the initial when the picture cannot be read, and asks again later", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.mocked(api.getCrewAvatar).mockRejectedValueOnce(new Error("gone"));
    const member = withPicture();
    const { unmount } = render(<CrewAvatar member={member} size={24} />);
    await waitFor(() => expect(console.warn).toHaveBeenCalled());
    expect(screen.getByText("S")).toBeTruthy();
    unmount();
    render(<CrewAvatar member={member} size={24} />);
    await image();
  });

  it("reads one picture once for every place, and again when it changes", async () => {
    const member = withPicture();
    const both = (m: CrewMember) => (
      <>
        <CrewAvatar member={m} size={16} />
        <CrewAvatar member={m} size={32} />
      </>
    );
    const { rerender } = render(both(member));
    await waitFor(() => expect(document.querySelectorAll("img")).toHaveLength(2));
    expect(api.getCrewAvatar).toHaveBeenCalledTimes(1);
    vi.mocked(api.getCrewAvatar).mockResolvedValue("data:image/png;base64,BBBB");
    rerender(both({ ...member, avatarVersion: "v2" }));
    await waitFor(() => expect(document.querySelector("img")?.getAttribute("src")).toContain("BBBB"));
    expect(api.getCrewAvatar).toHaveBeenCalledTimes(2);
  });
});

describe("picture in the crew form", () => {
  const file = new File(["x"], "face.png", { type: "image/png" });
  const board = (crew: CrewMember[]) => render(<CrewRoster crew={crew} accounts={[]} defaultAccount={null} />);
  const pick = () => fireEvent.change(screen.getByLabelText(/^Picture/), { target: { files: [file] } });

  /** An upload that ends when the test says so. */
  const slowUpload = () => {
    let end = { ok: (): void => undefined, fail: (_err: Error): void => undefined };
    vi.mocked(api.setCrewAvatar).mockImplementationOnce(
      () => new Promise((resolve, reject) => (end = { ok: () => resolve(makeMember()), fail: reject }))
    );
    return { ok: () => end.ok(), fail: (err: Error) => end.fail(err) };
  };
  const nameField = () => screen.getByPlaceholderText<HTMLInputElement>(/^Name/);

  it("uploads a picked file on save, and leaves the picture alone otherwise", async () => {
    const member = makeMember();
    vi.mocked(api.updateCrew).mockResolvedValue(member);
    board([member]);
    fireEvent.click(screen.getByRole("button", { name: "Edit Sari" }));
    pick();
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() => expect(api.setCrewAvatar).toHaveBeenCalledWith(member.id, file));
    await waitFor(() => expect(screen.queryByText("Save Changes")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Edit Sari" }));
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() => expect(screen.queryByText("Save Changes")).toBeNull());
    expect(api.setCrewAvatar).toHaveBeenCalledTimes(1);
  });

  it("removes the current picture", async () => {
    const member = withPicture();
    vi.mocked(api.updateCrew).mockResolvedValue(member);
    board([member]);
    fireEvent.click(screen.getByRole("button", { name: "Edit Sari" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove picture" }));
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() => expect(api.setCrewAvatar).toHaveBeenCalledWith(member.id, null));
  });

  const hireBudi = () => {
    const budi = makeMember({ name: "Budi" });
    vi.mocked(api.hireCrew).mockResolvedValue(budi);
    vi.mocked(api.updateCrew).mockResolvedValue(budi);
    board([]);
    fireEvent.click(screen.getByRole("button", { name: "Hire Crew" }));
    fireEvent.change(nameField(), { target: { value: "Budi" } });
    pick();
    return budi;
  };

  it("hires once on a double click, and shows that it is saving", async () => {
    const upload = slowUpload();
    hireBudi();
    const button = screen.getByRole<HTMLButtonElement>("button", { name: "Hire Crew Member" });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(api.setCrewAvatar).toHaveBeenCalled());
    expect(button.textContent).toBe("Saving…");
    expect(button.matches(":disabled")).toBe(true);
    fireEvent.click(button);
    upload.ok();
    await waitFor(() => expect(screen.queryByPlaceholderText(/^Name/)).toBeNull());
    expect(api.hireCrew).toHaveBeenCalledTimes(1);
  });

  it.each(["Hire Crew Member", "Save Changes"])("stays open during the upload of %s", async (submit) => {
    const upload = slowUpload();
    if (submit === "Save Changes") {
      const member = makeMember();
      vi.mocked(api.updateCrew).mockResolvedValue(member);
      board([member]);
      fireEvent.click(screen.getByRole("button", { name: "Edit Sari" }));
      pick();
    } else hireBudi();
    fireEvent.click(screen.getByRole("button", { name: submit }));
    await waitFor(() => expect(api.setCrewAvatar).toHaveBeenCalled());
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(nameField().matches(":disabled")).toBe(true);
    upload.ok();
    await waitFor(() => expect(screen.queryByPlaceholderText(/^Name/)).toBeNull());
  });

  it("keeps the form after a refused picture, and saves again without hiring twice", async () => {
    vi.mocked(api.setCrewAvatar).mockRejectedValueOnce(new Error("The picture is damaged"));
    const budi = hireBudi();
    fireEvent.click(screen.getByRole("button", { name: "Hire Crew Member" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Budi is saved, but not the picture: The picture is damaged");
    expect(nameField().value).toBe("Budi");
    await waitFor(() => expect(nameField().matches(":disabled")).toBe(false));
    pick();
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() => expect(screen.queryByPlaceholderText(/^Name/)).toBeNull());
    expect(api.setCrewAvatar).toHaveBeenLastCalledWith(budi.id, file);
    expect(api.setCrewAvatar).toHaveBeenCalledTimes(2);
    expect(api.hireCrew).toHaveBeenCalledTimes(1);
    // The next form does not start with the old message.
    fireEvent.click(screen.getByRole("button", { name: "Hire Crew" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("WorkspaceList", () => {
  it("shows the face of the crew member a row runs as", () => {
    const member = makeMember();
    const row = (id: string, crewId?: string) => ({
      workspace: { id, name: id, status: "idle", unread: 0, backend: "chat", engine: "claude", activity: "", crewId } as Workspace,
      depth: 1,
      children: [],
      hidden: [],
    });
    const none = vi.fn();
    render(
      <WorkspaceList
        rows={[row("ws-1", member.id), row("ws-2")]}
        crew={[member]}
        spaces={[]}
        grouped={false}
        collapsed={new Set()}
        expandedTrees={new Set()}
        selectedId={null}
        secondaryId={null}
        onToggleSection={none}
        onToggleTree={none}
        onSelect={none}
        onMove={none}
        onOrchestrator={none}
        onAdopt={none}
      />
    );
    expect(screen.getAllByRole("img", { name: "Sari" })).toHaveLength(1);
  });
});
