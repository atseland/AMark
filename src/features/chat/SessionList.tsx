import { useEffect, useRef, useState, type RefObject } from "react";
import { Icon } from "../../components/Icon";
import { agentInfo } from "./agents";
import { folderName } from "./compose";
import { whenUsed } from "./itemState";
import { useChat } from "./store";
import type { SessionRow } from "./types";

function Rename({ session, onDone }: { session: SessionRow; onDone: () => void }) {
  const rename = useChat((s) => s.rename);
  const [title, setTitle] = useState(session.title);
  const [closed, setClosed] = useState(false);
  const finish = (save: boolean) => {
    if (closed) return; // Enter / Escape unmount the input, which also blurs it
    setClosed(true);
    if (save && title.trim() !== session.title) void rename(session.id, title.trim());
    onDone();
  };
  return (
    <input
      autoFocus
      value={title}
      aria-label="Chat title"
      data-testid="chat-rename-input"
      placeholder="Leave empty for an automatic title"
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => setTitle(e.target.value)}
      onBlur={() => finish(true)}
      onKeyDown={(e) => {
        if (e.key === "Enter" && !e.nativeEvent.isComposing) finish(true);
        else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          finish(false);
        }
      }}
      className="min-w-0 flex-1 rounded border border-accent/60 bg-bg px-1.5 py-1 text-[12.5px] outline-none"
    />
  );
}

/** The chats. Closes on Escape and on a click elsewhere; `anchor` gets the focus back. */
export function SessionList({ anchor, onClose }: { anchor: RefObject<HTMLElement | null>; onClose: () => void }) {
  const sessions = useChat((s) => s.sessions);
  const providers = useChat((s) => s.providers);
  const activeId = useChat((s) => s.activeId);
  const statuses = useChat((s) => s.statuses);
  const pending = useChat((s) => s.pending);
  const select = useChat((s) => s.select);
  const remove = useChat((s) => s.remove);
  const [editing, setEditing] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    const el = list.current;
    (el?.querySelector<HTMLElement>('[aria-current="true"]') ?? el?.querySelector<HTMLElement>("button"))?.focus();
    const away = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!el?.contains(t) && !anchor.current?.contains(t)) close.current();
    };
    window.addEventListener("mousedown", away, true);
    return () => window.removeEventListener("mousedown", away, true);
  }, [anchor]);

  const done = () => {
    onClose();
    anchor.current?.focus();
  };

  return (
    <div
      ref={list}
      className="absolute inset-x-2 top-[36px] z-20 max-h-80 overflow-y-auto rounded-md border border-line bg-panel py-1 shadow-lg"
      data-testid="chat-session-list"
      role="dialog"
      aria-label="Chats"
      onKeyDown={(e) => {
        if (e.key !== "Escape" || e.nativeEvent.isComposing) return;
        e.preventDefault();
        e.stopPropagation();
        done();
      }}
    >
      {sessions.length === 0 && <div className="px-3 py-2 text-faint">No chats yet.</div>}
      {sessions.map((s) => {
        const title = s.title || "New chat";
        const active = s.id === activeId;
        if (confirming === s.id) {
          return (
            <div key={s.id} className="flex flex-wrap items-center justify-end gap-x-2 gap-y-1 bg-danger/10 px-3 py-1.5 text-[12.5px]" data-testid="chat-delete-confirm">
              <span className="w-full break-words">Delete “{title}”? It cannot be undone.</span>
              <button
                type="button"
                data-testid="chat-delete-yes"
                className="min-h-6 shrink-0 rounded bg-danger-solid px-2 py-0.5 text-[12px] font-medium text-danger-fg hover:opacity-90"
                onClick={() => {
                  setConfirming(null);
                  void remove(s.id);
                }}
              >
                Delete
              </button>
              <button type="button" autoFocus className="min-h-6 shrink-0 rounded border border-control px-2 py-0.5 text-[12px] hover:bg-hover" onClick={() => setConfirming(null)}>
                Cancel
              </button>
            </div>
          );
        }
        const waiting = (pending[s.id]?.length ?? 0) > 0;
        const working = !waiting && statuses[s.id] !== undefined && statuses[s.id] !== "idle";
        return (
          <div key={s.id} className={`group flex items-center gap-1.5 py-1 pr-1.5 pl-3 hover:bg-hover ${active ? "bg-selected" : ""}`} data-testid="chat-session-row">
            {editing === s.id ? (
              <Rename session={s} onDone={() => setEditing(null)} />
            ) : (
              <button
                type="button"
                aria-current={active || undefined}
                className="min-w-0 flex-1 text-left"
                onClick={() => {
                  void select(s.id);
                  done();
                }}
              >
                <div className="truncate">{title}</div>
                <div className="flex gap-1.5 text-[11px] text-faint" title={s.cwd}>
                  {s.provider && s.provider !== "claude" && <span className="shrink-0">{agentInfo(providers, s.provider).name}</span>}
                  <span className="truncate">{folderName(s.cwd)}</span>
                  <span className="shrink-0">{whenUsed(s.updatedAt)}</span>
                </div>
              </button>
            )}
            {waiting && (
              <span className="flex shrink-0 items-center gap-1 rounded bg-warning/10 px-1.5 py-0.5 text-[11px] font-medium text-warning" data-testid="chat-session-waiting">
                <Icon name="alert" size={11} />
                Waiting for you
              </span>
            )}
            {working && (
              <span className="flex shrink-0 items-center gap-1 text-[11px] text-faint" data-testid="chat-session-working">
                <span className="h-2 w-2 animate-pulse rounded-full bg-accent" />
                Working
              </span>
            )}
            {editing !== s.id && (
              <span className={`flex shrink-0 ${active ? "" : "opacity-0 group-focus-within:opacity-100 group-hover:opacity-100"}`}>
                <button type="button" title="Rename chat" aria-label={`Rename chat ${title}`} data-testid="chat-rename" className="flex h-6 w-6 items-center justify-center rounded text-faint hover:bg-hover hover:text-fg" onClick={() => setEditing(s.id)}>
                  <Icon name="pencil" size={13} />
                </button>
                <button type="button" title="Delete chat" aria-label={`Delete chat ${title}`} data-testid="chat-delete" className="flex h-6 w-6 items-center justify-center rounded text-faint hover:bg-hover hover:text-danger" onClick={() => setConfirming(s.id)}>
                  <Icon name="trash" size={13} />
                </button>
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}
