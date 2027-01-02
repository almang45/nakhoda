import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

// run.sh in a scratch tree with stub dist files and a claude that only fails: nothing here may reach a daemon or a model.
const scratch = () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "map-ab-runtest-")));
  const tree = path.join(base, "tree");
  const bench = path.join(tree, "scripts/bench/map-ab");
  fs.mkdirSync(bench, { recursive: true });
  for (const f of ["run.sh", "prompts.txt"]) fs.copyFileSync(path.join(here, f), path.join(bench, f));
  for (const pkg of ["daemon", "cli"]) {
    fs.mkdirSync(path.join(tree, "packages", pkg, "dist"), { recursive: true });
    fs.writeFileSync(path.join(tree, "packages", pkg, "dist/index.js"), "");
  }
  const bin = path.join(base, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "claude"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const start = path.join(base, "start");
  fs.mkdirSync(start);
  fs.writeFileSync(path.join(start, "marker"), "keep me");
  return { base, script: path.join(bench, "run.sh"), bin, start };
};

test("a failed mktemp exits before the cleanup trap and leaves the start dir alone", (t) => {
  const s = scratch();
  t.after(() => fs.rmSync(s.base, { recursive: true, force: true }));
  const r = spawnSync("bash", [s.script, "A", "1", "--account", "test", "--port", "39871", "--out", path.join(s.base, "out")], {
    cwd: s.start,
    env: { ...process.env, PATH: `${s.bin}:${process.env.PATH}`, TMPDIR: path.join(s.base, "no-such-dir"), CLAUDE_CODE_OAUTH_TOKEN: "not-a-token" },
    encoding: "utf8",
  });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /cannot create a temp dir under/);
  assert.equal(fs.readFileSync(path.join(s.start, "marker"), "utf8"), "keep me");
});
