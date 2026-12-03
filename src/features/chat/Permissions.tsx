/** The chat's standing permissions, in its header: what the agent may do without asking, and Withdraw. */
import { useEffect, useRef, useState } from "react";
import { Icon } from "../../components/Icon";
import { useChat } from "./store";
import type { Permission } from "./types";

const NONE: Permission[] = [];

export function PermissionList({ permissions, onRevoke }: { permissions: Permission[]; onRevoke: (id: string) => void }) {
  return (
    <>
      <div className="px-3 pt-2 pb-1 text-[12.5px] font-medium">Permissions in this chat</div>
      {permissions.length === 0 ? (
        <p className="px-3 pb-2 text-[12px] text-muted">The agent has none: it asks every time. What you allow for the rest of a turn or with “Always in this chat” is listed here.</p>
      ) : (
        <ul>
          {permissions.map((p) => (
            <li key={p.id} className="flex items-start gap-2 border-t border-line px-3 py-1.5" data-testid="chat-permission">
              <span className="min-w-0 flex-1 text-[12px] [overflow-wrap:anywhere]">
                May {p.label}
                <span className="block text-[11px] text-faint">{p.until === "turn" ? "Until the agent finishes this turn" : "In this chat, until AMark quits"}</span>
              </span>
              <button type="button" data-testid="chat-permission-revoke" aria-label={`Withdraw: ${p.label}`} onClick={() => onRevoke(p.id)} className="min-h-6 shrink-0 rounded border border-control px-2 text-[12px] hover:bg-hover">
                Withdraw
              </button>
            </li>
          ))}
        </ul>
      )}
      <p className="border-t border-line px-3 py-1.5 text-[11px] text-faint">“Always in this chat” lasts until you withdraw it, delete the chat or quit AMark: permissions are kept only while AMark is running.</p>
    </>
  );
}

export function Permissions() {
  const sid = useChat((s) => s.activeId);
  const permissions = useChat((s) => (s.activeId ? (s.permissions[s.activeId] ?? NONE) : NONE));
  const revoke = useChat((s) => s.revoke);
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);

  useEffect(() => setOpen(false), [sid]);
  useEffect(() => {
    if (!open) return;
    popup.current?.focus();
    const away = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!popup.current?.contains(t) && !button.current?.contains(t)) setOpen(false);
    };
    window.addEventListener("mousedown", away, true);
    return () => window.removeEventListener("mousedown", away, true);
  }, [open]);

  if (!sid) return null;
  const label = `Permissions in this chat${permissions.length ? ` (${permissions.length})` : ""}`;
  return (
    <>
      <button
        ref={button}
        type="button"
        data-testid="chat-permissions"
        title={label}
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className={`no-drag flex h-7 shrink-0 items-center gap-1 rounded px-1.5 text-[11.5px] hover:bg-hover hover:text-fg ${open ? "bg-selected text-accent" : "text-muted"}`}
      >
        <Icon name="shield" size={15} />
        {permissions.length > 0 && <span className="tabular-nums">{permissions.length}</span>}
      </button>
      {open && (
        <div
          ref={popup}
          role="dialog"
          aria-label="Permissions in this chat"
          tabIndex={-1}
          data-testid="chat-permission-list"
          onKeyDown={(e) => {
            if (e.key !== "Escape") return;
            e.preventDefault();
            e.stopPropagation();
            setOpen(false);
            button.current?.focus();
          }}
          className="absolute inset-x-2 top-[36px] z-20 max-h-80 overflow-y-auto rounded-md border border-line bg-panel shadow-lg"
        >
          <PermissionList
            permissions={permissions}
            onRevoke={(id) => {
              revoke(sid, id);
              popup.current?.focus();
            }}
          />
        </div>
      )}
    </>
  );
}
