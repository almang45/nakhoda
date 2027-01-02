import { useEffect, useState, type ReactNode } from "react";
import {
  BUILTIN_MODS,
  type AgentEngine,
  type BuiltinModId,
  type NakhodaSettings,
  type OpsSnapshot,
  type RuntimeBackend,
  type Space,
} from "@nakhoda/shared";
import { ArrowDown, ArrowUp, Download, Plus, Trash2 } from "lucide-react";
import { api } from "../api";
import { desktopVersion, isDesktop, requestUpdateCheck } from "../updater";
import { engineLabel } from "./EngineSelect";
import { KeyboardSection, type KeyboardProps } from "./KeyboardSection";

interface Props {
  ops: OpsSnapshot | null;
  spaces?: Space[];
  keyboard?: KeyboardProps;
}

export const MOD_INFO: Record<BuiltinModId, { name: string; description: string }> = {
  andon: {
    name: "Andon bridge",
    description: "Top-bar lamp and status files in ~/.cache/claude-andon/sessions for external lamps. Off removes the files.",
  },
  infra: {
    name: "Infra chip",
    description: "kubectl context / namespace and gcloud project in the top bar, red on prod. Off stops polling kubectl and gcloud.",
  },
  bgJobs: { name: "Background jobs", description: "Claude background jobs in the top bar and the Ops drawer." },
  bots: { name: "Bots", description: "launchd jobs (macOS) or systemd user units (Linux) in the Ops drawer." },
  worktrees: {
    name: "Worktrees board",
    description: ".claude/worktrees and .nakhoda/worktrees repos in the Ops drawer.",
  },
};

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function Section({ title, description, children }: Readonly<{ title: string; description?: string; children: ReactNode }>) {
  return (
    <section className="rounded-xl border border-slate-800 bg-[#0e121a] p-4">
      <h3 className="text-sm font-semibold text-slate-100">{title}</h3>
      {description && <p className="mt-0.5 text-[11px] text-slate-400">{description}</p>}
      <div className="mt-3">{children}</div>
    </section>
  );
}

function UpdatesSection() {
  const desktop = isDesktop();
  const [version, setVersion] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    desktopVersion().then(setVersion, (err: unknown) => setError(`Could not read the app version: ${errorText(err)}`));
  }, []);

  const check = () => {
    setError(null);
    requestUpdateCheck().catch((err: unknown) => setError(`Could not start the update check: ${errorText(err)}`));
  };

  return (
    <Section title="App & updates">
      {desktop ? (
        <div className="flex items-center justify-between gap-3 text-xs">
          <span className="text-slate-300">
            Nakhoda <span className="font-mono">{version ?? "…"}</span>
            <span className="block text-[11px] text-slate-500">
              Checked on launch and every six hours; also in the app menu and the tray.
            </span>
          </span>
          <button
            type="button"
            onClick={check}
            className="flex shrink-0 items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 font-semibold text-white hover:bg-indigo-500"
          >
            <Download className="h-3.5 w-3.5" /> Check for updates
          </button>
        </div>
      ) : (
        <p className="text-xs text-slate-400">
          Updates install through the desktop app. In the browser, update the daemon you run (pull and rebuild, or a new
          release).
        </p>
      )}
      {error && <p className="mt-2 text-[11px] text-rose-300">{error}</p>}
    </Section>
  );
}

type Save = (patch: Partial<NakhodaSettings>) => Promise<boolean>;

function AccountSection({
  accounts,
  current,
  busy,
  save,
}: Readonly<{ accounts: string[]; current: string | null; busy: boolean; save: Save }>) {
  return (
    <Section
      title="Claude account"
      description="New workspaces, crew members and schedules start on this profile. A space's own account wins inside that space."
    >
      <select
        aria-label="Default Claude account"
        value={current ?? ""}
        disabled={busy}
        onChange={(e) => void save({ defaultClaudeAccount: e.target.value || null })}
        className="w-full rounded-lg border border-slate-700 bg-black/40 px-2.5 py-2 text-xs text-slate-100"
      >
        <option value="">Inherit (daemon CLAUDE_CONFIG_DIR, else ~/.claude)</option>
        {/* Keep a default that dropped out of discovery visible, so it can be seen and cleared. */}
        {current && !accounts.includes(current) && <option value={current}>{current} (not detected)</option>}
        {accounts.map((acc) => (
          <option key={acc} value={acc}>
            {acc} (~/.claude-{acc})
          </option>
        ))}
      </select>
    </Section>
  );
}

function EngineSpacesSection({
  accounts,
  defaultAccount,
  spaces,
  current,
  busy,
  save,
}: Readonly<{
  accounts: string[];
  defaultAccount: string | null;
  spaces: Space[];
  current: NonNullable<NakhodaSettings["engineSpaces"]>;
  busy: boolean;
  save: Save;
}>) {
  // Plain `claude` is its own account only while no default account stands behind it.
  const engines = new Set<AgentEngine>([
    ...accounts.map((a): AgentEngine => `claude:${a}`),
    ...(defaultAccount ? [] : (["claude"] as const)),
    "agy",
    ...(Object.keys(current) as AgentEngine[]),
  ]);
  const allowEverywhere = (engine: AgentEngine) =>
    save({ engineSpaces: Object.fromEntries(Object.entries(current).filter(([key]) => key !== engine)) });
  const toggle = (engine: AgentEngine, spaceId: string, on: boolean) => {
    // Rebuilt from the spaces that exist, so ids of deleted ones drop out.
    const ids = spaces.map((s) => s.id).filter((id) => (id === spaceId ? on : current[engine]?.includes(id)));
    void save({ engineSpaces: { ...current, [engine]: ids } });
  };

  return (
    <Section
      title="Engines and spaces"
      description="Tick a space to limit an engine or account to the ticked spaces; it then no longer runs without a space. Crew members then use their next allowed engine; messages and schedules for the limited one are refused. Running agents are not stopped."
    >
      {spaces.length === 0 && <p className="mb-2 text-xs text-slate-500">Create a space first to limit an engine to it.</p>}
      <div className="space-y-2">
        {[...engines].map((engine) => {
          const allowed = current[engine];
          return (
            <fieldset key={engine} disabled={busy} className="rounded-lg bg-black/30 px-2.5 py-1.5 text-xs text-slate-200">
              <legend className="float-left mr-3 font-medium text-slate-100">{engineLabel(engine)}</legend>
              <div className="flex flex-wrap gap-x-3 gap-y-1">
                <label className="flex items-center gap-1.5">
                  {/* Turned off by ticking a space: unticking it alone would leave the engine nowhere to run. */}
                  <input
                    type="checkbox"
                    checked={!allowed}
                    disabled={!allowed}
                    onChange={() => void allowEverywhere(engine)}
                  />
                  All spaces
                </label>
                {spaces.map((s) => (
                  <label key={s.id} className="flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={allowed?.includes(s.id) ?? false}
                      onChange={(e) => toggle(engine, s.id, e.target.checked)}
                    />
                    {s.name}
                  </label>
                ))}
              </div>
              {allowed && !spaces.some((s) => allowed.includes(s.id)) && (
                <p className="mt-1 text-[11px] text-amber-300">Not allowed in any space, so it cannot run.</p>
              )}
            </fieldset>
          );
        })}
      </div>
    </Section>
  );
}

function ChatSection({ suggestions, busy, save }: Readonly<{ suggestions: boolean; busy: boolean; save: Save }>) {
  return (
    <Section title="Chat" description="Applies to Claude chats, from the next message on.">
      <label className="flex cursor-pointer items-center gap-2.5 text-xs font-medium text-slate-100">
        <input
          type="checkbox"
          role="switch"
          aria-describedby="chat-suggestions-hint"
          checked={suggestions}
          disabled={busy}
          onChange={(e) => void save({ chatSuggestions: e.target.checked })}
        />
        Suggest the next prompt
      </label>
      <p id="chat-suggestions-hint" className="mt-0.5 text-[11px] text-slate-500">
        Shown in the empty message box after a turn; Tab takes it. Each one re-reads the conversation from the cache, so long chats cost more.
      </p>
    </Section>
  );
}

function ChildrenBackendSection({
  current,
  remoteControl,
  busy,
  save,
}: Readonly<{ current: RuntimeBackend; remoteControl: boolean; busy: boolean; save: Save }>) {
  return (
    <Section
      title="Child agents"
      description="Where agents started by another agent run when nobody picks a backend. Applies to Claude engines; running agents stay as they are. Crew jobs always run as a chat, and a Lead opens on tmux."
    >
      <select
        aria-label="Backend for child agents"
        value={current}
        disabled={busy}
        onChange={(e) => void save({ childrenBackend: e.target.value as RuntimeBackend })}
        className="w-full rounded-lg border border-slate-700 bg-black/40 px-2.5 py-2 text-xs text-slate-100"
      >
        <option value="chat">Chat (one Claude process per turn)</option>
        <option value="tmux">tmux (a live Claude terminal you can attach to)</option>
      </select>
      <label className="mt-3 flex cursor-pointer items-center gap-2.5 text-xs font-medium text-slate-100">
        <input
          type="checkbox"
          role="switch"
          aria-describedby="children-remote-control-hint"
          checked={remoteControl}
          disabled={busy}
          onChange={(e) => void save({ childrenRemoteControl: e.target.checked })}
        />
        Remote Control for child agents on tmux
      </label>
      <p id="children-remote-control-hint" className="mt-0.5 text-[11px] text-slate-500">
        Reach them from the Claude apps. While connected, Anthropic stores their transcript.
      </p>
    </Section>
  );
}

function WorkdirsSection({ workdirs, busy, save }: Readonly<{ workdirs: string[]; busy: boolean; save: Save }>) {
  const [draft, setDraft] = useState("");

  const move = (index: number, delta: number) => {
    const next = [...workdirs];
    const [item] = next.splice(index, 1);
    next.splice(index + delta, 0, item);
    void save({ workdirs: next });
  };

  const add = async () => {
    const dir = draft.trim();
    if (!dir) return;
    if (await save({ workdirs: [...workdirs, dir] })) setDraft("");
  };

  return (
    <Section
      title="Working directories"
      description="Offered first in the Launch and Hire Crew forms, in this order. Any other path can still be typed there."
    >
      {workdirs.length === 0 ? (
        <p className="mb-2 text-xs text-slate-500">No registered folders yet.</p>
      ) : (
        <ul className="mb-2 space-y-1">
          {workdirs.map((dir, i) => (
            <li key={dir} className="flex items-center gap-1.5 rounded-lg bg-black/30 px-2.5 py-1.5 text-xs">
              <span className="min-w-0 flex-1 truncate font-mono text-slate-200" title={dir}>
                {dir}
              </span>
              <button
                type="button"
                aria-label={`Move ${dir} up`}
                disabled={busy || i === 0}
                onClick={() => move(i, -1)}
                className="p-1 text-slate-400 hover:text-slate-100 disabled:opacity-30"
              >
                <ArrowUp className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                aria-label={`Move ${dir} down`}
                disabled={busy || i === workdirs.length - 1}
                onClick={() => move(i, 1)}
                className="p-1 text-slate-400 hover:text-slate-100 disabled:opacity-30"
              >
                <ArrowDown className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                aria-label={`Remove ${dir}`}
                disabled={busy}
                onClick={() => void save({ workdirs: workdirs.filter((d) => d !== dir) })}
                className="p-1 text-slate-400 hover:text-rose-300"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="flex gap-1.5"
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
      >
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="/absolute/path or ~/path"
          aria-label="Folder to register"
          className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-black/40 px-3 py-1.5 font-mono text-xs text-slate-100"
        />
        <button
          type="submit"
          disabled={busy || !draft.trim()}
          className="flex items-center gap-1 rounded-lg border border-slate-700 px-2.5 text-xs text-slate-200 hover:border-indigo-500 disabled:opacity-40"
        >
          <Plus className="h-3.5 w-3.5" /> Add
        </button>
      </form>
    </Section>
  );
}

function ModsSection({ disabled, busy, save }: Readonly<{ disabled: BuiltinModId[]; busy: boolean; save: Save }>) {
  const toggle = (id: BuiltinModId, on: boolean) => {
    const next = on ? disabled.filter((d) => d !== id) : [...disabled, id];
    void save({ disabledMods: next });
  };

  return (
    <Section title="Mods" description="Built-in extras of the top bar and the Ops drawer. A mod that is off is not polled.">
      <ul className="space-y-1">
        {BUILTIN_MODS.map((id) => {
          const on = !disabled.includes(id);
          return (
            <li key={id}>
              <label className="flex cursor-pointer items-start gap-2.5 rounded-lg px-2 py-1.5 hover:bg-black/30">
                <input
                  type="checkbox"
                  role="switch"
                  checked={on}
                  disabled={busy}
                  onChange={(e) => toggle(id, e.target.checked)}
                  className="mt-0.5"
                />
                <span className="text-xs">
                  <span className="font-medium text-slate-100">{MOD_INFO[id].name}</span>
                  <span className="block text-[11px] text-slate-500">{MOD_INFO[id].description}</span>
                </span>
              </label>
            </li>
          );
        })}
      </ul>
      <p className="mt-3 rounded-lg border border-dashed border-slate-700 px-3 py-2 text-[11px] text-slate-500">
        Your own mods (a folder with a manifest and a provider script, kept outside this repo) are planned for 0.4; see
        docs/design/mods.md.
      </p>
    </Section>
  );
}

/** Settings page: app updates, default Claude account, registered working directories, mods and the keymap. */
export function SettingsView({ ops, spaces = [], keyboard }: Readonly<Props>) {
  const [settings, setSettings] = useState<NakhodaSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Every change sends a whole list built from what is shown, so a second one must wait for the first.
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.getSettings().then(setSettings, (err: unknown) => setError(`Could not load settings: ${errorText(err)}`));
  }, []);

  // Limits set in another window arrive with ops; the next tick must build on them, not undo them.
  const liveLimits = ops?.engineSpaces;
  const [seenLimits, setSeenLimits] = useState(liveLimits);
  if (seenLimits !== liveLimits) {
    setSeenLimits(liveLimits);
    if (settings) setSettings({ ...settings, engineSpaces: liveLimits });
  }

  /** Sends one change; the daemon validates it, stores it and pushes fresh ops to every window itself. */
  const save: Save = async (patch) => {
    setBusy(true);
    setError(null);
    try {
      setSettings(await api.updateSettings(patch));
      return true;
    } catch (err) {
      setError(errorText(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="h-full overflow-y-auto bg-[#0b0e14] p-6">
      <div className="mx-auto max-w-2xl space-y-4">
        <h2 className="text-base font-semibold text-slate-100">Settings</h2>
        {error && (
          <div role="alert" className="rounded border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
            {error}
          </div>
        )}
        <UpdatesSection />
        {settings && (
          <>
            <AccountSection
              accounts={ops?.accountGuard.availableAccounts ?? []}
              current={settings.defaultClaudeAccount}
              busy={busy}
              save={save}
            />
            <EngineSpacesSection
              accounts={ops?.accountGuard.availableAccounts ?? []}
              defaultAccount={settings.defaultClaudeAccount}
              spaces={spaces}
              current={settings.engineSpaces ?? {}}
              busy={busy}
              save={save}
            />
            <ChildrenBackendSection
              current={settings.childrenBackend}
              remoteControl={settings.childrenRemoteControl}
              busy={busy}
              save={save}
            />
            <ChatSection suggestions={settings.chatSuggestions ?? false} busy={busy} save={save} />
            <WorkdirsSection workdirs={settings.workdirs} busy={busy} save={save} />
            <ModsSection disabled={settings.disabledMods} busy={busy} save={save} />
          </>
        )}
        {keyboard && <KeyboardSection {...keyboard} />}
      </div>
    </div>
  );
}
