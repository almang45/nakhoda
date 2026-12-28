import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { showHtml } from "../src/codeBlocks";
import { renderMarkdown } from "../src/markdown";

const writeText = vi.fn(async (_text: string) => undefined);
const execCommand = vi.fn(() => false);

function withClipboard(secure: boolean): void {
  vi.stubGlobal("isSecureContext", secure);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
}

beforeEach(() => {
  vi.useFakeTimers();
  withClipboard(true);
  writeText.mockReset();
  document.execCommand = execCommand;
});
afterEach(() => {
  vi.runAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

const show = (source: string) => {
  document.body.innerHTML = renderMarkdown(source);
  return [...document.querySelectorAll("button")];
};
const press = async (button: HTMLButtonElement) => {
  button.click();
  await vi.advanceTimersByTimeAsync(0);
};

describe("the Copy button of a code block", () => {
  it.each([
    ["a fence", "```ts\nif (a) {\n\treturn `b`;\n}\n```", "if (a) {\n\treturn `b`;\n}"],
    ["empty lines at both ends", "```\n\na\n\n\n```", "\na\n\n"],
    ["characters of HTML", "```\n<b class=\"x\">&amp;</b>\n```", '<b class="x">&amp;</b>'],
    ["an indented block", "Text\n\n    a\n      b", "a\n  b"],
    ["a block in a list", "- item\n\n  ```\n  a\n    b\n  ```", "a\n  b"],
    ["a recipe in a list", "1. Add this:\n\n   ```make\n   all:\n   \tgcc a.c\t# x\n   \n   \t\techo\n   ```\n2. Run it", "all:\n\tgcc a.c\t# x\n\n\t\techo"],
    ["a recipe right after the bullet", "- ```\n  all:\n  \tgcc\n  ```", "all:\n\tgcc"],
    ["a list indented with tabs", "1. Add:\n\n\t```\n\tall:\n\t\tgcc\n\t```", "all:\n\tgcc"],
    ["a nested list", "- a\n  - b\n    1. c\n\n       ```\n       x:\n       \ty\tz\n       ```", "x:\n\ty\tz"],
    ["a quote in a list", "- a\n\n  > ```\n  > x:\n  > \ty\n  > ```", "x:\n\ty"],
    ["a list in a quote", "> - a\n>\n>   ```\n>   x:\n>   \ty\n>   ```", "x:\n\ty"],
    ["an indented block in a list", "- a\n\n      x:\n      \ty", "x:\n\ty"],
    ["an HTML block in a list", "- a\n\n  <pre>\n  x:\n  \ty</pre>", "x:\n\ty"],
    ["spaces beside a tab in a list", "- ```\n      four\n  \ttab\n  ```", "    four\n\ttab"],
    ["a fence that is still being written", "```sh\nmake al", "make al"],
    ["no code yet", "```sh", ""],
  ])("copies exactly the source of %s", async (_name, source, text) => {
    const [button] = show(source);
    await press(button);
    expect(writeText.mock.calls).toEqual([[text]]);
  });

  it("is on each block, outside the code that scrolls, and not on inline code", () => {
    expect(show("Use `a`.\n\n```\nb\n```\n\n```\nc\n```")).toHaveLength(2);
    expect(document.querySelector("pre button")).toBeNull();
    expect(show("Use `a`.")).toHaveLength(0);
    expect(show("<pre>a<pre>b</pre></pre>")).toHaveLength(1);
  });

  it("says Copied for a moment, also to screen readers", async () => {
    const [first, second] = show("```\na\n```\n\n```\nb\n```");
    const said = () => [...document.querySelectorAll("[role=status]")].map((s) => s.textContent);
    await press(first);
    expect([first.textContent, said()]).toEqual(["Copied", ["Copied", ""]]);
    await press(second);
    expect([first.textContent, second.textContent, said()]).toEqual(["Copy", "Copied", ["", "Copied"]]);
    vi.advanceTimersByTime(2000);
    expect([second.textContent, said()]).toEqual(["Copy", ["", ""]]);
  });

  it.each([
    ["is missing, as on plain http", () => withClipboard(false)],
    ["refuses", () => void writeText.mockRejectedValue(new Error("NotAllowedError"))],
  ])("copies through a selection when the clipboard API %s, and gives the selection back", async (_name, prepare) => {
    prepare();
    vi.spyOn(console, "warn").mockReturnValue(undefined);
    const setData = vi.fn();
    let selected = "";
    execCommand.mockImplementationOnce(() => {
      selected = document.getSelection()!.toString();
      document.activeElement!.dispatchEvent(Object.assign(new Event("copy", { bubbles: true, cancelable: true }), { clipboardData: { setData } }));
      return true;
    });
    const [button] = show("Text\n\n```\n  a\nb\n```");
    document.getSelection()!.selectAllChildren(document.querySelector("p")!);
    await press(button);
    expect(selected).toBe("  a\nb\n");
    expect(setData.mock.calls).toEqual([["text/plain", "  a\nb"]]);
    expect(button.textContent).toBe("Copied");
    expect(document.getSelection()!.toString()).toBe("Text");
  });

  it("says so when nothing could be copied", async () => {
    withClipboard(false);
    const [button] = show("```\na\n```");
    await press(button);
    expect([button.textContent, button.previousElementSibling!.textContent]).toEqual(["Copy failed", "Copy failed"]);
  });

  it("takes the tabs of each block from its own place", async () => {
    const block = (indent: string) => `   \`\`\`\n   a:\n   ${indent}b\n   \`\`\`\n`;
    const buttons = show(`1. text\n   text a:\n\n${block("    ")}\n${block("\t")}\n2. b\n\n${block("    ")}\n${block("\t")}`);
    for (const button of buttons) await press(button);
    expect(writeText.mock.calls.flat()).toEqual(["a:\n    b", "a:\n\tb", "a:\n    b", "a:\n\tb"]);
  });

  it("keeps the focus and Copied on the block of a message that grows, not on another block", async () => {
    const el = document.body.appendChild(document.createElement("div"));
    const update = (source: string) => {
      showHtml(el, renderMarkdown(source));
      return [...el.querySelectorAll("button")];
    };
    const [, second] = update("```\na\n```\n\n```\nb");
    second.focus();
    await press(second);
    const grown = update("```\na\n```\n\n```\nb\nc\n```\n\n```\nd\n```");
    expect(document.activeElement).toBe(grown[1]);
    expect(grown.map((b) => b.textContent)).toEqual(["Copy", "Copied", "Copy"]);
    vi.advanceTimersByTime(2000);
    expect(grown.map((b) => b.textContent)).toEqual(["Copy", "Copy", "Copy"]);

    await press(grown[1]);
    const other = update("```\na\n```\n\n```\nsomething else\n```");
    expect(document.activeElement).toBe(document.body);
    expect(other.map((b) => b.textContent)).toEqual(["Copy", "Copy"]);
  });

  it("cannot be written by an agent", () => {
    expect(show('<div class="code-bar"><button>Copy</button></div>')).toHaveLength(0);
    expect(document.querySelector("[class]")).toBeNull();
  });
});

it("keeps the Copy strip below later controls, such as New messages and the buttons of a plan", () => {
  const strip = /^\.code-bar \{[^}]*\}/m.exec(readFileSync("src/index.css", "utf8"))?.[0];
  expect(strip).toContain("position: sticky");
  expect(strip).not.toContain("z-index");
});
