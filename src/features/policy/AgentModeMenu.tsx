import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { rovingTarget } from "../../components/strip";
import { Icon } from "../../components/Icon";
import { basename } from "../../lib/paths";
import type { Doc } from "../../stores/documents";
import type { AgentMode, ModeInfo } from "./ipc";
import { MODES, setMode, usePolicy } from "./store";

function sourceLine(info: ModeInfo): string {
  switch (info.source) {
    case "policy":
      return `Set by “${info.rule}” in .amark/policy.toml.`;
    case "fallback":
      return info.policy_kept ? `The policy file is broken; “${info.rule}” still applies, as before.` : `The policy file is broken; “${info.rule}” is protected by default.`;
    case "frontmatter":
      return "Set by this document's front matter (it can only make a file stricter).";
    default:
      return info.root ? "No rule matches this file." : "Choosing a mode creates .amark/policy.toml for this folder.";
  }
}

/** Quiet badge on the toolbar plus the "Agent mode" menu that writes `.amark/policy.toml`. */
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
  const quiet = mode === "direct";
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
        className={`flex h-6 items-center gap-1 rounded px-1.5 text-[11.5px] whitespace-nowrap hover:bg-hover ${quiet ? "text-faint hover:text-fg" : "bg-selected font-medium text-accent"}`}
      >
        {/* Narrow toolbar: an agent mark instead of the word, so a mode never stands alone. */}
        {narrow ? <Icon name="agent" size={14} /> : <span>Agent:</span>}
        {!(narrow && quiet) && <span>{label}</span>}
      </button>
      {open && (
        <div
          role="menu"
          aria-label={`Agent mode for ${basename(doc.path)}`}
          onKeyDown={onMenuKey}
          className="absolute top-full right-0 z-50 mt-1 max-h-[calc(100vh-90px)] w-[300px] max-w-[calc(100vw-16px)] overflow-y-auto rounded-lg border border-line bg-panel p-1 text-[12.5px] shadow-lg"
          data-testid="agent-mode-menu"
        >
          <div role="presentation" className="px-2.5 pt-1 pb-1.5 text-[11px] break-words text-faint">Agent mode for {basename(doc.path)}</div>
          {MODES.map((m) => (
            <button
              key={m.id}
              type="button"
              role="menuitemradio"
              aria-checked={m.id === chosen}
              tabIndex={-1}
              data-testid={`agent-mode-${m.id}`}
              onClick={() => choose(m.id)}
              className="block w-full rounded px-2.5 py-1.5 text-left hover:bg-hover focus:bg-hover"
            >
              <span className="flex items-center gap-1.5">
                <span aria-hidden className="w-3 text-accent">{m.id === chosen ? "✓" : ""}</span>
                <span className="font-medium">{m.label}</span>
              </span>
              <span className="block pl-[18px] text-[11.5px] leading-snug text-muted">{m.hint}</span>
            </button>
          ))}
          {info && (
            <div role="presentation" className="mt-1 border-t border-line px-2.5 pt-1.5 pb-1 text-[11.5px] leading-snug text-muted">
              <div>{sourceLine(info)}</div>
              {info.note && <div className="mt-0.5">{info.note}</div>}
              {info.policy_error && <div className="mt-0.5 text-danger">Policy file problem: {info.policy_error}</div>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
