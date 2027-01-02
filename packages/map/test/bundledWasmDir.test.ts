import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { bundledWasmDir } from "../src/lang.js";
import { tmp } from "./fixtures.js";

/** A packaged app under a fresh root: the CLI at `exe`, the grammars at `wasm`. */
function bundle(exe: string, wasm: string): { exe: string; wasm: string } {
  const root = tmp("bundle");
  const layout = { exe: path.join(root, exe), wasm: path.join(root, wasm) };
  fs.mkdirSync(path.dirname(layout.exe), { recursive: true });
  fs.writeFileSync(layout.exe, "");
  fs.mkdirSync(layout.wasm, { recursive: true });
  fs.writeFileSync(path.join(layout.wasm, "tree-sitter.wasm"), "");
  return layout;
}

describe("bundledWasmDir", () => {
  it.each([
    ["beside the executable", "bin/nakhoda-cli", "bin/map-wasm"],
    ["a macOS .app", "Nakhoda.app/Contents/MacOS/nakhoda-cli", "Nakhoda.app/Contents/Resources/map-wasm"],
    ["a deb or AppImage", "usr/bin/nakhoda-cli", "usr/lib/Nakhoda/map-wasm"],
  ])("finds the grammars of %s", (_layout, exe, wasm) => {
    const b = bundle(exe, wasm);
    expect(bundledWasmDir(b.exe)).toBe(b.wasm);
  });

  it("follows the symlink the CLI is started through", () => {
    const b = bundle("Nakhoda.app/Contents/MacOS/nakhoda-cli", "Nakhoda.app/Contents/Resources/map-wasm");
    const link = path.join(tmp("data-bin"), "nakhoda");
    fs.symlinkSync(b.exe, link);
    expect(bundledWasmDir(link)).toBe(b.wasm);
  });

  it("skips a folder without tree-sitter.wasm and names every path it tried", () => {
    const b = bundle("usr/bin/nakhoda-cli", "usr/lib/Nakhoda/map-wasm");
    fs.rmSync(path.join(b.wasm, "tree-sitter.wasm"));
    const bin = path.dirname(b.exe);
    expect(() => bundledWasmDir(b.exe)).toThrow(
      `set NAKHODA_MAP_WASM_DIR to a folder with tree-sitter.wasm and tree-sitter-<lang>.wasm (tried ${path.join(bin, "map-wasm")}, ${path.join(bin, "../Resources/map-wasm")}, ${b.wasm})`,
    );
  });

  it("falls back to the path as given when the executable cannot be resolved", () => {
    const gone = path.join(tmp("gone"), "bin", "nakhoda-cli");
    expect(() => bundledWasmDir(gone)).toThrow(`tried ${path.join(path.dirname(gone), "map-wasm")}`);
  });
});
