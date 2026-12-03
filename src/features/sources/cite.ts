/**
 * Citing by hand (board A14, A25): "Cite" puts a footnote behind the cursor, from a page captured
 * here and a quote that is on it; "Pick a captured page" rewrites a citation to cite another
 * capture. Both are the user's own edits, written by the same citation code the agent's
 * `add_citation` uses, and nothing is cited that the captured text does not hold.
 */
import { create } from "zustand";
import { errorMessage } from "../../lib/ipc";
import { activeDoc, useDocuments, type Doc } from "../../stores/documents";
import { useUi } from "../../stores/ui";
import { flushEditors, getEditor } from "../editor/formatCommands";
import { applyThroughEditor, putBack } from "../review/apply";
import { withOrigin } from "../review/origin";
import { offerUndo } from "../review/undo";
import { insertCitation, retargetCitation, scanCitations } from "./citations";
import { accessDate } from "./context";
import { sourcesIpc, type Source } from "./ipc";

export type CiteRequest =
  /** A new citation behind the position `at` of `text`, the document as it was when Cite was chosen. */
  | { mode: "insert"; docId: string; text: string; at: number }
  /**
   * Citation `label` is to cite another capture; `sourceId`: one to start at. `definition`: the
   * footnote's text when the picker opened, checked again right before writing (null: not found).
   */
  | { mode: "retarget"; docId: string; label: string; sourceId?: string; definition: string | null };

export const useCite = create<{ request: CiteRequest | null; close: () => void }>((set) => ({ request: null, close: () => set({ request: null }) }));

const notify = (m: string, kind?: "error") => useUi.getState().notify(m, kind);
const docById = (id: string): Doc | undefined => useDocuments.getState().docs.find((d) => d.id === id);

/** A stand-in citation, to ask whether a place can take one before the user picks anything. */
const PROBE = { source_id: "src_0000000000000000", quote: "probe of the place", url: "", title: "probe", accessed: "2000-01-01" };

const NO_PLACE = "Put the cursor behind the sentence you are citing, then choose Cite.";

/** "Cite" in the formatting bar and in the selection menu. */
export function beginCite(docId?: string): void {
  const d = docId ? docById(docId) : activeDoc();
  if (!d || d.status !== "ready") return notify("Open a document to cite in.");
  const editor = getEditor(d.id, d.view);
  flushEditors(d.id);
  const at = editor?.cursorOffset?.() ?? null;
  const text = docById(d.id)!.text;
  if (at === null) return notify(NO_PLACE, "error");
  const probe = insertCitation(text, PROBE, { at });
  if (!probe.ok) return notify(probe.error, "error");
  useCite.setState({ request: { mode: "insert", docId: d.id, text, at } });
}

export function beginRetarget(docId: string, label: string, sourceId?: string): void {
  flushEditors(docId);
  useCite.setState({ request: { mode: "retarget", docId, label, sourceId, definition: definitionOf(docId, label) } });
}

/** The text of citation `label`'s footnote in the document as it is now; null when there is none. */
function definitionOf(docId: string, label: string): string | null {
  const d = docById(docId);
  const c = d ? scanCitations(d.text).find((x) => x.label === label) : undefined;
  return d && c ? d.text.slice(c.def.from, c.def.to) : null;
}

/** Said when the footnote changed while the picker was open: nothing is written over it. */
export const CITATION_CHANGED = "This citation changed while you were picking a page (it was edited, removed or replaced). Nothing was written. Choose Pick a captured page again to cite it as it is now.";

/** `at` of `before` in the text as it is now; null when it cannot be told. */
export function movedPosition(before: string, now: string, at: number): number | null {
  if (before === now) return at;
  const lead = before.slice(Math.max(0, at - 80), at);
  if (!lead.trim()) return null;
  const first = now.indexOf(lead);
  return first >= 0 && now.indexOf(lead, first + 1) < 0 ? first + lead.length : null;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

function citationFrom(source: Source, quote: string) {
  const url = source.final_url || source.url;
  return { source_id: source.id, quote, url, title: source.title.trim() || hostOf(url), accessed: accessDate(source.captured_at) };
}

/** Writes what the dialog was opened for. False (with the reason shown) when nothing was written. */
export async function writeCite(request: CiteRequest, source: Source, quote: string): Promise<boolean> {
  const words = quote.replace(/\s+/g, " ").trim();
  try {
    const check = await sourcesIpc.checkQuote(source.id, words);
    if (check.status !== "found") {
      notify(check.status === "too_short" ? "The quote is too short to be checked: at least 12 characters." : "That quote is not on the captured page.", "error");
      return false;
    }
  } catch (e) {
    notify(`Could not check the quote: ${errorMessage(e)}`, "error");
    return false;
  }
  // From here on the document is read and written in one go.
  flushEditors(request.docId);
  const d = docById(request.docId);
  if (!d) {
    notify("That document was closed.", "error");
    return false;
  }
  if (request.mode === "insert") return insert(d, request, source, words);
  // The footnote is checked again now, after the quote check: if it changed while the picker was
  // open, writing would cite the picked page for something the user did not look at.
  if (request.definition === null || definitionOf(d.id, request.label) !== request.definition) {
    notify(CITATION_CHANGED, "error");
    return false;
  }
  return retarget(d, request.label, source, words);
}

function insert(d: Doc, request: Extract<CiteRequest, { mode: "insert" }>, source: Source, quote: string): boolean {
  const at = movedPosition(request.text, d.text, request.at);
  if (at === null) {
    notify(`The text changed there meanwhile. ${NO_PLACE}`, "error");
    return false;
  }
  const r = insertCitation(d.text, citationFrom(source, quote), { at });
  if (!r.ok) {
    notify(r.error, "error");
    return false;
  }
  const handle = getEditor(d.id, d.view);
  withOrigin("app", () => {
    if (handle?.applyEdits) handle.applyEdits(d.text, r.edits, r.text);
    else handle?.applyText(r.text);
    if (docById(d.id)?.text === d.text) useDocuments.getState().setText(d.id, r.text);
  });
  notify("Citation added.");
  return true;
}

function retarget(d: Doc, label: string, source: Source, quote: string): boolean {
  const r = retargetCitation(d.text, label, citationFrom(source, quote));
  if (!r.ok) {
    notify(r.error, "error");
    return false;
  }
  const before = d.text;
  applyThroughEditor(d.id, r.text, "app");
  flushEditors(d.id);
  const after = docById(d.id)?.text ?? r.text;
  offerUndo(d.id, "The citation now cites the page you picked.", () => putBack(d.id, after, before, "The text has changed there since, so this cannot be taken back like this. Use ⌘Z."));
  return true;
}

/** The citation a request is about, as it is in the document now. */
export const citationAt = (docId: string, label: string) => {
  const d = docById(docId);
  return d ? scanCitations(d.text).find((c) => c.label === label) : undefined;
};

/** The sentences of a captured text, as quotes to pick from. */
export function sentencesOf(text: string, limit = 400): string[] {
  const out = new Set<string>();
  for (const line of text.split(/\n+/)) {
    for (const s of line.split(/(?<=[.!?]["”’)]?)\s+/)) {
      const words = s.replace(/\s+/g, " ").trim();
      if (words.length >= 12 && words.length <= 600) out.add(words);
      if (out.size >= limit) return [...out];
    }
  }
  return [...out];
}
