import type { Token, Tokens } from "marked";

/**
 * `text` with the tabs that `source`, the line it comes from, has in the same places; null when it is not the end of
 * that line. Inside a list, marked turns each tab into 4 spaces and then cuts the indentation of the list off.
 */
function withTabs(source: string, text: string): string | null {
  if (!source.includes("\t")) return source.endsWith(text) ? text : null;
  let s = source.length;
  let t = text.length;
  let end = "";
  while (t > 0) {
    const char = source[--s];
    if (char === text[t - 1]) {
      end = char + end;
      t--;
    } else if (char === "\t" && text.slice(0, t).endsWith("    ")) {
      end = char + end;
      t -= 4;
    } else if (char === "\t" && !text.slice(0, t).trim()) {
      // Cut in the middle of this tab.
      return text.slice(0, t) + end;
    } else return null;
  }
  return end;
}

/** The first place from `from` on where `raw` stands in the source, line by line, and its lines with their tabs. */
function find(lines: string[], from: number, raw: string): { at: number; found: string[] } | null {
  const wanted = raw.split("\n");
  while (wanted.length > 1 && wanted.at(-1) === "") wanted.pop();
  for (let at = from; at + wanted.length <= lines.length; at++) {
    const found: string[] = [];
    for (const [i, text] of wanted.entries()) {
      const line = withTabs(lines[at + i], text);
      if (line === null) break;
      found.push(line);
    }
    if (found.length === wanted.length) return { at, found };
  }
  return null;
}

function restore(token: Tokens.Code | Tokens.HTML, found: string[]): void {
  // The opening fence is not part of the text.
  const first = token.type === "code" && token.codeBlockStyle !== "indented" ? 1 : 0;
  token.text = token.text
    .split("\n")
    .map((line, i) => withTabs(found[first + i] ?? "", line) ?? line)
    .join("\n");
}

/** Puts back the tabs that marked took out of code blocks in lists: Copy must give the exact source. */
export function restoreTabs(tokens: Token[], lines: string[], from = 0): void {
  for (const token of tokens) {
    if (token.type !== "code" && token.type !== "html" && token.type !== "list" && token.type !== "blockquote") continue;
    const place = find(lines, from, token.raw);
    if (!place) continue;
    from = place.at + place.found.length;
    if (token.type === "list") {
      let at = place.at;
      for (const item of (token as Tokens.List).items) {
        restoreTabs(item.tokens, lines, at);
        at += item.raw.split("\n").length - 1;
      }
    } else if (token.type === "blockquote") restoreTabs((token as Tokens.Blockquote).tokens, lines, place.at);
    else restore(token as Tokens.Code | Tokens.HTML, place.found);
  }
}
