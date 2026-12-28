import { marked, type Token } from "marked";
import createDOMPurify from "dompurify";
import { addCopyButtons } from "./codeBlocks";
import { restoreTabs } from "./codeTabs";

// Own instance: hooks are per instance, so nothing else that sanitizes can add to or lose these.
const purifier = createDOMPurify(window);

// Inputs are not in the allowlist: only the checkbox of a task list gets in, decided for each element.
purifier.addHook("uponSanitizeElement", (node, data) => {
  if (data.tagName === "input") data.allowedTags.input = (node as Element).getAttribute("type") === "checkbox";
});

// Runs last for each element, on attributes that already passed the allowlist.
purifier.addHook("afterSanitizeAttributes", (node) => {
  if (node.nodeName === "INPUT") node.setAttribute("disabled", "");
  if (node.nodeName !== "IMG") return;
  const src = node.getAttribute("src") ?? "";
  if (/^data:/i.test(src)) return;
  const label = node.getAttribute("alt") || src;
  // Links cannot nest, so an image that is already inside one leaves only its text.
  if (!/^https?:/i.test(src) || node.closest("a")) {
    node.replaceWith(label);
    return;
  }
  const link = node.ownerDocument.createElement("a");
  link.href = src;
  link.textContent = label;
  node.replaceWith(link);
});

/** marked drops an empty line at the end of a code block and adds one line break; Copy takes that one off again. */
const keepLastLine = (token: Token): void => {
  if (token.type === "code" && token.text.endsWith("\n")) token.text += "\n";
};

function toHtml(source: string): string {
  const tokens = marked.lexer(source);
  if (source.includes("\t")) restoreTabs(tokens, source.split(/\r\n|\r|\n/));
  void marked.walkTokens(tokens, keepLastLine);
  return marked.parser(tokens);
}

/** Agent markdown to safe HTML, with a Copy button on each code block. The one way agent-written HTML gets into the page. */
export function renderMarkdown(source: string): string {
  const body = purifier.sanitize(toHtml(source), {
    RETURN_DOM: true,
    ALLOWED_TAGS: [
      "a", "abbr", "b", "blockquote", "br", "caption", "cite", "code", "col", "colgroup", "dd", "del", "details", "dfn",
      "div", "dl", "dt", "em", "figcaption", "figure", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "i", "img", "ins",
      "kbd", "li", "mark", "ol", "p", "pre", "q", "s", "samp", "small", "span", "strike", "strong", "sub",
      "summary", "sup", "table", "tbody", "td", "tfoot", "th", "thead", "tr", "u", "ul", "var", "wbr",
    ],
    // No class, id, style, aria-* or data-*: the app finds and styles its own elements by them.
    ALLOWED_ATTR: [
      "align", "alt", "checked", "colspan", "disabled", "href", "open", "reversed", "rowspan", "span", "src", "start",
      "title", "type", "value",
    ],
    ALLOW_ARIA_ATTR: false,
    ALLOW_DATA_ATTR: false,
  });
  if (!body) return "";
  addCopyButtons(body);
  return body.innerHTML;
}
