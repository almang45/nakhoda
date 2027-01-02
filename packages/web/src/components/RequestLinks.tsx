import type { RequestLink, WorktreeItem } from "@nakhoda/shared";
import { GitBranch, GitPullRequest } from "lucide-react";
import { dateTime } from "../requestText";
import { SafeLink } from "./SafeLink";

/** What the Worktrees board has read, by URL. */
export type PullRequests = ReadonlyMap<string, NonNullable<WorktreeItem["pr"]>>;

const ICONS = { pr: GitPullRequest, branch: GitBranch, issue: null, url: null };

/** As it was last read; GitHub is never asked from here. */
function PullState({ link, pulls }: Readonly<{ link: RequestLink; pulls: PullRequests }>) {
  const { pull } = link;
  const seen = pulls.get(link.url ?? "");
  const state = seen?.isDraft && pull?.state !== "merged" && pull?.state !== "closed" ? "draft" : (pull?.state ?? seen?.state.toLowerCase());
  if (!state) return null;
  const ci = pull ? pull.ci : seen?.ci;
  return (
    <span className="text-slate-400" title={pull ? `Read ${dateTime(pull.readAt)}` : "Read by the Worktrees board"}>
      {state}
      {ci && `, CI ${ci}`}
    </span>
  );
}

export function RequestLinks({ links, pulls }: Readonly<{ links: RequestLink[]; pulls: PullRequests }>) {
  if (links.length === 0) return null;
  return (
    <ul aria-label="Links" className="flex min-w-0 flex-wrap gap-x-3 gap-y-1 text-[11px]">
      {links.map((link) => {
        const Icon = ICONS[link.kind];
        return (
          <li key={`${link.kind}-${link.ref}`} className="flex min-w-0 flex-wrap items-center gap-x-1.5">
            <span className="flex min-w-0 items-center gap-1">
              {Icon && <Icon className="h-3 w-3 shrink-0 text-slate-500" />}
              <SafeLink url={link.url} className={`min-w-0 [overflow-wrap:anywhere] ${link.kind === "branch" ? "font-mono" : ""} ${link.url ? "text-indigo-300" : "text-slate-400"}`}>
                {link.ref}
              </SafeLink>
            </span>
            {link.kind === "pr" && <PullState link={link} pulls={pulls} />}
          </li>
        );
      })}
    </ul>
  );
}
