import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { rovingTarget } from "../../components/strip";
import { Icon } from "../../components/Icon";
import { basename } from "../../lib/paths";
import type { Doc } from "../../stores/documents";
import type { AgentMode, ModeInfo } from "./ipc";
import { MODES, setMode, usePolicy } from "./store";

/** Why this mode applies, and what choosing another one does. */
export function whyLine(info: ModeInfo): string {
  const label = MODES.find((m) => m.id === info.mode)?.label ?? info.mode;
  const why = ((): string => {
    switch (info.source) {
      case "policy":
        return `set by “${info.rule}” in .amark/policy.toml.`;
      case "fallback":
        return info.policy_kept ? `the policy file is broken; “${info.rule}” still applies, as before.` : `the policy file is broken; “${info.rule}” is protected by default.`;
      case "frontmatter":
        return "set by this document's front matter (it can only make a file stricter).";
      default:
        return info.root ? "no rule matches this file in .amark/policy.toml, so the default applies. Choosing a mode writes a rule there." : "no policy file here. Choosing a mode creates .amark/policy.toml for this folder.";
    }
  })();
  return `Why ${label}: ${why}`;
}

/** "D Agent: Direct" on the formatting bar, with the menu of the four modes that writes `.amark/policy.toml`. */
export function AgentModeButton({ doc, narrow = false }: { doc: Doc; narrow?: boolean }) {
  const info = usePolicy((s) => (doc.path ? s.byPath[doc.path] : undefined));
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    // The keyboard goes to the mode that applies.
    const menu = box.current?.querySelector<HTMLElement>('[role="menu"]');
    (menu?.querySelector<HTMLElement>('[aria-checked="true"]') ?? menu?.querySelector<HTMLElement>('[role="menuitemradio"]'))?.focus();
    const away = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", away);
    const blur = () => setOpen(false);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("mousedown", away);
      window.removeEventListener("blur", blur);
    };
  }, [open]);
  if (doc.kind !== "file" || !doc.path) return null;
  const mode: AgentMode = info?.mode ?? "direct";
  const label = MODES.find((m) => m.id === mode)?.label ?? mode;
  const chosen: AgentMode = info?.requested ?? "direct";
  const dismiss = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  const choose = (m: AgentMode) => {
    dismiss();
    if (m !== mode || info?.source === "default" || info?.source === "fallback") void setMode(doc.id, m);
  };
  const onMenuKey = (e: KeyboardEvent) => {
    if (e.key === "Escape" || e.key === "Tab") {
      e.preventDefault();
      e.stopPropagation();
      return dismiss();
    }
    const items = Array.from(box.current?.querySelectorAll<HTMLElement>('[role="menuitemradio"]') ?? []);
    const key = e.key === "ArrowDown" ? "ArrowRight" : e.key === "ArrowUp" ? "ArrowLeft" : e.key;
    const to = rovingTarget(key, items.indexOf(document.activeElement as HTMLElement), items.length);
    if (to === null) return;
    e.preventDefault();
    items[to]?.focus();
  };
  return (
    <div ref={box} className="relative shrink-0" data-testid="agent-mode">
      <button
        ref={trigger}
        type="button"
        data-testid="agent-mode-button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setOpen(true);
          }
        }}
        title={`Agent mode: ${label}. Choose how freely agents may change this file.`}
        aria-label={`Agent mode: ${label}`}
        className="am-btn"
      >
        <span aria-hidden className="am-tag">
          {label.charAt(0)}
        </span>
        <span>{narrow ? label : `Agent: ${label}`}</span>
        <Icon name={open ? "chevronUp" : "chevronDown"} size={12} />
      </button>
      {open && (
        <div
          role="menu"
          aria-label={`Agent mode for ${basename(doc.path)}`}
          onKeyDown={onMenuKey}
          className="absolute top-full right-0 z-50 mt-1.5 flex max-h-[calc(100vh-140px)] w-[330px] max-w-[calc(100vw-80px)] flex-col gap-1.5 overflow-y-auto rounded-lg border border-line bg-bg p-2.5 text-[12px] shadow-[var(--shadow-pop)]"
          data-testid="agent-mode-menu"
        >
          <div role="presentation" className="font-semibold break-words">
            Agent mode for <span className="font-mono">{info?.rel ?? basename(doc.path)}</span>
          </div>
          {MODES.map((m) => (
            <button
              key={m.id}
              type="button"
              role="menuitemradio"
              aria-checked={m.id === chosen}
              tabIndex={-1}
              data-testid={`agent-mode-${m.id}`}
              onClick={() => choose(m.id)}
              className={`am-card block w-full px-2.5 py-2 text-left hover:bg-hover focus:bg-hover ${m.id === chosen ? "am-card-on" : ""}`}
            >
              <span className="flex items-center gap-2">
                <span aria-hidden className="am-tag">
                  {m.label.charAt(0)}
                </span>
                <span className="font-semibold">{m.label}</span>
                <span className="flex-1" />
                {m.id === chosen && <Icon name="check" size={14} />}
              </span>
              <span className="mt-1 block leading-snug text-muted">{m.hint}</span>
            </button>
          ))}
          {info && (
            <div role="presentation" className="border-t border-line pt-1.5 leading-snug break-words text-muted" data-testid="agent-mode-why">
              <div>{whyLine(info)}</div>
              {info.note && <div className="mt-0.5">{info.note}</div>}
              {info.policy_error && <div className="mt-0.5 text-danger">Policy file problem: {info.policy_error}</div>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
