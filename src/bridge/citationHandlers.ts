/**
 * MCP `add_citation` (M5c). The registry entry is in `src-tauri/src/mcp/registry.rs`. The quote is
 * checked against the captured page first (no model involved) and refused when it is not there; then
 * the footnote is written like any other document edit: scope, edit policy (`propose` file: a
 * proposal), undoable, shown in review.
 *
 * The lookups take a while, and the user (or a second call) may write meanwhile. So they all come
 * first, and the footnote is then computed on the document as it is and applied in the same task.
 */
import { errorMessage } from "../lib/ipc";
import { flushEditors, getEditor } from "../features/editor/formatCommands";
import { frontMatterHead } from "../features/policy/store";
import { insertCitation, type InsertResult, type Place } from "../features/sources/citations";
import { sourcesIpc, type Source } from "../features/sources/ipc";
import { ensureStatuses, STATUS_TEXT, statusOf, useSources } from "../features/sources/status";
import type { Lane } from "../features/review/lanes";
import { withOrigin } from "../features/review/origin";
import { newEditId, recordAgentReason } from "../features/review/reasons";
import { docTitle, useDocuments, type Doc } from "../stores/documents";
import { ensureDoc, NO_CTX, str, type Args, type Handler } from "./handlers";
import { gateWrite, proposeText } from "./policyGate";
import { assertAgentMayWrite } from "./scope";

function required(args: Args, key: string): string {
  const v = str(args, key);
  if (!v || !v.trim()) throw new Error(`add_citation needs ${key}.`);
  return v;
}

function placeOf(args: Args): Place {
  const afterText = str(args, "after_text");
  const line = typeof args.line === "number" ? args.line : undefined;
  if ((afterText === undefined) === (line === undefined)) throw new Error("Give either after_text (the reference goes right after it) or line (at the end of that line), not both and not neither.");
  return afterText !== undefined ? { afterText } : { line: line! };
}

async function ask<T>(what: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    throw new Error(`Could not ${what}: ${errorMessage(e)}. Nothing was changed.`, { cause: e });
  }
}

/** The source, provided the quote is on its captured page. Throws what the agent can act on. */
async function checkedSource(id: string, quote: string): Promise<Source> {
  const source = await ask("look up the source", () => sourcesIpc.get(id));
  if (!source) {
    throw new Error(`There is no captured source ${id} on this machine. Nothing was changed. Open the page in the browser and capture it (capture_source), then cite the id it returns (list_sources shows recent captures).`);
  }
  const check = await ask("check the quote", () => sourcesIpc.checkQuote(id, quote));
  if (check.status === "too_short") {
    throw new Error(`The quote is too short to be checked (it needs at least 12 characters). Nothing was changed. Quote a longer passage, exactly what the page says.`);
  }
  if (check.status !== "found") {
    throw new Error(
      `The quote is not on the captured page ${source.final_url} (${id}). Nothing was changed. Quote exactly what the page says: read its captured text with get_source {id: "${id}"} and copy one continuous passage, without paraphrasing or leaving words out. If the page does not say it, do not cite it for this claim.`,
    );
  }
  return source;
}

/** The local calendar day of the capture: when the page was accessed. */
export function accessDate(iso: string, now: Date = new Date()): string {
  const parsed = new Date(iso);
  const d = Number.isNaN(parsed.getTime()) ? now : parsed;
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

/** The document as it is now, pending typing included. */
function currentDoc(opened: Doc): Doc {
  flushEditors(opened.id);
  const d = useDocuments.getState().docs.find((x) => x.id === opened.id);
  if (!d) throw new Error(`${docTitle(opened)} was closed meanwhile. Nothing was changed.`);
  return d;
}

/**
 * Calls `write` with the document as it is at that moment and the edit policy that holds for it. The
 * policy lookup is awaited, and repeated if what decides it (the file, its front matter) changed
 * under it; `write` then runs in the same task as the last look at the text, so nothing typed or
 * cited by another call can come between the two.
 */
async function onCurrentRevision<T>(opened: Doc, write: (d: Doc, gate: "allow" | "propose") => T): Promise<T> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const seen = currentDoc(opened);
    const gate = await gateWrite(seen, "add_citation");
    const d = currentDoc(opened);
    if (d.kind !== seen.kind || d.path !== seen.path || frontMatterHead(d.text) !== frontMatterHead(seen.text)) continue;
    assertAgentMayWrite(d, "add_citation");
    return write(d, gate);
  }
  throw new Error(`${docTitle(opened)} kept changing (its name or front matter), so the footnote was not added. Nothing was changed. Try again.`);
}

/** Applies the insertion to `d`, the current revision, without any pause (undoable, shown in review). */
function applyNow(d: Doc, r: Extract<InsertResult, { ok: true }>, lane: Lane): void {
  const { activeId, setText } = useDocuments.getState();
  const handle = activeId === d.id ? getEditor(d.id, d.view) : undefined;
  withOrigin(lane, () => {
    if (handle?.applyEdits) handle.applyEdits(d.text, r.edits, r.text);
    else handle?.applyText(r.text);
    // No editor on screen (a background tab), or one that did not report: the store gets the text.
    if (useDocuments.getState().docs.find((x) => x.id === d.id)?.text === d.text) setText(d.id, r.text);
  });
}

const add_citation: Handler = async (args, ctx = NO_CTX) => {
  const sourceId = required(args, "source_id");
  const quote = required(args, "quote").replace(/\s+/g, " ").trim();
  const place = placeOf(args);
  const reason = str(args, "reason")?.trim();
  const opened = await ensureDoc(str(args, "path"));
  await gateWrite(opened, "add_citation"); // refuse early what is refused anyway
  const source = await checkedSource(sourceId, quote);
  await ensureStatuses([{ source_id: sourceId, quote }]);
  const view = statusOf(useSources.getState(), { source_id: sourceId, quote });
  const status = view.status === "pending" ? "unknown" : view.status; // no evidence yet: never claim verified
  const url = source.final_url || source.url;
  const citation = { source_id: sourceId, quote, url, title: source.title.trim() || hostOf(url), accessed: accessDate(source.captured_at) };

  // Every lookup is done. From here on the document may only be read and written in one go.
  const written = await onCurrentRevision(opened, (d, gate) => {
    const r = insertCitation(d.text, citation, place);
    if (!r.ok) throw new Error(`${r.error} Nothing was changed.`);
    ctx.throwIfCancelled(); // the request may have timed out while the page was looked up
    const named = `Citation [^${r.label}], status ${status} (${STATUS_TEXT[status]}).`;
    const where = `reference on line ${r.line}, definition at the end of the document`;
    if (gate === "propose") {
      if (d.kind !== "file" || !d.path) throw new Error("Only saved files can be in propose mode.");
      const excerpt = quote.length > 80 ? `${quote.slice(0, 80).trimEnd()}…` : quote;
      const proposed = proposeText(d as Doc & { path: string }, r.text, reason || `Cite ${source.title.trim() || hostOf(url)}: “${excerpt}”`, { sources: [url], citations: [{ source_id: sourceId, quote }] });
      return { proposed: proposed.then((message) => `${message} ${named} (${where}). To add several citations to this file at once, put them in one propose_edit with citations: separate proposals that each add a footnote at the end would conflict.`) };
    }
    const editId = reason && d.path ? newEditId() : null;
    applyNow(d, r, editId ? `a:${editId}` : "agent");
    return { d, editId, message: `Added to ${d.path ?? `draft:${d.id}`}: ${where}. ${named}` };
  });
  if ("proposed" in written) return written.proposed;
  if (written.editId && reason && written.d.path) await recordAgentReason(written.d.path, written.editId, reason);
  return written.message;
};

export const citationHandlers: Record<string, Handler> = { add_citation };
