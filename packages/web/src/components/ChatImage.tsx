import { useEffect, useState } from "react";
import { api } from "../api";

/** An image of a sent message. Its height is fixed, so the transcript does not move once it is loaded. */
export function ChatImage({ id, label }: Readonly<{ id: string; label: string }>) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    api.getChatImage(id).then(
      (read) => live && setUrl(read),
      (err: unknown) => {
        console.warn("[nakhoda] chat image not loaded", err);
        if (live) setFailed(true);
      }
    );
    return () => {
      live = false;
    };
  }, [id]);

  if (url && !failed) return <img src={url} alt={label} onError={() => setFailed(true)} className="h-40 max-w-full rounded object-contain" />;
  return (
    <span role="img" aria-label={failed ? `${label}, could not be loaded` : label} className="flex h-40 w-40 items-center justify-center rounded bg-black/20 p-2 text-center text-xs">
      {failed ? "Image could not be loaded" : "Loading…"}
    </span>
  );
}
