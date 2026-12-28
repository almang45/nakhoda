import { marked, Tokenizer, type Token, type Tokens } from "marked";

/**
 * `text` with the tabs that `source`, the line it comes from, has in the same places; null when it is not the end of
 * that line. Inside a list, marked turns each tab into 4 spaces and then cuts the indentation of the list off.
 */
function align(source: string, text: string): string | null {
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

/** marked also cuts the blanks at the end of a list off. */
const withTabs = (source: string, text: string): string | null => align(source, text) ?? align(source.trimEnd(), text);

/** Notes for each block how much of the text it stands in was left when marked got to it. */
class PlacingTokenizer extends Tokenizer {
  readonly left = new Map<Token, number>();

  private note<T extends Token>(src: string, token: T | undefined): T | undefined {
    if (token) this.left.set(token, src.length);
    return token;
  }
  override code(src: string) {
    return this.note(src, super.code(src));
  }
  override fences(src: string) {
    return this.note(src, super.fences(src));
  }
  override html(src: string) {
    return this.note(src, super.html(src));
  }
  override list(src: string) {
    return this.note(src, super.list(src));
  }
  override blockquote(src: string) {
    const token = super.blockquote(src);
    // marked reads a quote with a line without ">" in pieces and partly again, so what was left says nothing there.
    const rows = this.rules.block.blockquote.exec(src)?.[0].replace(/\n$/, "").split("\n") ?? [];
    return rows.every((row) => this.rules.other.blockquoteStart.test(row)) ? this.note(src, token) : token;
  }
}

const lineBreaks = (text: string): number => text.split("\n").length - 1;

/** marked's block tokens, with the tabs that it takes out of code blocks in lists: Copy must give the exact source. */
export function lexWithTabs(markdown: string) {
  const source = markdown.replace(/\r\n|\r/g, "\n");
  const lines = source.split("\n");
  const tokenizer = new PlacingTokenizer();
  const tokens = marked.lexer(source, { ...marked.defaults, tokenizer });

  /** `text` is what marked read `tokens` from. It has a line for each source line from `line` on. */
  const restore = (tokens: Token[], text: string, line: number): void => {
    let done = 0;
    for (const token of tokens) {
      const left = tokenizer.left.get(token);
      if (left === undefined) continue;
      const at = text.length - left;
      line += lineBreaks(text.slice(done, at));
      done = at;
      if (token.type === "list") {
        let itemLine = line;
        for (const item of (token as Tokens.List).items) {
          restore(item.tokens, item.text, itemLine);
          itemLine += lineBreaks(item.raw);
        }
      } else if (token.type === "blockquote") {
        const quote = token as Tokens.Blockquote;
        restore(quote.tokens, quote.text, line);
      } else {
        const block = token as Tokens.Code | Tokens.HTML;
        // The opening fence is not part of the text.
        const first = block.type === "code" && block.codeBlockStyle !== "indented" ? line + 1 : line;
        const found = block.text.split("\n").map((row, i) => withTabs(lines[first + i] ?? "", row));
        if (!found.includes(null)) block.text = found.join("\n");
      }
    }
  };
  restore(tokens, source, 0);
  return tokens;
}
