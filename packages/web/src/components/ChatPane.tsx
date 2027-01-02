import { Fragment, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { CHAT_IMAGE_TYPES, CHAT_PERMISSION_MODES, MAX_CHAT_IMAGES, parseOrchestratorCommand, type ChatMessage, type ChatPermissionMode, type ChildNote, type ChildNoteKind, type CrewMember, type OpsSnapshot, type Workspace } from "@nakhoda/shared";
import {
  ArrowDown,
  Bot,
  ChevronRight,
  ImagePlus,
  Send,
  Square,
  Trash2,
  Coins,
  FolderOpen,
  X,
} from "lucide-react";
import { api } from "../api";
import { attachImage, pastedImages, pastedText, uploadImage, type Attachment } from "../chatImages";
import { useEscape } from "../escape";
import { useKept } from "../kept";
import { AgentMarkdown } from "./AgentMarkdown";
import { ChangesPanel } from "./ChangesPanel";
import { CheckpointsButton } from "./CheckpointsButton";
import { SidePanel, sideViewFor, type SideView } from "./SidePanel";
import { engineLabel } from "./EngineSelect";
import { useAgentLinks } from "../agentLinks";
import { isLinkClick, isSlackLink, openFromClick } from "../terminalLinks";
import { isMacPlatform } from "../terminalSearch";
import { isDesktop } from "../updater";
import { ApprovalPrompt } from "./ApprovalPrompt";
import { ChatImage } from "./ChatImage";
import { CommandButtons, useCommandList } from "./CommandList";
import { DayLine, MessageTime } from "./MessageTime";
import { OrchestratorHeader } from "./OrchestratorHeader";
import { WorkingLine, turnState } from "./WorkingLine";
import { SUMMARY, ToolCalls, groupToolCalls, lastOfTurn, toolGroupKey } from "./ToolCalls";
import { useStickToEnd } from "../stickToEnd";
import { useSuggestion } from "../suggestion";
import { dayOf, isTime, useToday } from "../time";

interface Props {
  workspace: Workspace;
  /** The pinned Orchestrator: the daemon answers its commands, also during a turn, and notes from children are lines that open. */
  orchestrator?: boolean;
  /** The crew member the Orchestrator is a chat of. */
  member?: CrewMember;
  /** The Orchestrator's account is over its cap; `next` is the member's next engine. */
  overCap?: OpsSnapshot["orchestratorOverCap"];
  /** Why this chat takes no images; absent when it does. */
  noImages?: string;
  /** The open workspaces, for the links beside those lines. */
  workspaces?: Workspace[];
  onOpenWorkspace?: (id: string) => void;
  /** Shows a job on the Requests page. */
  onOpenJob?: (jobId: string) => void;
  onDelete?: () => void;
  /** The Requests view beside the Orchestrator's chat. */
  requests?: RequestsPanel;
}

export interface RequestsPanel {
  view: ReactNode;
  /** What waits for the user in them. */
  waiting: number;
  open: boolean;
  onToggle: (open: boolean) => void;
  /** Opens the page instead, from a pane too narrow for both. */
  onOpenPage: () => void;
}

/** Narrower than this, the chat and the requests do not fit side by side. */
const MIN_SPLIT_WIDTH = 768;

const NOTE_LABELS: Record<ChildNoteKind, [label: string, color: string]> = {
  review: ["Ready for review", "text-amber-300"],
  failed: ["Job failed", "text-rose-300"],
  report: ["Report", "text-sky-300"],
  blocked: ["Blocked", "text-orange-300"],
  done: ["Done", "text-emerald-300"],
  error: ["Error", "text-rose-300"],
  exited: ["Exited", "text-slate-400"],
};

/** The notes a child writes as markdown. The others carry error or status text, which markdown would change. */
const MARKDOWN_NOTES: ReadonlySet<ChildNoteKind> = new Set(["review", "report"]);

/** Shared with the quiet status lines, which ask nothing of the user: they get no colour and nothing to press. */
const NOTE_BOX = "rounded-lg border px-3 py-2 text-xs";

/** Open until the reader closes them: they need the user. */
const URGENT_NOTES: ReadonlySet<ChildNoteKind> = new Set(["blocked", "failed", "error"]);

/** The child's name without the job title that the daemon puts behind the crew member's, cut with "…" when long. */
function whoOf({ from, jobTitle }: ChildNote): string {
  const at = from.indexOf(": ");
  if (!jobTitle || at < 0) return from;
  const title = from.slice(at + 2);
  return title === jobTitle || (title.endsWith("…") && jobTitle.startsWith(title.slice(0, -1))) ? from.slice(0, at) : from;
}

function labelOf(note: ChildNote): [label: string, color: string] {
  if (note.decision) return ["Your decision", "text-emerald-300"];
  return note.unknown ? ["State unknown", "text-orange-300"] : NOTE_LABELS[note.kind];
}

/** One note from a child, as a line that opens to `text`, what the child wrote. The line comes from the daemon. */
function NoteCard({ id, note, text }: Readonly<{ id: string; note: ChildNote; text: string }>) {
  const urgent = URGENT_NOTES.has(note.kind) || note.unknown === true;
  // Kept: the link to the job takes the reader away from this chat.
  const [open, setOpen] = useKept(`note:${id}`, urgent || note.decision === true);
  const [label, color] = labelOf(note);
  const who = whoOf(note);
  const title = note.jobTitle === who ? undefined : note.jobTitle;
  const line = (
    <>
      <span title={who} className={`truncate text-slate-100 ${title ? "max-w-[30%] shrink-0" : "min-w-0"}`}>{who}</span>
      {title && <span title={title} className="min-w-0 truncate text-slate-400">· {title}</span>}
      <span className={`shrink-0 font-semibold ${color}`}>· {label}</span>
    </>
  );
  return (
    <section
      aria-label={`${label}: ${note.from}`}
      className={`w-full min-w-0 ${NOTE_BOX} text-slate-300 @lg:w-auto @lg:max-w-[85%] @lg:flex-1 ${urgent ? "border-rose-500/40 bg-rose-500/5" : "border-slate-700/80 bg-slate-900/60"}`}
    >
      {text.trim() ? (
        <details data-note open={open} onToggle={(e) => setOpen(e.currentTarget.open)} className="group">
          <summary className={SUMMARY}>
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-500 transition-transform group-open:rotate-90" />
            {line}
          </summary>
          <div className="mt-2">
            {MARKDOWN_NOTES.has(note.kind) && !note.decision && !note.unknown ? <AgentMarkdown source={text} /> : <div className="whitespace-pre-wrap break-words">{text.trim()}</div>}
          </div>
        </details>
      ) : (
        <div className="flex items-center gap-2">{line}</div>
      )}
    </section>
  );
}

/** Browsers leave the text of a closed <details> out of a copied selection: the selected notes are open while they copy. */
function copyClosedNotes(e: ClipboardEvent, transcript: HTMLElement | null): void {
  const selection = document.getSelection();
  // A text field copies its own selection.
  if (!transcript || !selection?.rangeCount || e.defaultPrevented || (e.target instanceof Element && e.target.matches("input, textarea"))) return;
  const range = selection.getRangeAt(0);
  const closed = [...transcript.querySelectorAll<HTMLDetailsElement>("details[data-note]:not([open])")].filter((d) => range.intersectsNode(d));
  for (const d of closed) d.open = true;
  if (closed.length > 0) window.setTimeout(() => closed.forEach((d) => (d.open = false)));
}

/** Text at the cursor as if it was typed: the browser's undo keeps it, and React hears its input event. */
function insertText(box: HTMLTextAreaElement, text: string): void {
  // Deprecated, but the only way to edit that the native undo history records.
  if (!document.execCommand?.("insertText", false, text)) {
    box.setRangeText(text, box.selectionStart, box.selectionEnd, "end");
    box.dispatchEvent(new Event("input", { bubbles: true }));
  }
  // Chrome does not scroll to the cursor after an edit by script, only when the box gets the focus.
  if (box.scrollHeight > box.clientHeight) {
    box.blur();
    box.focus();
  }
}

const NO_ATTACHMENTS: Attachment[] = [];

const BUBBLE: Record<ChatMessage["role"], string> = {
  user: "bg-indigo-600/90 text-sm text-white",
  assistant: "bg-[#121722] border border-slate-800/90 text-sm text-slate-200",
  system: "bg-rose-500/10 border border-rose-500/30 text-rose-200 font-mono text-xs",
  // Not used: tool calls have a line of their own.
  tool: "",
};

/** The items that begin a later day than those before them. An answer keeps its place but takes the time of its last text. */
function dayStarts(items: Array<ChatMessage | ChatMessage[]>): Map<number, number> {
  const starts = new Map<number, number>();
  let last = 0;
  for (const [i, item] of items.entries()) {
    const at = (Array.isArray(item) ? item[0] : item).timestamp;
    if (!isTime(at) || at < last || dayOf(at) === dayOf(last)) continue;
    last = at;
    starts.set(i, at);
  }
  return starts;
}

export function ChatPane({ workspace, orchestrator = false, member, overCap, noImages, workspaces = [], onOpenWorkspace, onOpenJob, onDelete, requests }: Props) {
  const pane = useRef<HTMLDivElement | null>(null);
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    if (!pane.current) return;
    const ro = new ResizeObserver(([entry]) => setNarrow(entry.contentRect.width < MIN_SPLIT_WIDTH));
    ro.observe(pane.current);
    return () => ro.disconnect();
  }, []);
  // Kept: the requests page, or another workspace, may take the place of this pane before it is sent.
  const [input, setInput] = useKept(`draft:${workspace.id}`, "");
  const [images, setImages] = useKept(`images:${workspace.id}`, NO_ATTACHMENTS);
  /** How many images are still being read. */
  const [preparing, setPreparing] = useKept(`preparing:${workspace.id}`, 0);
  const filePicker = useRef<HTMLInputElement | null>(null);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useKept<string | null>(`send-error:${workspace.id}`, null);
  const [side, setSide] = useState<SideView | null>(null);
  // The daemon runs one turn per workspace and answers 409 to a second send.
  // A turn waiting on an approval is still running, so it counts as busy too.
  const running = workspace.backend === "chat" && (workspace.status === "working" || workspace.status === "blocked");
  const mustWait = running && !(orchestrator && parseOrchestratorCommand(input));
  const isClaude = workspace.engine === "claude" || workspace.engine.startsWith("claude:");
  const [modeError, setModeError] = useState<string | null>(null);

  const changeMode = async (mode: ChatPermissionMode) => {
    setModeError(null);
    try {
      await api.setPermissionMode(workspace.id, mode);
    } catch (err) {
      setModeError(err instanceof Error ? err.message : String(err));
    }
  };
  const { ref: transcriptRef, measure, toEnd, hasNew } = useStickToEnd(workspace.messages, workspace);
  // On the document: a selection that starts above the transcript, as with Select all, sends its copy event there.
  useEffect(() => {
    if (!orchestrator) return;
    const onCopy = (e: ClipboardEvent) => copyClosedNotes(e, transcriptRef.current);
    document.addEventListener("copy", onCopy);
    return () => document.removeEventListener("copy", onCopy);
  }, [orchestrator, transcriptRef]);
  const items = groupToolCalls(workspace.messages);
  const days = dayStarts(items);
  const today = useToday();
  const growing = workspace.status === "working" ? lastOfTurn(items) : -1;

  const [suggestion, dropSuggestion] = useSuggestion(workspace.id, running);
  const suggestionId = useId();
  const box = useRef<HTMLTextAreaElement | null>(null);

  const send = async (text: string, typed: boolean) => {
    const attached = typed ? images : NO_ATTACHMENTS;
    if ((!text && attached.length === 0) || sending) return;
    dropSuggestion();
    setSending(true);
    setSendError(null);
    if (typed) {
      setInput("");
      setImages(NO_ATTACHMENTS);
    }
    toEnd();
    try {
      if (attached.length === 0) await api.sendMessage(workspace.id, text);
      else await api.sendMessage(workspace.id, text, await Promise.all(attached.map(uploadImage)));
    } catch (err) {
      // Give the message back so a refused send (e.g. turn still running) is not lost, before what was added meanwhile.
      if (typed) {
        setInput((now) => [text, now].filter((part) => part.trim()).join("\n"));
        // The next try uploads them again.
        const gone = (err as { code?: string }).code === "image_gone";
        const back = gone ? attached.map((a) => ({ ...a, uploaded: undefined })) : attached;
        setImages((now) => [...back, ...now]);
      }
      setSendError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  const addImages = async (files: File[]) => {
    if (noImages) return setSendError(noImages);
    const room = MAX_CHAT_IMAGES - images.length - preparing;
    setSendError(files.length > room ? `A message takes at most ${MAX_CHAT_IMAGES} images` : null);
    const taken = files.slice(0, Math.max(0, room));
    setPreparing((n) => n + taken.length);
    for (const file of taken) {
      try {
        const added = await attachImage(file);
        setImages((now) => [...now, added]);
      } catch (err) {
        setSendError(err instanceof Error ? err.message : String(err));
      } finally {
        setPreparing((n) => n - 1);
      }
    }
  };
  const removeImage = (key: string) => {
    setImages((now) => now.filter((a) => a.key !== key));
    // The button goes away with the image; the keyboard stays in the composer.
    box.current?.focus();
  };

  const tooMany = images.length - MAX_CHAT_IMAGES;
  const handleSend = () => {
    // An image that is still being read would be left behind.
    if (!mustWait && preparing === 0 && tooMany <= 0) void send(input.trim(), true);
  };
  const commands = useCommandList(orchestrator, input, setInput);
  const approvals = workspace.pendingApprovals ?? [];
  const suggested = !input && !running && !sending && approvals.length === 0 ? suggestion : "";
  const acceptSuggestion = () => {
    if (!box.current) return;
    box.current.focus();
    insertText(box.current, suggested);
  };
  const state = orchestrator ? turnState(workspace) : null;
  // Its name is its title, which can be long enough to push the hints out of the box.
  const shortName = orchestrator ? "The Orchestrator" : workspace.name;

  useAgentLinks(transcriptRef, (href, e) => {
    if (isDesktop() && (isSlackLink(href) || isLinkClick(e, isMacPlatform(navigator.userAgent)))) return openFromClick(href, "chat");
    const view = sideViewFor(href);
    if (view) setSide(view);
  });

  // A link opened from the chat takes the place of the requests until it is closed.
  const requestsShown = orchestrator && requests?.open === true && !narrow && side === null;
  const toggleRequests = () => {
    if (!requests) return;
    if (narrow) return requests.onOpenPage();
    setSide(null);
    requests.onToggle(!requestsShown);
  };
  const requestsButton = useRef<HTMLButtonElement | null>(null);
  const closeRequests = () => {
    requests?.onToggle(false);
    requestsButton.current?.focus();
  };
  useEscape(requestsShown, closeRequests, false, true);

  const modeSelect = isClaude && (
    <select
      aria-label="Permission mode"
      title={modeError ?? "Permission mode for the next turn"}
      value={workspace.permissionMode ?? "default"}
      onChange={(e) => void changeMode(e.target.value as ChatPermissionMode)}
      className={`rounded border bg-slate-800/80 px-1.5 py-0.5 text-[11px] text-slate-200 ${modeError ? "border-rose-500" : "border-slate-700"}`}
    >
      {CHAT_PERMISSION_MODES.map((m) => (
        <option key={m} value={m}>
          {m === "default" ? "Default" : m === "acceptEdits" ? "Accept edits" : "Plan"}
        </option>
      ))}
    </select>
  );
  const tokens = (
    <span
      className="flex items-center gap-1 rounded bg-slate-800/80 px-2 py-0.5 text-[11px] text-slate-300 font-mono"
      title="Tokens in + out. Cache read: prompt reused from Claude's cache (cheap). Cache write: prompt newly cached (1.25x input); it should stay small after the first turn."
    >
      <Coins className="h-3 w-3 text-emerald-400" />
      {(workspace.usage.inputTokens + workspace.usage.outputTokens).toLocaleString()} tok
      {(workspace.usage.cacheReadTokens ?? 0) + (workspace.usage.cacheWriteTokens ?? 0) > 0
        ? ` · cache r ${(workspace.usage.cacheReadTokens ?? 0).toLocaleString()} / w ${(workspace.usage.cacheWriteTokens ?? 0).toLocaleString()}`
        : ""}
      {workspace.usage.costUsd > 0 ? ` · $${workspace.usage.costUsd.toFixed(4)}` : ""}
    </span>
  );
  const stop = (running || workspace.status === "working") && (
    <button
      onClick={() => api.interruptWorkspace(workspace.id)}
      className="flex items-center gap-1 rounded bg-rose-500/20 border border-rose-500/40 px-2 py-1 text-[11px] font-medium text-rose-300 hover:bg-rose-500/30"
    >
      <Square className="h-3 w-3" /> Stop
    </button>
  );

  const messageRow = (m: ChatMessage): ReactNode => {
    if (m.commandAnswer) {
      return (
        <section aria-label="Answer from Nakhoda" className="rounded-xl border border-emerald-500/30 bg-emerald-500/5 px-3.5 py-2.5 text-sm text-slate-200">
          <div className="mb-1 flex items-center justify-between gap-2 text-[10px] font-semibold text-emerald-300">
            <span className="uppercase">Nakhoda · no Claude turn</span>
            <MessageTime at={m.timestamp} />
          </div>
          <AgentMarkdown source={m.content} />
        </section>
      );
    }

    if (m.quiet) {
      return (
        <div className="flex items-center gap-2 text-[11px] text-slate-500">
          <span className={`min-w-0 ${orchestrator ? `${NOTE_BOX} break-words border-slate-800/60` : "truncate"}`} title={m.content}>{m.content}</span>
          <MessageTime at={m.timestamp} />
        </div>
      );
    }

    if (orchestrator && m.notes) {
      return m.notes.map((n) => {
        const child = workspaces.find((w) => w.id === n.workspaceId);
        const { jobId } = n;
        return (
          <div key={n.start} className="@container">
            <div className="flex flex-wrap items-start justify-end gap-x-2 gap-y-1 @lg:flex-nowrap @lg:justify-start">
              <NoteCard id={`${m.id}:${n.start}`} note={n} text={m.content.slice(n.start, n.end)} />
              {/* Beside the line, not in its <summary>: that is a button itself. */}
              <div className="flex shrink-0 items-center gap-2 text-xs @lg:py-2">
                {jobId && onOpenJob && (
                  <button onClick={() => onOpenJob(jobId)} aria-label={`Show the job of ${n.from} in Requests`} className="text-indigo-300 hover:underline">
                    Job
                  </button>
                )}
                {child && onOpenWorkspace && (
                  <button onClick={() => onOpenWorkspace(child.id)} aria-label={`Open ${n.from}`} className="text-indigo-300 hover:underline">
                    Open
                  </button>
                )}
                <MessageTime at={m.timestamp} />
              </div>
            </div>
          </div>
        );
      });
    }

    const isUser = m.role === "user";
    return (
      <div className={`flex items-end gap-2 ${isUser ? "flex-row-reverse" : ""}`}>
        <div className={`min-w-0 max-w-[85%] rounded-xl px-3.5 py-2.5 leading-relaxed ${BUBBLE[m.role]}`}>
          {m.images && (
            <div className={`flex flex-wrap gap-2 ${m.content ? "mb-2" : ""}`}>
              {m.images.map((id, i) => (
                <ChatImage key={id} id={id} scroller={transcriptRef} label={`Image ${i + 1} of ${m.images?.length} sent with this message`} />
              ))}
            </div>
          )}
          {isUser ? <div className="whitespace-pre-wrap">{m.content}</div> : <AgentMarkdown source={m.content} />}
        </div>
        <MessageTime at={m.timestamp} />
      </div>
    );
  };

  return (
    <div ref={pane} className="flex h-full bg-[#0b0e14]">
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Header */}
        {orchestrator ? (
          <OrchestratorHeader workspace={workspace} workspaces={workspaces} member={member} onOpenWorkspace={onOpenWorkspace} onClose={onDelete}
            stop={stop}
            requests={requests && { waiting: requests.waiting, shown: narrow ? undefined : requestsShown, onClick: toggleRequests }}
            requestsButton={requestsButton}
          >
            {modeSelect}
            {tokens}
            <ChangesPanel workspace={workspace} />
            <CheckpointsButton workspace={workspace} />
          </OrchestratorHeader>
        ) : (
          <div className="flex items-center justify-between border-b border-slate-800/80 bg-[#0e121a] px-4 py-2.5 text-xs">
            <div className="flex items-center gap-2.5 min-w-0">
              <Bot className="h-4 w-4 text-indigo-400 shrink-0" />
              <span className="font-semibold text-slate-100 truncate">{workspace.name}</span>
              <span className="rounded-full bg-indigo-500/15 border border-indigo-500/30 px-2 py-0.5 text-[10px] font-medium text-indigo-300">
                {workspace.engine}
              </span>
              <span className="hidden sm:flex items-center gap-1 text-slate-500 font-mono text-[11px] truncate">
                <FolderOpen className="h-3 w-3" /> {workspace.cwd}
              </span>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {modeSelect}
              <ChangesPanel workspace={workspace} />
              <CheckpointsButton workspace={workspace} />
              {tokens}
              {stop}
              {onDelete && (
                <button
                  onClick={onDelete}
                  title="Close workspace"
                  className="rounded p-1 text-slate-400 hover:bg-rose-500/20 hover:text-rose-300"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>
        )}

        {member && overCap?.workspaceId === workspace.id && (
          <p role="status" className="border-b border-amber-500/30 bg-amber-500/10 px-4 py-2 text-xs text-amber-200">
            {engineLabel(overCap.engine)} is over its cap.{" "}
            {overCap.next ? (
              <>
                The next engine of {member.name} is {engineLabel(overCap.next)}. To go on there in a new chat, which does not know this
                conversation: <code className="font-mono">nakhoda orchestrator start --crew {member.id} --space {workspace.spaceId ?? "none"} --replace</code>
              </>
            ) : (
              `No other engine of ${member.name} may run here now.`
            )}
          </p>
        )}

        {/* Transcript */}
        <div className="relative min-h-0 flex-1">
          <section
            ref={transcriptRef}
            aria-label="Messages"
            // The keyboard scrolls it; a scroller with buttons or links in it gets no tab stop of its own.
            tabIndex={0}
            onScroll={measure}
            // Toggle events do not bubble; captured, this also sees the <details> in an agent's answer. React has it, its types do not.
            {...{ onToggleCapture: measure }}
            className="h-full overflow-y-auto px-4 py-4 [--code-top:-1rem] space-y-3 focus:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-indigo-500"
          >
            {workspace.messages.length === 0 && (
              <div className="flex h-full flex-col items-center justify-center text-center text-slate-500">
                <Bot className="h-10 w-10 mb-3 text-slate-700" />
                <p className="text-sm font-medium text-slate-300">
                  {workspace.name} ({workspace.engine})
                </p>
                <p className="text-xs text-slate-500 mt-1 max-w-sm">
                  Send a prompt below. This agent has access to the <code className="text-indigo-300">nakhoda</code> CLI to spawn and talk to sibling agents.
                </p>
              </div>
            )}

            {items.map((m, i) => {
              const day = days.get(i);
              return (
                <Fragment key={Array.isArray(m) ? toolGroupKey(items, i) : m.id}>
                  {day !== undefined && <DayLine at={day} today={today} />}
                  {Array.isArray(m) ? <ToolCalls calls={m} running={i === growing} /> : messageRow(m)}
                </Fragment>
              );
            })}
            {state && <WorkingLine workspace={workspace} state={state} />}
          </section>
          {orchestrator && (
            <div role="status" className="sr-only">
              {state}
            </div>
          )}
          {hasNew && (
            <button
              onClick={() => {
                toEnd();
                // This button goes away with the click; the keyboard stays in the transcript.
                transcriptRef.current?.focus({ preventScroll: true });
              }}
              className="absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-full border border-slate-700 bg-slate-800 px-3 py-1 text-[11px] text-slate-200 shadow-lg hover:bg-slate-700"
            >
              <ArrowDown className="h-3 w-3" /> New messages
            </button>
          )}
        </div>

        {/* Composer */}
        <div className="flex min-h-0 flex-col border-t border-slate-800/80 bg-[#0e121a] p-3 *:shrink-0">
          {approvals.length > 1 && <p className="mb-1 text-[11px] font-semibold text-orange-200">{approvals.length} approvals wait here</p>}
          {approvals.length > 0 && (
            // The one part that gives way: the message box stays, however many wait.
            <section aria-label="Approvals" className="mb-2 min-h-0 shrink! space-y-2 overflow-y-auto">
              {approvals.map((ap) => (
                <ApprovalPrompt key={ap.id} workspaceId={workspace.id} approval={ap} />
              ))}
            </section>
          )}
          {sendError && (
            <div role="alert" className="mb-2 rounded border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-200">
              {sendError}
            </div>
          )}
          {orchestrator && <CommandButtons disabled={sending} onSend={(text) => void send(text, false)} />}
          {images.length > 0 && (
            <ul aria-label="Images to send" className="mb-2 flex flex-wrap gap-2">
              {images.map((a, i) => (
                <li key={a.key} className="relative">
                  <img src={a.url} alt={`Image ${i + 1}: ${a.name}`} title={a.name} className="h-16 w-16 rounded border border-slate-700 object-cover" />
                  <button
                    onClick={() => removeImage(a.key)}
                    aria-label={`Remove image ${i + 1}: ${a.name}`}
                    title="Remove"
                    className="absolute -right-1.5 -top-1.5 rounded-full border border-slate-600 bg-slate-800 p-0.5 text-slate-200 hover:bg-rose-600"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </li>
              ))}
            </ul>
          )}
          {tooMany > 0 && (
            <p role="alert" className="mb-2 text-[11px] text-rose-200">
              A message takes at most {MAX_CHAT_IMAGES} images: remove {tooMany} to send it.
            </p>
          )}
          <div className="relative flex items-end gap-2">
            {commands.list}
            <input
              ref={filePicker}
              type="file"
              multiple
              hidden
              accept={CHAT_IMAGE_TYPES.join(",")}
              onChange={(e) => {
                const files = [...(e.target.files ?? [])];
                // So that the same file can be picked again.
                e.target.value = "";
                void addImages(files);
              }}
            />
            <button
              onClick={() => !noImages && filePicker.current?.click()}
              // Not `disabled`: that takes it from the keyboard, and with it the reason.
              aria-disabled={noImages !== undefined}
              aria-label={noImages ? `Add images. ${noImages}` : "Add images"}
              title={noImages ?? `Add images (or paste them), at most ${MAX_CHAT_IMAGES}`}
              className="flex h-10 shrink-0 items-center rounded-lg border border-slate-700 px-2.5 text-slate-300 hover:bg-slate-800 aria-disabled:cursor-not-allowed aria-disabled:opacity-40"
            >
              <ImagePlus className="h-4 w-4" />
            </button>
            <span aria-live="polite" className="sr-only">
              {suggested && `Suggestion: ${suggested}`}
            </span>
            {/* Read with the box only: Tab takes the suggestion nowhere else. */}
            <span id={suggestionId} hidden>
              Press Tab to use the suggestion
            </span>
            <textarea
              ref={box}
              {...commands.inputProps}
              aria-describedby={suggested ? suggestionId : undefined}
              data-message-box
              aria-label={`Message ${workspace.name}`}
              value={input}
              onChange={(e) => {
                setInput(e.target.value);
                dropSuggestion();
                commands.onInput();
              }}
              onPaste={(e) => {
                const files = pastedImages(e.clipboardData);
                if (files.length === 0 || (noImages && e.clipboardData.getData("text/plain"))) return;
                const text = pastedText(e.clipboardData);
                e.preventDefault();
                if (text) insertText(e.currentTarget, text);
                void addImages(files);
              }}
              onKeyDown={(e) => {
                // Keys of an IME composition; WebKit sends its last Enter after compositionend, marked only by keyCode 229.
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (commands.onKeyDown(e)) return;
                const plain = !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey;
                if (suggested && plain && (e.key === "Tab" || e.key === "ArrowRight")) {
                  e.preventDefault();
                  acceptSuggestion();
                } else if (e.key === "Enter" && e.altKey) {
                  e.preventDefault();
                  insertText(e.currentTarget, "\n");
                } else if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  // Still held from picking a command.
                  if (!e.repeat) handleSend();
                }
              }}
              rows={2}
              placeholder={
                suggested ||
                (running
                  ? `${shortName} is working… (Stop it or wait to send${orchestrator ? "; / commands work now" : ""})`
                  : `Message ${orchestrator ? "the Orchestrator" : workspace.name}… (Enter to send, Shift/Alt+Enter newline${orchestrator ? ", / for commands" : ""})`)
              }
              className={`flex-1 resize-none rounded-lg border border-slate-700/80 bg-[#090b10] px-3 py-2 text-sm text-slate-100 ${suggested ? "placeholder-slate-400" : "placeholder-slate-500"} focus:border-indigo-500 focus:outline-none`}
            />
            {suggested && (
              // Also the way to take it on a phone, which has no Tab key.
              <button
                onClick={acceptSuggestion}
                title="Put the suggestion in the message box (Tab or Right arrow)"
                className="h-10 shrink-0 rounded-lg border border-slate-700 px-2.5 text-xs text-slate-300 hover:bg-slate-800"
              >
                Use (Tab)
              </button>
            )}
            <button
              onClick={handleSend}
              disabled={sending || mustWait || preparing > 0 || tooMany > 0 || (!input.trim() && images.length === 0)}
              title={mustWait ? "Wait for the current turn to finish or press Stop" : undefined}
              className="flex h-10 items-center gap-1.5 rounded-lg bg-indigo-600 px-4 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-40"
            >
              <Send className="h-3.5 w-3.5" />
              Send
            </button>
          </div>
          <span aria-live="polite" className="sr-only">
            {preparing > 0 ? "Reading image…" : images.length > 0 ? `Images to send: ${images.length}` : ""}
          </span>
        </div>
      </div>
      {side && <SidePanel view={side} onChange={setSide} onClose={() => setSide(null)} />}
      {requestsShown && (
        <section aria-label="Requests" className="flex w-[45%] shrink-0 flex-col border-l border-slate-800">
          <header className="flex items-center justify-between border-b border-slate-800/80 bg-[#0e121a] px-3 py-2">
            <h1 className="text-sm font-semibold text-slate-100">Requests</h1>
            <button onClick={closeRequests} title="Close" aria-label="Close requests" className="rounded p-1 text-slate-400 hover:bg-slate-700">
              <X className="h-3.5 w-3.5" />
            </button>
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto p-3 [--code-top:-0.75rem]">{requests.view}</div>
        </section>
      )}
    </div>
  );
}
