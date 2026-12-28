import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ChatMessage } from "@nakhoda/shared";

/** A slightly careless scroll down still counts as the end; a small step up does not. */
const END_MARGIN_PX = 40;

/** Changes when a message arrives or grows; the count alone stays the same once the daemon drops old ones. */
function newestOf(messages: ChatMessage[]): string {
  return `${messages.at(-1)?.id}:${messages.reduce((n, m) => n + m.content.length, 0)}`;
}

/**
 * Keeps a transcript at its end while the reader is there, and leaves the position alone once they scrolled away.
 * `update` is any value that changes with the content, such as the workspace the messages are from.
 */
export function useStickToEnd(messages: ChatMessage[], update: unknown) {
  const ref = useRef<HTMLElement | null>(null);
  const newest = newestOf(messages);
  /** What was newest when the reader left the end; null while they are there. */
  const [leftAt, setLeftAt] = useState<string | null>(null);
  const atEnd = leftAt === null;
  /** Position, distance to the end and newest text when last measured. */
  const last = useRef({ top: 0, gap: 0, newest });

  const scrollToEnd = useCallback(() => {
    const el = ref.current;
    // Not smooth: the positions on the way would read as scrolled away.
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    last.current = { ...last.current, top: el.scrollTop, gap: 0 };
  }, []);

  useLayoutEffect(() => {
    if (atEnd) scrollToEnd();
  }, [atEnd, update, scrollToEnd]);

  // A narrower or lower pane (split, side panel, approval card) moves the end without a new message.
  useEffect(() => {
    const el = ref.current;
    if (!el || !atEnd) return;
    const ro = new ResizeObserver(scrollToEnd);
    ro.observe(el);
    return () => ro.disconnect();
  }, [atEnd, scrollToEnd]);

  /** For the scroll event, and for anything the reader opens: that must not be scrolled out of view. */
  const measure = () => {
    const el = ref.current;
    if (!el) return;
    const top = el.scrollTop;
    const gap = el.scrollHeight - top - el.clientHeight;
    const before = last.current;
    const up = top < before.top;
    // The browser also moves the position when text above grows; the end is then as far away as before.
    // After new text at the end, a jump down may still stop further from it than the reader was.
    const down = top > before.top && (gap < before.gap || (gap !== before.gap && newest !== before.newest));
    last.current = { top, gap, newest };
    if (gap <= 1 || (down && gap <= END_MARGIN_PX)) setLeftAt(null);
    else if (up || gap > END_MARGIN_PX) setLeftAt((left) => left ?? newest);
  };

  const toEnd = () => {
    setLeftAt(null);
    scrollToEnd();
  };

  return { ref, measure, toEnd, hasNew: !atEnd && leftAt !== newest };
}
