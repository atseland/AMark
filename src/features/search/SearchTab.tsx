import { useEffect, useRef, useState } from "react";
import { Icon } from "../../components/Icon";
import { basename } from "../../lib/paths";
import { useDocuments } from "../../stores/documents";
import { useFolder } from "../../stores/folder";
import type { NameHit, SearchFileResult } from "../../lib/ipc";
import { useSettings } from "../../stores/settings";
import { normaliseFlags } from "../find/model";
import { MIN_TEXT_QUERY, openSearchHit, useSearch } from "./store";

function Toggle({ on, label, title, onClick }: { on: boolean; label: string; title: string; onClick: () => void }) {
  return (
    <button
      type="button"
      title={title}
      aria-pressed={on}
      onClick={onClick}
      className={`h-6 min-w-6 rounded px-1 text-[11.5px] ${on ? "bg-selected font-semibold text-accent" : "text-muted hover:bg-hover hover:text-fg"}`}
    >
      {label}
    </button>
  );
}

function Highlighted({ text, ranges }: { text: string; ranges: Array<[number, number]> }) {
  const parts: React.ReactNode[] = [];
  let at = 0;
  ranges.forEach(([s, e], i) => {
    if (s > at) parts.push(text.slice(at, s));
    parts.push(
      <mark key={i} className="rounded-sm bg-[var(--find)] text-fg">
        {text.slice(s, e)}
      </mark>,
    );
    at = e;
  });
  parts.push(text.slice(at));
  return <>{parts}</>;
}

function NameRow({ hit }: { hit: NameHit }) {
  const name = basename(hit.rel);
  const dirLen = hit.rel.length - name.length;
  const chars = Array.from(hit.rel);
  const marked = new Set(hit.positions);
  const render = (from: number, to: number) =>
    chars.slice(from, to).map((c, i) => (marked.has(from + i) ? <b key={i} className="font-semibold text-accent">{c}</b> : c));
  return (
    <button
      type="button"
      onClick={() => void useDocuments.getState().openFile(hit.path)}
      title={hit.rel}
      className="flex w-full items-baseline gap-2 truncate px-3 py-[3px] text-left text-[12.5px] hover:bg-hover"
    >
      <span className="max-w-[75%] shrink-0 truncate">{render(dirLen, chars.length)}</span>
      {dirLen > 0 && <span className="min-w-0 truncate text-[11px] text-faint">{render(0, dirLen - 1)}</span>}
    </button>
  );
}

function FileGroup({ file, query, flags }: { file: SearchFileResult; query: string; flags: ReturnType<typeof useSearch.getState>["flags"] }) {
  const collapsed = useSearch((s) => s.collapsed[file.path]);
  const toggle = useSearch((s) => s.toggleCollapsed);
  return (
    <div>
      <button
        type="button"
        onClick={() => toggle(file.path)}
        title={file.path}
        className="flex w-full items-center gap-1.5 px-2 py-[3px] text-left text-[12.5px] font-medium hover:bg-hover"
      >
        <Icon name="chevron" size={12} className={`shrink-0 text-muted ${collapsed ? "" : "rotate-90"}`} />
        {/* The name is what is looked for: the folder gives way first. */}
        <span className="max-w-[75%] shrink-0 truncate">{basename(file.rel)}</span>
        <span className="min-w-0 truncate text-[11px] font-normal text-faint">{file.rel.includes("/") ? file.rel.slice(0, file.rel.lastIndexOf("/")) : ""}</span>
        <span className="ml-auto shrink-0 rounded-full bg-hover px-1.5 text-[10.5px] text-muted">{file.count}</span>
      </button>
      {!collapsed &&
        file.matches.map((m) => (
          <button
            key={m.line}
            type="button"
            onClick={() => void openSearchHit(file.path, m.line, query, flags)}
            className="block w-full truncate py-[2px] pr-2 pl-7 text-left text-[12px] text-muted hover:bg-hover hover:text-fg"
            title={`Line ${m.line}`}
          >
            <span className="mr-1.5 inline-block w-6 text-right text-[10.5px] text-faint">{m.line}</span>
            <Highlighted text={m.text.trimStart()} ranges={m.ranges.map(([s, e]) => [s - (m.text.length - m.text.trimStart().length), e - (m.text.length - m.text.trimStart().length)] as [number, number])} />
          </button>
        ))}
      {!collapsed && file.count > file.matches.length && (
        <div className="py-[2px] pl-7 text-[11px] text-faint">…and {file.count - file.matches.length} more in this file</div>
      )}
    </div>
  );
}

export function SearchTab() {
  const s = useSearch();
  const folder = useFolder((st) => st.folder);
  const input = useRef<HTMLInputElement>(null);
  const [showGlob, setShowGlob] = useState(false);

  // Flags come from the saved preference whenever the tab is (re)opened.
  useEffect(() => {
    useSearch.setState({ flags: normaliseFlags(useSettings.getState().prefs.text_search_flags) });
  }, []);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, [s.focusTick]);
  // Re-run when the folder changes.
  const { rerun } = s;
  useEffect(() => {
    rerun();
  }, [folder, rerun]);

  if (!folder) {
    return <p className="p-4 text-center text-[12px] text-faint">Open a folder to search its files.</p>;
  }
  const empty = s.query.trim() === "";
  const short = !empty && s.query.length < MIN_TEXT_QUERY;
  return (
    <div className="flex h-full flex-col">
      <div className="shrink-0 space-y-1.5 p-2">
        <input
          ref={input}
          value={s.query}
          onChange={(e) => s.setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") s.rerun();
          }}
          placeholder="Search file names and text"
          aria-label="Search folder"
          spellCheck={false}
          className="h-7 w-full rounded-md border border-control bg-bg px-2 text-[12.5px] outline-none focus:border-accent"
        />
        <div className="flex items-center gap-1">
          <Toggle on={s.flags.caseSensitive} label="Aa" title="Match case" onClick={() => s.setFlags({ caseSensitive: !s.flags.caseSensitive })} />
          <Toggle on={s.flags.wholeWord} label="W" title="Whole word" onClick={() => s.setFlags({ wholeWord: !s.flags.wholeWord })} />
          <Toggle on={s.flags.regex} label=".*" title="Regular expression" onClick={() => s.setFlags({ regex: !s.flags.regex })} />
          <button
            type="button"
            onClick={() => setShowGlob(!showGlob || s.glob !== "")}
            className={`ml-auto rounded px-1.5 text-[11px] ${s.glob ? "text-accent" : "text-muted hover:text-fg"}`}
            title="Limit the search to files matching a glob"
          >
            files: {s.glob || "all"}
          </button>
        </div>
        {(showGlob || s.glob) && (
          <input
            value={s.glob}
            onChange={(e) => s.setGlob(e.target.value)}
            placeholder="e.g. *.md, docs/**"
            aria-label="Files to include"
            spellCheck={false}
            className="h-6 w-full rounded-md border border-control bg-bg px-2 text-[12px] outline-none focus:border-accent"
          />
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto border-t border-line pb-3" data-testid="search-results">
        {empty && (
          <p className="px-4 py-5 text-center text-[12px] leading-relaxed text-faint">
            Type to find files by name (fuzzy) and to search inside them. Honours .gitignore.
          </p>
        )}
        {!empty && s.names.length > 0 && (
          <section>
            <h3 className="px-3 pt-2 pb-1 text-[10.5px] font-medium tracking-wide text-faint uppercase">Files</h3>
            {s.names.slice(0, 8).map((h) => (
              <NameRow key={h.path} hit={h} />
            ))}
          </section>
        )}
        {!empty && (
          <section>
            <h3 className="flex items-center gap-2 px-3 pt-3 pb-1 text-[10.5px] font-medium tracking-wide text-faint uppercase">
              <span>In files</span>
              {s.running && <span className="normal-case">searching…</span>}
              {!s.running && s.summary && (
                <span className="normal-case">
                  {s.summary.matches} match{s.summary.matches === 1 ? "" : "es"} in {s.summary.files} file{s.summary.files === 1 ? "" : "s"}
                  {s.summary.truncated ? " (more not shown)" : ""}
                </span>
              )}
            </h3>
            {short && <p className="px-3 py-1 text-[12px] text-faint">Type {MIN_TEXT_QUERY - s.query.length} more character to search text.</p>}
            {s.error && <p className="px-3 py-1 text-[12px] text-danger">{s.error}</p>}
            {!short && !s.running && !s.error && s.files.length === 0 && <p className="px-3 py-1 text-[12px] text-faint">No results.</p>}
            {s.files.map((f) => (
              <FileGroup key={f.path} file={f} query={s.query} flags={s.flags} />
            ))}
          </section>
        )}
      </div>
    </div>
  );
}
