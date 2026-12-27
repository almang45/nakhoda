import { needYou } from "../requestText";

/** How much waits for the user in Requests. `short` leaves the words to its label. */
export function RequestsBadge({ count, short = false }: Readonly<{ count: number; short?: boolean }>) {
  return (
    <span role="img" aria-label={needYou(count)} title={needYou(count)} className="rounded-full bg-orange-500/20 px-1.5 text-[10px] font-semibold text-orange-300">
      {short ? count : needYou(count)}
    </span>
  );
}
