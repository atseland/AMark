import { keysOf, matchesKey } from "../../app/keymap";
import { useEffect, useRef } from "react";
import { useDocuments } from "../../stores/documents";
import { Icon } from "../../components/Icon";
import { getEditor } from "../editor/formatCommands";
import { activeFindAdapter, useFind } from "./store";
import "./find.css";

function Toggle({ on, label, title, onClick }: { on: boolean; label: string; title: string; onClick: () => void }) {
  return (
    <button
      type="button"
      title={title}
      aria-pressed={on}
      onClick={onClick}
      className={`h-6 min-w-6 rounded px-1 text-[11.5px] ${on ? "bg-accent/20 font-semibold text-accent" : "text-muted hover:bg-hover hover:text-fg"}`}
    >
      {label}
    </button>
  );
}

const btn = "h-6 rounded px-2 text-[12px] text-muted hover:bg-hover hover:text-fg disabled:opacity-40 disabled:hover:bg-transparent";

/** Find / replace bar for the active document; drives the Formatted or Source editor through its find adapter. */
export function FindPanel() {
  const f = useFind();
  const activeId = useDocuments((s) => s.activeId);
  const view = useDocuments((s) => s.docs.find((d) => d.id === s.activeId)?.view);
  const text = useDocuments((s) => s.docs.find((d) => d.id === s.activeId)?.text);
  const input = useRef<HTMLInputElement>(null);
  const { open, query, flags, setStatus } = f;

  // Push the query into the visible editor; clear it when the panel closes or the editor changes.
  useEffect(() => {
    if (!open || !activeId || !view) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let adapter = getEditor(activeId, view)?.find;
    const apply = (tries: number) => {
      adapter = getEditor(activeId, view)?.find;
      if (!adapter) {
        if (tries < 30 && !cancelled) timer = setTimeout(() => apply(tries + 1), 100);
        return;
      }
      setStatus(adapter.setQuery(query ? { query, flags } : null));
    };
    apply(0);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      adapter?.setQuery(null);
    };
  }, [open, query, flags, activeId, view, setStatus]);

  // Keep the counter honest while the document changes.
  useEffect(() => {
    if (open) {
      const a = activeFindAdapter();
      if (a) setStatus(a.status());
    }
  }, [text, open, setStatus]);

  useEffect(() => {
    if (open) {
      input.current?.focus();
      input.current?.select();
    }
  }, [open, f.focusTick]);

  // F3 / Shift-F3 have no menu accelerator (the menu carries Mod-G), so listen for them here.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const alternate = (id: string) => keysOf(id).slice(1).some((k) => matchesKey(e, k));
      const step = alternate("find_next") ? 1 : alternate("find_prev") ? -1 : 0;
      if (step) {
        e.preventDefault();
        useFind.getState().step(step);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (!open) return null;
  const { status } = f;
  const counter = f.query === "" ? "" : status.error ? "Invalid pattern" : status.count === 0 ? "No results" : `${status.current + 1} of ${status.count}`;

  return (
    <div
      role="search"
      className="shrink-0 border-b border-line bg-panel px-3 py-1.5 text-[12.5px]"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          f.hide();
        }
      }}
    >
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          aria-label="Toggle replace"
          title="Show replace"
          aria-expanded={f.replaceOpen}
          onClick={() => useFind.setState({ replaceOpen: !f.replaceOpen })}
          className="flex h-6 w-5 items-center justify-center text-muted hover:text-fg"
        >
          <Icon name="chevron" size={13} className={f.replaceOpen ? "rotate-90" : ""} />
        </button>
        <input
          ref={input}
          value={f.query}
          onChange={(e) => f.setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              f.step(e.shiftKey ? -1 : 1);
            }
          }}
          placeholder="Find"
          aria-label="Find"
          spellCheck={false}
          className={`h-6 min-w-0 flex-1 rounded border bg-bg px-2 outline-none focus:border-accent ${status.error ? "border-danger" : "border-control"}`}
        />
        <span className={`w-20 shrink-0 text-right text-[11.5px] ${status.error ? "text-danger" : "text-faint"}`} title={status.error}>
          {counter}
        </span>
        <Toggle on={f.flags.caseSensitive} label="Aa" title="Match case" onClick={() => f.setFlags({ caseSensitive: !f.flags.caseSensitive })} />
        <Toggle on={f.flags.wholeWord} label="W" title="Whole word" onClick={() => f.setFlags({ wholeWord: !f.flags.wholeWord })} />
        <Toggle on={f.flags.regex} label=".*" title="Regular expression" onClick={() => f.setFlags({ regex: !f.flags.regex })} />
        <button type="button" className={btn} title="Previous match (⇧⌘G)" aria-label="Previous match" disabled={!status.count} onClick={() => f.step(-1)}>
          ↑
        </button>
        <button type="button" className={btn} title="Next match (⌘G)" aria-label="Next match" disabled={!status.count} onClick={() => f.step(1)}>
          ↓
        </button>
        <button type="button" className={btn} title="Close (Esc)" aria-label="Close find" onClick={f.hide}>
          <Icon name="close" size={13} />
        </button>
      </div>
      {f.replaceOpen && (
        <div className="mt-1 flex items-center gap-1.5 pl-[26px]">
          <input
            value={f.replacement}
            onChange={(e) => f.setReplacement(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                if (e.altKey || e.metaKey) f.replaceEvery();
                else f.replaceOne();
              }
            }}
            placeholder="Replace"
            aria-label="Replace with"
            spellCheck={false}
            className="h-6 min-w-0 flex-1 rounded border border-control bg-bg px-2 outline-none focus:border-accent"
          />
          <span className="w-20 shrink-0 text-right text-[11.5px] text-faint">{f.message}</span>
          <button type="button" className={btn} disabled={!status.count} onClick={f.replaceOne} title="Replace this match (Enter)">
            Replace
          </button>
          <button type="button" className={btn} disabled={!status.count} onClick={f.replaceEvery} title="Replace all matches (⌘Enter)">
            All
          </button>
        </div>
      )}
    </div>
  );
}
