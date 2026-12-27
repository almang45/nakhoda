import { requestsNeedYou } from "../requestText";

/** The one number of requests that wait for the user, wherever it is shown. */
export function RequestsBadge({ count }: Readonly<{ count: number }>) {
  return (
    <span role="img" aria-label={requestsNeedYou(count)} title={requestsNeedYou(count)} className="rounded-full bg-orange-500/20 px-1.5 text-[10px] font-semibold text-orange-300">
      {count}
    </span>
  );
}
