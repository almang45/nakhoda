import { useLayoutEffect, useRef } from "react";
import { showHtml } from "../codeBlocks";
import { renderMarkdown } from "../markdown";

/** Agent output is untrusted (it echoes repo files, web pages, tool results): sanitized before injecting. */
export function AgentMarkdown({ source }: Readonly<{ source: string }>) {
  const el = useRef<HTMLDivElement | null>(null);
  const html = renderMarkdown(source);
  // Not dangerouslySetInnerHTML: a message that grows would lose the focus and "Copied" with every new text.
  useLayoutEffect(() => {
    if (el.current) showHtml(el.current, html);
  }, [html]);
  return <div ref={el} className="prose prose-invert prose-sm max-w-none [&_code]:text-indigo-300" />;
}
