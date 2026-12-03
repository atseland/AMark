import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { matches } from "../../app/keymap";
import { Icon } from "../../components/Icon";
import { IconButton } from "../../components/IconButton";
import { useFolder } from "../../stores/folder";
import { AgentPicker } from "./AgentPicker";
import { activeAgent, agentChoices, SHOW_PLANNED } from "./agents";
import { CliBanner } from "./CliBanner";
import { canRetry, folderName, newChatOffer } from "./compose";
import { Composer } from "./Composer";
import { renderItems } from "./ItemViews";
import { usageLine } from "./itemState";
import { Permissions } from "./Permissions";
import { SessionList } from "./SessionList";
import { useChat } from "./store";
import type { Permission } from "./types";

/** The folder the shown chat works in (the one the next new chat would get when there is none), and what the chat has used. */
function FolderLine() {
  const row = useChat((s) => s.sessions.find((x) => x.id === s.activeId));
  const folder = useFolder((s) => s.folder);
  const path = row?.cwd ?? folder;
  const usage = usageLine(row);
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-2 border-b border-line px-3 py-1 text-[11.5px] text-faint">
      <span className="flex min-w-0 items-center gap-1.5" title={path ?? "Your home folder"} data-testid="chat-cwd">
        <Icon name="folder" size={12} className="shrink-0" />
        <span className="truncate">{path ? folderName(path) : "Home"}</span>
      </span>
      {usage && (
        <span className="min-w-0 truncate" data-testid="chat-usage" title={`${usage}\nTokens read and written in the last turn, and what this chat has cost so far`}>
          {usage}
        </span>
      )}
    </div>
  );
}

/** After another folder is opened, the chat keeps working where it was: offer one for the new folder. */
function NewFolderOffer() {
  const row = useChat((s) => s.sessions.find((x) => x.id === s.activeId));
  const newChat = useChat((s) => s.newChat);
  const folder = useFolder((s) => s.folder);
  const [dismissed, setDismissed] = useState<string[]>([]);
  const offer = newChatOffer(row?.cwd, folder);
  const key = `${row?.id}|${offer}`;
  if (!offer || dismissed.includes(key)) return null;
  return (
    <div className="border-t border-line bg-selected/40 px-3 py-1.5 text-[12px]" data-testid="chat-folder-offer">
      <div className="flex items-start gap-2">
        <span className="min-w-0 flex-1 break-words text-muted" title={row?.cwd}>
          This chat works in {folderName(row!.cwd)}.
        </span>
        <button type="button" aria-label="Dismiss" onClick={() => setDismissed((d) => [...d, key])} className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-faint hover:bg-hover hover:text-fg">
          <Icon name="close" size={11} />
        </button>
      </div>
      <button type="button" title={offer} data-testid="chat-folder-new" onClick={() => void newChat()} className="mt-1 min-h-6 max-w-full truncate rounded border border-control bg-panel px-2 py-0.5 hover:bg-hover">
        New chat in {folderName(offer)}
      </button>
    </div>
  );
}

/** Another chat waits for an answer: say so where this one is shown. */
function WaitingElsewhere() {
  const other = useChat((s) => s.sessions.find((x) => x.id !== s.activeId && (s.pending[x.id]?.length ?? 0) > 0));
  const select = useChat((s) => s.select);
  if (!other) return null;
  return (
    <button
      type="button"
      data-testid="chat-waiting-elsewhere"
      onClick={() => void select(other.id)}
      className="flex min-h-7 items-center gap-1.5 border-b border-warning bg-warning/10 px-3 py-1 text-left text-[12px] text-warning hover:bg-warning/20"
    >
      <Icon name="alert" size={12} className="shrink-0" />
      <span className="min-w-0 flex-1 truncate">
        <span className="font-medium">Waiting for you</span> in “{other.title || "New chat"}”
      </span>
      <span className="shrink-0 underline underline-offset-2">Show</span>
    </button>
  );
}

const NONE: Permission[] = [];

function Messages() {
  const activeId = useChat((s) => s.activeId);
  const agent = useChat(activeAgent);
  const items = useChat((s) => (s.activeId ? s.items[s.activeId] : undefined));
  const permissions = useChat((s) => (s.activeId ? (s.permissions[s.activeId] ?? NONE) : NONE));
  const respond = useChat((s) => s.respond);
  const revoke = useChat((s) => s.revoke);
  const retry = useChat((s) => s.retry);
  const status = useChat((s) => (s.activeId ? (s.statuses[s.activeId] ?? "idle") : "idle"));
  const box = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const filled = Boolean(items?.length);

  const toBottom = () => {
    const el = box.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  };
  useLayoutEffect(toBottom);
  useEffect(() => {
    stick.current = true;
  }, [activeId]);
  // The composer grows (attachments, queued messages) and the box shrinks: stay at the bottom.
  useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(toBottom);
    ro.observe(el);
    return () => ro.disconnect();
  }, [filled]);

  const rendered = useMemo(
    () => renderItems(items ?? [], { sessionId: activeId ?? "", agent, respond, live: new Set(permissions.map((p) => p.id)), revoke: (id) => activeId && revoke(activeId, id) }),
    [items, permissions, respond, revoke, activeId, agent],
  );

  if (!items || items.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-center text-[12.5px] text-faint">
        Chat with an agent that can read and edit your documents and drive the browser.
      </div>
    );
  }
  const lastIsUser = items[items.length - 1]?.kind === "user";
  return (
    <div
      ref={box}
      className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3 text-[13px] leading-relaxed"
      onScroll={(e) => {
        const el = e.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      }}
      // Pictures load after the layout pass: stay at the bottom when they grow the transcript.
      onLoadCapture={toBottom}
      data-testid="chat-messages"
    >
      {rendered}
      {status !== "idle" && lastIsUser && <div className="text-faint">…</div>}
      {canRetry(items, status) && (
        <div className="flex justify-end">
          <button
            type="button"
            onClick={() => void retry()}
            title="Send your last message again"
            data-testid="chat-retry"
            className="flex min-h-6 items-center gap-1.5 rounded border border-control px-2 py-1 text-[12px] text-muted hover:bg-hover hover:text-fg"
          >
            <Icon name="refresh" size={12} />
            Retry
          </button>
        </div>
      )}
    </div>
  );
}

/** What Escape in the shown chat does: a "no" to the card that has waited longest, else stop the agent. */
export function escapeIn(s: { activeId: string | null; pending: Record<string, string[]> }): { deny: string } | "stop" {
  const waiting = s.activeId ? s.pending[s.activeId]?.[0] : undefined;
  return waiting ? { deny: waiting } : "stop";
}

/** The "+" of the header: a new chat at once, or after asking which agent when there is a choice. */
export function NewChatButton({ planned = SHOW_PLANNED, onOpen }: { planned?: boolean; onOpen: () => void }) {
  const [picking, setPicking] = useState(false);
  const button = useRef<HTMLSpanElement>(null);
  const providers = useChat((s) => s.providers);
  const newChat = useChat((s) => s.newChat);
  const choices = useMemo(() => agentChoices(providers, planned), [providers, planned]);
  return (
    <>
      <span ref={button} className="flex">
        <IconButton
          icon="plus"
          title="New chat"
          data-testid="chat-new"
          aria-haspopup={choices.length > 1 ? "dialog" : undefined}
          aria-expanded={choices.length > 1 ? picking : undefined}
          onClick={() => {
            onOpen();
            if (choices.length > 1) setPicking((p) => !p);
            else void newChat();
          }}
        />
      </span>
      {picking && <AgentPicker choices={choices} anchor={button} onPick={(agent) => void newChat(agent)} onClose={() => setPicking(false)} />}
    </>
  );
}

export function ChatPanel() {
  const [listOpen, setListOpen] = useState(false);
  const title = useRef<HTMLButtonElement>(null);
  const row = useChat((s) => s.sessions.find((x) => x.id === s.activeId));
  const busy = useChat((s) => Boolean(s.activeId) && (s.statuses[s.activeId!] ?? "idle") !== "idle");
  const interrupt = useChat((s) => s.interrupt);
  const respond = useChat((s) => s.respond);
  const ready = useChat((s) => s.ready);

  // Escape anywhere in the chat, unless a card, a list or a field took it. While a card waits it
  // is a "no" to that card (the oldest one), wherever the keyboard is: someone who presses Esc to
  // decline one request must not stop the whole turn and lose the other cards with it. Stopping
  // the agent is the Esc after that, or the Stop button.
  const onKeyDown = (e: KeyboardEvent) => {
    if (!busy || e.defaultPrevented || e.nativeEvent.isComposing || e.repeat || !matches(e, "chat_stop")) return;
    e.preventDefault();
    const act = escapeIn(useChat.getState());
    if (act === "stop") interrupt();
    else if (act) respond(act.deny, "deny");
  };

  return (
    <section className="relative flex h-full flex-col bg-panel" aria-label="Agent chat" data-testid="chat-panel" onKeyDown={onKeyDown}>
      <div data-tauri-drag-region className="bar gap-1 pr-2 pl-3">
        <button
          ref={title}
          type="button"
          onClick={() => setListOpen((o) => !o)}
          aria-haspopup="dialog"
          aria-expanded={listOpen}
          className="no-drag flex h-7 min-w-0 flex-1 items-center gap-1 rounded px-1.5 text-left text-[13px] font-medium hover:bg-hover"
          title="Chats"
          data-testid="chat-title"
        >
          <span className="truncate">{row?.title || "New chat"}</span>
          <Icon name="chevron" size={11} className={`shrink-0 text-faint transition-transform ${listOpen ? "-rotate-90" : "rotate-90"}`} />
        </button>
        <Permissions />
        <NewChatButton onOpen={() => setListOpen(false)} />
      </div>
      <FolderLine />
      <WaitingElsewhere />
      {listOpen && <SessionList anchor={title} onClose={() => setListOpen(false)} />}
      <CliBanner />
      {ready ? <Messages /> : <div className="flex-1" />}
      <NewFolderOffer />
      <Composer />
    </section>
  );
}
