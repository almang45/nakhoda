import { useMemo } from "react";
import type { OpsSnapshot, RequestLink, WorktreeItem } from "@nakhoda/shared";
import { GitBranch, GitPullRequest } from "lucide-react";
import { api } from "../api";
import { dateTime } from "../requestText";
import { ago } from "./BackgroundAgentsDialog";
import { SafeLink } from "./SafeLink";

/** What the Worktrees board has read, by URL. */
export type PullRequests = ReadonlyMap<string, NonNullable<WorktreeItem["pr"]>>;

export function usePulls(worktrees: OpsSnapshot["worktrees"] | undefined): PullRequests {
  return useMemo(() => new Map((worktrees ?? []).flatMap((repo) => repo.worktrees).flatMap(({ pr }) => (pr ? [[pr.url, pr] as const] : []))), [worktrees]);
}

const ICONS = { pr: GitPullRequest, branch: GitBranch, issue: null, url: null };

/** For the moment a card or page is opened, and only then. What is read comes with the next view of the requests. */
export async function readPulls(requestId: string): Promise<void> {
  try {
    await api.requestOpened(requestId);
  } catch (err) {
    // The last known state stays.
    console.warn("[nakhoda] could not ask for the state of the pull requests", err);
  }
}

/** As it was last read, with the time. */
function PullState({ link, pulls }: Readonly<{ link: RequestLink; pulls: PullRequests }>) {
  const seen = pulls.get(link.url ?? "");
  const read = seen?.state.toLowerCase();
  const ended = read === "merged" || read === "closed";
  // Stored before it was merged or closed: nothing of that reading holds any more.
  const pull = ended && link.pull?.state !== read ? undefined : link.pull;
  const open = !ended && pull?.state !== "merged" && pull?.state !== "closed";
  const state = seen?.isDraft && open ? "draft" : (pull?.state ?? read);
  if (!state) return null;
  // A merged one is not read again, so a CI result from another read would stay for good.
  const isOutdated = pull?.state === "merged" && pull.ciReadAt !== undefined;
  const ci = pull ? !isOutdated && pull.ci : seen?.ci;
  return (
    <span className="text-slate-400" title={pull ? `Read ${dateTime(pull.readAt)}` : "Read by the Worktrees board"}>
      {state}
      {ci && `, CI ${ci}`}
      {ci && pull?.ciReadAt && <span className="text-slate-500"> (read {ago(pull.ciReadAt)})</span>}
      {pull && <span className="text-slate-500"> · read {ago(pull.readAt)}</span>}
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
