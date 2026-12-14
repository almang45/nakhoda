export type DiffLineKind = "meta" | "hunk" | "add" | "del" | "context" | "note";

export interface DiffLine {
  /** Position in the diff: lines have no other identity and the list is replaced whole. */
  id: number;
  kind: DiffLineKind;
  text: string;
  oldNo: number | null;
  newNo: number | null;
}

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/** Classifies unified-diff lines and numbers them from the hunk headers. */
export function parseDiffLines(diff: string): DiffLine[] {
  const lines: DiffLine[] = [];
  const push = (line: Omit<DiffLine, "id">) => lines.push({ id: lines.length, ...line });
  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;
  const raw = diff.endsWith("\n") ? diff.slice(0, -1) : diff;
  if (raw === "") return lines;
  for (const text of raw.split("\n")) {
    const hunk = HUNK.exec(text);
    if (hunk) {
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      inHunk = true;
      push({ kind: "hunk", text, oldNo: null, newNo: null });
    } else if (text.startsWith("diff --git ")) {
      inHunk = false;
      push({ kind: "meta", text, oldNo: null, newNo: null });
    } else if (!inHunk) {
      push({ kind: "meta", text, oldNo: null, newNo: null });
    } else if (text.startsWith("+")) {
      push({ kind: "add", text, oldNo: null, newNo: newNo++ });
    } else if (text.startsWith("-")) {
      push({ kind: "del", text, oldNo: oldNo++, newNo: null });
    } else if (text.startsWith("\\")) {
      push({ kind: "note", text, oldNo: null, newNo: null });
    } else {
      push({ kind: "context", text, oldNo: oldNo++, newNo: newNo++ });
    }
  }
  return lines;
}

export interface FileSection {
  path: string;
  /** Hunks only: the git header lines are summed up by path and counts. */
  lines: DiffLine[];
  additions: number;
  deletions: number;
}

const C_ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

/** Undoes git's C-style quoting (core.quotePath): octal escapes are UTF-8 bytes. */
function unquoteGitPath(quoted: string): string {
  const bytes: number[] = [];
  const body = quoted.slice(1, -1);
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== "\\") {
      bytes.push(body.charCodeAt(i));
    } else if (/^[0-7]{3}$/.test(body.slice(i + 1, i + 4))) {
      bytes.push(Number.parseInt(body.slice(i + 1, i + 4), 8));
      i += 3;
    } else {
      bytes.push(C_ESCAPES[body[i + 1]] ?? body.charCodeAt(i + 1));
      i += 1;
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** The path on a `--- a/x` / `+++ b/x` line; git appends a tab when the name has a space. */
function headerPath(chunk: string, marker: "---" | "+++", prefix: string): string | undefined {
  const line = chunk.split("\n").find((l) => l.startsWith(`${marker} `));
  if (!line) return undefined;
  let raw = line.slice(4).replace(/\t$/, "");
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length > 1) raw = unquoteGitPath(raw);
  return raw.startsWith(prefix) ? raw.slice(prefix.length) : undefined;
}

function filePath(chunk: string): string {
  return (
    headerPath(chunk, "+++", "b/") ??
    headerPath(chunk, "---", "a/") ??
    /^diff --git a\/.+ b\/(.+)$/m.exec(chunk)?.[1] ??
    "(unknown)"
  );
}

/** Splits a multi-file unified diff (`gh pr diff`, `git diff`) into one section per file. */
export function splitFileDiffs(diff: string): FileSection[] {
  return diff
    .split(/^(?=diff --git )/m)
    .filter((chunk) => chunk.startsWith("diff --git "))
    .map((chunk) => {
      const all = parseDiffLines(chunk);
      return {
        path: filePath(chunk),
        lines: all.filter((l) => l.kind !== "meta"),
        additions: all.filter((l) => l.kind === "add").length,
        deletions: all.filter((l) => l.kind === "del").length,
      };
    });
}
