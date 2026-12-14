import { isDesktop } from "./updater";

/** Terminal output is untrusted, so only web links ever leave it. */
export function isOpenableUrl(uri: string): boolean {
  try {
    const { protocol } = new URL(uri);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

/** Cmd-click on macOS, Ctrl-click elsewhere, as in other terminals, so a plain click still just focuses or selects. */
export function isLinkClick(event: MouseEvent, isMac: boolean): boolean {
  return isMac ? event.metaKey : event.ctrlKey;
}

export async function openExternal(uri: string): Promise<void> {
  if (!isOpenableUrl(uri)) return;
  if (isDesktop()) {
    // The Tauri webview ignores window.open; the shell plugin hands the URL to the system browser.
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("plugin:shell|open", { path: uri });
    return;
  }
  window.open(uri, "_blank", "noopener,noreferrer");
}

/** xterm link callback for both OSC 8 hyperlinks and plain URLs. */
export function terminalLinkActivator(isMac: boolean) {
  return (event: MouseEvent, uri: string): void => {
    if (!isLinkClick(event, isMac)) return;
    openExternal(uri).catch((err: unknown) => console.warn(JSON.stringify({ component: "terminal", event: "open_link_failed", uri, error: String(err) })));
  };
}
