import { parsePullRequestUrl, type PullReading, type PullRequestRef, type RequestLink } from "@nakhoda/shared";
import { errorMessage, logEvent } from "../log.js";
import { fetchPullState } from "./pullRequest.js";

/** Whoever wants to know, a PR is asked about at most this often. */
export const MIN_GAP_MS = 60_000;
export const MAX_AT_ONCE = 3;

const keyOf = ({ owner, repo, number }: PullRequestRef): string => `${owner}/${repo}#${number}`.toLowerCase();

/**
 * Reads the state of linked pull requests from GitHub: when one is linked, when a job round ends and when a card or page
 * is opened. Nothing else may ask, and nothing waits for it. A merged one is never read again.
 */
export class PullReader {
  /** Replaceable in tests. */
  fetch: (ref: PullRequestRef) => Promise<Omit<PullReading, "readAt">> = fetchPullState;
  /** When each was asked about last, also in vain. Only in memory: after a restart the minute starts again. */
  private readonly askedAt = new Map<string, number>();
  /** Waiting or being read. */
  private readonly wanted = new Set<string>();
  private readonly queue: Array<{ ref: PullRequestRef; link: RequestLink }> = [];
  /** What the last read of each failed with, until one works. */
  private readonly failed = new Map<string, string>();
  private running = 0;
  private stopped = false;

  constructor(private readonly record: (ref: PullRequestRef, pull: Omit<PullReading, "readAt">, startedAt: number) => void) {}

  /** Returns at once. */
  want(links: readonly RequestLink[]): void {
    for (const link of links) {
      const ref = link.kind === "pr" && link.url ? parsePullRequestUrl(link.url) : null;
      if (!ref || this.wanted.has(keyOf(ref)) || !this.isDue(ref, link)) continue;
      this.wanted.add(keyOf(ref));
      this.queue.push({ ref, link });
    }
    this.next();
  }

  stop(): void {
    this.stopped = true;
    this.queue.length = 0;
  }

  /** A watch or the side panel may have read it too. */
  private isDue(ref: PullRequestRef, { pull }: RequestLink): boolean {
    const isRecent = (at = 0): boolean => Math.abs(Date.now() - at) < MIN_GAP_MS;
    return pull?.state !== "merged" && !isRecent(pull?.readAt) && !isRecent(this.askedAt.get(keyOf(ref)));
  }

  private next(): void {
    while (!this.stopped && this.running < MAX_AT_ONCE) {
      const job = this.queue.shift();
      if (!job) return;
      if (!this.isDue(job.ref, job.link)) {
        this.wanted.delete(keyOf(job.ref));
        continue;
      }
      this.running++;
      void this.read(job.ref).finally(() => {
        this.running--;
        this.wanted.delete(keyOf(job.ref));
        this.next();
      });
    }
  }

  private async read(ref: PullRequestRef): Promise<void> {
    const key = keyOf(ref);
    const startedAt = Date.now();
    this.askedAt.set(key, startedAt);
    try {
      const pull = await this.fetch(ref);
      if (this.stopped) return;
      this.failed.delete(key);
      this.record(ref, pull, startedAt);
    } catch (err) {
      const error = errorMessage(err);
      // Once per PR until it works again, and once for all that fail alike: offline, they all do.
      const isKnown = this.failed.has(key) || [...this.failed.values()].includes(error);
      this.failed.set(key, error);
      if (!isKnown && !this.stopped) logEvent("warn", "github", "pull_state_unread", { pull: key, error });
    }
  }
}
