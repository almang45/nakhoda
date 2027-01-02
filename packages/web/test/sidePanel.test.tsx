import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parsePullRequestUrl, type PullRequestDiff, type Workspace } from "@nakhoda/shared";

const prDiff =
  "diff --git a/src/a.ts b/src/a.ts\nindex 1..2 100644\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n ctx\n-old\n+new\n" +
  "diff --git a/gone.txt b/gone.txt\ndeleted file mode 100644\n--- a/gone.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-bye\n" +
  "diff --git a/logo.png b/logo.png\nBinary files differ\n";

const pr: PullRequestDiff = {
  url: "https://github.com/o/r/pull/7",
  number: 7,
  title: "fix: things",
  state: "open",
  draft: false,
  author: "octocat",
  base: "main",
  head: "fix/things",
  additions: 1,
  deletions: 2,
  changedFiles: 3,
  diff: prDiff,
  truncated: true,
};

vi.mock("../src/api", () => ({
  api: { getPullRequest: vi.fn(async () => pr), sendMessage: vi.fn(async () => undefined), interruptWorkspace: vi.fn(async () => undefined) },
}));

// jsdom has no layout; chatTranscript.test.tsx covers the scrolling.
globalThis.ResizeObserver = class {
  observe = vi.fn();
  disconnect = vi.fn();
} as unknown as typeof ResizeObserver;

const { api } = await import("../src/api");
const { splitFileDiffs } = await import("../src/diffView");
const { sideViewFor } = await import("../src/components/SidePanel");
const { ChatPane } = await import("../src/components/ChatPane");

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("link routing", () => {
  it("recognises only github.com pull request links", () => {
    expect(parsePullRequestUrl("https://github.com/acme/repo/pull/81#pullrequestreview-1")).toEqual({ owner: "acme", repo: "repo", number: 81 });
    expect(parsePullRequestUrl("https://github.com/o/r.js/pull/3/files")).toEqual({ owner: "o", repo: "r.js", number: 3 });
    for (const url of ["https://github.com/o/r/issues/1", "http://github.com/o/r/pull/1", "https://github.com/o/../pull/1", "https://evil.com/o/r/pull/1", "https://github.com/o/r/pull/1x"]) {
      expect(parsePullRequestUrl(url)).toBeNull();
    }
  });

  it("sends PRs to the diff, other web links to the browser, and nothing else", () => {
    expect(sideViewFor("https://github.com/o/r/pull/1")).toEqual({ kind: "pr", url: "https://github.com/o/r/pull/1" });
    expect(sideViewFor("http://localhost:5173/")).toEqual({ kind: "web", url: "http://localhost:5173/" });
    expect(sideViewFor("mailto:x@y.z")).toBeNull();
    expect(sideViewFor("src/a.ts")).toBeNull();
  });
});

describe("splitFileDiffs", () => {
  it("gives one section per file with its path and counts", () => {
    const files = splitFileDiffs(prDiff);
    expect(files.map((f) => [f.path, f.additions, f.deletions, f.lines.length])).toEqual([
      ["src/a.ts", 1, 1, 4],
      ["gone.txt", 0, 1, 2],
      ["logo.png", 0, 0, 0],
    ]);
  });

  it("reads paths git ends with a tab or C-quotes", () => {
    const spaced = "diff --git a/my file.ts b/my file.ts\n--- a/my file.ts\t\n+++ b/my file.ts\t\n@@ -1 +1 @@\n-a\n+b\n";
    const quoted = 'diff --git "a/caf\\303\\251.md" "b/caf\\303\\251.md"\n--- "a/caf\\303\\251.md"\n+++ "b/caf\\303\\251.md"\n@@ -1 +1 @@\n-a\n+b\n';
    const added = "diff --git a/new.ts b/new.ts\nnew file mode 100644\n--- /dev/null\n+++ b/new.ts\n@@ -0,0 +1 @@\n+x\n";
    expect(splitFileDiffs(spaced + quoted + added).map((f) => f.path)).toEqual(["my file.ts", "café.md", "new.ts"]);
  });
});

describe("ChatPane side panel", () => {
  const workspace = {
    id: "ws-1",
    name: "agent",
    engine: "claude",
    backend: "chat",
    status: "idle",
    cwd: "/repo",
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    messages: [
      { id: "m1", role: "assistant", content: "PR: [#7](https://github.com/o/r/pull/7) and [docs](https://example.com/docs)" },
    ],
  } as unknown as Workspace;

  it("opens a PR link as a diff beside the chat, and switches to the page", async () => {
    render(<ChatPane workspace={workspace} />);
    fireEvent.click(screen.getByText("#7"));
    await waitFor(() => expect(screen.getByText("fix: things")).toBeTruthy());
    expect(api.getPullRequest).toHaveBeenCalledWith("https://github.com/o/r/pull/7");
    expect(screen.getByText("+new")).toBeTruthy();
    expect(screen.getByText("gone.txt")).toBeTruthy();
    expect(screen.getByText(/Diff truncated/)).toBeTruthy();

    fireEvent.click(screen.getByTitle("Open the GitHub page"));
    expect(screen.getByTitle("Browser").getAttribute("src")).toBe("https://github.com/o/r/pull/7");
    fireEvent.click(screen.getByLabelText("Close side panel"));
    expect(screen.queryByLabelText("Side panel")).toBeNull();
  });

  it("shows a remote image in a message as a link that opens beside the chat", () => {
    const messages = [{ id: "m1", role: "assistant", content: "![Chart](https://example.com/c.png)" }];
    const { container } = render(<ChatPane workspace={{ ...workspace, messages } as unknown as Workspace} />);
    expect(container.querySelector("img")).toBeNull();
    fireEvent.click(screen.getByText("Chart"));
    expect(screen.getByTitle("Browser").getAttribute("src")).toBe("https://example.com/c.png");
  });

  it("leaves modifier clicks to the browser in a web tab", () => {
    render(<ChatPane workspace={workspace} />);
    const link = screen.getByText("docs");
    expect(fireEvent.click(link, { metaKey: true })).toBe(true);
    expect(screen.queryByLabelText("Side panel")).toBeNull();
  });

  it("keeps a Slack link in the panel in a web tab, with the new-tab link", () => {
    const messages = [{ id: "m1", role: "assistant", content: "[thread](https://acme.slack.com/archives/C1)" }];
    render(<ChatPane workspace={{ ...workspace, messages } as unknown as Workspace} />);
    fireEvent.click(screen.getByText("thread"));
    expect(screen.getByTitle("Browser").getAttribute("src")).toBe("https://acme.slack.com/archives/C1");
    expect(screen.getByLabelText("Open in a new tab").getAttribute("href")).toBe("https://acme.slack.com/archives/C1");
    expect(screen.queryByLabelText("Open in browser")).toBeNull();
  });

  it("collapses very long files until they are opened", async () => {
    const body = Array.from({ length: 450 }, (_, i) => `+line ${i}`).join("\n");
    vi.mocked(api.getPullRequest).mockResolvedValueOnce({ ...pr, truncated: false, diff: `diff --git a/big.ts b/big.ts\n--- a/big.ts\n+++ b/big.ts\n@@ -0,0 +1,450 @@\n${body}\n` });
    render(<ChatPane workspace={workspace} />);
    fireEvent.click(screen.getByText("#7"));
    await waitFor(() => expect(screen.getByText("big.ts")).toBeTruthy());
    expect(screen.queryByText("+line 0")).toBeNull();
    const details = screen.getByText("big.ts").closest("details")!;
    details.open = true;
    fireEvent(details, new Event("toggle"));
    expect(screen.getByText("+line 0")).toBeTruthy();
  });

  it("opens other links in the browser pane and shows PR load errors", async () => {
    vi.mocked(api.getPullRequest).mockRejectedValueOnce(new Error("gh api failed"));
    render(<ChatPane workspace={workspace} />);
    fireEvent.click(screen.getByText("docs"));
    expect(screen.getByTitle("Browser").getAttribute("src")).toBe("https://example.com/docs");
    fireEvent.click(screen.getByText("#7"));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("gh api failed"));
  });

  it("sends, restores a refused message, shows tools, stops and closes", async () => {
    const onDelete = vi.fn();
    const busy = {
      ...workspace,
      status: "working",
      usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.25 },
      messages: [
        { id: "t1", role: "tool", content: "", toolName: "Bash", toolInput: "ls -la" },
        { id: "u1", role: "user", content: "hello" },
        { id: "s1", role: "system", content: "boom" },
      ],
    } as unknown as Workspace;
    const { rerender } = render(<ChatPane workspace={busy} onDelete={onDelete} />);
    expect(screen.getByText("Bash")).toBeTruthy();
    expect(screen.getByText("ls -la")).toBeTruthy();
    expect(screen.getByText(/15 tok · \$0\.2500/)).toBeTruthy();
    fireEvent.click(screen.getByText("Stop"));
    expect(api.interruptWorkspace).toHaveBeenCalledWith("ws-1");
    fireEvent.click(screen.getByTitle("Close workspace"));
    expect(onDelete).toHaveBeenCalled();

    rerender(<ChatPane workspace={{ ...busy, status: "idle", messages: [] } as unknown as Workspace} />);
    expect(screen.getByText(/Send a prompt below/)).toBeTruthy();
    const box = screen.getByPlaceholderText<HTMLTextAreaElement>(/Message agent/);
    fireEvent.change(box, { target: { value: "do it" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(api.sendMessage).toHaveBeenCalledWith("ws-1", "do it"));

    vi.mocked(api.sendMessage).mockRejectedValueOnce(new Error("turn still running"));
    fireEvent.change(box, { target: { value: "again" } });
    fireEvent.click(screen.getByText("Send"));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("turn still running"));
    expect(box.value).toBe("again");
  });
});

describe("chat messages", () => {
  it("drop data attributes, so agent HTML cannot pose as another pane", () => {
    const content = 'Some **text**\n\n<div data-pane="ws-other" title="t">Details</div>';
    const messages = (["assistant", "system"] as const).map((role) => ({ id: role, role, content, timestamp: 0 }));
    const workspace = { id: "ws-1", name: "bot", engine: "claude", backend: "chat", status: "idle", cwd: "/r", messages, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } } as unknown as Workspace;
    render(<ChatPane workspace={workspace} onDelete={vi.fn()} />);
    const details = screen.getAllByText("Details");
    expect(details.map((d) => [d.title, d.hasAttribute("data-pane")])).toEqual([["t", false], ["t", false]]);
  });
});
