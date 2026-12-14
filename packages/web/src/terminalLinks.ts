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

/** xterm link callback for both OSC 8 hyperlinks and plain URLs. */
export function terminalLinkActivator(isMac: boolean) {
  return (event: MouseEvent, uri: string): void => {
    if (!isLinkClick(event, isMac)) return;
    openExternal(uri).catch((err: unknown) =>
      // Origin only: query strings in terminal URLs often carry tokens.
      console.warn(JSON.stringify({ component: "terminal", event: "open_link_failed", origin: new URL(uri).origin, error: String(err) }))
    );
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
