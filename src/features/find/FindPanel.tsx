import { keysOf, matchesKey } from "../../app/keymap";
import { useEffect, useRef } from "react";
import { useDocuments } from "../../stores/documents";
import { Icon } from "../../components/Icon";
import { getEditor } from "../editor/formatCommands";
import { activeFindAdapter, useFind } from "./store";
import { useVersions } from "../versions/store";
import "./find.css";
import { announce } from "../review/announce";

function Toggle({ on, label, title, onClick }: { on: boolean; label: string; title: string; onClick: () => void }) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      aria-pressed={on}
      onClick={onClick}
      className={`h-6 min-w-6 rounded px-1 text-[12px] ${on ? "bg-accent/20 font-semibold text-accent" : "text-muted hover:bg-hover hover:text-fg"}`}
    >
      {label}
    </button>
  );
}

const btn = "h-6 rounded px-2 text-[12px] text-muted hover:bg-hover hover:text-fg disabled:opacity-40 disabled:hover:bg-transparent";

/** The counter beside the field: "3 of 12", "No results", "Invalid pattern" or nothing. */
export function findCounter(query: string, status: { error?: string; count: number; current: number }): string {
  return query === "" ? "" : status.error ? "Invalid pattern" : status.count === 0 ? "No results" : `${status.current + 1} of ${status.count}`;
}

/** Find / replace bar for the active document; drives the Formatted or Source editor through its find adapter. */
export function FindPanel() {
  const f = useFind();
  const activeId = useDocuments((s) => s.activeId);
  const view = useDocuments((s) => s.docs.find((d) => d.id === s.activeId)?.view);
  const text = useDocuments((s) => s.docs.find((d) => d.id === s.activeId)?.text);
  const input = useRef<HTMLInputElement>(null);
  // An old version stands in the document's place: nothing may be replaced in the text behind it.
  const readOnly = useVersions((s) => !!activeId && !!s.viewing[activeId]);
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

  // The counter is said when it settles (not at every keystroke): "3 of 12", "No results".
  const said = findCounter(query, f.status);
  useEffect(() => {
    if (!open || !said) return;
    const t = setTimeout(() => announce(query ? `${said}${f.status.count && !f.status.error ? " matches" : ""}` : said), 450);
    return () => clearTimeout(t);
  }, [open, said, query, f.status.count, f.status.error]);
  useEffect(() => {
    if (open && f.message) announce(f.message);
  }, [open, f.message]);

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
  const counter = findCounter(f.query, status);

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
        <span className={`w-20 shrink-0 text-right text-[12px] ${status.error ? "text-danger" : "text-faint"}`} title={status.error}>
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
            disabled={readOnly}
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
          <span className="w-20 shrink-0 text-right text-[12px] text-faint">{f.message}</span>
          <button type="button" className={btn} disabled={!status.count || readOnly} onClick={f.replaceOne} title={readOnly ? "Replace this match (Enter): not while an old version is shown" : "Replace this match (Enter)"}>
            Replace
          </button>
          <button type="button" className={btn} disabled={!status.count || readOnly} onClick={f.replaceEvery} title={readOnly ? "Replace all matches (⌘Enter): not while an old version is shown" : "Replace all matches (⌘Enter)"}>
            All
          </button>
        </div>
      )}
    </div>
  );
}
