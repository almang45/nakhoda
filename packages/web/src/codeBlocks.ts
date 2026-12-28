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

let timer: number | undefined;
let reset: () => void = () => undefined;

function say(button: Element, text: string): void {
  window.clearTimeout(timer);
  reset();
  const said = button.previousElementSibling;
  button.textContent = text;
  if (said) said.textContent = text;
  reset = () => {
    button.textContent = COPY;
    if (said) said.textContent = "";
  };
  timer = window.setTimeout(() => reset(), 2000);
}

// Delegated: the buttons live in injected HTML, not in React elements. Agents cannot write a class or a button.
document.addEventListener("click", (e) => {
  const button = e.target instanceof Element ? e.target.closest(".code-bar button") : null;
  const pre = button?.closest(".code-block")?.querySelector("pre");
  if (!button || !pre) return;
  // The last line break is the markdown renderer's, not the source's.
  void copy(pre, pre.textContent.replace(/\n$/, "")).then((copied) => say(button, copied ? "Copied" : "Copy failed"));
});
