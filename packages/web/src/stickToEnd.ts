import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ChatMessage } from "@nakhoda/shared";

/** Fractional heights and a slightly careless scroll still count as the end. */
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
  const ref = useRef<HTMLDivElement | null>(null);
  const newest = newestOf(messages);
  /** What was newest when the reader left the end; null while they are there. */
  const [leftAt, setLeftAt] = useState<string | null>(null);
  const atEnd = leftAt === null;

  const scrollToEnd = useCallback(() => {
    const el = ref.current;
    // Not smooth: the positions on the way would read as scrolled away.
    if (el) el.scrollTop = el.scrollHeight;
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
    const end = el.scrollHeight - el.scrollTop - el.clientHeight <= END_MARGIN_PX;
    setLeftAt((left) => (end ? null : (left ?? newest)));
  };

  const toEnd = () => {
    setLeftAt(null);
    scrollToEnd();
  };

  return { ref, measure, toEnd, hasNew: !atEnd && leftAt !== newest };
}
