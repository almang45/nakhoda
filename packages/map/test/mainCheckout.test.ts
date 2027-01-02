import path from "node:path";
import { expect, it } from "vitest";
import { mainCheckout } from "../src/git.js";
import { gitRepo, sh, tmp } from "./fixtures.js";

it("finds the main checkout of a linked worktree only", async () => {
  const repo = gitRepo({ "a.ts": "export const a = 1;\n" });
  const linked = path.join(tmp("wt"), "linked");
  sh(repo, "worktree", "add", "-q", "--detach", linked);
  expect(await mainCheckout(linked)).toBe(repo);
  expect(await mainCheckout(repo)).toBeNull();
  expect(await mainCheckout(tmp("wt"))).toBeNull();
  // A bare repository stored as project/.git looks like a checkout by name only.
  for (const name of ["bare.git", ".git"]) {
    const bare = path.join(tmp("wt"), name);
    sh(repo, "clone", "-q", "--bare", repo, bare);
    const ofBare = path.join(tmp("wt"), "of-bare");
    sh(bare, "worktree", "add", "-q", "--detach", ofBare);
    expect(await mainCheckout(ofBare)).toBeNull();
  }
});
