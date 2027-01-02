import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { marked } from "marked";
import { renderMarkdown } from "../src/markdown";

describe("renderMarkdown", () => {
  it("leaves normal markdown as marked wrote it", () => {
    const source = [
      "# Title\n\n## Sub\n\nSome **bold**, *em*, ~~del~~, `code` and [a link](https://example.com/a?b=1 \"https://example.com/a?b=1\").",
      "3. three\n4. four\n   - nested",
      "| a | b |\n|:--|--:|\n| 1 | 2 |",
      "> quote\n\n---",
      "<details open><summary>More</summary>\n\nPress <kbd>Ctrl</kbd>+<kbd>C</kbd>, H<sub>2</sub>O\n\n</details>",
    ].join("\n\n");
    const plain = document.createElement("div");
    plain.innerHTML = marked.parse(source, { async: false });
    expect(renderMarkdown(source)).toBe(plain.innerHTML);
  });

  it("keeps task list checkboxes read-only and code blocks without their class", () => {
    const el = document.createElement("div");
    el.innerHTML = renderMarkdown("- [x] done\n- [ ] open\n\n```ts\nconst a = 1;\n```\n\n<input type=\"checkbox\">");
    const boxes = [...el.querySelectorAll("input")];
    expect(boxes.map((b) => [b.type, b.checked, b.disabled])).toEqual([
      ["checkbox", true, true],
      ["checkbox", false, true],
      ["checkbox", false, true],
    ]);
    expect(el.querySelector("pre")!.outerHTML).toBe("<pre><code>const a = 1;\n</code></pre>");
  });

  it("shows a remote image as a link, or as text where a link cannot go", () => {
    expect(renderMarkdown("![Chart](https://example.com/c.png)")).toBe('<p><a href="https://example.com/c.png" title="https://example.com/c.png">Chart</a></p>\n');
    expect(renderMarkdown("![](https://example.com/c.png)")).toBe('<p><a href="https://example.com/c.png" title="https://example.com/c.png">https://example.com/c.png</a></p>\n');
    expect(renderMarkdown("[![Build](https://example.com/b.svg)](https://example.com/ci)")).toBe('<p><a href="https://example.com/ci" title="https://example.com/ci">Build</a></p>\n');
    expect(renderMarkdown("![Local](docs/c.png) ![Other](//example.com/c.png)")).toBe("<p>Local Other</p>\n");
    expect(renderMarkdown('<img src="https://example.com/c.png" alt="<b>x</b>">')).toContain(">&lt;b&gt;x&lt;/b&gt;</a>");
  });

  it("gives a link its real target as tooltip, whatever title the text or an element in the link has", () => {
    const el = document.createElement("div");
    const good = "https://good.example/";
    el.innerHTML = renderMarkdown(
      `[a](https://evil.example/x "${good}") [b](src/a.ts "${good}") <a href="HTTPS://Evil.example/\ny" title="${good}"><b title="${good}">c <i title="${good}">d</i></b></a>`
    );
    expect([...el.querySelectorAll("[title]")].map((e) => [e.nodeName, e.getAttribute("title")])).toEqual([
      ["A", "https://evil.example/x"],
      ["A", "src/a.ts"],
      ["A", "https://evil.example/y"],
    ]);
  });

  it("keeps an embedded image, without other sources", () => {
    expect(renderMarkdown('<img src="data:image/png;base64,AA==" srcset="https://example.com/c.png 2x" alt="Dot">')).toBe(
      '<img src="data:image/png;base64,AA==" alt="Dot">'
    );
  });

  it.each([
    ["media", '<video poster="https://example.com/p" src="https://example.com/v"></video><audio src="https://example.com/a"></audio>'],
    ["picture sources", '<picture><source srcset="https://example.com/s"></picture>'],
    ["svg", '<svg><image href="https://example.com/i"/><use href="https://example.com/u"/></svg>'],
    ["style sheets", '<p>a</p><style>p{background:url(https://example.com/b)}</style><link rel="stylesheet" href="https://example.com/l">'],
    ["old background attributes", '<table background="https://example.com/t"><tr><td background="https://example.com/d">a</td></tr></table>'],
    ["frames", '<iframe src="https://example.com/f"></iframe><object data="https://example.com/o"></object><embed src="https://example.com/e">'],
    ["image inputs", '<input type="image" src="https://example.com/i">'],
    ["link pings", '<a href="#a" ping="https://example.com/p">a</a>'],
  ])("drops %s", (_name, source) => {
    expect(renderMarkdown(source)).not.toContain("example.com");
  });

  it("drops forms and their controls but keeps their text", () => {
    const html = renderMarkdown('<form action="https://example.com"><input name="a"><button>Send</button><select><option>b</option></select><textarea>c</textarea></form>');
    expect(html).not.toMatch(/<(form|input|button|select|option|textarea)|example\.com/);
    expect(html).toContain("Send");
  });

  it("lets no other input in after a checkbox, in the same text or the next", () => {
    const source = '<input type="checkbox"><input type="text"><input><input type="submit">';
    expect(renderMarkdown(source).match(/<input/g)).toHaveLength(1);
    expect(renderMarkdown('<input type="text">')).not.toContain("<input");
  });

  it("drops attributes the app uses for its own elements", () => {
    expect(renderMarkdown('<div class="a" id="b" style="color:red" data-c="d" aria-label="e" role="alert" name="f" title="ok">x</div>')).toBe(
      '<div title="ok">x</div>'
    );
  });
});

it("turns off DNS lookups for links that were not clicked", () => {
  const page = new DOMParser().parseFromString(readFileSync("index.html", "utf8"), "text/html");
  expect(page.querySelector('meta[http-equiv="x-dns-prefetch-control"]')?.getAttribute("content")).toBe("off");
});
