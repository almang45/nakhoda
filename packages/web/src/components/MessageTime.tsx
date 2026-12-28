import { memo } from "react";
import { clockTime, dayName, fullTime, isTime } from "../time";

/** When a message was written. Memoized: formatting a time is slow, and a chat renders on every key typed in it. */
export const MessageTime = memo(function MessageTime({ at }: Readonly<{ at: number | undefined }>) {
  if (!isTime(at)) return null;
  const full = fullTime(at);
  // Relative: it holds the hidden text, which would otherwise stretch the page from inside the scrolled transcript.
  return (
    <time dateTime={new Date(at).toISOString()} title={full} className="relative shrink-0 whitespace-nowrap text-[10px] font-normal text-slate-400">
      <span aria-hidden="true">{clockTime(at)}</span>
      <span className="sr-only">{full}</span>
    </time>
  );
});

/** Between the messages of two days. */
export const DayLine = memo(function DayLine({ at, today }: Readonly<{ at: number; today: number }>) {
  return (
    <div className="flex items-center gap-3 text-[11px] text-slate-400">
      <span className="h-px flex-1 bg-slate-800" />
      {dayName(at, today)}
      <span className="h-px flex-1 bg-slate-800" />
    </div>
  );
});
