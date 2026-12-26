import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { vi } from "vitest";
import { FRESH_WINDOW_MS } from "../src/indexer.js";

/** Moves the clock past the freshness window so the next ensureFresh looks at the repository again (undo: vi.useRealTimers). */
export function afterFreshWindow(): void {
  if (!vi.isFakeTimers()) vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + FRESH_WINDOW_MS);
}

export function tmp(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `nakhoda-map-${prefix}-`)));
}

export function write(root: string, files: Record<string, string>): void {
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  }
}

export function sh(root: string, ...args: string[]): void {
  execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { stdio: "ignore" });
}

export function gitRepo(files: Record<string, string>): string {
  const root = tmp("repo");
  sh(root, "init", "-q");
  write(root, files);
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "init");
  return root;
}

export const FILES = {
  "src/app.ts": `/** Entry point of the app. */
import { helper } from "./util.js";
export interface Config { name: string }
export type Id = string;
export enum Mode { A, B }
export const LIMIT = 10;
/** Adds numbers. */
export function add(a: number, b: number): number {
  return helper(a) + b;
}
export const mul = (a: number, b: number) => a * b;
export class Store extends Base {
  /** Saves it. */
  save(x: Config): void { add(1, 2); }
}
`,
  "src/util.ts": "export function helper(a: number): number { return a; }\n",
  "src/ui.tsx": "export function Button() { return <Icon />; }\nfunction Icon() { return <b/>; }\n",
  "web/index.js": "export function render() {}\nclass View { draw() {} }\n",
  "svc/src/main/java/com/x/Bar.java": `package com.x;

/** A bar. */
public class Bar {
  public Bar() {}
  /** Builds it. */
  public String build() { return get(); }
  String get() { return "x"; }
}
`,
  "svc/src/main/java/com/x/Same.java": `package com.x;
class Same { void run(Bar b) { b.build(); get(); } String get() { return ""; } }
`,
  "svc/src/main/java/com/y/Other.java": `package com.y;
import com.x.Bar;
public class Other { void run(Bar b) { b.build(); b.get(); } }
`,
  "svc/src/main/java/com/z/Unrelated.java": `package com.z;
public class Unrelated { String get() { return ""; } void run(Object o) { o.hashCode(); get(); other.build(); } }
`,
  "go/store/store.go": `// Package store keeps things.
package store

const Max = 3

// Store holds data.
type Store struct{ n int }

type Getter interface{ Get() int }

// Get returns n.
func (s *Store) Get() int { return s.n }

func New() *Store { return &Store{} }
`,
  "go/main.go": `package main

import "example.com/app/go/store"

func main() { s := store.New(); s.Get() }
`,
  "py/app.py": `"""Python app."""
import os
from .util import helper
MAX = 3

class Greeter:
    """Greets."""
    def hello(self, name):
        return helper(name)

def run():
    """Runs."""
    return Greeter().hello("x")
`,
  "py/util.py": "def helper(x):\n    return x\n",
  "node_modules/dep/index.js": "export function dep() {}\n",
  "README.md": "# fixture\n",
};
