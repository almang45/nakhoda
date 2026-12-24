import { useState } from "react";
import type { AgentEngine, NakhodaSettings, Space } from "@nakhoda/shared";

export interface EngineChoiceOptions {
  /** Claude profiles discovered by the daemon (~/.claude-<name>, NAKHODA_ACCOUNTS or config.json). */
  accounts: string[];
  /** Profile plain `claude` resolves to (settings); shown in its label. */
  defaultAccount?: string | null;
  agy?: boolean;
  shell?: boolean;
  shellLabel?: string;
}

export interface EngineChoice {
  value: AgentEngine;
  label: string;
}

export function engineLabel(engine: AgentEngine, shellLabel = "Raw Shell", defaultAccount?: string | null): string {
  if (engine.startsWith("claude:")) return `Claude (${engine.slice("claude:".length)})`;
  switch (engine) {
    case "claude":
      return defaultAccount ? `Claude (default: ${defaultAccount})` : "Claude (default account)";
    case "agy":
      return "Antigravity CLI (agy)";
    case "shell":
      return shellLabel;
    default:
      return engine;
  }
}

/**
 * Engine a new form starts on: the default account's profile, else the first discovered one. Plain
 * `claude` only when no profile exists, since it then is the only way to run Claude.
 */
export function preferredEngine(accounts: string[], defaultAccount?: string | null): AgentEngine {
  if (defaultAccount && accounts.includes(defaultAccount)) return `claude:${defaultAccount}`;
  return accounts.length > 0 ? `claude:${accounts[0]}` : "claude";
}

/**
 * Engine state for a "new …" form that follows preferredEngine until the user picks one; accounts load
 * after the first render, so a fixed initial value would go stale. Plain `claude` (from a template)
 * counts as no pick.
 */
export function useEngineChoice(
  accounts: string[],
  defaultAccount?: string | null
): [AgentEngine, (engine: AgentEngine | null) => void] {
  const [picked, setPicked] = useState<AgentEngine | null>(null);
  const pick = (engine: AgentEngine | null) => setPicked(engine === "claude" ? null : engine);
  return [picked ?? preferredEngine(accounts, defaultAccount), pick];
}

export function engineChoices(opts: EngineChoiceOptions, current?: AgentEngine): EngineChoice[] {
  // Every discovered profile is listed by name, so plain `claude` would only duplicate one of them.
  const values: AgentEngine[] =
    opts.accounts.length > 0 ? opts.accounts.map((acc): AgentEngine => `claude:${acc}`) : ["claude"];
  if (opts.agy !== false) values.push("agy");
  if (opts.shell) values.push("shell");
  // Keep a saved engine selectable even when its profile is no longer discovered.
  if (current && !values.includes(current)) values.unshift(current);
  return values.map((value) => ({ value, label: engineLabel(value, opts.shellLabel, opts.defaultAccount) }));
}

/** Whether the daemon would refuse an engine in a space (undefined: no space). Only a hint: the daemon decides. */
export function engineBlocked(
  engine: AgentEngine,
  engineSpaces: NakhodaSettings["engineSpaces"],
  space?: Space,
  defaultAccount?: string | null
): boolean {
  const account = space?.account ?? defaultAccount;
  const runsOn: AgentEngine = engine === "claude" && account ? `claude:${account}` : engine;
  const allowed = engineSpaces?.[runsOn];
  return allowed !== undefined && !(space && allowed.includes(space.id));
}

export const BLOCKED_ENGINE_HINT = "This engine is not allowed here, so every run would be refused. Choose another engine or space.";

interface Props extends EngineChoiceOptions {
  /** Engines to grey out: not allowed in the chosen space. */
  blocked?: (engine: AgentEngine) => boolean;
  /** Keep greyed engines selectable, for a choice that also counts in other spaces. */
  allowBlocked?: boolean;
  value: AgentEngine;
  onChange: (engine: AgentEngine) => void;
  className?: string;
  id?: string;
  ariaLabel?: string;
}

export function EngineSelect({ value, onChange, className, id, ariaLabel, blocked, allowBlocked, ...opts }: Readonly<Props>) {
  return (
    <select
      id={id}
      aria-label={ariaLabel}
      value={value}
      onChange={(e) => onChange(e.target.value as AgentEngine)}
      className={className}
    >
      {engineChoices(opts, value).map((c) => {
        const off = blocked?.(c.value) ?? false;
        return (
          <option key={c.value} value={c.value} disabled={off && !allowBlocked} className={off ? "text-slate-500" : undefined}>
            {c.label}
            {off ? " (not allowed here)" : ""}
          </option>
        );
      })}
    </select>
  );
}
