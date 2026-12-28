const COPY = "Copy";

/** Gives each code block of sanitized markdown a Copy button. In a strip of its own, so it covers no code. */
export function addCopyButtons(root: Element): void {
  for (const pre of root.querySelectorAll("pre")) {
    if (pre.parentElement?.closest("pre")) continue;
    const doc = pre.ownerDocument;
    const block = doc.createElement("div");
    block.className = "code-block";
    const bar = doc.createElement("div");
    bar.className = "code-bar";
    const said = doc.createElement("span");
    said.className = "sr-only";
    said.setAttribute("role", "status");
    const button = doc.createElement("button");
    button.type = "button";
    button.setAttribute("aria-label", "Copy code");
    button.textContent = COPY;
    bar.append(said, button);
    pre.replaceWith(block);
    block.append(bar, pre);
  }
}

/** For pages without the clipboard API (plain http): the browser's own copy of a selection, with our text put in. */
function copySelected(code: Element, text: string): boolean {
  const selection = document.getSelection();
  if (!selection) return false;
  const before = Array.from({ length: selection.rangeCount }, (_, i) => selection.getRangeAt(i));
  let filled = false;
  const onCopy = (e: ClipboardEvent) => {
    if (!e.clipboardData) return;
    e.clipboardData.setData("text/plain", text);
    e.preventDefault();
    e.stopImmediatePropagation();
    filled = true;
  };
  document.addEventListener("copy", onCopy, true);
  try {
    // The code itself, not a hidden field: that could not be selected behind a modal dialog.
    selection.selectAllChildren(code);
    return document.execCommand("copy") && filled;
  } finally {
    document.removeEventListener("copy", onCopy, true);
    selection.removeAllRanges();
    for (const range of before) selection.addRange(range);
  }
}

async function copy(code: Element, text: string): Promise<boolean> {
  try {
    if (window.isSecureContext && "clipboard" in navigator) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (err) {
    console.warn(JSON.stringify({ component: "code", event: "clipboard_refused", error: String(err) }));
  }
  return copySelected(code, text);
}

const codeOf = (button: Element): Element | null | undefined => button.closest(".code-block")?.querySelector("pre");
/** The last line break is the markdown renderer's, not the source's. */
const textOf = (code: Element): string => code.textContent.replace(/\n$/, "");

/** The button pressed last, until its word is taken back. */
let told: { button: Element; word: string } | null = null;
let timer: number | undefined;

function tell(button: Element, word: string): void {
  button.textContent = word;
  if (button.previousElementSibling) button.previousElementSibling.textContent = word === COPY ? "" : word;
}

function takeBack(): void {
  window.clearTimeout(timer);
  if (told) tell(told.button, COPY);
  told = null;
}

// Delegated: the buttons live in injected HTML, not in React elements. Agents cannot write a class or a button.
document.addEventListener("click", (e) => {
  const button = e.target instanceof Element ? e.target.closest(".code-bar button") : null;
  const code = button && codeOf(button);
  if (!button || !code) return;
  takeBack();
  const pressed = { button, word: COPY };
  told = pressed;
  void copy(code, textOf(code)).then((copied) => {
    if (told !== pressed) return;
    pressed.word = copied ? "Copied" : "Copy failed";
    tell(pressed.button, pressed.word);
    timer = window.setTimeout(takeBack, 2000);
  });
});

/** Replaces sanitized HTML. The focus and the word on a Copy button move on to the same block of a message that grew. */
export function showHtml(el: Element, html: string): void {
  const buttons = () => [...el.querySelectorAll(".code-bar button")];
  const old = buttons();
  const focused = document.activeElement;
  el.innerHTML = html;
  const now = buttons();
  const sameBlock = (button: Element | null | undefined): Element | undefined => {
    const next = button ? now[old.indexOf(button)] : undefined;
    const [before, after] = [button && codeOf(button), next && codeOf(next)];
    return before && after && textOf(after).startsWith(textOf(before)) ? next : undefined;
  };
  const focus = sameBlock(focused);
  if (focus instanceof HTMLElement) focus.focus({ preventScroll: true });
  const button = sameBlock(told?.button);
  if (told && button) {
    told.button = button;
    tell(button, told.word);
  }
}
