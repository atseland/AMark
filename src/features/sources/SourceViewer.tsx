/** The source viewer: a captured page, drawn by the app from its text and screenshot (never the
 * page's HTML), in the place of the page in the browser panel. */
import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "../../components/Icon";
import { IconButton } from "../../components/IconButton";
import { useDocuments } from "../../stores/documents";
import { useLayout } from "../../stores/layout";
import { FindRow } from "../browser/FindBar";
import type { ScannedCitation } from "./citations";
import { citedWords } from "./context";
import { MAX_MATCHES, pieces, type Range } from "./highlight";
import { sourcesIpc, type RecheckStatus, type Source } from "./ipc";
import { openCitation } from "./marks";
import { canCheck, recheck } from "./recheck";
import { capturedName, citedAs as citedAsOf, statusOf, useSources, type StatusView } from "./status";
import { StatusMark } from "./StatusMark";
import { citationNumbers, useCitations } from "./store";
import { useStatuses } from "./useStatuses";
import { livePageUrl, useSourceViewer, type QuoteState, type RecheckState, type ViewerFind } from "./viewerStore";
import { openSourceViewer } from "./viewer";

const button = "am-btn no-drag";

const close = () => useSourceViewer.getState().close({ restoreFocus: true });

const NONE: ScannedCitation[] = [];

/** The citations of the active document in the order of their numbers, and the one the viewer was opened from. */
function useViewed() {
  const request = useSourceViewer((s) => s.request);
  const doc = useDocuments((s) => s.docs.find((d) => d.id === s.activeId));
  const cited = useCitations((s) => (doc ? s.byDoc[doc.id] : undefined)) ?? NONE;
  return useMemo(() => {
    const numbers = citationNumbers(cited);
    const n = (c: ScannedCitation) => numbers.get(c.label.toLowerCase())!;
    const list = [...cited].sort((a, b) => n(a) - n(b));
    const at = request?.label ? list.findIndex((c) => c.label === request.label && c.source_id === request.sourceId) : -1;
    return { doc, list, at, current: at < 0 ? undefined : list[at]!, number: at < 0 ? undefined : n(list[at]!) };
  }, [cited, request, doc]);
}

/** The status of the citation shown (of the quote the viewer was opened with). */
function useShownStatus(): StatusView | null {
  const request = useSourceViewer((s) => s.request);
  const list = useMemo(() => (request?.quote ? [{ source_id: request.sourceId, quote: request.quote }] : []), [request]);
  return useStatuses(list)[0] ?? null;
}

/** The viewer's rows, in the place of the address bar (board A6): which citation, and which side of it. */
export function ViewerBar() {
  const status = useSourceViewer((s) => s.status);
  const mode = useSourceViewer((s) => s.mode);
  const source = useSourceViewer((s) => s.source);
  const label = useSourceViewer((s) => s.request?.label);
  const running = useSourceViewer((s) => s.recheck.running);
  const canOpen = useSourceViewer((s) => livePageUrl(s) !== null);
  const { list, at, current, number } = useViewed();
  const shown = useShownStatus();
  // Beside the mark only what the capture says (its title, else its address): the footnote's title is
  // text of the document, and may say anything. It is shown apart, as "cited as …" (round 2, 6).
  const title = capturedName(source) ?? "Captured copy";
  const citedAs = citedAsOf(current?.title, capturedName(source));
  const step = (by: 1 | -1) => openCitation(list[(at + by + list.length) % list.length]!);
  return (
    <div data-testid="viewer-bar" className="shrink-0 bg-app text-[12px]">
      <div className="flex min-h-10 items-center gap-2 border-b border-line px-2.5 py-1">
        {number !== undefined && (
          <span className="am-tag" title={`The source of [^${label}]`}>
            [{number}]
          </span>
        )}
        <span className="min-w-0 truncate font-semibold" title={title} data-testid="viewer-title">
          {title}
        </span>
        {shown && <StatusMark view={shown} />}
        {citedAs && (
          <span className="min-w-0 shrink-[2] truncate text-faint" title={`The footnote calls this source “${citedAs}”; the capture is “${title}”.`} data-testid="viewer-cited-as">
            cited as “{citedAs}”
          </span>
        )}
        <span className="flex-1" />
        {at >= 0 && (
          <>
            <span className="shrink-0 tabular-nums" data-testid="viewer-position">
              <span className="sr-only">Citation </span>
              {at + 1} / {list.length}
            </span>
            <IconButton icon="up" title="Previous citation" disabled={list.length < 2} onClick={() => step(-1)} />
            <IconButton icon="down" title="Next citation" disabled={list.length < 2} onClick={() => step(1)} />
          </>
        )}
        <IconButton icon="close" title="Close source viewer" onClick={close} />
      </div>
      <div className="flex flex-wrap items-center gap-1.5 border-b border-line px-2.5 py-1.5">
        <div className="am-seg" role="group" aria-label="Shows">
          <button type="button" aria-pressed={mode === "copy"} data-testid="captured-copy" title="The page as it was captured, with the quote marked" onClick={() => useSourceViewer.getState().showCopy()}>
            Captured copy
          </button>
          <button type="button" aria-pressed={mode === "live"} aria-disabled={!canOpen || undefined} data-testid="live-page" title={canOpen ? "Load the page as it is now, in a tab of its own" : "This address cannot be opened in the browser"} onClick={() => void useSourceViewer.getState().openLive()}>
            Live page
          </button>
        </div>
        {mode === "copy" ? (
          <span className="flex h-7 min-w-24 flex-1 items-center rounded-md border border-line bg-bg px-2 font-mono select-text" title={source ? source.final_url || source.url : undefined}>
            <span className="truncate" data-testid="source-url">
              {source ? source.final_url || source.url : ""}
            </span>
          </span>
        ) : (
          <span className="min-w-0 flex-1 truncate text-faint">The page as it is now, in the tab below.</span>
        )}
        <button type="button" className={button} data-testid="viewer-recheck" disabled={status !== "ready" || running} onClick={() => void useSourceViewer.getState().runRecheck()}>
          {running ? "Checking…" : "Re-check"}
        </button>
        {mode === "copy" && <IconButton icon="search" title="Search the captured text" disabled={status !== "ready"} onClick={() => useSourceViewer.getState().showFind()} />}
      </div>
    </div>
  );
}

/** Whether the quote holds, and where it is cited; and the way to the whole list. */
function ViewerFooter() {
  const quote = useSourceViewer((s) => s.quote);
  const { doc, list, current } = useViewed();
  const shown = useShownStatus();
  const sources = useSources((s) => s.busy);
  const busy = list.some((c) => sources[c.source_id]);
  const held =
    shown?.status === "changed"
      ? "The quote is in your captured copy, but the live page no longer has it. “Live page” shows it as it is now."
      : shown?.status === "gone"
        ? "The page can't be reached. Your captured copy is kept."
        : quote?.status === "found"
          ? "Quote found in captured copy."
          : quote?.status === "missing"
            ? "Quote not found in captured copy."
            : "";
  const where = current && doc ? citedWords(doc.text, current) : "";
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-t border-line bg-app px-2.5 py-2 text-[12px]" data-testid="viewer-footer">
      <span className="min-w-40 flex-1 break-words text-faint">{[held, where].filter(Boolean).join(" ")}</span>
      <button
        type="button"
        className={button}
        data-testid="viewer-all-sources"
        onClick={() => {
          useSourceViewer.getState().close();
          useLayout.getState().setVisible("sources", true);
        }}
      >
        All sources{list.length ? ` (${list.length})` : ""}
      </button>
      {list.length > 0 && (
        <button
          type="button"
          className={button}
          disabled={busy}
          onClick={() => {
            const state = useSources.getState();
            void recheck(list.filter((c) => canCheck(statusOf(state, c))));
          }}
        >
          {busy ? "Re-checking…" : "Re-check all"}
        </button>
      )}
    </div>
  );
}

export function viewerFindStatus(find: Pick<ViewerFind, "query" | "matches" | "current">): string {
  if (!find.query) return "";
  const n = find.matches.length;
  return n ? `${find.current + 1} of ${n}${n >= MAX_MATCHES ? "+" : ""}` : "No matches";
}

export function ViewerFindBar() {
  const find = useSourceViewer((s) => s.find);
  if (!find.open) return null;
  const { setQuery, step, closeFind } = useSourceViewer.getState();
  return (
    <FindRow
      label="Find in captured text"
      query={find.query}
      status={viewerFindStatus(find)}
      focusToken={find.focusToken}
      onQuery={setQuery}
      onStep={step}
      onClose={closeFind}
    />
  );
}

function when(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}

function Header({ source }: { source: Source }) {
  return (
    <header className="shrink-0 bg-bg px-5 pt-3 pb-1 select-text">
      <div className="font-mono text-[12px] break-words text-faint">
        {source.site.replace(/^https?:\/\//, "")} · captured {when(source.captured_at)} by {source.captured_by === "agent" ? "the agent" : "you"}
      </div>
      <h2 className="mt-1 line-clamp-2 text-[18px] leading-snug font-semibold break-words text-fg">{source.title.trim() || source.url}</h2>
    </header>
  );
}

const quoted = (q: string) => <span className="text-fg">“{q}”</span>;

function QuoteNotice({ state, quote }: { state: QuoteState | null; quote: string | undefined }) {
  if (!state || !quote || (state.status === "found" && state.range)) return null;
  const message =
    state.status === "missing"
      ? "Quote not found on the captured page:"
      : state.status === "too_short"
        ? "Quote too short to check (under 12 characters):"
        : state.status === "found"
          ? "The quote is on the captured page, but its place could not be marked:"
          : "The quote could not be checked:";
  return (
    <div
      role="alert"
      data-testid="quote-notice"
      className={`max-h-24 shrink-0 overflow-y-auto border-b border-line px-3 py-1.5 text-[12px] break-words select-text ${state.status === "missing" ? "text-danger" : "text-muted"}`}
    >
      <span className="font-medium">{message}</span> {quoted(quote)}
    </div>
  );
}

const RECHECK_TEXT: Record<RecheckStatus, string> = {
  unchanged: "Unchanged: the page still has the same text.",
  changed_quote_ok: "The page has changed; the quote is still on it.",
  changed_quote_missing: "The page has changed and the quote is no longer on it.",
  gone: "The page is gone.",
  unreachable: "The page could not be reached.",
  not_allowed: "Not checked: this site may not be loaded for a re-check.",
};

function RecheckReport({ recheck }: { recheck: RecheckState }) {
  const request = useSourceViewer((s) => s.request);
  const { running, result, quoteOnNew, error } = recheck;
  if (running) return <div className="shrink-0 border-b border-line px-3 py-1.5 text-[12px] text-muted">Loading the page again…</div>;
  if (!result) return error ? <div role="alert" className="shrink-0 border-b border-line px-3 py-1.5 text-[12px] break-words text-danger">Re-check failed: {error}</div> : null;
  const bad = result.status === "changed_quote_missing" || result.status === "gone";
  const newer = result.new_source_id && result.new_source_id !== request?.sourceId ? result.new_source_id : null;
  return (
    <div role="status" data-testid="recheck-result" data-status={result.status} className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-line px-3 py-1.5 text-[12px]">
      <div className="min-w-0 flex-1 basis-48 break-words">
        <span className={`font-medium ${bad ? "text-danger" : "text-fg"}`}>{RECHECK_TEXT[result.status] ?? result.status}</span>
        {quoteOnNew && <span className="text-muted"> {quoteOnNew === "found" ? "This quote is in the new capture." : "This quote is not in the new capture."}</span>}
        <div className="text-[12px] text-faint">
          Checked {when(result.checked_at)}
          {result.detail ? ` · ${result.detail}` : ""}
        </div>
      </div>
      {newer && request && (
        <button type="button" className={button} onClick={() => openSourceViewer({ ...request, sourceId: newer })}>
          Show new capture
        </button>
      )}
    </div>
  );
}

const ZOOMS = [1, 1.5, 2, 3, 4];

function Screenshot({ id }: { id: string }) {
  const [open, setOpen] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [failed, setFailed] = useState(false);
  const at = ZOOMS.indexOf(zoom);
  return (
    // A fixed share of the panel, so the picture arriving does not move the text under the quote.
    <section aria-label="Screenshot" className={`flex shrink-0 flex-col border-b border-line ${open ? "h-[36%]" : ""}`}>
      <div className="flex shrink-0 items-center gap-1 px-2 py-0.5 text-[12px] text-muted">
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="no-drag flex min-w-0 flex-1 items-center gap-1 rounded px-1 py-0.5 text-left hover:bg-hover hover:text-fg">
          <Icon name="chevron" size={12} className={open ? "rotate-90" : ""} />
          Screenshot
        </button>
        {open && !failed && (
          <>
            <button type="button" className={button} aria-label="Zoom out" disabled={at <= 0} onClick={() => setZoom(ZOOMS[at - 1]!)}>
              −
            </button>
            <button type="button" className={button} title="Fit the width" onClick={() => setZoom(1)}>
              {Math.round(zoom * 100)}%
            </button>
            <button type="button" className={button} aria-label="Zoom in" disabled={at >= ZOOMS.length - 1} onClick={() => setZoom(ZOOMS[at + 1]!)}>
              +
            </button>
          </>
        )}
      </div>
      {open && (
        <div className="min-h-0 flex-1 overflow-auto bg-bg px-3 py-1">
          {failed ? (
            <div className="text-[12px] text-faint">The screenshot could not be loaded.</div>
          ) : (
            <img
              src={sourcesIpc.screenshotUrl(id)}
              alt="Screenshot of the page when it was captured"
              draggable={false}
              onError={() => setFailed(true)}
              onClick={() => setZoom(zoom === 1 ? 2 : 1)}
              style={{ width: `${zoom * 100}%`, maxWidth: "none" }}
              className={`border border-line ${zoom === 1 ? "cursor-zoom-in" : "cursor-zoom-out"}`}
            />
          )}
        </div>
      )}
    </section>
  );
}

/** Scrolls `box` (and nothing around it) so that `el` is in its middle. */
function centre(box: HTMLElement, el: Element | null): void {
  if (!el) return;
  const b = box.getBoundingClientRect();
  const e = el.getBoundingClientRect();
  box.scrollTop += e.top - b.top - Math.max(0, (b.height - e.height) / 2);
}

function CapturedText({ text, quote }: { text: string; quote: Range | null }) {
  const matches = useSourceViewer((s) => s.find.matches);
  const current = useSourceViewer((s) => s.find.current);
  const openToken = useSourceViewer((s) => s.openToken);
  const box = useRef<HTMLDivElement>(null);
  const parts = useMemo(() => pieces(text, quote, matches), [text, quote, matches]);

  useEffect(() => {
    const go = () => box.current && centre(box.current, box.current.querySelector("[data-quote]"));
    go();
    // Again once a just-opened panel has its size.
    const t = setTimeout(go, 80);
    return () => clearTimeout(t);
  }, [openToken, text, quote]);

  useEffect(() => {
    if (box.current && matches.length) centre(box.current, box.current.querySelector("[data-current]"));
  }, [matches, current]);

  return (
    <div
      ref={box}
      tabIndex={0}
      aria-label="Captured text"
      data-testid="source-text"
      className="min-h-0 flex-1 overflow-auto bg-bg px-5 py-2 text-[13px] leading-relaxed break-words whitespace-pre-wrap text-fg outline-none select-text"
    >
      {text === "" && <span className="text-faint">The page had no visible text.</span>}
      {parts.map((p) => {
        const isCurrent = p.match !== null && p.match === current;
        if (p.match === null && !p.quote) return <span key={p.start}>{p.text}</span>;
        const colour = p.match === null ? "bg-selected" : isCurrent ? "bg-[var(--find-current)]" : "bg-[var(--find)]";
        return (
          <mark
            key={p.start}
            data-quote={p.quote || undefined}
            data-match={p.match ?? undefined}
            data-current={isCurrent || undefined}
            className={`text-fg ${colour} ${p.quote ? "[box-decoration-break:clone] [-webkit-box-decoration-break:clone] rounded-[2px] outline-2 outline-offset-1 outline-accent" : ""}`}
          >
            {p.text}
          </mark>
        );
      })}
    </div>
  );
}

function Message({ children }: { children: React.ReactNode }) {
  return <div className="p-4 text-[12.5px] leading-relaxed break-words text-muted select-text">{children}</div>;
}

/** Covers the page area of the browser panel. */
export function ViewerBody() {
  const { request, openToken, status, source, text, quote, error, recheck } = useSourceViewer();
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // After the click that opened the viewer has had its own say about the focus.
    const t = setTimeout(() => root.current?.focus({ preventScroll: true }), 60);
    return () => clearTimeout(t);
  }, [openToken]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
      // Escape in the editor or the chat is theirs.
      const target = e.target as Element | null;
      if (target !== document.body && !target?.closest?.('[aria-label="Browser"]')) return;
      e.preventDefault();
      const s = useSourceViewer.getState();
      if (s.find.open) s.closeFind();
      else close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (!request) return null;
  return (
    <div ref={root} tabIndex={-1} role="region" aria-label="Source viewer" data-testid="source-viewer" data-status={status} className="absolute inset-0 flex flex-col bg-panel outline-none">
      {status === "loading" && <Message>Loading the captured page…</Message>}
      {status === "unknown" && (
        <Message>
          This source was not captured on this machine ({request.sourceId}).
          {request.quote && <div className="mt-2">Quoted: {quoted(request.quote)}</div>}
        </Message>
      )}
      {status === "error" && <Message>The source could not be read: {error}</Message>}
      {status === "ready" && source && (
        <>
          <Header source={source} />
          <RecheckReport recheck={recheck} />
          <QuoteNotice state={quote} quote={request.quote} />
          {source.has_screenshot && <Screenshot key={source.id} id={source.id} />}
          <CapturedText text={text} quote={quote?.range ?? null} />
        </>
      )}
      <ViewerFooter />
    </div>
  );
}
