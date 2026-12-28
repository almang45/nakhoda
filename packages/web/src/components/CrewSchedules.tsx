import type { CrewMember, ScheduledPrompt } from "@nakhoda/shared";
import { Clock, Pause, Play } from "lucide-react";
import { useScheduleActions } from "../scheduleActions";

/** The time alone for a run today, else with its day. */
function runTime(ms: number): string {
  const at = new Date(ms);
  const day: Intl.DateTimeFormatOptions =
    at.toDateString() === new Date().toDateString() ? {} : { weekday: "short", day: "numeric", month: "short" };
  return at.toLocaleString([], { ...day, hour: "2-digit", minute: "2-digit" });
}

/** "Paused" is about the schedule only, so it says that the member still takes jobs. */
function scheduleState(s: ScheduledPrompt): string {
  if (s.lastStatus === "running") return s.enabled ? "Running" : "Running · paused after this run";
  if (!s.enabled) return "Paused · still takes jobs";
  return s.nextRunAt ? `Next run ${runTime(s.nextRunAt)}` : "No next run";
}

const BUTTON =
  "flex items-center gap-1 rounded border border-slate-700 bg-slate-800/80 px-1.5 py-0.5 text-[10px] text-slate-300 hover:bg-slate-700 aria-disabled:cursor-not-allowed aria-disabled:opacity-50";

function CrewScheduleRow({ s, schedules }: { s: ScheduledPrompt; schedules: ScheduledPrompt[] }) {
  const { error, toggle, runNow } = useScheduleActions(schedules);
  const running = s.lastStatus === "running";
  const failed = s.lastStatus === "error" || s.lastStatus === "timeout";
  return (
    <li className="space-y-1 text-[10px]">
      {/* One region, read out as a whole: a state alone says neither whose it is nor that the run failed. */}
      <div role="status" aria-atomic="true" className="space-y-1">
        <div className="flex items-center gap-1 text-slate-300">
          <Clock className="h-3 w-3 shrink-0 text-indigo-400" aria-hidden />
          <span className="truncate" title={s.name}>
            {s.name}
          </span>
        </div>
        <p className="text-slate-400">{scheduleState(s)}</p>
        {failed && (
          <p className="break-words text-rose-400">
            Last run {s.lastStatus === "timeout" ? "timed out" : "failed"}
            {s.lastError && `: ${s.lastError}`}
          </p>
        )}
      </div>
      <div className="flex gap-1">
        <button
          type="button"
          onClick={(e) => void toggle(s, e)}
          aria-label={`${s.enabled ? "Pause" : "Start"} schedule ${s.name}`}
          title={s.enabled ? "Stop future runs; a run that is going on finishes" : "Run on schedule again"}
          className={BUTTON}
        >
          {s.enabled ? <Pause className="h-2.5 w-2.5" /> : <Play className="h-2.5 w-2.5" />}
          {s.enabled ? "Pause" : "Start"}
        </button>
        {/* aria-disabled, not disabled: the button keeps the keyboard focus when its own run starts. */}
        <button
          type="button"
          onClick={(e) => {
            if (!running) void runNow(s, e);
          }}
          aria-disabled={running}
          aria-label={`Run now: ${s.name}`}
          title={running ? "A run is going on" : "Start one run now; uses at least one agent turn"}
          className={BUTTON}
        >
          Run now
        </button>
      </div>
      {error && (
        <p role="alert" className="break-words text-rose-300">
          {error}
        </p>
      )}
    </li>
  );
}

/** The schedules that run as one crew member; renders nothing without any. */
export function CrewSchedules({ member, schedules }: { member: CrewMember; schedules: ScheduledPrompt[] }) {
  const own = schedules.filter((s) => s.targetCrewId === member.id);
  if (own.length === 0) return null;
  return (
    <ul
      aria-label={`Schedules of ${member.name}`}
      className="-mx-1 mt-2 max-h-60 space-y-2 overflow-y-auto border-t border-slate-800 px-1 pb-1 pt-2"
    >
      {own.map((s) => (
        <CrewScheduleRow key={s.id} s={s} schedules={schedules} />
      ))}
    </ul>
  );
}
