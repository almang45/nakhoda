import { useEffect, useState } from "react";

const EVENT = "nakhoda:prompt-suggestion";
type Offer = { workspaceId: string; text: string };

/** Hands a suggested prompt to the open chat of that workspace; without one it is lost. */
export function offerSuggestion({ workspaceId, text }: Offer): void {
  window.dispatchEvent(new CustomEvent<Offer>(EVENT, { detail: { workspaceId, text } }));
}

/** The suggested next prompt of a chat, "" for none. A turn that runs makes it old for good. */
export function useSuggestion(workspaceId: string, running: boolean): [string, () => void] {
  const [text, setText] = useState("");
  if (running && text) setText("");
  useEffect(() => {
    const onOffer = (e: Event) => {
      const { detail } = e as CustomEvent<Offer>;
      if (detail.workspaceId === workspaceId) setText(detail.text);
    };
    window.addEventListener(EVENT, onOffer);
    return () => window.removeEventListener(EVENT, onOffer);
  }, [workspaceId]);
  return [text, () => setText("")];
}
