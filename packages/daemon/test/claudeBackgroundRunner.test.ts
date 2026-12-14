import { describe, expect, it, vi } from "vitest";

const execFile = vi.fn((_bin: string, _args: string[], _opts: unknown, cb: (e: null, r: { stdout: string }) => void) =>
  cb(null, { stdout: "[]" })
);
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: (...args: Parameters<typeof execFile>) => execFile(...args),
}));
const { listAccountAgents } = await import("../src/claudeBackground.js");

describe("listAccountAgents default runner", () => {
  it("runs `claude agents --json --all` with the account env", async () => {
    expect(await listAccountAgents("gdn", { CLAUDE_CONFIG_DIR: "/h/.claude-gdn" })).toEqual([]);
    const [bin, args, opts] = execFile.mock.calls[0];
    expect([bin, args]).toEqual(["claude", ["agents", "--json", "--all"]]);
    expect(opts).toMatchObject({ env: { CLAUDE_CONFIG_DIR: "/h/.claude-gdn" } });
  });
});
