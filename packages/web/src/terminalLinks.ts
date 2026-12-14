export interface PathMatch {
  /** 0-based index of the first character. */
  start: number;
  /** Exclusive end index. */
  end: number;
  text: string;
}

const PATH_CHAR = String.raw`[\w.\-/@+~%]`;
// Absolute, home or dot-relative paths; a bare relative one needs a slash and an extension so prose like "and/or" stays plain,
// and git's a/ b/ diff prefixes are skipped because they never name a real file.
const PATH_RE = new RegExp(
  String.raw`(?<=^|[\s"'\x60(\[<=])` +
    String.raw`(?:(?:~|\.{1,2})?/${PATH_CHAR}+|(?![ab]/)[\w.\-@+]+/${PATH_CHAR}*\.\w+)` +
    String.raw`(?::\d+){0,2}`,
  "g"
);
const TRAILING_PUNCT = /[.,;:!?)\]>'"\x60]+$/;

/** File paths in one terminal line, trailing sentence punctuation dropped. */
export function findPathLinks(line: string): PathMatch[] {
  const out: PathMatch[] = [];
  for (const m of line.matchAll(PATH_RE)) {
    const text = m[0].replace(TRAILING_PUNCT, "");
    // A lone "/" or "~/" names nothing worth opening.
    if (!/[\w]/.test(text)) continue;
    out.push({ start: m.index, end: m.index + text.length, text });
  }
  return out;
}

export function revealLabel(mac: boolean): string {
  return mac ? "Reveal in Finder" : "Open folder";
}

/** The daemon refuses remote clients, so links are offered only where the click and the screen are the same machine. */
export function canOpenLocally(hostname: string, desktop: boolean): boolean {
  return desktop || hostname === "localhost" || hostname === "::1" || hostname === "[::1]" || hostname.startsWith("127.");
}
