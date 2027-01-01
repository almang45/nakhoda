import type { ReactNode } from "react";
import { openFromClick, openableUrl } from "../terminalLinks";

export function openLink(href: string): void {
  openFromClick(href, "requests");
}

/** A link an agent or a ticket named: http(s) only, anything else stays text. */
export function SafeLink({ url, className = "", children }: Readonly<{ url?: string; className?: string; children: ReactNode }>) {
  const href = url ? openableUrl(url) : null;
  if (!href) return <span className={className}>{children}</span>;
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      title={href}
      onClick={(e) => {
        e.preventDefault();
        openLink(href);
      }}
      className={`${className} hover:underline`}
    >
      {children}
    </a>
  );
}
