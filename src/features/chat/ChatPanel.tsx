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
import { answeredBy } from "./itemState";
import { Permissions } from "./Permissions";
import { RequestStub } from "./RequestCards";
import { cardOnScreen, showRequest } from "./requests";
import { SessionList } from "./SessionList";
import { useChat } from "./store";
import type { Permission } from "./types";

/** "/Users/ann/acme/specs" as "~/acme/specs". */
export const homeRelative = (path: string): string => path.replace(/^\/(Users|home)\/[^/]+/, "~");

/** The folder the shown chat works in (the one the next new chat would get when there is none). */
function FolderLine() {
  const row = useChat((s) => s.sessions.find((x) => x.id === s.activeId));
  const folder = useFolder((s) => s.folder);
  const path = row?.cwd ?? folder;
  return (
    <div className="truncate border-b border-line bg-app px-2.5 py-1.5 text-[12px] text-faint" title={path ?? "Your home folder"} data-testid="chat-cwd">
      This chat works in <span className="font-mono">{path ? homeRelative(path) : "~"}</span>
    </div>
  );
}

/** The model of the next message, with the agent it belongs to. */
function ModelPicker() {
  const agent = useChat(activeAgent);
  const model = useChat((s) => s.model);
  const setModel = useChat((s) => s.setModel);
  const busy = useChat((s) => Boolean(s.activeId) && (s.statuses[s.activeId!] ?? "idle") !== "idle");
  // Which model "Default" turned out to be: in this chat, else in the last chat that used it.
  const resolved = useChat((s) => {
    const own = s.sessions.find((x) => x.id === s.activeId);
    return own?.model ? "" : answeredBy(own) || answeredBy(s.sessions.find((x) => !x.model && x.lastUsage));
  });
  return (
    <select
      value={model}
      onChange={(e) => setModel(e.target.value)}
      disabled={busy}
      title={model === "default" && resolved ? `Model: ${agent.product}'s default, ${resolved} answered last` : "Model"}
      aria-label="Model"
      data-testid="chat-model"
      className="am-btn max-w-[11rem] min-w-0 !shrink !justify-start"
    >
      {agent.models.map((m) => (
        <option key={m.id} value={m.id}>
          {agent.name} · {m.id === "default" ? "default model" : m.label}
        </option>
      ))}
    </select>
  );
}

/** After another folder is opened, the chat keeps working where it was: offer one for the new folder. */
export function NewFolderOffer() {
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
export function WaitingElsewhere() {
  const other = useChat((s) => s.sessions.find((x) => x.id !== s.activeId && (s.pending[x.id]?.length ?? 0) > 0));
  const first = useChat((s) => (other ? s.pending[other.id]?.[0] : undefined));
  if (!other) return null;
  return (
    <button
      type="button"
      data-testid="chat-waiting-elsewhere"
      onClick={() => void showRequest(first)}
      className="am-request !flex-row items-center !gap-1.5 !rounded-none !border-x-0 !py-1 text-left text-[12px]"
    >
      <Icon name="hourglass" size={14} className="shrink-0" />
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

  // "Retry" stands on the error the last message ended in; without one, under the transcript.
  const offered = canRetry(items ?? [], status);
  const failed = offered ? [...(items ?? [])].reverse().find((i) => i.kind === "error" || i.kind === "user") : undefined;
  const failedId = failed?.kind === "error" ? failed.id : undefined;
  const rendered = useMemo(
    () =>
      renderItems(items ?? [], {
        sessionId: activeId ?? "",
        agent,
        respond,
        live: new Set(permissions.map((p) => p.id)),
        revoke: (id) => activeId && revoke(activeId, id),
        // The card stands by what it is about (`placement.ts`); here is the way to it.
        waiting: (item) => <RequestStub item={item} />,
        retry: failedId === undefined ? undefined : { id: failedId, run: () => void retry() },
      }),
    [items, permissions, respond, revoke, retry, activeId, agent, failedId],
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
      role="log"
      aria-label="Chat transcript"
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
      {offered && failedId === undefined && (
        <div className="flex justify-end">
          <button type="button" onClick={() => void retry()} title="Send your last message again" data-testid="chat-retry" className="am-btn">
            <Icon name="refresh" size={12} />
            Retry
          </button>
        </div>
      )}
    </div>
  );
}

/** Said politely while the agent works; the transcript above is the log. */
function Working() {
  const status = useChat((s) => (s.activeId ? (s.statuses[s.activeId] ?? "idle") : "idle"));
  const waiting = useChat((s) => Boolean(s.activeId) && (s.pending[s.activeId!]?.length ?? 0) > 0);
  const word = status === "idle" ? "" : status === "starting" ? "Starting…" : waiting ? "Waiting for your answer" : "Working…";
  return (
    <div role="status" aria-live="polite" className="shrink-0 px-3 pb-1 text-[12px] text-faint empty:sr-only" data-testid="chat-working">
      {word}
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

/**
 * Escape anywhere in the chat (the pane or the agent line), unless a card, a list or a field took
 * it. While a card waits it is a "no" to that card (the oldest one), wherever the keyboard is:
 * someone who presses Esc to decline one request must not stop the whole turn and lose the other
 * cards with it. Stopping the agent is the Esc after that, or the Stop button.
 */
export function useChatEscape(): (e: KeyboardEvent) => void {
  const busy = useChat((s) => Boolean(s.activeId) && (s.statuses[s.activeId!] ?? "idle") !== "idle");
  const interrupt = useChat((s) => s.interrupt);
  const respond = useChat((s) => s.respond);
  return (e: KeyboardEvent) => {
    if (!busy || e.defaultPrevented || e.nativeEvent.isComposing || e.repeat || !matches(e, "chat_stop")) return;
    e.preventDefault();
    const act = escapeIn(useChat.getState());
    if (act === "stop") interrupt();
    else if (cardOnScreen(act.deny)) respond(act.deny, "deny");
    // A request nobody can see is not answered: the first Escape brings it into sight.
    else void showRequest(act.deny);
  };
}

export function ChatPanel() {
  const [listOpen, setListOpen] = useState(false);
  const title = useRef<HTMLButtonElement>(null);
  const row = useChat((s) => s.sessions.find((x) => x.id === s.activeId));
  const ready = useChat((s) => s.ready);
  const onKeyDown = useChatEscape();

  return (
    <section className="relative flex h-full flex-col bg-app" aria-label="Agent chat" data-testid="chat-panel" onKeyDown={onKeyDown}>
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-line px-2.5 py-1.5">
        <button
          ref={title}
          type="button"
          onClick={() => setListOpen((o) => !o)}
          aria-haspopup="dialog"
          aria-expanded={listOpen}
          className="am-btn no-drag max-w-[11rem] min-w-0 !shrink !justify-start"
          title="Chats"
          data-testid="chat-title"
        >
          <span className="truncate">{row?.title || "New chat"}</span>
          <Icon name="chevronDown" size={12} className="shrink-0" />
        </button>
        <NewChatButton onOpen={() => setListOpen(false)} />
        <span className="flex-1" />
        <ModelPicker />
        <Permissions />
      </div>
      <FolderLine />
      <WaitingElsewhere />
      {listOpen && <SessionList anchor={title} onClose={() => setListOpen(false)} />}
      <CliBanner />
      {ready ? <Messages /> : <div className="flex-1" />}
      <Working />
      <NewFolderOffer />
      <Composer />
    </section>
  );
}
