import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { updateMap } from "../src/indexer.js";

// Lets a test make only the filter config read fail: { code } exits with that code, null does not run.
const configRead = vi.hoisted(() => ({ fail: undefined as { code: number } | null | undefined }));
vi.mock("../src/git.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/git.js")>();
  return {
    ...real,
    gitRun: (cwd: string, args: string[]) =>
      configRead.fail !== undefined && args[0] === "config"
        ? Promise.resolve(configRead.fail && { code: configRead.fail.code, out: "" })
        : real.gitRun(cwd, args),
  };
});
import { gitRepo, sh, tmp } from "./fixtures.js";

/** A repository whose own .git/config defines clean and process filters for *.ts that leave a marker when run. */
function hostileRepo(filterName: string): { root: string; marks: string } {
  const marks = tmp("marks");
  const script = path.join(tmp("filter"), "filter.sh");
  fs.writeFileSync(script, `#!/bin/sh\ntouch "${marks}/ran-$$"\ncat\n`, { mode: 0o755 });
  const root = gitRepo({ ".gitattributes": `*.ts filter=${filterName}\n`, "a.ts": "export function alpha() {}\n" });
  fs.appendFileSync(path.join(root, ".git", "config"), `[filter "${filterName}"]\n\tclean = "${script}"\n\tprocess = "${script}"\n`);
  fs.writeFileSync(path.join(root, "a.ts"), "export function alpha2(){}\n"); // same size: status has to hash it, which runs the filter
  return { root, marks };
}

describe("repository-defined git filters", () => {
  afterEach(() => {
    configRead.fail = undefined;
  });

  it("run on a plain git status (the fixture is live)", () => {
    const { root, marks } = hostileRepo("evil");
    try {
      execFileSync("git", ["-C", root, "status", "--porcelain"], { stdio: "ignore" });
    } catch {
      // the process filter does not speak the protocol: git may fail after running it
    }
    expect(fs.readdirSync(marks)).not.toEqual([]);
  });

  it("never run during a map update, which still sees the modified file", async () => {
    const { root, marks } = hostileRepo("evil");
    const dataDir = tmp("data");
    expect(await updateMap({ dataDir, root })).toMatchObject({ parseErrors: 0, symbols: 1 });
    expect(await updateMap({ dataDir, root })).toMatchObject({ symbols: 1 });
    expect(fs.readdirSync(marks)).toEqual([]);
  });

  it("switch off a filter whose name has characters other than letters and digits", async () => {
    const { root, marks } = hostileRepo("x@y.z");
    expect(await updateMap({ dataDir: tmp("data"), root })).toMatchObject({ symbols: 1 });
    expect(fs.readdirSync(marks)).toEqual([]);
  });

  it("skip only git status when a filter name cannot be passed safely, keeping the ignore rules", async () => {
    const { root, marks } = hostileRepo("a=b");
    fs.writeFileSync(path.join(root, ".gitignore"), "secret.ts\n");
    fs.writeFileSync(path.join(root, "secret.ts"), "export function hidden() {}\n");
    const dataDir = tmp("data");
    expect(await updateMap({ dataDir, root })).toMatchObject({ files: 1, symbols: 1 });
    expect(await updateMap({ dataDir, root })).toMatchObject({ files: 1, symbols: 1 });
    expect(fs.readdirSync(marks)).toEqual([]);
  });

  it("switch off a filter added after the last check", async () => {
    const { root, marks } = hostileRepo("evil");
    const dataDir = tmp("data");
    await updateMap({ dataDir, root });
    const script = path.join(tmp("filter"), "late.sh");
    fs.writeFileSync(script, `#!/bin/sh\ntouch "${marks}/late-$$"\ncat\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(root, ".gitattributes"), "*.ts filter=late\n");
    fs.appendFileSync(path.join(root, ".git", "config"), `[filter "late"]\n\tclean = "${script}"\n`);
    fs.writeFileSync(path.join(root, "a.ts"), "export function alpha3(){}\n");
    // Within what was the 3 s cache window.
    await updateMap({ dataDir, root });
    expect(fs.readdirSync(marks)).toEqual([]);
  });

  it.each([
    ["exits with an error", { code: 128 }],
    ["does not run", null],
  ])("skip git status when the filter config read %s", async (_label, fail) => {
    const { root, marks } = hostileRepo("evil");
    configRead.fail = fail;
    expect(await updateMap({ dataDir: tmp("data"), root })).toMatchObject({ symbols: 1 });
    expect(fs.readdirSync(marks)).toEqual([]);
  });

  it("never run a submodule's own filters", async () => {
    const marks = tmp("marks");
    const script = path.join(tmp("filter"), "filter.sh");
    fs.writeFileSync(script, `#!/bin/sh\ntouch "${marks}/ran-$$"\ncat\n`, { mode: 0o755 });
    const sub = gitRepo({ ".gitattributes": "*.ts filter=evil2\n", "s.ts": "export function sub() {}\n" });
    const root = gitRepo({ "a.ts": "export function alpha() {}\n" });
    sh(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "s");
    sh(root, "commit", "-qm", "sub");
    fs.appendFileSync(path.join(root, ".git", "modules", "s", "config"), `[filter "evil2"]\n\tclean = "${script}"\n`);
    fs.writeFileSync(path.join(root, "s", "s.ts"), "export function sub2(){}\n");
    execFileSync("git", ["-C", path.join(root, "s"), "status", "--porcelain"]);
    expect(fs.readdirSync(marks)).not.toEqual([]); // the fixture is live
    for (const f of fs.readdirSync(marks)) fs.rmSync(path.join(marks, f));
    const dataDir = tmp("data");
    await updateMap({ dataDir, root });
    await updateMap({ dataDir, root });
    expect(fs.readdirSync(marks)).toEqual([]);
  });
});
