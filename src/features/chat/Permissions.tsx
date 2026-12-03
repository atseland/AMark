/** The chat's standing permissions, in its header: what the agent may do without asking, and Withdraw. */
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { Icon } from "../../components/Icon";
import { useDismiss } from "../../components/useDismiss";
import { useChat } from "./store";
import type { Permission } from "./types";

const NONE: Permission[] = [];

export function PermissionList({ permissions, onRevoke }: { permissions: Permission[]; onRevoke: (id: string) => void }) {
  return (
    <>
      <div className="px-3 pt-2 pb-1 text-[12px] font-semibold">Permissions in this chat</div>
      {permissions.length === 0 ? (
        <p className="px-3 pb-2 text-[12px] text-muted">The agent has none: it asks every time. What you allow for the rest of a turn or with “Always in this chat” is listed here.</p>
      ) : (
        <ul>
          {permissions.map((p) => (
            <li key={p.id} className="flex items-center gap-2 px-3 py-1" data-testid="chat-permission">
              <span className="min-w-0 flex-1 text-[12px] [overflow-wrap:anywhere]">
                May {p.label} <span className="block text-faint">{p.until === "turn" ? "Until the agent finishes this turn" : "In this chat, until AMark quits"}</span>
              </span>
              <button type="button" data-testid="chat-permission-revoke" aria-label={`Withdraw: ${p.label}`} onClick={() => onRevoke(p.id)} className="am-btn">
                Withdraw
              </button>
            </li>
          ))}
        </ul>
      )}
      <p className="border-t border-line px-3 py-1.5 text-[12px] text-faint">“Always in this chat” lasts until you withdraw it, delete the chat or quit AMark: permissions are kept only while AMark is running.</p>
    </>
  );
}

/** The list under the header. Closes on Escape, on a click elsewhere and when the focus leaves it. */
function PermissionPopover({ sid, anchor, onClose }: { sid: string; anchor: RefObject<HTMLButtonElement | null>; onClose: () => void }) {
  const permissions = useChat((s) => s.permissions[sid] ?? NONE);
  const revoke = useChat((s) => s.revoke);
  const popup = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState(42);
  // Under its button, also where the header has wrapped.
  useLayoutEffect(() => {
    const button = anchor.current;
    if (button?.offsetHeight) setTop(button.offsetTop + button.offsetHeight + 6);
  }, [anchor]);
  useEffect(() => popup.current?.focus(), []);
  useDismiss(popup, anchor, onClose);
  return (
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
        onClose();
        anchor.current?.focus();
      }}
      style={{ top }}
      className="absolute inset-x-2 z-20 max-h-80 overflow-y-auto rounded-lg border border-line bg-bg shadow-[var(--shadow-pop)]"
    >
      <PermissionList
        permissions={permissions}
        onRevoke={(id) => {
          revoke(sid, id);
          popup.current?.focus();
        }}
      />
    </div>
  );
}

export function Permissions() {
  const sid = useChat((s) => s.activeId);
  const count = useChat((s) => (s.activeId ? (s.permissions[s.activeId]?.length ?? 0) : 0));
  const [openFor, setOpenFor] = useState<string | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  if (!sid) return null;
  const open = openFor === sid;
  const label = `Permissions in this chat${count ? ` (${count})` : ""}`;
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
        onClick={() => setOpenFor(open ? null : sid)}
        className="am-btn no-drag"
      >
        <Icon name="shield" size={14} />
        Permissions{count > 0 && <span className="tabular-nums">{count}</span>}
      </button>
      {open && <PermissionPopover sid={sid} anchor={button} onClose={() => setOpenFor(null)} />}
    </>
  );
}
