import { renderMarkdown } from "../markdown";

/** Agent output is untrusted (it echoes repo files, web pages, tool results): sanitized before injecting. */
export function AgentMarkdown({ source }: Readonly<{ source: string }>) {
  return (
    <div
      className="prose prose-invert prose-sm max-w-none [&_pre]:bg-black/60 [&_pre]:p-2.5 [&_pre]:rounded-lg [&_code]:text-indigo-300"
      dangerouslySetInnerHTML={{ __html: renderMarkdown(source) }}
    />
  );
}
