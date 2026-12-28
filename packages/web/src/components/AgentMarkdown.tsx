import { renderMarkdown } from "../markdown";

/** Agent output is untrusted (it echoes repo files, web pages, tool results): sanitized before injecting. */
export function AgentMarkdown({ source }: Readonly<{ source: string }>) {
  return (
    <div
      className="prose prose-invert prose-sm max-w-none [&_code]:text-indigo-300"
      dangerouslySetInnerHTML={{ __html: renderMarkdown(source) }}
    />
  );
}
