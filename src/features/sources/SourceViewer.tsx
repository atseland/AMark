/** The source viewer: a captured page, drawn by the app from its text and screenshot (never the
 * page's HTML), in the place of the page in the browser panel. */
import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "../../components/Icon";
import { IconButton } from "../../components/IconButton";
import { FindRow } from "../browser/FindBar";
import { MAX_MATCHES, pieces, type Range } from "./highlight";
import { sourcesIpc, type RecheckStatus, type Source } from "./ipc";
import { livePageUrl, useSourceViewer, type QuoteState, type RecheckState, type ViewerFind } from "./viewerStore";
import { openSourceViewer } from "./viewer";

const button =
  "no-drag shrink-0 rounded border border-control px-2 py-0.5 text-[12px] whitespace-nowrap text-fg hover:bg-hover disabled:opacity-40 disabled:hover:bg-transparent";

const close = () => useSourceViewer.getState().close({ restoreFocus: true });

/** Takes the place of the address bar while the viewer is shown. */
export function ViewerBar() {
  const status = useSourceViewer((s) => s.status);
  const running = useSourceViewer((s) => s.recheck.running);
  const canOpen = useSourceViewer((s) => livePageUrl(s) !== null);
  const label = useSourceViewer((s) => s.request?.label);
  return (
    <div data-testid="viewer-bar" className="flex min-h-9 shrink-0 flex-wrap items-center justify-end gap-1 border-b border-line bg-panel px-2 py-1">
      <span className="mr-auto flex min-w-0 flex-1 items-center gap-1.5" title={label ? `A captured copy, not the live page: the source of [^${label}]` : "A captured copy, not the live page"}>
        <span data-testid="captured-copy" className="shrink-0 rounded border border-control bg-bg px-1.5 py-0.5 text-[11.5px] font-semibold whitespace-nowrap text-fg">
          Captured copy
        </span>
        {label && <span className="min-w-0 truncate font-mono text-[11px] text-faint">[^{label}]</span>}
      </span>
      <button type="button" className={button} disabled={!canOpen} onClick={() => void useSourceViewer.getState().openLive()}>
        Open live page
      </button>
      <button type="button" className={button} disabled={status !== "ready" || running} onClick={() => void useSourceViewer.getState().runRecheck()}>
        {running ? "Checking…" : "Re-check"}
      </button>
      <IconButton icon="search" title="Search the captured text" disabled={status !== "ready"} onClick={() => useSourceViewer.getState().showFind()} />
      <IconButton icon="close" title="Close source viewer" onClick={close} />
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
    <header className="shrink-0 border-b border-line px-3 py-2 select-text">
      <h2 className="line-clamp-2 text-[13.5px] font-semibold break-words text-fg">{source.title.trim() || source.url}</h2>
      <div className="text-[11.5px] break-words text-muted">
        {source.site} · captured {when(source.captured_at)} by {source.captured_by === "agent" ? "the agent" : "you"}
      </div>
      <div className="truncate text-[11.5px] text-faint" title={source.final_url || source.url} data-testid="source-url">
        {source.final_url || source.url}
      </div>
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
        <div className="text-[11px] text-faint">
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
  const [open, setOpen] = useState(true);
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
      className="min-h-0 flex-1 overflow-auto bg-bg px-3 py-2 text-[13px] leading-relaxed break-words whitespace-pre-wrap text-fg outline-none select-text"
    >
      {text === "" && <span className="text-faint">The page had no visible text.</span>}
      {parts.map((p) => {
        const isCurrent = p.match !== null && p.match === current;
        if (p.match === null && !p.quote) return <span key={p.start}>{p.text}</span>;
        const colour = p.match === null ? "bg-success/20" : isCurrent ? "bg-[var(--find-current)]" : "bg-[var(--find)]";
        return (
          <mark
            key={p.start}
            data-quote={p.quote || undefined}
            data-match={p.match ?? undefined}
            data-current={isCurrent || undefined}
            className={`text-fg ${colour} ${p.quote ? "underline decoration-success decoration-2 underline-offset-2" : ""}`}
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
    </div>
  );
}
