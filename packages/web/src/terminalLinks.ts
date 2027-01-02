import { isLoopbackHost } from "@nakhoda/shared";
import { isDesktop } from "./updater";

/** Terminal output is untrusted, so only web links ever leave it; returns the normalized href or null. */
export function openableUrl(uri: string): string | null {
  try {
    const url = new URL(uri);
    // The shell plugin re-checks the string with a case-sensitive regex, so hand it the normalized form.
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

/** Cmd-click on macOS, Ctrl-click elsewhere, as in other terminals, so a plain click still just focuses or selects. */
export function isLinkClick(event: MouseEvent, isMac: boolean): boolean {
  return isMac ? event.metaKey : event.ctrlKey;
}

export async function openExternal(uri: string): Promise<void> {
  const href = openableUrl(uri);
  if (!href) return;
  if (isDesktop()) {
    // The Tauri webview ignores window.open; the shell plugin hands the URL to the system browser.
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("plugin:shell|open", { path: href });
    return;
  }
  window.open(href, "_blank", "noopener,noreferrer");
}

/** openExternal for a click: a failure is logged by origin only, since query strings often carry tokens. */
export function openFromClick(uri: string, component: string): void {
  openExternal(uri).catch((err: unknown) => {
    const { origin } = new URL(uri);
    // The system opener's own error repeats the whole address.
    const error = String(err).replace(/https?:\/\/[^\s"]+/g, () => origin);
    console.warn(JSON.stringify({ component, event: "open_link_failed", origin, error }));
  });
}

/** Slack refuses the side panel's browser ("not supported"), so its links go to the system browser. */
export function isSlackLink(href: string): boolean {
  const url = openableUrl(href);
  if (!url) return false;
  const { protocol, hostname } = new URL(url);
  return protocol === "https:" && (hostname === "slack.com" || hostname.endsWith(".slack.com"));
}

/** xterm link callback for both OSC 8 hyperlinks and plain URLs. */
export function terminalLinkActivator(isMac: boolean) {
  return (event: MouseEvent, uri: string): void => {
    if (!isLinkClick(event, isMac)) return;
    openFromClick(uri, "terminal");
  };
}

/** OSC 8 text can hide its real target, so hovering shows the target as a tooltip (xterm's default confirm did this before). */
export function linkTargetTooltip(el: HTMLElement) {
  return {
    hover: (_event: MouseEvent, uri: string): void => {
      el.title = uri;
    },
    leave: (): void => {
      el.removeAttribute("title");
    },
  };
}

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
    String.raw`(?:(?:~|\.{1,2})?/${PATH_CHAR}+|(?![ab]/)[\w.\-@+]+/${PATH_CHAR}+)` +
    String.raw`(?::\d+){0,2}`,
  "g"
);
const TRAILING_PUNCT = /[.,;:!?)\]>'"\x60]+$/;

function isBareRelative(text: string): boolean {
  return !text.startsWith("/") && !text.startsWith("~") && !text.startsWith("./") && !text.startsWith("../");
}

// Checked outside the regex: an extension pattern after a greedy path class backtracks on long lines.
function hasExtension(text: string): boolean {
  const base = text.replace(/(?::\d+){1,2}$/, "").split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 && dot < base.length - 1;
}

/** File paths in one terminal line, trailing sentence punctuation dropped. */
export function findPathLinks(line: string): PathMatch[] {
  const out: PathMatch[] = [];
  for (const m of line.matchAll(PATH_RE)) {
    const text = m[0].replace(TRAILING_PUNCT, "");
    // A lone "/" or "~/" names nothing worth opening.
    if (!/\w/.test(text) || (isBareRelative(text) && !hasExtension(text))) continue;
    out.push({ start: m.index, end: m.index + text.length, text });
  }
  return out;
}

export function revealLabel(mac: boolean): string {
  return mac ? "Reveal in Finder" : "Open folder";
}

/** The daemon refuses remote clients, so links are offered only where the click and the screen are the same machine. */
export function canOpenLocally(hostname: string, desktop: boolean): boolean {
  return desktop || isLoopbackHost(hostname);
}
