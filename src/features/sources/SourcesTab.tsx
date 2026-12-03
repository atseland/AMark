/**
 * The Sources tenant of the pane (board A22): the active document's citations as one card each, with
 * its status as an icon and a word and the actions that status calls for; below them the pages
 * captured on this machine that the document does not cite.
 */
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useDocuments, type Doc } from "../../stores/documents";
import { useUi } from "../../stores/ui";
import { flushEditors, getEditor } from "../editor/formatCommands";
import { applyThroughEditor, putBack } from "../review/apply";
import { offerUndo } from "../review/undo";
import { askAgentToFix, askAgentToUpdate, askedKey, useAsked } from "./askAgent";
import { CapturedPages } from "./CapturedPages";
import { useCapture } from "./captureStore";
import { scanCitations, type ScannedCitation } from "./citations";
import { beginRetarget } from "./cite";
import { citedSentence } from "./context";
import { openCitation } from "./marks";
import { canCheck, recheck } from "./recheck";
import { removeCitation } from "./remove";
import { capturedName, citedAs, needsAttention, recheckText, useSources, type StatusView } from "./status";
import { StatusMark } from "./StatusMark";
import { citationNumbers, citationsOf, useCitations } from "./store";
import { useStatuses } from "./useStatuses";

const notify = (m: string, kind?: "error") => useUi.getState().notify(m, kind);

function hostAndPath(url: string): string {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname === "/" ? "" : u.pathname.replace(/\/$/, "")}`;
  } catch {
    return url;
  }
}

/** "08:10" today, "1 Dec" before. */
function capturedWhen(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toDateString() === now.toDateString()
    ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString([], { day: "numeric", month: "short", ...(d.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
}

/** Puts the cursor on the first reference (the text may have moved since the list was drawn). */
function reveal(doc: Doc, label: string) {
  const c = scanCitations(doc.text).find((x) => x.label === label);
  const at = c?.refs[0]?.from ?? c?.def.from;
  if (at === undefined) return;
  const before = doc.text.slice(0, at);
  const line = before.split("\n").length;
  const text = (doc.text.split("\n")[line - 1] ?? "").replace(/\r$/, "").replace(/\[\^[^\]]*\]/g, "").replace(/^\s{0,3}(?:#{1,6}|[-*+>]|\d+[.)])\s+/, "");
  getEditor(doc.id, doc.view)?.revealLine(line, text.trim());
}

/** Takes the citation out of the text (the user's own edit), with a way back. */
function remove(docId: string, label: string, n: number): void {
  flushEditors(docId);
  const find = () => useDocuments.getState().docs.find((x) => x.id === docId)?.text;
  const before = find();
  if (before === undefined) return;
  const next = removeCitation(before, label);
  if (next === before) return notify("That citation is not in the text any more.");
  applyThroughEditor(docId, next, "app");
  flushEditors(docId);
  const after = find()!;
  offerUndo(docId, `Citation [${n}] removed from the text.`, () => putBack(docId, after, before, "The text has changed there since, so the citation cannot be put back like this. Use ⌘Z."));
}

const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

const NOT_CAPTURED = "No capture of this page is stored on this machine, so there is nothing to compare with.";
export const CHANGED_TEXT = "The quote is in your captured copy, but the live page no longer has it.";
export const GONE_TEXT = "The page can't be reached. Your captured copy is kept.";

/** "Capture again": loads the page, keeps it as it is now, and offers the new capture for the citation. */
async function captureAgain(docId: string, c: ScannedCitation): Promise<void> {
  const [result] = await recheck([c]);
  if (!result) return;
  if (result.new_source_id) beginRetarget(docId, c.label, result.new_source_id);
  else notify("The page was loaded, but there is no new capture of it to cite.");
}

function Link({ children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" {...rest} className="min-h-6 rounded text-accent underline underline-offset-2 hover:bg-hover disabled:text-disabled disabled:no-underline">
      {children}
    </button>
  );
}

/** `cited`: every citation of the document that quotes the same source (a re-check is per source). */
function Card({ doc, c, n, view, cited }: { doc: Doc; c: ScannedCitation; n: number; view: StatusView; cited: ScannedCitation[] }) {
  const source = useSources((s) => s.sources[c.source_id]);
  // Beside the mark only what the capture says; the footnote's wording on a line of its own (round 2, 6).
  const calledIn = citedAs(c.title, capturedName(source));
  const busy = useSources((s) => !!s.busy[c.source_id]);
  const titleId = useId();
  const status = view.status;
  const notHere = status === "unknown" && !view.pageChanged;
  const fixable = status === "missing" || notHere;
  const outdated = (status === "changed" || status === "gone") && view.recheck;
  const about = outdated ? view.recheck!.checked_at : status;
  const asked = useAsked((s) => s.at[askedKey(doc.id, c, about)]);
  const where = [hostAndPath(source?.final_url || c.url), source ? `captured ${capturedWhen(source.captured_at)}` : c.accessed && `accessed ${c.accessed}`, c.refs.length === 0 && "not referenced in the text"].filter(Boolean).join(" · ");
  const sentence = fixable && c.refs[0] ? citedSentence(doc.text, c.refs[0].from) : "";

  const named = { "aria-describedby": titleId };
  const view_ = (words: string) => (
    <Link {...named} data-testid="source-open" onClick={() => openCitation(c)}>
      {words}
    </Link>
  );
  const again = (
    <Link {...named} data-testid="source-recheck" disabled={busy || !canCheck(view)} title={canCheck(view) ? "Load the page again and compare it with what was captured" : NOT_CAPTURED} onClick={() => void recheck(cited)}>
      {busy ? "Re-checking…" : "Re-check"}
    </Link>
  );
  const removeIt = (
    <Link {...named} data-testid="source-remove" title="Take the reference and its footnote out of the text (you can undo)" onClick={() => remove(doc.id, c.label, n)}>
      Remove citation
    </Link>
  );
  const ask = (words: string, className: string) => (
    <button
      {...named}
      type="button"
      className={className}
      data-testid="source-ask-agent"
      disabled={asked !== undefined}
      title={asked !== undefined ? "Sent to the chat" : "Writes a message about this citation in the chat's message box, for you to send"}
      onClick={() => (outdated ? askAgentToUpdate(doc.id, c, view.recheck!) : askAgentToFix(doc.id, c, status === "missing" ? "missing" : "unknown"))}
    >
      {asked !== undefined ? `Asked ${clock(asked)}` : words}
    </button>
  );

  let actions: ReactNode;
  if (fixable) {
    actions = (
      <>
        {ask("Ask agent to find a source", "am-btn")}
        <button {...named} type="button" className="am-btn" data-testid="source-pick" onClick={() => beginRetarget(doc.id, c.label)}>
          Pick a captured page
        </button>
        {removeIt}
        {notHere && view_("View source")}
      </>
    );
  } else if (status === "changed") {
    actions = (
      <>
        <button {...named} type="button" className="am-btn am-btn-primary" data-testid="source-open" onClick={() => openCitation(c)}>
          Compare copy and live page
        </button>
        <button {...named} type="button" className="am-btn" data-testid="source-capture-again" disabled={busy} title="Load the page, keep it as it is now, and choose its words for this citation" onClick={() => void captureAgain(doc.id, c)}>
          {busy ? "Capturing…" : "Capture again"}
        </button>
      </>
    );
  } else {
    actions = (
      <>
        {view_(status === "gone" ? "View captured copy" : "View source")}
        {again}
      </>
    );
  }

  return (
    <li className={`am-card flex flex-col gap-1 px-2.5 py-2 text-[12px] ${needsAttention(status) ? "!border-danger" : ""}`} data-testid="source-row" data-label={c.label} data-source={c.source_id} data-status={status} tabIndex={-1}>
      <div className="flex items-center gap-2">
        <span className="am-tag">[{n}]</span>
        <button type="button" id={titleId} className="min-w-0 flex-1 truncate rounded text-left font-semibold hover:underline" title={`${c.url}\nGo to the reference ([^${c.label}])`} onClick={() => reveal(doc, c.label)}>
          {capturedName(source) ?? (c.title || c.url || "No source")}
        </button>
        <StatusMark view={view} />
      </div>
      {sentence ? (
        <div className="line-clamp-3 break-words select-text" data-testid="source-sentence">
          “{sentence}”
        </div>
      ) : (
        <div className="truncate font-mono text-faint" title={`${c.url}\n“${c.quote}”`}>
          {where}
        </div>
      )}
      {calledIn && (
        <div className="break-words text-faint" data-testid="source-cited-as" title="What the footnote calls this source: text of the document, not checked">
          cited as “{calledIn}”
        </div>
      )}
      {status === "missing" && <div className="text-faint">The quote is not on the captured page.</div>}
      {notHere && <div className="text-faint">{NOT_CAPTURED}</div>}
      {status === "changed" && <div className="break-words">{CHANGED_TEXT}</div>}
      {status === "gone" && <div className="break-words">{GONE_TEXT}</div>}
      {view.recheck && view.recheck.status !== "unchanged" && (
        <div className="text-faint" data-testid="source-recheck-line">
          Re-checked {new Date(view.recheck.checked_at).toLocaleString()}: {recheckText(view)}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">{actions}</div>
      {outdated && (
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-faint">
          {ask("Ask agent to update", "min-h-6 rounded text-accent underline underline-offset-2 hover:bg-hover disabled:text-faint disabled:no-underline")}
          {removeIt}
        </div>
      )}
    </li>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <div className="p-6 text-center text-[12px] text-faint">{children}</div>;
}

function List({ doc, list }: { doc: Doc; list: ScannedCitation[] }) {
  const numbers = citationNumbers(list);
  const sorted = [...list].sort((a, b) => numbers.get(a.label.toLowerCase())! - numbers.get(b.label.toLowerCase())!);
  const views = useStatuses(sorted);
  const anyBusy = useSources((s) => sorted.some((c) => s.busy[c.source_id]));
  const checkable = sorted.filter((_, i) => canCheck(views[i]!));
  const attention = views.filter((v) => needsAttention(v.status)).length;
  return (
    <>
      <div className="flex shrink-0 items-center justify-end gap-2 border-b border-line bg-app px-2.5 py-1.5 text-[12px]">
        <span className="mr-auto text-faint" data-testid="sources-count" role="status">
          {sorted.length} citation{sorted.length === 1 ? "" : "s"}
          {attention > 0 && ` · ${attention} need${attention === 1 ? "s" : ""} attention`}
        </span>
        <button type="button" className="am-btn" data-testid="sources-recheck-all" disabled={anyBusy || checkable.length === 0} onClick={() => void recheck(checkable)} title="Load every cited page again and compare it with what was captured">
          {anyBusy ? "Re-checking…" : "Re-check all"}
        </button>
      </div>
      <ul className="flex flex-col gap-2 px-2.5 pt-2.5" aria-label="Citations">
        {sorted.map((c, i) => (
          <Card key={c.label} doc={doc} c={c} n={numbers.get(c.label.toLowerCase())!} view={views[i]!} cited={sorted.filter((x) => x.source_id === c.source_id)} />
        ))}
      </ul>
    </>
  );
}

/** "In Sources" after a capture: the card of that page gets the keyboard, once it is listed. */
function useReveal(box: React.RefObject<HTMLDivElement | null>) {
  const revealed = useCapture((s) => s.revealed);
  const [listed, setListed] = useState(0);
  const done = useRef(0);
  useEffect(() => {
    if (!revealed || done.current === revealed.seq) return;
    const card = box.current?.querySelector<HTMLElement>(`[data-source="${revealed.sourceId}"]`);
    if (!card) return;
    done.current = revealed.seq;
    card.scrollIntoView?.({ block: "nearest" });
    card.focus();
  }, [revealed, listed, box]);
  return () => setListed((n) => n + 1);
}

export function SourcesTab() {
  const doc = useDocuments((s) => s.docs.find((d) => d.id === s.activeId));
  const list = useCitations((s) => (doc ? s.byDoc[doc.id] : undefined)) ?? citationsOf(undefined);
  const box = useRef<HTMLDivElement>(null);
  const listed = useReveal(box);
  return (
    <div ref={box} className="flex min-h-0 flex-1 flex-col bg-app" data-testid="sources-tab">
      <div className="min-h-0 flex-1 overflow-auto [&>div:first-child]:sticky [&>div:first-child]:top-0 [&>div:first-child]:z-10">
        {!doc ? (
          <Empty>Open a document to see its sources.</Empty>
        ) : !list.length ? (
          <Empty>No citations in this document. Cite a captured page, or let the agent add them as footnotes.</Empty>
        ) : (
          <List key={doc.id} doc={doc} list={list} />
        )}
        <CapturedPages cited={new Set(list.map((c) => c.source_id))} onListed={listed} />
      </div>
    </div>
  );
}
