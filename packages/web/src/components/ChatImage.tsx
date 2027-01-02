import { useEffect, useRef, useState, type RefObject } from "react";
import { api } from "../api";

/** An image of a sent message, read once it is near what `scroller` shows. Its box has a fixed size, so the transcript does not move then. */
export function ChatImage({ id, label, scroller }: Readonly<{ id: string; label: string; scroller: RefObject<HTMLElement | null> }>) {
  const place = useRef<HTMLSpanElement | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!place.current) return;
    let live = true;
    const near = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        near.disconnect();
        api.getChatImage(id).then(
          (read) => live && setUrl(read),
          (err: unknown) => {
            console.warn("[nakhoda] chat image not loaded", err);
            if (live) setFailed(true);
          }
        );
      },
      { root: scroller.current, rootMargin: "800px" }
    );
    near.observe(place.current);
    return () => {
      live = false;
      near.disconnect();
    };
  }, [id, scroller]);

  if (url && !failed) return <img src={url} alt={label} onError={() => setFailed(true)} className="h-40 w-64 max-w-full rounded object-contain" />;
  return (
    <span ref={place} role="img" aria-label={failed ? `${label}, could not be loaded` : label} className="flex h-40 w-64 max-w-full items-center justify-center rounded bg-black/20 p-2 text-center text-xs">
      {failed ? "Image could not be loaded" : "Loading…"}
    </span>
  );
}
