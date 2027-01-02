import { describe, expect, it } from "vitest";
import { langOf, parseSource } from "../src/lang.js";
import { FILES } from "./fixtures.js";

const parse = async (file: keyof typeof FILES) => (await parseSource(langOf(file)!, FILES[file]))!;
const find = (p: Awaited<ReturnType<typeof parse>>, name: string) => p.symbols.find((s) => s.name === name);

describe("parseSource", () => {
  it("reads TypeScript symbols, docs, refs and imports", async () => {
    const p = await parse("src/app.ts");
    expect(find(p, "add")).toMatchObject({ kind: "fn", start: 8, end: 10, doc: "Adds numbers." });
    expect(find(p, "add")!.sig).toBe("export function add(a: number, b: number): number");
    expect(find(p, "mul")).toMatchObject({ kind: "fn" });
    expect(find(p, "LIMIT")).toMatchObject({ kind: "const" });
    expect(find(p, "Config")?.kind).toBe("interface");
    expect(find(p, "Id")?.kind).toBe("type");
    expect(find(p, "Mode")?.kind).toBe("enum");
    expect(find(p, "save")).toMatchObject({ kind: "method", parent: "Store", doc: "Saves it." });
    expect(p.imports).toEqual([{ module: "./util.js", line: 2 }]);
    expect(p.refs).toContainEqual({ name: "helper", line: 9, qual: "" });
    expect(p.doc).toBe("Entry point of the app.");
  });

  it("reads TSX components and JS classes", async () => {
    const ui = await parse("src/ui.tsx");
    expect(ui.symbols.map((s) => s.name)).toEqual(["Button", "Icon"]);
    expect(ui.refs.map((r) => r.name)).toContain("Icon");
    const js = await parse("web/index.js");
    expect(find(js, "View")?.kind).toBe("class");
    expect(find(js, "draw")).toMatchObject({ kind: "method", parent: "View" });
  });

  it("reads Java package, imports, members and qualified calls", async () => {
    const bar = await parse("svc/src/main/java/com/x/Bar.java");
    expect(bar.pkg).toBe("com.x");
    expect(find(bar, "Bar")).toMatchObject({ kind: "class", doc: "A bar." });
    expect(bar.symbols.filter((s) => s.name === "Bar").map((s) => s.kind)).toEqual(["class", "method"]);
    expect(find(bar, "build")).toMatchObject({ kind: "method", parent: "Bar", doc: "Builds it." });
    const other = await parse("svc/src/main/java/com/y/Other.java");
    expect(other.imports.map((i) => i.module)).toEqual(["com.x.Bar"]);
    expect(other.refs).toContainEqual({ name: "build", line: 3, qual: "b" });
  });

  it("reads Go", async () => {
    const p = await parse("go/store/store.go");
    expect(p.pkg).toBe("store");
    expect(find(p, "Store")).toMatchObject({ kind: "struct", doc: "Store holds data." });
    expect(find(p, "Getter")?.kind).toBe("interface");
    expect(find(p, "Get")).toMatchObject({ kind: "method", parent: "Store" });
    expect(find(p, "New")?.kind).toBe("fn");
    expect(find(p, "Max")?.kind).toBe("const");
    const main = await parse("go/main.go");
    expect(main.imports[0].module).toBe("example.com/app/go/store");
    expect(main.refs).toContainEqual({ name: "New", line: 5, qual: "store" });
  });

  it("reads Python", async () => {
    const p = await parse("py/app.py");
    expect(p.doc).toBe("Python app.");
    expect(find(p, "Greeter")).toMatchObject({ kind: "class", doc: "Greets." });
    expect(find(p, "hello")).toMatchObject({ kind: "method", parent: "Greeter" });
    expect(find(p, "run")).toMatchObject({ kind: "fn", doc: "Runs." });
    expect(find(p, "MAX")?.kind).toBe("const");
    expect(p.imports.map((i) => i.module)).toEqual(["os", ".util"]);
  });

  it("maps extensions to languages", () => {
    expect(["a.ts", "a.tsx", "a.mjs", "a.py", "a.go", "a.java", "a.rs"].map(langOf)).toEqual(["typescript", "tsx", "javascript", "python", "go", "java", null]);
  });
});
