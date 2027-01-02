import { useEffect, type RefObject } from "react";
import { isGoalHref } from "./route";
import { isDesktop, isPlainClick } from "./updater";

/**
 * Links in agent text must never navigate the app itself away: `open` gets their address and the click instead.
 * Delegated natively: the links live in sanitized HTML, not in React elements.
 */
export function useAgentLinks(container: RefObject<HTMLElement | null>, open: (href: string, event: MouseEvent) => void): void {
  useEffect(() => {
    const el = container.current;
    if (!el) return;
    const onClick = (e: MouseEvent) => {
      const link = e.target instanceof Element ? e.target.closest("a[href]") : null;
      // In a browser tab, Cmd/Ctrl-click keeps its usual "open in new tab".
      if (!link || (!isDesktop() && !isPlainClick(e))) return;
      const href = link.getAttribute("href") ?? "";
      if (isGoalHref(href)) return;
      e.preventDefault();
      // Any other "#" leads nowhere, and would take the place of the page's address.
      if (!href.startsWith("#")) open(href, e);
    };
    el.addEventListener("click", onClick);
    return () => el.removeEventListener("click", onClick);
  }, [container, open]);
}
