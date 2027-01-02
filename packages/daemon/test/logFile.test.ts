import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitCommandError } from "../src/git/gitExec.js";
import { errorFrames, errorMessage } from "../src/log.js";
import { LOG_FILE_COUNT, LogFile, scrubLogFields } from "../src/logFile.js";

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-log-"));
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});

const mode = async (file: string): Promise<number> => (await fs.stat(file)).mode & 0o777;

describe("LogFile", () => {
  it("is owner-only, also when the file was already there with a wider mode", async () => {
    const log = new LogFile(path.join(dir, "logs"));
    log.append("a\n");
    expect(await mode(path.join(dir, "logs"))).toBe(0o700);
    expect(await mode(log.file)).toBe(0o600);
    await fs.chmod(log.file, 0o644);
    await fs.chmod(path.join(dir, "logs"), 0o755);
    log.append("b\n");
    expect(await mode(path.join(dir, "logs"))).toBe(0o700);
    expect(await mode(log.file)).toBe(0o600);
    expect(await fs.readFile(log.file, "utf8")).toBe("a\nb\n");
  });

  it("rotates at the size cap and keeps a fixed number of files", async () => {
    const log = new LogFile(dir, 10);
    for (let i = 0; i < 9; i++) log.append(`line-${i}\n`);
    const files = (await fs.readdir(dir)).sort();
    expect(files).toHaveLength(LOG_FILE_COUNT);
    expect(await fs.readFile(log.file, "utf8")).toBe("line-8\n");
    expect(await fs.readFile(`${log.file}.4`, "utf8")).toBe("line-4\n");
    for (const f of files) expect((await fs.stat(path.join(dir, f))).size).toBeLessThanOrEqual(10);
  });

  it("does not follow a symlink", async () => {
    const target = path.join(dir, "elsewhere");
    await fs.writeFile(target, "");
    await fs.symlink(target, path.join(dir, "daemon.log"));
    expect(() => new LogFile(dir).append("a\n")).toThrow();
    expect(await fs.readFile(target, "utf8")).toBe("");
  });

  it("writes into a symlinked folder without changing the mode of its target", async () => {
    const target = path.join(dir, "elsewhere");
    await fs.mkdir(target);
    await fs.chmod(target, 0o755);
    await fs.symlink(target, path.join(dir, "logs"));
    new LogFile(path.join(dir, "logs")).append("a\n");
    expect(await mode(target)).toBe(0o755);
    expect(await mode(path.join(target, "daemon.log"))).toBe(0o600);
  });
});

describe("what a log line may carry", () => {
  const scrub = (fields: Record<string, unknown>): string => JSON.stringify(scrubLogFields(fields, new Set(["daemon-token"])));

  it("drops written content, at any depth", () => {
    const out = scrub({ text: "my prompt", nested: [{ prompt: "my prompt", id: "ws-1" }], childId: "ws-2" });
    expect(out).not.toContain("my prompt");
    expect(out).toContain("ws-1");
    expect(out).toContain("ws-2");
  });

  it("drops credentials and command lines", () => {
    const out = scrub({
      a: "url /?x=daemon-token",
      b: "Authorization: Bearer abc.def",
      c: "http://localhost/#token=abc.def",
      d: "key sk-ant-abc123",
      f: "?access_token=abc&x=1 SLACK_TOKEN=abc AWS_SECRET_ACCESS_KEY='abc' db_password=\"abc\"",
      g: "fatal: unable to access 'https://user:abc@example.com/repo.git/'",
      e: "new-session: Command failed: tmux -e KEY=abc123\nabc123",
    });
    expect(out).not.toMatch(/daemon-token|abc/);
    expect(out).toContain("new-session: Command failed");
    expect(out).toContain("https://[removed]@example.com/repo.git/");
  });

  it.each([
    ["postgres://user:abc@db/x", "postgres://[removed]@db/x"],
    ["password: abc", "password: [removed]"],
    ['{"token":"abc","id":"ws-1"}', '{"token":[removed],"id":"ws-1"}'],
    ['{"api_key": "a\\"bc abc"}', '{"api_key": [removed]}'],
    ["Authorization: Basic YWJjOmFiYw==", "Authorization: Basic [removed]"],
    ["token: Bearer abc", "token: [removed] [removed]"],
    ["SECRET='abc abc' next", "SECRET=[removed] next"],
  ])("drops the credential in %s", (input, output) => {
    expect(scrubLogFields({ a: input }, new Set()).a).toBe(output);
  });

  it.each(["unknown key: engine", "basic authentication failed", "listen on http://127.0.0.1:3210/", "token expired: log in again", "git@example.com: denied"])(
    "keeps %s",
    (message) => {
      expect(scrubLogFields({ a: message }, new Set()).a).toBe(message);
    }
  );

  it("scrubs long hostile input quickly", () => {
    const started = Date.now();
    for (const part of ["token", "token ", "://a", 'key="\\', "Basic ", "basic a", "a_key\t"]) scrubLogFields({ a: part.repeat(40_000) }, new Set());
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("drops the input JSON.parse quotes", () => {
    for (const input of ["my prompt", '{"a": my prompt}', "my prompt that is long enough to be cut in the middle of it"]) {
      let error = "";
      try {
        JSON.parse(input);
      } catch (err) {
        error = `state: ${errorMessage(err)}`;
      }
      expect(error).not.toBe("");
      expect(scrub({ error })).toBe('{"error":"state: invalid JSON"}');
    }
  });

  it("caps long strings and keeps both ends", () => {
    expect(scrub({ a: `start ${"x".repeat(5000)} end` })).toMatch(/start .* end/);
    expect(scrub({ a: "x".repeat(5000) }).length).toBeLessThan(1100);
  });
});

describe("errorMessage", () => {
  it("names the program and its stderr, not its arguments", async () => {
    const script = 'process.stderr.write("no server\\n"); process.exit(3)';
    const err = await promisify(execFile)(process.execPath, ["-e", script, "my\nprompt"]).catch((e: unknown) => e);
    expect((err as Error).message).toContain("prompt");
    expect(errorMessage(err)).toBe(`${path.basename(process.execPath)} failed (exit 3): no server`);
  });

  it("leaves a checkpoint label out of a git error", () => {
    const err = new GitCommandError(["commit-tree", "-m", "my label", "abc"], "", 1, new Error("x"));
    expect(err.message).toBe("git commit-tree -m … abc failed: x");
  });

  it("gives stack frames without the message", () => {
    const frames = errorFrames(new Error("my prompt\n    at kitchen-table"));
    expect(frames[0]).toContain("logFile.test");
    expect(frames.join()).not.toContain("kitchen-table");
  });
});

describe("logEvent", () => {
  // log.ts keeps its state in the module, so each test loads a fresh copy.
  const load = async (): Promise<typeof import("../src/log.js")> => {
    vi.resetModules();
    return import("../src/log.js");
  };
  const events = async (): Promise<string[]> =>
    (await fs.readFile(path.join(dir, "logs/daemon.log"), "utf8"))
      .trim()
      .split("\n")
      .map((l) => (JSON.parse(l) as { event: string }).event);

  it("writes the lines from before the data dir was known, and no debug lines", async () => {
    const log = await load();
    log.enableLogFile();
    log.logEvent("info", "t", "early");
    log.openLogFile(dir);
    log.logEvent("debug", "t", "probe");
    log.logEvent("warn", "t", "late");
    expect(await events()).toEqual(["early", "late"]);
  });

  it("writes no file unless the daemon asked for one", async () => {
    const log = await load();
    log.openLogFile(dir);
    log.logEvent("info", "t", "x");
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("survives a log that cannot be written, reports it once and recovers", async () => {
    const log = await load();
    await fs.writeFile(path.join(dir, "logs"), "in the way");
    log.enableLogFile();
    log.openLogFile(dir);
    log.logEvent("info", "t", "one");
    log.logEvent("info", "t", "two");
    const failures = vi.mocked(process.stderr.write).mock.calls.filter(([l]) => String(l).includes("log_file_write_failed"));
    expect(failures).toHaveLength(1);
    await fs.rm(path.join(dir, "logs"));
    log.logEvent("info", "t", "three");
    expect(await events()).toEqual(["three"]);
  });
});
