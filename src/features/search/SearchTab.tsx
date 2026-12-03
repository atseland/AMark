import { useEffect, useRef, useState } from "react";
import { Icon } from "../../components/Icon";
import { basename } from "../../lib/paths";
import { useDocuments } from "../../stores/documents";
import { useFolder } from "../../stores/folder";
import type { NameHit, SearchFileResult } from "../../lib/ipc";
import { useSettings } from "../../stores/settings";
import { normaliseFlags } from "../find/model";
import { MIN_TEXT_QUERY, openSearchHit, useSearch } from "./store";
import { proposedHits, tagOfHit, type ProposedHit } from "../review/places";
import type { ReviewItem } from "../review/items";
import { useSession } from "../review/session";
import { openReviewFile, useWaitingFiles } from "../review/toReview";
import { announce } from "../review/announce";

function Toggle({ on, label, title, onClick }: { on: boolean; label: string; title: string; onClick: () => void }) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      aria-pressed={on}
      onClick={onClick}
      className={`h-6 min-w-6 rounded px-1 text-[12px] ${on ? "bg-selected font-semibold text-accent" : "text-muted hover:bg-hover hover:text-fg"}`}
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
      {dirLen > 0 && <span className="min-w-0 truncate text-[12px] text-faint">{render(0, dirLen - 1)}</span>}
    </button>
  );
}

/** Characters kept before the first match, so that it is in sight in a narrow panel. */
const LEAD = 8;

/** The line cut to start near its first match, with the matches moved along. */
export function snippet(text: string, ranges: Array<[number, number]>): { text: string; ranges: Array<[number, number]> } {
  const indent = text.length - text.trimStart().length;
  const first = ranges[0]?.[0] ?? indent;
  const space = text.lastIndexOf(" ", Math.max(indent, first - LEAD));
  const from = first - indent <= LEAD ? indent : space > indent ? space + 1 : first - LEAD;
  const lead = from > indent ? "…" : "";
  const shift = from - lead.length;
  return { text: lead + text.slice(from), ranges: ranges.map(([a, b]) => [a - shift, b - shift] as [number, number]) };
}

/** A file's review as the search needs it: its text and its numbered items. */
interface Reviewed {
  text: string;
  items: readonly ReviewItem[];
}

function Tag({ tag, letter, name }: { tag: string; letter: string; name: string }) {
  const kind = letter === "A" ? "agent" : letter === "Y" ? "app" : letter === "O" ? "incoming" : letter === "P" ? "proposal" : "comment";
  return (
    <span className={`am-tag am-tag-${kind} ml-auto shrink-0`} data-testid="hit-tag" title={name}>
      {tag}
      <span className="sr-only">, {name}</span>
    </span>
  );
}

/** A match in proposed text: the file does not have it yet, and the row says so. */
function Proposed({ path, hit }: { path: string; hit: ProposedHit }) {
  return (
    <button type="button" onClick={() => void openReviewFile(path, hit.tag)} className="flex w-full items-center gap-1.5 py-[2px] pr-2 pl-7 text-left text-[12px] text-muted hover:bg-hover hover:text-fg" data-testid="proposed-hit">
      <span className="min-w-0 truncate">
        <Highlighted {...snippet(hit.line, hit.ranges)} />
      </span>
      <Tag tag={hit.tag} letter="P" name="in a proposal" />
      <span className="shrink-0 text-faint">proposed</span>
    </button>
  );
}

function FileGroup({ file, query, flags, review }: { file: SearchFileResult; query: string; flags: ReturnType<typeof useSearch.getState>["flags"]; review?: Reviewed }) {
  const collapsed = useSearch((s) => s.collapsed[file.path]);
  const toggle = useSearch((s) => s.toggleCollapsed);
  return (
    <div>
      <button
        type="button"
        onClick={() => toggle(file.path)}
        title={file.path}
        aria-expanded={!collapsed}
        className="flex w-full items-center gap-1.5 px-2 py-[3px] text-left text-[12.5px] font-medium hover:bg-hover"
      >
        <Icon name="chevron" size={12} className={`shrink-0 text-muted ${collapsed ? "" : "rotate-90"}`} />
        {/* The name is what is looked for: the folder gives way first. */}
        <span className="max-w-[75%] shrink-0 truncate">{basename(file.rel)}</span>
        <span className="min-w-0 truncate text-[12px] font-normal text-faint">{file.rel.includes("/") ? file.rel.slice(0, file.rel.lastIndexOf("/")) : ""}</span>
        <span className="ml-auto shrink-0 rounded-full bg-hover px-1.5 text-[12px] text-muted">{file.count}</span>
      </button>
      {!collapsed &&
        file.matches.map((m) => {
          const hit = review ? tagOfHit(review.text, review.items, m.line, m.text, m.ranges) : null;
          return (
            <button
              key={m.line}
              type="button"
              onClick={() => (hit ? void openReviewFile(file.path, hit.tag) : void openSearchHit(file.path, m.line, query, flags))}
              className="flex w-full items-center gap-1.5 py-[2px] pr-2 pl-7 text-left text-[12px] text-muted hover:bg-hover hover:text-fg"
              title={`Line ${m.line}`}
            >
              <span className="w-6 shrink-0 text-right text-[12px] text-faint">{m.line}</span>
              <span className="min-w-0 truncate">
                <Highlighted {...snippet(m.text, m.ranges)} />
              </span>
              {hit && <Tag {...hit} />}
            </button>
          );
        })}
      {!collapsed && file.count > file.matches.length && (
        <div className="py-[2px] pl-7 text-[12px] text-faint">…and {file.count - file.matches.length} more in this file</div>
      )}
    </div>
  );
}

/** What a finished folder search is announced as; empty while it runs or when nothing was asked. */
export function searchSummaryWords(s: Pick<ReturnType<typeof useSearch.getState>, "query" | "running" | "error" | "summary">): string {
  if (s.running || s.query.trim().length < MIN_TEXT_QUERY) return "";
  if (s.error) return `Search failed: ${s.error}`;
  if (!s.summary) return "";
  if (s.summary.matches === 0) return "No results in the folder.";
  const { matches, files, truncated } = s.summary;
  return `${matches} match${matches === 1 ? "" : "es"} in ${files} file${files === 1 ? "" : "s"}${truncated ? ", more not shown" : ""}.`;
}

export function SearchTab() {
  const s = useSearch();
  const folder = useFolder((st) => st.folder);
  const waiting = useWaitingFiles();
  const sessions = useSession((st) => st.byDoc);
  const docs = useDocuments((st) => st.docs);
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
  // The summary is said when a search ends: "4 matches in 2 files", "No results", the error.
  const summaryWords = searchSummaryWords(s);
  useEffect(() => {
    if (summaryWords) announce(summaryWords);
  }, [summaryWords]);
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
  const reviewOf = (path: string): Reviewed | undefined => {
    const open = docs.find((d) => d.path === path);
    const session = open ? sessions[open.id] : undefined;
    if (open && session) return { text: open.text, items: session.items };
    return waiting.find((f) => f.path === path);
  };
  // Proposed text is not on disk: its matches are listed with the file they are proposed for.
  const proposed = empty || short ? [] : waiting.map((f) => ({ file: f, hits: proposedHits(f.items, s.query, s.flags) })).filter((p) => p.hits.length);
  const unfound = proposed.filter((p) => !s.files.some((f) => f.path === p.file.path));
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
            aria-expanded={showGlob || s.glob !== ""}
            className={`ml-auto rounded px-1.5 text-[12px] ${s.glob ? "text-accent" : "text-muted hover:text-fg"}`}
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
            <h3 className="px-3 pt-2 pb-1 text-[12px] font-medium tracking-wide text-faint uppercase">Files</h3>
            {s.names.slice(0, 8).map((h) => (
              <NameRow key={h.path} hit={h} />
            ))}
          </section>
        )}
        {!empty && (
          <section>
            <h3 className="flex items-center gap-2 px-3 pt-3 pb-1 text-[12px] font-medium tracking-wide text-faint uppercase">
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
            {!short && !s.running && !s.error && s.files.length === 0 && !proposed.length && <p className="px-3 py-1 text-[12px] text-faint">No results.</p>}
            {s.files.map((f) => (
              <div key={f.path}>
                <FileGroup file={f} query={s.query} flags={s.flags} review={reviewOf(f.path)} />
                {proposed.find((p) => p.file.path === f.path)?.hits.map((h, i) => <Proposed key={i} path={f.path} hit={h} />)}
              </div>
            ))}
            {unfound.map((p) => (
              <div key={p.file.path} className="pt-1">
                <div className="truncate px-3 py-[3px] font-mono text-[12.5px] font-medium">{p.file.rel}</div>
                {p.hits.map((h, i) => (
                  <Proposed key={i} path={p.file.path} hit={h} />
                ))}
              </div>
            ))}
          </section>
        )}
      </div>
    </div>
  );
}
