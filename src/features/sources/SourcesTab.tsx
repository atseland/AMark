/** Drawer tab "Sources" (M5c): the active document's citations, their status, re-checks. */
import { errorMessage } from "../../lib/ipc";
import { useDocuments, type Doc } from "../../stores/documents";
import { useUi } from "../../stores/ui";
import { flushEditors, getEditor } from "../editor/formatCommands";
import { applyThroughEditor } from "../review/apply";
import { offerUndo } from "../review/undo";
import { merge3 } from "../review/merge3";
import { askAgentToFix, askAgentToUpdate, askedKey, useAsked } from "./askAgent";
import { removeCitation } from "./remove";
import { CapturedPages } from "./CapturedPages";
import { scanCitations, type ScannedCitation } from "./citations";
import { openCitation } from "./marks";
import { recheckSources, recheckText, useSources, type CitedQuote, type StatusView } from "./status";
import { StatusMark } from "./StatusMark";
import { citationNumbers, citationsOf, useCitations } from "./store";
import { useStatuses } from "./useStatuses";

const notify = (m: string, kind?: "error") => useUi.getState().notify(m, kind);

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

async function recheck(cited: CitedQuote[]): Promise<void> {
  try {
    const results = await recheckSources(cited);
    const bad = results.filter((r) => r.status === "gone" || r.status === "changed_quote_missing").length;
    const failed = results.filter((r) => r.status === "unreachable" || r.status === "not_allowed").length;
    if (results.length) {
      notify(`Re-checked ${results.length} source${results.length === 1 ? "" : "s"}${bad ? `, ${bad} need attention` : ""}${failed ? `, ${failed} could not be checked` : ""}.`);
    }
  } catch (e) {
    notify(`Could not re-check: ${errorMessage(e)}`, "error");
  }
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
  offerUndo(docId, `Citation [${n}] removed from the text.`, () => {
    flushEditors(docId);
    const cur = find();
    if (cur === undefined) return;
    const back = cur === after ? ({ ok: true, text: before } as const) : merge3(after, cur, before);
    if (!back.ok) throw new Error("The text has changed there since, so the citation cannot be put back like this. Use ⌘Z.");
    applyThroughEditor(docId, back.text, "app");
  });
}

const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

const NOT_CAPTURED = "No capture of this page is stored on this machine, so there is nothing to compare with.";

/** A source that is captured here can be loaded again: also one whose changed page leaves a quote unknown. */
const canCheck = (v: StatusView) => v.status !== "unknown" || v.pageChanged;

/** `cited`: every citation of the document that quotes the same source (a re-check is per source). */
function Row({ doc, c, n, view, cited }: { doc: Doc; c: ScannedCitation; n: number; view: StatusView; cited: ScannedCitation[] }) {
  const source = useSources((s) => s.sources[c.source_id]);
  const busy = useSources((s) => !!(s.busy[c.source_id]));
  const site = (source?.site ?? "").replace(/^https?:\/\//, "") || hostOf(c.url);
  const outdated = (view.status === "changed" || view.status === "gone") && view.recheck;
  const broken = view.status === "missing" || (view.status === "unknown" && !view.pageChanged) ? (view.status as "missing" | "unknown") : null;
  const checkAgain = canCheck(view);
  const asked = useAsked((s) => (outdated ? s.at[askedKey(doc.id, c, view.recheck!.checked_at)] : broken ? s.at[askedKey(doc.id, c, broken)] : undefined));
  return (
    <div className="border-b border-line px-3 py-2" data-testid="source-row" data-label={c.label}>
      <div className="flex items-baseline gap-2">
        <button className="min-w-0 flex-1 truncate text-left text-[12.5px] font-medium text-fg hover:underline" title={`${c.url}\nGo to the reference ([^${c.label}])`} onClick={() => reveal(doc, c.label)}>
          <span className="mr-1 text-faint">[{n}]</span>
          {c.title || c.url || c.source_id}
        </button>
        <StatusMark view={view} />
      </div>
      <div className="truncate text-[11px] text-faint">
        {site}
        {c.accessed && ` · accessed ${c.accessed}`}
        {c.refs.length === 0 && " · not referenced in the text"}
      </div>
      <div className="mt-1 line-clamp-3 border-l-2 border-line pl-2 text-[12px] leading-snug break-words text-muted" title={c.quote}>
        “{c.quote}”
      </div>
      {view.recheck && (
        <div className="mt-1 text-[11px] text-faint" data-testid="source-recheck-line">
          Re-checked {new Date(view.recheck.checked_at).toLocaleString()}: {recheckText(view)}
        </div>
      )}
      {view.status === "unknown" && !view.pageChanged && <div className="mt-1 text-[11px] text-muted">{NOT_CAPTURED}</div>}
      <div className="mt-1 flex flex-wrap gap-1 text-[11.5px]">
        <button className="rounded px-1.5 text-accent hover:bg-hover" data-testid="source-open" onClick={() => openCitation(c)}>
          View source
        </button>
        <button className="rounded px-1.5 text-muted hover:bg-hover disabled:opacity-50" data-testid="source-recheck" disabled={busy || !checkAgain} title={checkAgain ? "Load the page again and compare it with what was captured" : NOT_CAPTURED} onClick={() => void recheck(cited)}>
          {busy ? "Re-checking…" : "Re-check"}
        </button>
        {(outdated || broken) && (
          <button
            className="rounded border border-control px-2 hover:bg-hover disabled:opacity-60"
            data-testid="source-ask-agent"
            disabled={asked !== undefined}
            title={asked !== undefined ? "Sent to the chat" : "Writes a message about this citation in the chat's message box, for you to send"}
            onClick={() => (outdated ? askAgentToUpdate(doc.id, c, view.recheck!) : askAgentToFix(doc.id, c, broken!))}
          >
            {asked !== undefined ? `Asked ${clock(asked)}` : outdated ? "Ask agent to update" : "Ask agent to fix"}
          </button>
        )}
        {(outdated || broken) && (
          <button className="rounded px-1.5 text-muted hover:bg-hover" data-testid="source-remove" title="Take the reference and its footnote out of the text (you can undo)" onClick={() => remove(doc.id, c.label, n)}>
            Remove citation
          </button>
        )}
      </div>
    </div>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <div className="flex flex-1 items-center justify-center p-6 text-center text-[12.5px] text-faint">{children}</div>;
}

function List({ doc, list }: { doc: Doc; list: ScannedCitation[] }) {
  const numbers = citationNumbers(list);
  const sorted = [...list].sort((a, b) => numbers.get(a.label.toLowerCase())! - numbers.get(b.label.toLowerCase())!);
  const views = useStatuses(sorted);
  const anyBusy = useSources((s) => sorted.some((c) => s.busy[c.source_id]));
  const checkable = sorted.filter((_, i) => views[i]!.status !== "pending" && canCheck(views[i]!));
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="sources-tab">
      <div className="flex items-center gap-2 border-b border-line px-3 py-1.5 text-[12px]">
        <span className="text-muted">
          {sorted.length} citation{sorted.length === 1 ? "" : "s"}
        </span>
        <button className="ml-auto rounded border border-control px-2 py-0.5 hover:bg-hover disabled:opacity-40" data-testid="sources-recheck-all" disabled={anyBusy || checkable.length === 0} onClick={() => void recheck(checkable)} title="Load every cited page again and compare it with what was captured">
          {anyBusy ? "Re-checking…" : "Re-check all"}
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {sorted.map((c, i) => (
          <Row key={c.label} doc={doc} c={c} n={numbers.get(c.label.toLowerCase())!} view={views[i]!} cited={sorted.filter((x) => x.source_id === c.source_id)} />
        ))}
      </div>
    </div>
  );
}

function DocumentCitations() {
  const doc = useDocuments((s) => s.docs.find((d) => d.id === s.activeId));
  const list = useCitations((s) => (doc ? s.byDoc[doc.id] : undefined)) ?? citationsOf(undefined);
  if (!doc) return <Empty>Open a document to see its sources.</Empty>;
  if (!list.length) return <Empty>No citations in this document. The agent adds them as footnotes when it cites a captured page.</Empty>;
  return <List key={doc.id} doc={doc} list={list} />;
}

/** The active document's citations, and below them the pages captured on this machine. */
export function SourcesTab() {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <DocumentCitations />
      <CapturedPages />
    </div>
  );
}
